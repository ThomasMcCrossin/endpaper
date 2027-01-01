/**
 * Random-order model test for `till-machine.ts` against a stand-in of the real Worker server.
 *
 * Fixed default seed 1337; override the seed or run count, or filter to a single invariant/fault:
 *   TILL_RANDOM_SEED=42 npx vitest run --configLoader runner packages/pos/test/till-machine.random.test.ts
 *   TILL_INVARIANT=I1 TILL_RANDOM_RUNS=20000 npx vitest run --configLoader runner packages/pos/test/till-machine.random.test.ts
 *   TILL_FAULT=F1 npx vitest run --configLoader runner packages/pos/test/till-machine.random.test.ts
 */
import { describe, expect, it } from "vitest";
import type { NumberedTillState, OfflinePinTries, TillApiError, TillHeaders } from "../src/pin-pad.ts";
import type { RefundNotice } from "../src/refund-desk.ts";
import {
  initialTillMachineState,
  step,
  type LockContext,
  type TillEffect,
  type TillEvent,
  type TillMachineState,
} from "../src/till-machine.ts";
import type { OfflinePin, TillPerson, TillState } from "../src/till-state.ts";

// --- Deterministic PRNG (mulberry32) -----------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

// --- Stand-in server (mirrors packages/worker/src/till.ts and tenant/router.ts) ----------------

interface ServerStaff {
  id: string;
  name: string;
  pin: string;
  pinVersion: number;
  active: boolean;
  mayApprove: boolean;
}

interface ServerRefund {
  refundId: string;
  refundNumber: string;
  staffId: string;
}

interface ServerSale {
  saleId: string;
  staffId: string | null;
}

type RequestKind = "state" | "unlock" | "lock" | "pin" | "refund" | "headers_only";

interface ServerResponse {
  ok: boolean;
  status: number;
  parsed?: NumberedTillState | null;
  err?: TillApiError | null;
  headers: TillHeaders;
  refundOutcome?: "accepted" | "already_accepted" | "locked" | "error";
  refund?: ServerRefund;
}

interface InFlightRequest {
  id: number;
  kind: RequestKind;
  purpose?: "refresh" | "confirm_auth" | "boot";
  padId?: number;
  // Captured when the request ARRIVED (mirrors tillSession in packages/worker/src/till.ts).
  arrivedSignedIn: string | null;
  arrivedPins: boolean;
  arrivedRemoved: boolean;
  clientStaffHeader: string | null;
  pin?: string;
  oldPin?: string;
  lockSeq?: number | null;
  refundId?: string;
  refundBoundStaffId?: string | null;
  phase: "arrived" | "handled";
  response?: ServerResponse;
  deliveredCount: number;
  /** True when the request was issued before a reload (its client callback is gone). */
  orphaned: boolean;
}

interface SimServer {
  tillId: string;
  removed: boolean;
  pins: boolean;
  pinLength: 4 | 6;
  lockMinutes: number;
  seq: number;
  unlockSeq: number;
  signedIn: string | null;
  staff: Map<string, ServerStaff>;
  refunds: Map<string, ServerRefund>;
  sales: ServerSale[];
  nextRefundNum: number;
  nextPinNum: number;
}

function makeServer(): SimServer {
  const staff = new Map<string, ServerStaff>([
    ["s_1", { id: "s_1", name: "Casey", pin: "1111", pinVersion: 1, active: true, mayApprove: false }],
    ["s_2", { id: "s_2", name: "Robin", pin: "2222", pinVersion: 1, active: true, mayApprove: true }],
    ["s_3", { id: "s_3", name: "Sam", pin: "3333", pinVersion: 1, active: true, mayApprove: false }],
  ]);
  return {
    tillId: "t_1",
    removed: false,
    pins: true,
    pinLength: 4,
    lockMinutes: 15,
    seq: 1,
    unlockSeq: 1,
    signedIn: "s_1",
    staff,
    refunds: new Map(),
    sales: [],
    nextRefundNum: 1,
    nextPinNum: 4,
  };
}

function activeStaff(server: SimServer, id: string | null): ServerStaff | null {
  if (!id) return null;
  const row = server.staff.get(id);
  return row && row.active ? row : null;
}

function offlineHashOf(s: ServerStaff): string {
  return `${s.id}-v${s.pinVersion}-${s.pin}`.padEnd(16, "0");
}

function serverTillState(server: SimServer): NumberedTillState {
  const who = server.pins ? activeStaff(server, server.signedIn) : null;
  const offline: OfflinePin[] = !server.pins
    ? []
    : [...server.staff.values()]
        .filter((s) => s.active)
        .map((s) => ({
          staff_id: s.id,
          name: s.name,
          may_approve: s.mayApprove,
          salt: `salt-${s.id}`,
          hash: offlineHashOf(s),
        }));
  return {
    till_id: server.tillId,
    seq: server.seq,
    till: "Counter",
    pins: server.pins,
    pin_length: server.pinLength,
    lock_minutes: server.lockMinutes,
    signed_in: who ? { id: who.id, name: who.name, may_approve: who.mayApprove } : null,
    offline,
    iterations: 1000,
  };
}

function serverHeaders(server: SimServer): TillHeaders {
  return { till_id: server.tillId, seq: server.seq };
}

function currentActor(server: SimServer, req: InFlightRequest): { id: string; locked: boolean } | null {
  if (server.removed || req.arrivedRemoved) return null;
  if (req.arrivedSignedIn === null) {
    return { id: server.tillId, locked: server.pins };
  }
  if (!server.pins) return null;
  if (server.signedIn !== req.arrivedSignedIn) return null;
  const who = activeStaff(server, req.arrivedSignedIn);
  return who ? { id: who.id, locked: false } : null;
}

function handleServerRequest(server: SimServer, req: InFlightRequest): ServerResponse {
  const unauthorized = (): ServerResponse => ({
    ok: false,
    status: 401,
    err: { code: "unauthorized", message: "You have been signed out. Sign in again." },
    headers: serverHeaders(server),
    ...(req.kind === "refund" ? { refundOutcome: "error" as const } : {}),
  });
  // Till control and state routes need only that this computer is still a till, as /pos/sales does.
  if (req.kind !== "refund" && req.kind !== "headers_only") {
    if (server.removed || req.arrivedRemoved) return unauthorized();
    switch (req.kind) {
      case "state":
        return {
          ok: true,
          status: 200,
          parsed: serverTillState(server),
          headers: serverHeaders(server),
        };
      case "unlock": {
        if (!server.pins) {
          return {
            ok: false,
            status: 409,
            err: { code: "pins_off", message: "This store does not use PINs." },
            headers: serverHeaders(server),
          };
        }
        const match = [...server.staff.values()].find((s) => s.active && s.pin === req.pin);
        if (!match) {
          return {
            ok: false,
            status: 409,
            err: { code: "pin_wrong", message: "That PIN is not right." },
            headers: serverHeaders(server),
          };
        }
        server.signedIn = match.id;
        server.seq += 1;
        server.unlockSeq = server.seq;
        return {
          ok: true,
          status: 200,
          parsed: serverTillState(server),
          headers: serverHeaders(server),
        };
      }
      case "lock": {
        // Mirrors packages/worker/src/till.ts: late lock ignored if unlock_seq > seen seq.
        if (req.lockSeq !== null && req.lockSeq !== undefined && server.unlockSeq > req.lockSeq) {
          return {
            ok: true,
            status: 200,
            parsed: serverTillState(server),
            headers: serverHeaders(server),
          };
        }
        server.signedIn = null;
        server.seq += 1;
        return {
          ok: true,
          status: 200,
          parsed: serverTillState(server),
          headers: serverHeaders(server),
        };
      }
      case "pin": {
        if (!server.pins) {
          return {
            ok: false,
            status: 409,
            err: { code: "pins_off", message: "This store does not use PINs." },
            headers: serverHeaders(server),
          };
        }
        const match = [...server.staff.values()].find((s) => s.active && s.pin === req.oldPin);
        if (!match) {
          return {
            ok: false,
            status: 409,
            err: { code: "pin_wrong", message: "That PIN is not right." },
            headers: serverHeaders(server),
          };
        }
        const newPin = req.pin ?? "9999";
        const taken = [...server.staff.values()].some((s) => s.active && s.id !== match.id && s.pin === newPin);
        if (taken) {
          return {
            ok: false,
            status: 409,
            err: { code: "pin_taken", message: "Someone else already uses that PIN." },
            headers: serverHeaders(server),
          };
        }
        match.pin = newPin;
        match.pinVersion += 1;
        server.seq += 1;
        return { ok: true, status: 200, headers: serverHeaders(server) };
      }
    }
  }
  // Other routes check current() after body read / await.
  const actor = currentActor(server, req);
  if (!actor) return unauthorized();

  switch (req.kind) {
    case "refund": {
      if (actor.locked || (req.clientStaffHeader !== null && req.clientStaffHeader !== actor.id)) {
        return {
          ok: false,
          status: 409,
          err: { code: "locked", message: "Enter your PIN on the till first." },
          headers: serverHeaders(server),
          refundOutcome: "locked",
        };
      }
      const id = req.refundId!;
      const existing = server.refunds.get(id);
      if (existing) {
        return {
          ok: true,
          status: 200,
          headers: serverHeaders(server),
          refundOutcome: "already_accepted",
          refund: existing,
        };
      }
      const rec: ServerRefund = {
        refundId: id,
        refundNumber: `R-${server.nextRefundNum++}`,
        staffId: actor.id,
      };
      server.refunds.set(id, rec);
      return {
        ok: true,
        status: 201,
        headers: serverHeaders(server),
        refundOutcome: "accepted",
        refund: rec,
      };
    }

    case "headers_only":
      return { ok: true, status: 200, headers: serverHeaders(server) };
  }
}

// --- High-level actions (used for both generation and shrinking) -------------------------------

type SimAction =
  | { kind: "lock" }
  | { kind: "quiet_time" }
  | { kind: "pin_online"; staffId: string; wrong?: boolean }
  | { kind: "pin_offline"; staffId: string; wrong?: boolean }
  | { kind: "go_offline" }
  | { kind: "go_online" }
  | { kind: "reload" }
  | { kind: "handle_next_request"; reqIndex: number }
  | { kind: "deliver_response"; reqIndex: number }
  | { kind: "drop_request"; reqIndex: number }
  | { kind: "timeout_unlock"; reqIndex: number }
  | { kind: "deactivate"; staffId: string }
  | { kind: "change_pin"; staffId: string }
  | { kind: "toggle_pins"; pins: boolean }
  | { kind: "remove_till" }
  | { kind: "send_refund" }
  | { kind: "headers_seen" }
  | { kind: "refresh_state" }
  | { kind: "make_sale" }
  | { kind: "toggle_lock_context"; field: keyof LockContext; value: boolean }
  | { kind: "dismiss_notice"; refundId?: string }
  | { kind: "forced_lock_409" }
  | { kind: "wait_tick_all" }
  | { kind: "pending_lock_tick" }
  | { kind: "load_activity_reply" };

interface Persisted {
  tillState: TillState | undefined;
  lockedHere: boolean;
  offlineTries: OfflinePinTries | undefined;
  lastActivityAt: number | undefined;
  notices: RefundNotice[];
  shownRefundIds: Set<string>;
}

type InvariantId = "I1" | "I2" | "I3" | "I4" | "I5" | "I6";
type FaultId = "F1" | "F2" | "F3" | "F5";

interface Failure {
  invariant: InvariantId;
  fault?: FaultId;
  reason: string;
}

interface RunOptions {
  checkOnly?: InvariantId | undefined;
  targetFault?: FaultId | undefined;
}

function matchSyntheticOfflinePin(pin: string, state: TillState): { person: TillPerson; hash: string } | null {
  if (!state.pins) return null;
  for (const row of state.offline) {
    const parts = row.hash.replace(/0+$/, "").split("-");
    if (parts[2] === pin) {
      return { person: { id: row.staff_id, name: row.name, may_approve: row.may_approve }, hash: row.hash };
    }
  }
  return null;
}

function runSequence(actions: readonly SimAction[], options: RunOptions = {}): Failure | null {
  const server = makeServer();
  const persisted: Persisted = {
    tillState: serverTillState(server),
    lockedHere: false,
    offlineTries: undefined,
    lastActivityAt: 1_000_000,
    notices: [],
    shownRefundIds: new Set(),
  };

  let nowMs = 1_000_000;
  let machine: TillMachineState = initialTillMachineState();
  let requests: InFlightRequest[] = [];
  let nextReqId = 1;
  let nextRefundId = 1;
  let nextSaleId = 1;
  const dismissedRefundIds = new Set<string>();
  const refundMakers = new Map<string, string | null>();
  const seenServerRefunds = new Set<string>();

  // Invariant tracking
  let sessionEpoch = 0;
  let authorizedLockForSessionEpoch: number | null = null;
  let lockRequiresPin = false;
  let validPinSubmittedForCurrentLock = true;
  let bootPending = false;
  let offlineUnlockDuringBootState = false;
  let offlineSignedInSinceLastOnlineUnlock = false;
  let sawNewerHeaderDuringStateRead = false;
  let newerHeaderSeqDuringStateRead: number | null = null;
  let activeRightPinUnlockPadId: number | null = null;
  let rightPinUnlockSilent401 = false;
  let forcedLockByServer = false;
  let deactivatedOrChangedStaff = new Set<string>();
  let lastUnexpectedSignOut: { reason: string; fault?: FaultId } | null = null;

  const check = (inv: InvariantId, cond: boolean, reason: string, fault?: FaultId): Failure | null => {
    if (options.checkOnly && options.checkOnly !== inv) return null;
    if (options.targetFault && options.targetFault !== fault) return null;
    if (!cond) return fault ? { invariant: inv, fault, reason } : { invariant: inv, reason };
    return null;
  };

  const isLocked = (s: TillMachineState) => s.mode === "trusted" && s.session === null;

  function enqueueRequest(
    partial: Omit<InFlightRequest, "id" | "arrivedSignedIn" | "arrivedPins" | "arrivedRemoved" | "phase" | "deliveredCount" | "orphaned">,
  ): InFlightRequest {
    const req: InFlightRequest = {
      id: nextReqId++,
      arrivedSignedIn: server.pins && activeStaff(server, server.signedIn) ? server.signedIn : null,
      arrivedPins: server.pins,
      arrivedRemoved: server.removed,
      phase: "arrived",
      deliveredCount: 0,
      orphaned: false,
      ...partial,
    };
    requests.push(req);
    return req;
  }

  function dispatch(event: TillEvent, extra?: { pin?: string; oldPin?: string }): void {
    const prevLocked = isLocked(machine);
    const prevSession = machine.session;
    const prevLockWaiting = machine.lockWaiting;
    const res = step(machine, event);
    machine = res.state;

    const nowLocked = isLocked(machine);
    const nowSession = machine.session;

    if (!prevLocked && nowLocked && machine.mode === "trusted") {
      const staleRefundLock =
        (event.type === "refund_settled" || event.type === "refund_refused") &&
        prevLockWaiting &&
        authorizedLockForSessionEpoch !== sessionEpoch;
      const wasAuthorized =
        event.type === "lock" ||
        event.type === "quiet_time" ||
        event.type === "persisted_activity_loaded" ||
        event.type === "pending_lock_tick" ||
        event.type === "lock_context_changed" ||
        event.type === "sale_state_changed" ||
        event.type === "needs_reauth" ||
        event.type === "server_locked" ||
        forcedLockByServer ||
        (prevSession !== null && deactivatedOrChangedStaff.has(prevSession.staff.id)) ||
        ((event.type === "refund_settled" || event.type === "refund_refused") &&
          authorizedLockForSessionEpoch === sessionEpoch);

      if (prevSession !== null && staleRefundLock) {
        lastUnexpectedSignOut = {
          fault: "F1",
          reason: `old refund (${event.type}) locked out ${prevSession.staff.id} (session epoch ${sessionEpoch}); lockWaiting stayed true after forced lock and unlock (authorizedLockForSessionEpoch=${authorizedLockForSessionEpoch})`,
        };
      } else if (prevSession !== null && !wasAuthorized) {
        lastUnexpectedSignOut = {
          reason: `session ${prevSession.staff.id} (epoch ${sessionEpoch}) signed out by ${event.type}`,
        };
      }

      if (event.type !== "boot") {
        lockRequiresPin = true;
        validPinSubmittedForCurrentLock = false;
      }
      authorizedLockForSessionEpoch = null;
      forcedLockByServer = false;
    }

    if (prevSession === null && nowSession !== null) {
      sessionEpoch += 1;
      if (event.type === "unlock_answered" && event.ok) {
        validPinSubmittedForCurrentLock = true;
        lockRequiresPin = false;
        offlineSignedInSinceLastOnlineUnlock = false;
        activeRightPinUnlockPadId = null;
      } else if (event.type === "offline_pin_checked" && event.matched) {
        validPinSubmittedForCurrentLock = true;
        lockRequiresPin = false;
        offlineSignedInSinceLastOnlineUnlock = true;
        if (bootPending) offlineUnlockDuringBootState = true;
      }
    }

    // Detect right PIN unlock answered with 401 on a non-removed till and left silent (F3 / I5).
    if (
      event.type === "unlock_answered" &&
      event.status === 401 &&
      !server.removed &&
      activeRightPinUnlockPadId === event.padId &&
      machine.pad?.id === event.padId &&
      !machine.pad.busy &&
      machine.waitLeft === 0 &&
      machine.message === ""
    ) {
      rightPinUnlockSilent401 = true;
    }

    runEffects(res.effects, extra);
  }

  function runEffects(effects: TillEffect[], extra?: { pin?: string; oldPin?: string }): void {
    for (const effect of effects) {
      switch (effect.type) {
        case "persist_till_state":
          persisted.tillState = effect.state;
          break;
        case "persist_till_state_and_locked":
          persisted.tillState = effect.state;
          persisted.lockedHere = effect.locked;
          break;
        case "persist_locked_here":
          persisted.lockedHere = effect.locked;
          break;
        case "clear_till_state":
          persisted.tillState = undefined;
          persisted.lockedHere = false;
          persisted.offlineTries = undefined;
          persisted.lastActivityAt = undefined;
          break;
        case "persist_offline_tries":
          persisted.offlineTries = effect.tries;
          break;
        case "persist_last_activity":
          persisted.lastActivityAt = effect.atMs;
          break;
        case "persist_dismiss_notice":
          persisted.notices = persisted.notices.filter((n) => n.refund_id !== effect.refundId);
          dismissedRefundIds.add(effect.refundId);
          break;
        case "fetch_state":
          if (effect.purpose === "boot") bootPending = true;
          enqueueRequest({ kind: "state", purpose: effect.purpose, clientStaffHeader: null });
          break;
        case "post_lock":
          enqueueRequest({ kind: "lock", lockSeq: effect.seq, clientStaffHeader: null });
          break;
        case "post_unlock": {
          const pin = extra?.pin ?? "1111";
          enqueueRequest({ kind: "unlock", padId: effect.padId, pin, clientStaffHeader: null });
          break;
        }
        case "verify_offline_pin": {
          const pin = extra?.pin ?? "1111";
          const matched = matchSyntheticOfflinePin(pin, effect.tillState);
          dispatch({
            type: "offline_pin_checked",
            padId: effect.padId,
            matched,
            nowMs,
            fromOnlineFallback: effect.fromOnlineFallback,
          });
          break;
        }
        case "post_change_pin":
          enqueueRequest({
            kind: "pin",
            padId: effect.padId,
            oldPin: extra?.oldPin ?? "1111",
            pin: extra?.pin ?? "9999",
            clientStaffHeader: null,
          });
          break;
        default:
          break;
      }
    }
  }

  function deliverResponse(req: InFlightRequest): void {
    const resp = req.response!;
    req.deliveredCount += 1;
    if (req.orphaned) return;

    if (req.kind === "state") {
      if (req.purpose === "boot") bootPending = false;
      if (resp.status === 401) {
        dispatch({ type: "state_removed", purpose: req.purpose ?? "refresh" });
        return;
      }
      if (resp.ok && resp.parsed) {
        if (resp.parsed.signed_in === null) forcedLockByServer = true;
        dispatch({
          type: "state_answered",
          purpose: req.purpose ?? "refresh",
          parsed: resp.parsed,
          nowMs,
          persistedActivityAt: persisted.lastActivityAt,
        });
        return;
      }
      dispatch({ type: "state_failed", purpose: req.purpose ?? "refresh", nowMs });
      return;
    }

    if (req.kind === "unlock") {
      dispatch({
        type: "unlock_answered",
        padId: req.padId!,
        ok: resp.ok,
        status: resp.status,
        parsed: resp.parsed ?? null,
        err: resp.err ?? null,
        nowMs,
      });
      return;
    }

    if (req.kind === "lock") {
      if (resp.status === 401) dispatch({ type: "lock_unauthorized" });
      else if (resp.ok) dispatch({ type: "lock_answered", parsed: resp.parsed ?? null, nowMs });
      else dispatch({ type: "lock_failed" });
      return;
    }

    if (req.kind === "pin") {
      dispatch({
        type: "change_pin_answered",
        padId: req.padId!,
        ok: resp.ok,
        status: resp.status,
        err: resp.err ?? null,
        headers: resp.headers,
        nowMs,
      });
      return;
    }

    if (req.kind === "refund") {
      if (resp.headers.seq !== null) {
        if (machine.refreshingState && (machine.seenSeq === null || resp.headers.seq > machine.seenSeq)) {
          sawNewerHeaderDuringStateRead = true;
          newerHeaderSeqDuringStateRead = resp.headers.seq;
        }
        dispatch({ type: "headers_seen", headers: resp.headers });
      }
      if (resp.refundOutcome === "accepted" || resp.refundOutcome === "already_accepted") {
        const rec = resp.refund!;
        seenServerRefunds.add(rec.refundId);
        if (machine.lockWaiting || isLocked(machine) || machine.session?.staff.id !== req.refundBoundStaffId) {
          if (!persisted.shownRefundIds.has(rec.refundId) && !persisted.notices.some((n) => n.refund_id === rec.refundId)) {
            const notice: RefundNotice = {
              refund_id: rec.refundId,
              refund_number: rec.refundNumber,
              total_cents: 1000,
              how: "cash",
            };
            persisted.notices = [...persisted.notices, notice];
            dispatch({ type: "notice_recorded", notice });
          }
        } else {
          persisted.shownRefundIds.add(rec.refundId);
          persisted.notices = persisted.notices.filter((n) => n.refund_id !== rec.refundId);
        }
        dispatch({ type: "refund_settled", nowMs });
      } else if (resp.refundOutcome === "locked") {
        forcedLockByServer = true;
        dispatch({
          type: "server_locked",
          message: resp.err?.message ?? "Locked.",
          info: { headers: resp.headers, requestStaffId: req.clientStaffHeader },
          nowMs,
        });
        dispatch({ type: "refund_refused", nowMs });
      } else {
        dispatch({ type: "refund_refused", nowMs });
      }
      return;
    }

    if (req.kind === "headers_only") {
      if (machine.refreshingState && resp.headers.seq !== null && (machine.seenSeq === null || resp.headers.seq > machine.seenSeq)) {
        sawNewerHeaderDuringStateRead = true;
        newerHeaderSeqDuringStateRead = resp.headers.seq;
      }
      dispatch({ type: "headers_seen", headers: resp.headers });
    }
  }

  function checkAfterStep(): Failure | null {
    // I1: Once locked (including offline unlock during boot without locked_here -> reload), nobody is signed in until a right PIN after that lock.
    const f1 = check(
      "I1",
      !(lockRequiresPin && !validPinSubmittedForCurrentLock && machine.mode === "trusted" && machine.session !== null),
      `signed in as ${machine.session?.staff.id} without a right PIN after lock (offlineUnlockDuringBootState=${offlineUnlockDuringBootState}, lockedHere=${persisted.lockedHere})`,
      offlineUnlockDuringBootState && !persisted.lockedHere ? "F2" : undefined,
    );
    if (f1) return f1;

    // I2: Only a real lock, timeout, or server change signs anyone out.
    const f2 = check(
      "I2",
      lastUnexpectedSignOut === null,
      lastUnexpectedSignOut?.reason ?? "",
      lastUnexpectedSignOut?.fault,
    );
    if (f2) return f2;

    // I3: A sale and a refund are recorded under the person who made them.
    for (const [refundId, rec] of server.refunds) {
      const maker = refundMakers.get(refundId);
      const f3 = check(
        "I3",
        maker === undefined || maker === rec.staffId,
        `refund ${refundId} made by ${maker} but recorded under ${rec.staffId}`,
      );
      if (f3) return f3;
    }

    // I4: A refund is recorded at most once, and a recorded one is shown or noticed until dismissed.
    for (const refundId of seenServerRefunds) {
      const shown = persisted.shownRefundIds.has(refundId);
      const noticed =
        machine.notices.some((n) => n.refund_id === refundId) ||
        persisted.notices.some((n) => n.refund_id === refundId);
      const dismissed = dismissedRefundIds.has(refundId);
      const f4 = check(
        "I4",
        shown || noticed || dismissed,
        `recorded refund ${refundId} is neither shown, noticed, nor dismissed`,
      );
      if (f4) return f4;
    }

    // I5: The pad never stays busy or silent: a right PIN gets in or says why not.
    const f5a = check(
      "I5",
      !rightPinUnlockSilent401,
      "right PIN on unlock pad received 401 and left the pad silent with no message",
      "F3",
    );
    if (f5a) return f5a;

    if (machine.pad?.busy) {
      const hasLiveReq = requests.some(
        (r) => !r.orphaned && r.deliveredCount === 0 && r.padId === machine.pad!.id,
      );
      const f5b = check("I5", hasLiveReq, `pad ${machine.pad.id} is stuck busy with no live request`);
      if (f5b) return f5b;
    }

    // I6: A removed or deactivated person is out at the next answer, apart from a card/part-payment/refund step.
    const protectedStep =
      machine.lockContext.cardOpen ||
      machine.lockContext.hasPartPayment ||
      machine.lockContext.unfinishedRefundOnScreen;
    if (
      sawNewerHeaderDuringStateRead &&
      newerHeaderSeqDuringStateRead !== null &&
      !machine.refreshingState &&
      machine.unlockInFlight === 0 &&
      machine.online &&
      !protectedStep &&
      machine.mode === "trusted" &&
      machine.session !== null &&
      deactivatedOrChangedStaff.has(machine.session.staff.id) &&
      (machine.seenSeq === null || machine.seenSeq < newerHeaderSeqDuringStateRead)
    ) {
      return check(
        "I6",
        false,
        `deactivated/changed person ${machine.session.staff.id} stayed shown after newer header seq ${newerHeaderSeqDuringStateRead} was dropped during in-flight state read (seenSeq=${machine.seenSeq})`,
        "F5",
      );
    }

    return null;
  }

  // Initial boot (online with saved state showing Casey signed in).
  dispatch({
    type: "boot",
    saved: persisted.tillState,
    tries: persisted.offlineTries,
    activity: persisted.lastActivityAt,
    savedLockedHere: persisted.lockedHere,
    online: true,
    nowMs,
  });
  dispatch({ type: "notices_loaded", notices: persisted.notices });
  const initBoot = requests.find((r) => r.kind === "state" && r.purpose === "boot");
  if (initBoot) {
    initBoot.response = handleServerRequest(server, initBoot);
    initBoot.phase = "handled";
    deliverResponse(initBoot);
  }
  // Baseline starts cleanly signed in as s_1.
  lockRequiresPin = false;
  validPinSubmittedForCurrentLock = true;

  for (const action of actions) {
    nowMs += 1_000;

    switch (action.kind) {
      case "lock":
        // The Lock button is only shown while signed in on a trusted till.
        if (machine.mode !== "trusted" || machine.session === null) break;
        authorizedLockForSessionEpoch = sessionEpoch;
        dispatch({ type: "lock", nowMs });
        break;

      case "quiet_time":
        nowMs += server.lockMinutes * 60_000 + 1_000;
        if (machine.mode === "trusted" && machine.session !== null) {
          authorizedLockForSessionEpoch = sessionEpoch;
        }
        dispatch({ type: "quiet_time", nowMs, persistedActivityAt: persisted.lastActivityAt });
        break;

      case "pin_online": {
        const target = server.staff.get(action.staffId);
        if (!target || !machine.pad || machine.pad.mode.kind !== "unlock") break;
        const pin = action.wrong ? "0000" : target.pin;
        if (!action.wrong && target.active) activeRightPinUnlockPadId = machine.pad.id;
        dispatch({ type: "unlock_sent", nowMs }, { pin });
        break;
      }

      case "pin_offline": {
        const target = server.staff.get(action.staffId);
        if (!target || !machine.pad || machine.pad.mode.kind !== "unlock") break;
        const pin = action.wrong ? "0000" : target.pin;
        const wasOnline = machine.online;
        if (wasOnline) dispatch({ type: "offline" });
        dispatch({ type: "unlock_sent", nowMs }, { pin });
        if (wasOnline) dispatch({ type: "online" });
        break;
      }

      case "go_offline":
        dispatch({ type: "offline" });
        break;

      case "go_online":
        dispatch({ type: "online" });
        break;

      case "reload": {
        const wasOnline = machine.online;
        for (const r of requests) r.orphaned = true;
        requests = [];
        bootPending = false;
        sawNewerHeaderDuringStateRead = false;
        newerHeaderSeqDuringStateRead = null;
        activeRightPinUnlockPadId = null;
        rightPinUnlockSilent401 = false;
        lastUnexpectedSignOut = null;
        authorizedLockForSessionEpoch = null;
        forcedLockByServer = false;
        machine = initialTillMachineState();
        // After a reload, if this till was locked here OR an offline PIN unlocked it, a PIN must be typed again.
        lockRequiresPin = persisted.lockedHere || offlineSignedInSinceLastOnlineUnlock;
        validPinSubmittedForCurrentLock = !lockRequiresPin;
        dispatch({
          type: "boot",
          saved: persisted.tillState,
          tries: persisted.offlineTries,
          activity: persisted.lastActivityAt,
          savedLockedHere: persisted.lockedHere,
          online: wasOnline,
          nowMs,
        });
        dispatch({ type: "notices_loaded", notices: persisted.notices });
        break;
      }

      case "handle_next_request": {
        const unhandled = requests.filter((r) => r.phase === "arrived");
        if (unhandled.length === 0) break;
        const req = unhandled[action.reqIndex % unhandled.length]!;
        req.response = handleServerRequest(server, req);
        req.phase = "handled";
        break;
      }

      case "deliver_response": {
        const ready = requests.filter((r) => r.phase === "handled" && !r.orphaned);
        if (ready.length === 0) break;
        const req = ready[action.reqIndex % ready.length]!;
        deliverResponse(req);
        break;
      }

      case "drop_request": {
        const live = requests.filter((r) => !r.orphaned && r.deliveredCount === 0);
        if (live.length === 0) break;
        const req = live[action.reqIndex % live.length]!;
        req.orphaned = true;
        if (req.kind === "state") {
          if (req.purpose === "boot") bootPending = false;
          dispatch({ type: "state_failed", purpose: req.purpose ?? "refresh", nowMs });
        } else if (req.kind === "unlock") {
          dispatch({ type: "unlock_timed_out", padId: req.padId!, nowMs });
        } else if (req.kind === "lock") {
          dispatch({ type: "lock_failed" });
        } else if (req.kind === "refund") {
          dispatch({ type: "refund_refused", nowMs });
        }
        break;
      }

      case "timeout_unlock": {
        const liveUnlocks = requests.filter((r) => !r.orphaned && r.kind === "unlock" && r.deliveredCount === 0);
        if (liveUnlocks.length === 0) break;
        const req = liveUnlocks[action.reqIndex % liveUnlocks.length]!;
        req.orphaned = true;
        dispatch({ type: "unlock_timed_out", padId: req.padId!, nowMs }, { pin: req.pin ?? "1111" });
        break;
      }

      case "deactivate": {
        const target = server.staff.get(action.staffId);
        if (!target || !target.active) break;
        target.active = false;
        if (server.signedIn === target.id) server.signedIn = null;
        server.seq += 1;
        deactivatedOrChangedStaff.add(target.id);
        break;
      }

      case "change_pin": {
        const target = server.staff.get(action.staffId);
        if (!target || !target.active) break;
        target.pin = String(4000 + server.nextPinNum++);
        target.pinVersion += 1;
        if (server.signedIn === target.id) server.signedIn = null;
        server.seq += 1;
        deactivatedOrChangedStaff.add(target.id);
        break;
      }

      case "toggle_pins":
        if (server.pins === action.pins) break;
        server.pins = action.pins;
        server.signedIn = null;
        server.seq += 1;
        break;

      case "remove_till":
        if (server.removed) break;
        server.removed = true;
        server.signedIn = null;
        server.seq += 1;
        break;

      case "send_refund": {
        if (!machine.online || machine.mode !== "trusted" || !machine.session || machine.session.offline) break;
        if (machine.refundInFlight) break;
        const refundId = `ref-${nextRefundId++}`;
        const maker = machine.session.staff.id;
        refundMakers.set(refundId, maker);
        dispatch({ type: "refund_sent" });
        enqueueRequest({
          kind: "refund",
          refundId,
          refundBoundStaffId: maker,
          clientStaffHeader: maker,
        });
        break;
      }

      case "headers_seen": {
        if (!machine.online) break;
        enqueueRequest({ kind: "headers_only", clientStaffHeader: null });
        break;
      }

      case "refresh_state": {
        dispatch({ type: "refresh_state" });
        break;
      }

      case "make_sale": {
        if (isLocked(machine)) break;
        const maker = machine.mode === "trusted" ? (machine.session?.staff.id ?? null) : null;
        server.sales.push({ saleId: `sale-${nextSaleId++}`, staffId: maker });
        break;
      }

      case "toggle_lock_context":
        dispatch({
          type: "lock_context_changed",
          lockContext: { ...machine.lockContext, [action.field]: action.value },
          nowMs,
        });
        break;

      case "dismiss_notice": {
        const id = action.refundId ?? machine.notices[0]?.refund_id;
        if (!id) break;
        dispatch({ type: "notice_dismissed", refundId: id });
        break;
      }

      case "forced_lock_409": {
        if (machine.mode !== "trusted" || !machine.session) break;
        forcedLockByServer = true;
        dispatch({
          type: "server_locked",
          message: "Enter your PIN on the till first.",
          info: { headers: serverHeaders(server), requestStaffId: machine.session.staff.id },
          nowMs,
        });
        break;
      }

      case "wait_tick_all":
        while (machine.waitLeft > 0) dispatch({ type: "wait_tick" });
        break;

      case "pending_lock_tick":
        dispatch({ type: "pending_lock_tick", nowMs });
        break;

      case "load_activity_reply":
        if (machine.pendingAutoLockCheck) {
          dispatch({
            type: "persisted_activity_loaded",
            purpose: machine.pendingAutoLockCheck.kind,
            savedAt: persisted.lastActivityAt,
            nowMs,
          });
        }
        break;
    }

    const failure = checkAfterStep();
    if (failure) return failure;
  }

  return null;
}

function generateSequence(rng: () => number, length: number): SimAction[] {
  const staffIds = ["s_1", "s_2", "s_3"];
  const actions: SimAction[] = [];
  for (let i = 0; i < length; i += 1) {
    const r = rng();
    if (r < 0.08) actions.push({ kind: "lock" });
    else if (r < 0.11) actions.push({ kind: "quiet_time" });
    else if (r < 0.20) actions.push({ kind: "pin_online", staffId: pick(rng, staffIds), wrong: rng() < 0.1 });
    else if (r < 0.26) actions.push({ kind: "pin_offline", staffId: pick(rng, staffIds), wrong: rng() < 0.1 });
    else if (r < 0.29) actions.push({ kind: "go_offline" });
    else if (r < 0.32) actions.push({ kind: "go_online" });
    else if (r < 0.38) actions.push({ kind: "reload" });
    else if (r < 0.51) actions.push({ kind: "handle_next_request", reqIndex: Math.floor(rng() * 5) });
    else if (r < 0.65) actions.push({ kind: "deliver_response", reqIndex: Math.floor(rng() * 5) });
    else if (r < 0.68) actions.push({ kind: "drop_request", reqIndex: Math.floor(rng() * 5) });
    else if (r < 0.70) actions.push({ kind: "timeout_unlock", reqIndex: Math.floor(rng() * 5) });
    else if (r < 0.74) actions.push({ kind: "deactivate", staffId: pick(rng, staffIds) });
    else if (r < 0.77) actions.push({ kind: "change_pin", staffId: pick(rng, staffIds) });
    else if (r < 0.79) actions.push({ kind: "toggle_pins", pins: rng() < 0.5 });
    else if (r < 0.80) actions.push({ kind: "remove_till" });
    else if (r < 0.87) actions.push({ kind: "send_refund" });
    else if (r < 0.91) actions.push({ kind: "headers_seen" });
    else if (r < 0.945) actions.push({ kind: "refresh_state" });
    else if (r < 0.96) actions.push({ kind: "forced_lock_409" });
    else if (r < 0.975) actions.push({ kind: "make_sale" });
    else if (r < 0.985) actions.push({ kind: "dismiss_notice" });
    else actions.push({ kind: "toggle_lock_context", field: pick(rng, ["cardOpen", "hasPartPayment", "unfinishedRefundOnScreen"]), value: rng() < 0.5 });
  }
  return actions;
}

function shrink(actions: readonly SimAction[], target: Failure, options: RunOptions): SimAction[] {
  let current = [...actions];
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = current.length - 1; i >= 0; i -= 1) {
      const candidate = [...current.slice(0, i), ...current.slice(i + 1)];
      const res = runSequence(candidate, options);
      if (res && res.invariant === target.invariant && (!target.fault || res.fault === target.fault)) {
        current = candidate;
        changed = true;
        break;
      }
    }
  }
  return current;
}

describe("till-machine random-order invariants", () => {
  it("holds all 6 invariants across random event orderings", () => {
    const seed = Number(process.env.TILL_RANDOM_SEED ?? "1337");
    const runs = Number(process.env.TILL_RANDOM_RUNS ?? "5000");
    const checkOnly = process.env.TILL_INVARIANT as RunOptions["checkOnly"];
    const targetFault = process.env.TILL_FAULT as RunOptions["targetFault"];
    const rng = mulberry32(seed);
    const options: RunOptions = {
      ...(checkOnly ? { checkOnly } : {}),
      ...(targetFault ? { targetFault } : {}),
    };

    for (let run = 0; run < runs; run += 1) {
      const len = 10 + Math.floor(rng() * 45);
      const actions = generateSequence(rng, len);
      const failure = runSequence(actions, options);
      if (failure) {
        const minimal = shrink(actions, failure, options);
        const msg = [
          `Seed: ${seed} (run ${run})`,
          `Invariant: ${failure.invariant}${failure.fault ? ` (${failure.fault})` : ""}`,
          `Reason: ${failure.reason}`,
          `Failing event list (${actions.length}):`,
          JSON.stringify(actions, null, 2),
          `Shortest failing event list (${minimal.length}):`,
          JSON.stringify(minimal, null, 2),
        ].join("\n");
        expect.fail(msg);
      }
    }
  });
});
