/** Trusted-till PIN screen: unlock, change my PIN, and approver PIN on one shared number pad. */
import {
  canAutoLock,
  createPinKeyBuffer,
  digitKey,
  EMPTY_OFFLINE_TRIES,
  isAutoLockDue,
  matchOfflinePin,
  nextOfflineTries,
  OFFLINE_APPROVAL_MESSAGE,
  OFFLINE_CHANGE_PIN_MESSAGE,
  parseTillError,
  parseTillState,
  remainingWaitSeconds,
  SALE_OPEN_PIN_MESSAGE,
  sameHex,
  waitMessage,
  type OfflinePinTries,
  type PinSession,
  type TillApiError,
  type TillMode,
  type TurnMark,
} from "../pin-pad.ts";
import type { PosStore } from "../store.ts";
import type { TillState } from "../till-state.ts";
import { byId, h } from "./dom.ts";

export interface ApprovalSubmitResult {
  ok: boolean;
  pinError?: TillApiError;
  /** True when the dialog should close (e.g. refund completed, locked, or offline). */
  close?: boolean;
}

export type TillBroadcast =
  | { type: "till_lock" }
  | { type: "till_sign_in"; staff_id: string };

export interface PinScreenOptions {
  store: PosStore;
  hasOpenSale: () => boolean;
  hasOpenRefund: () => boolean;
  canLockNow: () => { cardOpen: boolean; hasPartPayment: boolean; unfinishedRefundOnScreen: boolean };
  announce: (message: string) => void;
  alertUser: (message: string) => void;
  /** Called whenever mode or signed-in person changes so the main app can update status/focus. */
  onChange: () => void;
  /** Called when `/api/till/state` answers 401 or 403 `not_a_till` and saved state/hashes were removed. */
  onTillRemoved: () => void;
  /** Returns focus to the appropriate control when the pad closes. */
  onClosePad: () => void;
  /** Tells other tabs when this tab locks or signs someone in. */
  onBroadcast?: (message: TillBroadcast) => void;
}

type PadMode =
  | { kind: "unlock" }
  | { kind: "change"; step: "old" | "new" | "confirm" }
  | { kind: "approve"; submit: (pin: string) => Promise<ApprovalSubmitResult> };

const ACTIVITY_PERSIST_MS = 5_000;
const PENDING_LOCK_MS = 1_000;
const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "clear", "0", "back"] as const;

export function createPinScreen(options: PinScreenOptions) {
  const { store, announce, alertUser } = options;

  let mode: TillMode = "legacy";
  let tillState: TillState | null = null;
  let session: PinSession | null = null;
  let pad: PadMode | null = null;
  let busy = false;
  let busyText = "";
  let message = "";
  let isError = false;
  let waitLeft = 0;
  let waitTimer: unknown;
  let pendingOldPin: string | null = null;
  let pendingNewPin: string | null = null;
  let offlineHash: string | null = null;
  let offlineTries: OfflinePinTries = EMPTY_OFFLINE_TRIES;
  let lastActivityAt: number | undefined;
  let lastSavedActivityAt = 0;
  let confirmingAuth: Promise<void> | null = null;
  let refreshingState: Promise<void> | null = null;
  let unlockInFlight = 0;
  let localEpoch = 0;
  let approvalResolve: ((ok: boolean) => void) | null = null;
  let pendingLock = false;
  let pendingLockTimer: unknown;

  interface InternalMark extends TurnMark {
    isLocalCurrent(): boolean;
    status(): Promise<{ current: boolean; lockUnsent: boolean; lockUnsentAtStart: boolean; epoch: number }>;
    /** Advances this mark only for a counter bump this operation itself performed. */
    advance(nextEpoch: number): void;
  }

  /**
   * One rule for late answers: take a mark when a request starts and only let its answer
   * change who is signed in or what is on the pad while the counter is still the same.
   * Combines a synchronous in-tab counter with the shared IndexedDB `lock_epoch`.
   */
  function markTurn(): InternalMark {
    let expectedLocal = localEpoch;
    let initial: { epoch: number; lockUnsent: boolean } | null = null;
    // Kick off the IndexedDB read synchronously so it queues ahead of any later write on `meta`.
    const startReady = store.loadLockStatus().catch(() => null);

    const status = async (): Promise<{ current: boolean; lockUnsent: boolean; lockUnsentAtStart: boolean; epoch: number }> => {
      const base = initial ?? (await startReady);
      if (!base) {
        return { current: false, lockUnsent: false, lockUnsentAtStart: false, epoch: -1 };
      }
      initial = base;
      if (expectedLocal !== localEpoch) {
        return { current: false, lockUnsent: false, lockUnsentAtStart: base.lockUnsent, epoch: base.epoch };
      }
      const lock = await store.loadLockStatus().catch(() => null);
      if (!lock || expectedLocal !== localEpoch || lock.epoch !== base.epoch) {
        return { current: false, lockUnsent: false, lockUnsentAtStart: base.lockUnsent, epoch: base.epoch };
      }
      return {
        current: true,
        lockUnsent: lock.lockUnsent,
        lockUnsentAtStart: base.lockUnsent,
        epoch: lock.epoch,
      };
    };

    return {
      isLocalCurrent: () => expectedLocal === localEpoch,
      status,
      isCurrent: () => status().then((s) => s.current),
      advance(nextEpoch: number) {
        localEpoch += 1;
        expectedLocal = localEpoch;
        initial = { epoch: nextEpoch, lockUnsent: initial?.lockUnsent ?? false };
      },
    };
  }

  function settingsDiffer(prev: TillState | undefined, next: TillState): boolean {
    if (!prev) return true;
    return (
      prev.pins !== next.pins ||
      prev.pin_length !== next.pin_length ||
      prev.lock_minutes !== next.lock_minutes
    );
  }

  const pinScreen = () => byId("pin-screen");
  const appRoot = () => byId("app");
  const staffInfo = () => byId("staff-info");
  const staffName = () => byId("staff-name");
  const changePinButton = () => byId("change-pin-button");
  const lockButton = () => byId("lock-button");

  let headingEl: HTMLElement | null = null;
  let noteEl: HTMLElement | null = null;
  let dotsEl: HTMLElement | null = null;
  let dotCountEl: HTMLElement | null = null;
  let statusEl: HTMLElement | null = null;
  let errorEl: HTMLElement | null = null;
  let waitEl: HTMLElement | null = null;
  let cancelBtn: HTMLButtonElement | null = null;
  let keyButtons: HTMLButtonElement[] = [];

  const buffer = createPinKeyBuffer({
    onDigits: (digits) => renderDots(digits.length),
    onSubmit: (pin) => void handlePinSubmit(pin),
    onBarcodeBlocked: () => {
      setMessage("That looked like a barcode. Type your PIN on the pad.", true);
      announce("Barcode ignored. Type your PIN on the pad.");
    },
  });

  function clearPendingLock(): void {
    pendingLock = false;
    if (pendingLockTimer !== undefined) {
      clearInterval(pendingLockTimer as ReturnType<typeof setInterval>);
      pendingLockTimer = undefined;
    }
  }

  function tryPendingLock(): void {
    if (!pendingLock) return;
    if (mode !== "trusted" || !session?.offline) {
      clearPendingLock();
      return;
    }
    if (!canAutoLock(options.canLockNow())) return;
    clearPendingLock();
    lockInternal({ notifyServer: true, broadcast: true });
  }

  function startPendingLock(): void {
    pendingLock = true;
    if (pendingLockTimer !== undefined) return;
    pendingLockTimer = setInterval(tryPendingLock, PENDING_LOCK_MS);
  }

  function clearWaitTimer(): void {
    if (waitTimer !== undefined) {
      clearInterval(waitTimer as ReturnType<typeof setInterval>);
      waitTimer = undefined;
    }
  }

  function startWait(seconds: number): void {
    clearWaitTimer();
    waitLeft = Math.max(1, Math.ceil(seconds));
    renderPadState();
    announce(waitMessage(waitLeft));
    waitTimer = setInterval(() => {
      waitLeft -= 1;
      if (waitLeft <= 0) {
        waitLeft = 0;
        clearWaitTimer();
        message = "";
        isError = false;
        announce("You can try your PIN again.");
      }
      renderPadState();
    }, 1000);
  }

  function setMessage(text: string, error: boolean): void {
    message = text;
    isError = error;
    if (errorEl) {
      const next = error ? text : "";
      if (next !== "" && errorEl.textContent === next) {
        errorEl.textContent = "";
        void errorEl.offsetHeight;
      }
      errorEl.textContent = next;
    }
    if (statusEl) {
      statusEl.textContent = busy ? busyText : !error ? text : "";
    }
  }

  function renderDots(count: number): void {
    const length = tillState?.pin_length ?? 6;
    if (dotsEl) {
      dotsEl.replaceChildren(
        ...Array.from({ length }, (_, i) =>
          h("span", { className: i < count ? "pin-dot filled" : "pin-dot", aria: { hidden: "true" } }),
        ),
      );
    }
    if (dotCountEl) {
      dotCountEl.textContent = count === 0 ? `Enter ${length} digits` : `${count} of ${length} digits entered`;
    }
  }

  function renderTopBar(): void {
    const show = mode === "trusted" && session !== null;
    staffInfo().hidden = !show;
    lockButton().hidden = !show;
    changePinButton().hidden = !show;
    if (show) {
      staffName().textContent = session!.offline ? `${session!.staff.name} (offline)` : session!.staff.name;
    } else {
      staffName().textContent = "";
    }
  }

  function padHeadingAndNote(): { heading: string; note: string } {
    if (!pad) return { heading: "", note: "" };
    if (pad.kind === "approve") {
      return { heading: "Approver PIN", note: "Ask someone who may approve to enter their PIN." };
    }
    if (pad.kind === "change") {
      const note =
        pad.step === "old"
          ? "Enter your current PIN."
          : pad.step === "new"
            ? "Enter your new PIN."
            : "Enter your new PIN again.";
      return { heading: "Change PIN", note };
    }
    const notes: string[] = [];
    if (options.hasOpenSale()) notes.push(SALE_OPEN_PIN_MESSAGE);
    if (options.hasOpenRefund()) notes.push("A refund is kept. The next PIN carries it on.");
    if (!navigator.onLine) notes.push("Offline. Your PIN opens this till for sales only.");
    return {
      heading: "Enter your PIN",
      note: notes.join(" "),
    };
  }

  function renderPadState(): void {
    const screen = pinScreen();
    if (!pad) {
      screen.hidden = true;
      appRoot().hidden = false;
      return;
    }
    appRoot().hidden = true;
    screen.hidden = false;
    screen.setAttribute("aria-busy", busy ? "true" : "false");
    const { heading, note } = padHeadingAndNote();
    if (headingEl) headingEl.textContent = heading;
    if (noteEl) {
      noteEl.textContent = note;
      noteEl.hidden = note === "";
    }
    if (waitEl) {
      waitEl.textContent = waitLeft > 0 ? waitMessage(waitLeft) : "";
      waitEl.hidden = waitLeft <= 0;
    }
    if (errorEl) errorEl.textContent = isError ? message : "";
    if (statusEl) statusEl.textContent = busy ? busyText : !isError ? message : "";
    if (cancelBtn) {
      cancelBtn.hidden = pad.kind === "unlock";
      cancelBtn.disabled = busy;
    }
    const disabled = busy || waitLeft > 0;
    for (const btn of keyButtons) btn.disabled = disabled;
    renderDots(buffer.value.length);
  }

  function buildPadDom(): void {
    const screen = pinScreen();
    headingEl = h("h2", { id: "pin-heading", tabIndex: -1 });
    noteEl = h("p", { id: "pin-note", className: "pin-note" });
    dotsEl = h("div", { className: "pin-dots" });
    dotCountEl = h("p", { id: "pin-dot-count", className: "sr-only", aria: { live: "polite", atomic: "true" } });
    statusEl = h("p", { id: "pin-status", className: "pin-status", role: "status" });
    errorEl = h("p", { id: "pin-error", className: "pin-error", role: "alert" });
    waitEl = h("p", { id: "pin-wait", className: "pin-wait" });
    keyButtons = KEYS.map((key) => {
      if (key === "clear") {
        return h("button", {
          type: "button",
          className: "pin-key pin-key-action",
          onclick: () => {
            if (busy || waitLeft > 0) return;
            recordActivity();
            buffer.reset();
            setMessage("", false);
          },
        }, "Clear");
      }
      if (key === "back") {
        return h("button", {
          type: "button",
          className: "pin-key pin-key-action",
          aria: { label: "Backspace" },
          onclick: () => {
            if (busy || waitLeft > 0) return;
            recordActivity();
            buffer.backspace();
          },
        }, "Back");
      }
      return h("button", {
        type: "button",
        className: "pin-key",
        onclick: () => {
          if (busy || waitLeft > 0) return;
          recordActivity();
          if (isError) setMessage("", false);
          buffer.tapDigit(key);
        },
      }, key);
    });
    cancelBtn = h("button", {
      type: "button",
      className: "pin-cancel",
      onclick: () => closeSubPad(false),
    }, "Cancel");

    const card = h(
      "div",
      { className: "pin-card" },
      headingEl,
      noteEl,
      dotsEl,
      dotCountEl,
      errorEl,
      waitEl,
      statusEl,
      h("div", { className: "pin-grid" }, ...keyButtons),
      h("div", { className: "pin-footer" }, cancelBtn),
    );
    screen.replaceChildren(card);
  }

  function openPad(next: PadMode): void {
    if (!headingEl) buildPadDom();
    pad = next;
    busy = false;
    busyText = "";
    pendingOldPin = null;
    pendingNewPin = null;
    message = "";
    isError = false;
    buffer.reset(tillState?.pin_length ?? 6);
    const activeWait = remainingWaitSeconds(offlineTries, Date.now());
    if (activeWait > 0 && next.kind === "unlock" && !navigator.onLine) {
      startWait(activeWait);
    } else {
      clearWaitTimer();
      waitLeft = 0;
    }
    renderPadState();
    renderTopBar();
    headingEl?.focus();
  }

  function closeSubPad(ok: boolean, expectedPad?: PadMode): void {
    // A late change-PIN or approval answer must never close or replace the lock pad or someone else's pad.
    if (expectedPad && pad !== expectedPad) return;
    if (!pad || pad.kind === "unlock") return;
    if (mode === "trusted" && session === null) return;
    const resolve = approvalResolve;
    approvalResolve = null;
    pendingOldPin = null;
    pendingNewPin = null;
    buffer.reset(tillState?.pin_length ?? 6);
    busy = false;
    busyText = "";
    message = "";
    isError = false;
    pad = null;
    clearWaitTimer();
    waitLeft = 0;
    renderPadState();
    renderTopBar();
    options.onClosePad();
    resolve?.(ok);
  }

  function recordActivity(immediate = false): void {
    if (mode !== "trusted" || session === null) return;
    const nowMs = Date.now();
    lastActivityAt = nowMs;
    if (immediate || nowMs - lastSavedActivityAt >= ACTIVITY_PERSIST_MS) {
      lastSavedActivityAt = nowMs;
      void store.saveLastActivity(nowMs).catch(() => {});
    }
  }

  function setTillState(next: TillState): void {
    const prevLength = buffer.length;
    tillState = next;
    if (next.pin_length !== prevLength) {
      buffer.reset(next.pin_length);
      if (pad?.kind === "change") {
        pendingOldPin = null;
        pendingNewPin = null;
        pad = { kind: "change", step: "old" };
      }
      if (pad) renderPadState();
    }
  }

  async function isStillAutoLockDue(lockMinutes: number): Promise<boolean> {
    if (!isAutoLockDue(lastActivityAt, lockMinutes, Date.now())) return false;
    const savedAt = await store.loadLastActivity().catch(() => undefined);
    if (savedAt !== undefined && (lastActivityAt === undefined || savedAt > lastActivityAt)) {
      lastActivityAt = savedAt;
    }
    return isAutoLockDue(lastActivityAt, lockMinutes, Date.now());
  }

  async function applyTillState(
    next: TillState,
    isOnlineFetch: boolean,
    onlineContext?: { mark: InternalMark; epoch: number; lockUnsent: boolean },
  ): Promise<boolean> {
    if (isOnlineFetch && onlineContext) {
      const { mark, epoch, lockUnsent } = onlineContext;
      if (!mark.isLocalCurrent()) return false;
      const prevStaffId = mode === "trusted" && session ? session.staff.id : null;
      const willKeepOffline =
        next.pins &&
        session?.offline === true &&
        offlineHash !== null &&
        next.offline.some(
          (row) => row.staff_id === session!.staff.id && sameHex(row.hash.toLowerCase(), offlineHash!.toLowerCase()),
        );
      const nextStaffId = !next.pins
        ? null
        : willKeepOffline
          ? prevStaffId
          : lockUnsent
            ? null
            : (next.signed_in?.id ?? null);
      const shouldBump = (prev: TillState | undefined): boolean => {
        if (settingsDiffer(prev, next)) return true;
        if (willKeepOffline) return false;
        if (lockUnsent && next.pins && next.signed_in !== null) return prevStaffId !== null;
        if (prevStaffId !== nextStaffId) return true;
        return (prev?.signed_in?.id ?? null) !== nextStaffId;
      };
      const saved = await store.saveTillStateIfEpoch(next, epoch, shouldBump).catch(() => null);
      if (!saved || !saved.applied || !mark.isLocalCurrent()) return false;
      if (saved.bumped) mark.advance(epoch + 1);
    }
    setTillState(next);
    if (!next.pins) {
      clearPendingLock();
      mode = "pins_off";
      session = null;
      offlineHash = null;
      pad = null;
      pendingOldPin = null;
      pendingNewPin = null;
      clearWaitTimer();
      waitLeft = 0;
      renderPadState();
      renderTopBar();
      options.onChange();
      return true;
    }
    mode = "trusted";
    if (!isOnlineFetch) {
      // Reloading offline always requires entering the PIN again.
      clearPendingLock();
      session = null;
      offlineHash = null;
      openPad({ kind: "unlock" });
      options.onChange();
      return true;
    }
    if (session?.offline) {
      const stillValidOffline =
        offlineHash !== null &&
        next.offline.some(
          (row) => row.staff_id === session!.staff.id && sameHex(row.hash.toLowerCase(), offlineHash!.toLowerCase()),
        );
      if (stillValidOffline) {
        clearPendingLock();
        renderTopBar();
        options.onChange();
        return true;
      }
      if (!canAutoLock(options.canLockNow())) {
        startPendingLock();
        renderTopBar();
        options.onChange();
        return true;
      }
      clearPendingLock();
      lockInternal({ notifyServer: true, broadcast: true });
      return true;
    }
    if (next.signed_in === null) {
      clearPendingLock();
      session = null;
      offlineHash = null;
      if (pad?.kind !== "unlock") openPad({ kind: "unlock" });
      else renderPadState();
      renderTopBar();
      options.onChange();
      return true;
    }
    const unsent = onlineContext?.lockUnsent ?? (await store.loadLockUnsent().catch(() => false));
    if (onlineContext && !onlineContext.mark.isLocalCurrent()) return false;
    if (unsent) {
      clearPendingLock();
      session = null;
      offlineHash = null;
      if (pad?.kind !== "unlock") openPad({ kind: "unlock" });
      else renderPadState();
      renderTopBar();
      options.onChange();
      void postLock();
      return true;
    }
    if (canAutoLock(options.canLockNow()) && (await isStillAutoLockDue(next.lock_minutes)) && canAutoLock(options.canLockNow())) {
      if (onlineContext && !(await onlineContext.mark.isCurrent())) return false;
      lockInternal({ notifyServer: true, broadcast: true });
      return true;
    }
    if (onlineContext && !(await onlineContext.mark.isCurrent())) return false;
    clearPendingLock();
    offlineHash = null;
    session = { staff: next.signed_in, offline: false };
    if (lastActivityAt === undefined) recordActivity(true);
    if (pad?.kind === "unlock") {
      pad = null;
      renderPadState();
    }
    renderTopBar();
    options.onChange();
    return true;
  }

  async function removeTillLocally(): Promise<void> {
    clearPendingLock();
    localEpoch += 1;
    await store.clearTillState().catch(() => {});
    mode = "legacy";
    tillState = null;
    session = null;
    offlineHash = null;
    pad = null;
    pendingOldPin = null;
    pendingNewPin = null;
    lastActivityAt = undefined;
    offlineTries = EMPTY_OFFLINE_TRIES;
    clearWaitTimer();
    waitLeft = 0;
    renderPadState();
    renderTopBar();
    options.onTillRemoved();
    options.onChange();
  }

  async function fetchState(): Promise<"ok" | "not_a_till" | "removed" | "offline" | "dropped"> {
    const mark = markTurn();
    try {
      const response = await fetch("/api/till/state", {
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 401) {
        await removeTillLocally();
        return "removed";
      }
      if (response.status === 403) {
        const err = parseTillError(response.status, await response.json().catch(() => null));
        if (err.code === "not_a_till") {
          if (tillState !== null || (await store.loadTillState().catch(() => undefined))) {
            await removeTillLocally();
            return "removed";
          }
          if (!(await mark.isCurrent())) return "dropped";
          mode = "legacy";
          session = null;
          offlineHash = null;
          pad = null;
          renderPadState();
          renderTopBar();
          options.onChange();
          return "not_a_till";
        }
        return "offline";
      }
      if (!response.ok) return "offline";
      const parsed = parseTillState(await response.json().catch(() => null));
      if (!parsed) return "offline";
      if (unlockInFlight > 0) return "dropped";
      const status = await mark.status();
      if (!status.current || unlockInFlight > 0) return "dropped";
      // A lock post started while lock_unsent was true may have just cleared it; drop any pre-lock signed-in reply.
      if (status.lockUnsentAtStart && !status.lockUnsent && parsed.signed_in !== null) return "dropped";
      const applied = await applyTillState(parsed, true, { mark, epoch: status.epoch, lockUnsent: status.lockUnsent });
      return applied ? "ok" : "dropped";
    } catch {
      return "offline";
    }
  }

  function refreshState(): Promise<void> {
    if (!navigator.onLine) return Promise.resolve();
    refreshingState ??= fetchState().then(() => {}).finally(() => { refreshingState = null; });
    return refreshingState;
  }

  /** Confirms any 401 from another request with `/api/till/state` before deleting saved state. */
  function confirmUnauthorized(): Promise<void> {
    if (mode !== "trusted" && mode !== "pins_off") return Promise.resolve();
    confirmingAuth ??= fetchState().then(() => {}).finally(() => { confirmingAuth = null; });
    return confirmingAuth;
  }

  async function postLock(): Promise<void> {
    const mark = markTurn();
    try {
      const response = await fetch("/api/till/lock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 401) {
        await confirmUnauthorized();
        return;
      }
      if (response.status === 403) {
        const body: unknown = await response.json().catch(() => null);
        if (parseTillError(response.status, body).code === "not_a_till") await confirmUnauthorized();
        return;
      }
      if (response.ok) {
        const parsed = parseTillState(await response.json().catch(() => null));
        const status = await mark.status();
        if (!status.current) return;
        const result = await store
          .clearLockUnsentIfEpoch(status.epoch, parsed ?? undefined, (prev) => (parsed ? settingsDiffer(prev, parsed) : false))
          .catch(() => null);
        if (!result || !result.applied || !mark.isLocalCurrent()) return;
        if (result.bumped) mark.advance(status.epoch + 1);
        if (parsed) setTillState(parsed);
      }
    } catch {
      // Already locked locally; online check will sync later.
    }
  }

  async function unlockOffline(pin: string, passedMark?: InternalMark): Promise<void> {
    const mark = passedMark ?? markTurn();
    if (!tillState) {
      if (await mark.isCurrent()) {
        setMessage("Cannot check PIN offline on this device.", true);
        buffer.reset();
      }
      return;
    }
    const nowMs = Date.now();
    const activeWait = remainingWaitSeconds(offlineTries, nowMs);
    if (activeWait > 0) {
      if (await mark.isCurrent()) {
        buffer.reset();
        startWait(activeWait);
      }
      return;
    }
    busy = true;
    busyText = "Checking PIN offline…";
    renderPadState();
    const matched = await matchOfflinePin(pin, tillState).catch(() => null);
    const status = await mark.status();
    if (!status.current) {
      if (mark.isLocalCurrent() && pad?.kind === "unlock" && busy) {
        busy = false;
        busyText = "";
        renderPadState();
      }
      return;
    }
    busy = false;
    busyText = "";
    const step = nextOfflineTries(offlineTries, Date.now(), matched !== null);
    offlineTries = step.tries;
    await store.saveOfflinePinTries(offlineTries).catch(() => {});
    if (!(await mark.isCurrent())) return;
    if (step.blocked) {
      buffer.reset();
      startWait(step.waitSeconds);
      return;
    }
    if (matched) {
      const bumped = await store.bumpLockEpochIfEpoch(status.epoch).catch(() => false);
      if (!bumped || !mark.isLocalCurrent()) return;
      mark.advance(status.epoch + 1);
      clearPendingLock();
      offlineHash = matched.hash;
      session = { staff: matched.person, offline: true };
      pad = null;
      message = "";
      isError = false;
      clearWaitTimer();
      waitLeft = 0;
      buffer.reset();
      recordActivity(true);
      renderPadState();
      renderTopBar();
      announce(`Signed in offline as ${matched.person.name}. Sales only.`);
      options.onChange();
      options.onBroadcast?.({ type: "till_sign_in", staff_id: matched.person.id });
      options.onClosePad();
      return;
    }
    buffer.reset();
    const waitAfter = remainingWaitSeconds(offlineTries, Date.now());
    if (waitAfter > 0) {
      startWait(waitAfter);
      return;
    }
    setMessage("That PIN is not right.", true);
    renderPadState();
  }

  async function submitUnlock(pin: string): Promise<void> {
    if (!navigator.onLine) {
      await unlockOffline(pin);
      return;
    }
    const mark = markTurn();
    busy = true;
    busyText = "Checking PIN…";
    setMessage("", false);
    renderPadState();
    unlockInFlight += 1;
    let decremented = false;
    const endUnlock = () => {
      if (!decremented) {
        decremented = true;
        unlockInFlight -= 1;
      }
    };
    let response: Response;
    try {
      response = await fetch("/api/till/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pin }),
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      try {
        if (!(await mark.isCurrent())) {
          if (mark.isLocalCurrent() && pad?.kind === "unlock" && busy) {
            busy = false;
            busyText = "";
            renderPadState();
          }
          return;
        }
        busy = false;
        busyText = "";
        await unlockOffline(pin, mark);
      } finally {
        endUnlock();
      }
      return;
    }
    try {
      const body: unknown = await response.json().catch(() => null);
      const err = parseTillError(response.status, body, response.headers.get("Retry-After"));
      if (response.status === 401 || (response.status === 403 && err.code === "not_a_till")) {
        endUnlock();
        if (mark.isLocalCurrent()) {
          busy = false;
          busyText = "";
          buffer.reset();
        }
        await confirmUnauthorized();
        if (await mark.isCurrent()) renderPadState();
        return;
      }
      const status = await mark.status();
      if (!status.current) {
        endUnlock();
        if (response.ok) {
          const parsed = parseTillState(body);
          // The server may now think someone is signed in; keep the till locked and lock the server too.
          if (!(parsed && !parsed.pins)) {
            lockInternal({ notifyServer: true, broadcast: true });
            return;
          }
        }
        if (mark.isLocalCurrent() && pad?.kind === "unlock" && busy) {
          busy = false;
          busyText = "";
          renderPadState();
        }
        return;
      }
      busy = false;
      busyText = "";
      if (response.ok) {
        const parsed = parseTillState(body);
        if (!parsed || (!parsed.signed_in && parsed.pins)) {
          buffer.reset();
          setMessage("Could not read the till reply. Try again.", true);
          renderPadState();
          return;
        }
        if (!parsed.pins) {
          const result = await store.clearLockUnsentIfEpoch(status.epoch, parsed, () => true).catch(() => null);
          if (!result || !result.applied || !mark.isLocalCurrent()) return;
          mark.advance(status.epoch + 1);
          clearPendingLock();
          setTillState(parsed);
          mode = "pins_off";
          session = null;
          offlineHash = null;
          pad = null;
          renderPadState();
          renderTopBar();
          options.onChange();
          options.onClosePad();
          return;
        }
        const result = await store.clearLockUnsentIfEpoch(status.epoch, parsed, () => true).catch(() => null);
        if (!result || !result.applied || !mark.isLocalCurrent()) {
          endUnlock();
          lockInternal({ notifyServer: true, broadcast: true });
          return;
        }
        mark.advance(status.epoch + 1);
        clearPendingLock();
        setTillState(parsed);
        offlineHash = null;
        session = { staff: parsed.signed_in!, offline: false };
        pad = null;
        message = "";
        isError = false;
        clearWaitTimer();
        waitLeft = 0;
        buffer.reset();
        recordActivity(true);
        renderPadState();
        renderTopBar();
        announce(`Signed in as ${parsed.signed_in!.name}.`);
        options.onChange();
        options.onBroadcast?.({ type: "till_sign_in", staff_id: parsed.signed_in!.id });
        options.onClosePad();
        return;
      }
      buffer.reset();
      if (err.code === "pins_off") {
        endUnlock();
        await refreshState();
        return;
      }
      // The answer that starts a wait says so, so the countdown shows at once.
      if (err.code === "pin_wait" || err.waitSeconds !== undefined) {
        startWait(err.waitSeconds ?? 30);
        return;
      }
      setMessage(err.message, true);
      renderPadState();
    } catch {
      if (!(await mark.isCurrent())) {
        if (mark.isLocalCurrent() && pad?.kind === "unlock" && busy) {
          busy = false;
          busyText = "";
          renderPadState();
        }
        return;
      }
      busy = false;
      busyText = "";
      await unlockOffline(pin, mark);
    } finally {
      endUnlock();
    }
  }

  async function submitChangePin(pin: string): Promise<void> {
    if (!pad || pad.kind !== "change") return;
    if (!navigator.onLine) {
      pendingOldPin = null;
      pendingNewPin = null;
      pad = { kind: "change", step: "old" };
      buffer.reset();
      setMessage(OFFLINE_CHANGE_PIN_MESSAGE, true);
      renderPadState();
      return;
    }
    if (pad.step === "old") {
      pendingOldPin = pin;
      pendingNewPin = null;
      pad = { kind: "change", step: "new" };
      setMessage("", false);
      buffer.reset();
      renderPadState();
      announce("Enter your new PIN.");
      return;
    }
    if (pad.step === "new") {
      pendingNewPin = pin;
      pad = { kind: "change", step: "confirm" };
      setMessage("", false);
      buffer.reset();
      renderPadState();
      announce("Enter your new PIN again.");
      return;
    }
    if (pin !== pendingNewPin) {
      pendingNewPin = null;
      pad = { kind: "change", step: "new" };
      buffer.reset();
      setMessage("Those were different. Choose your new PIN again.", true);
      renderPadState();
      return;
    }
    const old_pin = pendingOldPin ?? "";
    const thisPad = pad;
    const mark = markTurn();
    busy = true;
    busyText = "Saving new PIN…";
    setMessage("", false);
    renderPadState();
    try {
      const response = await fetch("/api/till/pin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ old_pin, pin }),
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      const body: unknown = await response.json().catch(() => null);
      const err = parseTillError(response.status, body, response.headers.get("Retry-After"));
      if (response.status === 401 || (response.status === 403 && err.code === "not_a_till")) {
        if (mark.isLocalCurrent()) {
          busy = false;
          busyText = "";
          pendingOldPin = null;
          pendingNewPin = null;
          buffer.reset();
        }
        await confirmUnauthorized();
        return;
      }
      if (!(await mark.isCurrent())) return;
      busy = false;
      busyText = "";
      if (response.ok) {
        pendingOldPin = null;
        pendingNewPin = null;
        closeSubPad(true, thisPad);
        announce("Your PIN is changed.");
        void refreshState();
        return;
      }
      buffer.reset();
      if (response.status === 429 && err.code === "pin_wait") {
        pendingOldPin = null;
        pendingNewPin = null;
        pad = { kind: "change", step: "old" };
        startWait(err.waitSeconds ?? 30);
        return;
      }
      if (err.code === "pin_taken" || err.code === "invalid") {
        // Keep old PIN in memory so the person can just choose a different new PIN.
        pendingNewPin = null;
        pad = { kind: "change", step: "new" };
        setMessage(err.message, true);
        renderPadState();
        if (err.waitSeconds !== undefined) startWait(err.waitSeconds);
        return;
      }
      pendingOldPin = null;
      pendingNewPin = null;
      pad = { kind: "change", step: "old" };
      setMessage(err.message, true);
      renderPadState();
      if (err.waitSeconds !== undefined) startWait(err.waitSeconds);
    } catch {
      if (!(await mark.isCurrent())) return;
      busy = false;
      busyText = "";
      pendingOldPin = null;
      pendingNewPin = null;
      pad = { kind: "change", step: "old" };
      buffer.reset();
      setMessage(OFFLINE_CHANGE_PIN_MESSAGE, true);
      renderPadState();
    }
  }

  async function submitApproval(pin: string): Promise<void> {
    if (!pad || pad.kind !== "approve") return;
    if (!navigator.onLine) {
      buffer.reset();
      setMessage(OFFLINE_APPROVAL_MESSAGE, true);
      renderPadState();
      return;
    }
    const thisPad = pad;
    const handler = pad.submit;
    const mark = markTurn();
    busy = true;
    busyText = "Checking approval…";
    setMessage("", false);
    renderPadState();
    const result = await handler(pin);
    if (!(await mark.isCurrent())) return;
    busy = false;
    busyText = "";
    if (result.ok) {
      closeSubPad(true, thisPad);
      return;
    }
    buffer.reset();
    if (result.close) {
      closeSubPad(false, thisPad);
      return;
    }
    if (result.pinError) {
      if (result.pinError.code === "pin_wait" || result.pinError.waitSeconds !== undefined) {
        startWait(result.pinError.waitSeconds ?? 30);
        return;
      }
      setMessage(result.pinError.message, true);
      renderPadState();
      return;
    }
    setMessage("That PIN did not work. Try again.", true);
    renderPadState();
  }

  async function handlePinSubmit(pin: string): Promise<void> {
    if (busy || waitLeft > 0 || !pad) return;
    recordActivity();
    if (pad.kind === "unlock") await submitUnlock(pin);
    else if (pad.kind === "change") await submitChangePin(pin);
    else await submitApproval(pin);
  }

  function lockInternal(opts: { notifyServer: boolean; broadcast: boolean }): void {
    if (mode !== "trusted") return;
    clearPendingLock();
    const resolve = approvalResolve;
    approvalResolve = null;
    pendingOldPin = null;
    pendingNewPin = null;
    session = null;
    offlineHash = null;
    openPad({ kind: "unlock" });
    announce("Till locked.");
    options.onChange();
    if (opts.notifyServer) {
      localEpoch += 1;
      void store.saveLockUnsent(true).catch(() => {});
      if (navigator.onLine) void postLock();
    } else {
      localEpoch += 1;
      void store.bumpLockEpoch().catch(() => {});
    }
    if (opts.broadcast) options.onBroadcast?.({ type: "till_lock" });
    resolve?.(false);
  }

  function lock(): void {
    lockInternal({ notifyServer: true, broadcast: true });
  }

  function handleBroadcast(data: unknown): boolean {
    if (typeof data !== "object" || data === null) return false;
    const msg = data as { type?: unknown; staff_id?: unknown };
    if (msg.type === "till_lock") {
      if (mode === "trusted" && session !== null) {
        lockInternal({ notifyServer: false, broadcast: false });
      }
      return true;
    }
    if (msg.type === "till_sign_in") {
      const nextId = typeof msg.staff_id === "string" ? msg.staff_id : null;
      if (mode === "trusted" && session !== null && session.staff.id !== nextId) {
        lockInternal({ notifyServer: false, broadcast: false });
      }
      if (navigator.onLine) void refreshState();
      return true;
    }
    return false;
  }

  function openChangePin(): void {
    if (mode !== "trusted" || !session) return;
    if (session.offline) {
      alertUser("You signed in offline. Lock and enter your PIN online before changing it.");
      return;
    }
    if (!navigator.onLine) {
      alertUser(OFFLINE_CHANGE_PIN_MESSAGE);
      return;
    }
    openPad({ kind: "change", step: "old" });
    announce("Enter your current PIN.");
  }

  function requestApproval(submit: (pin: string) => Promise<ApprovalSubmitResult>): Promise<boolean> {
    // With PINs off a trusted till has nobody signed in, and an approver still types theirs.
    if (mode !== "pins_off" && (mode !== "trusted" || !session)) return Promise.resolve(false);
    if (session?.offline) {
      alertUser("You signed in offline. Reconnect and enter your PIN again before approvals.");
      lock();
      return Promise.resolve(false);
    }
    if (!navigator.onLine) {
      alertUser(OFFLINE_APPROVAL_MESSAGE);
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      approvalResolve = resolve;
      openPad({ kind: "approve", submit });
      announce("Ask someone who may approve to enter their PIN.");
    });
  }

  /** Intercepts keys while the pad is open so barcodes and digits never reach the sale. */
  function handleKeydown(event: KeyboardEvent): boolean {
    if (!pad) {
      recordActivity();
      return false;
    }
    if (event.ctrlKey || event.altKey || event.metaKey) return true;
    const key = event.key;
    if (key === "Escape") {
      if (pad.kind !== "unlock") {
        event.preventDefault();
        closeSubPad(false);
      }
      return true;
    }
    if (key === "Backspace") {
      event.preventDefault();
      if (!busy && waitLeft === 0) buffer.backspace();
      return true;
    }
    const digit = digitKey(key);
    if (digit !== null) {
      event.preventDefault();
      if (!busy && waitLeft === 0) {
        if (isError) setMessage("", false);
        buffer.typeDigit(digit);
      }
      return true;
    }
    if (key === "Tab" || key === "Enter") {
      // Allow Tab to navigate the pad buttons when not in a fast barcode burst.
      buffer.noteKey(key);
      if (key === "Enter") event.preventDefault();
      return true;
    }
    if (key.length === 1) {
      event.preventDefault();
      buffer.noteKey(key);
      return true;
    }
    return false;
  }

  return {
    get mode() { return mode; },
    get state() { return tillState; },
    get session() { return session; },
    get locked() { return mode === "trusted" && session === null; },
    get padOpen() { return pad !== null; },
    /** The signed-in person's id when on a trusted till with PINs on, else null. */
    staffId: (): string | null => (mode === "trusted" && session ? session.staff.id : null),
    isTrustedTill: (): boolean => mode === "trusted" || mode === "pins_off",
    isOfflinePin: (): boolean => mode === "trusted" && session?.offline === true,

    async boot(): Promise<void> {
      const [saved, tries, activity] = await Promise.all([
        store.loadTillState().catch(() => undefined),
        store.loadOfflinePinTries().catch(() => undefined),
        store.loadLastActivity().catch(() => undefined),
      ]);
      offlineTries = tries ?? EMPTY_OFFLINE_TRIES;
      lastActivityAt = activity;
      lockButton().onclick = () => lock();
      changePinButton().onclick = () => openChangePin();
      if (saved?.pins) {
        if (!navigator.onLine) {
          localEpoch += 1;
          await store.saveLockUnsent(true).catch(() => {});
        }
        await applyTillState(saved, false);
        // A server that cannot be reached is the same as no connection: the PIN is needed again.
        if (navigator.onLine) {
          const mark = markTurn();
          if ((await fetchState()) === "offline") {
            const status = await mark.status();
            if (status.current) {
              const savedUnsent = await store.saveLockUnsentIfEpoch(status.epoch, true).catch(() => false);
              if (savedUnsent && mark.isLocalCurrent()) mark.advance(status.epoch + 1);
            }
          }
        }
        return;
      }
      if (saved) {
        setTillState(saved);
        mode = "pins_off";
      } else {
        mode = "legacy";
      }
      renderPadState();
      renderTopBar();
      options.onChange();
      if (navigator.onLine) void refreshState();
    },

    lock,
    handleBroadcast,
    openChangePin,
    requestApproval,
    refreshState,
    confirmUnauthorized,
    markTurn: (): TurnMark => markTurn(),
    recordActivity,
    handleKeydown,
    async checkAutoLock(): Promise<void> {
      if (mode !== "trusted" || !session || !tillState) return;
      if (!canAutoLock(options.canLockNow())) return;
      const mark = markTurn();
      if (!(await isStillAutoLockDue(tillState.lock_minutes))) return;
      if (!(await mark.isCurrent())) return;
      if (mode !== "trusted" || !session || !tillState) return;
      if (!canAutoLock(options.canLockNow())) return;
      lock();
    },
    onServerLocked(msg?: string): void {
      if (mode !== "trusted") return;
      lock();
      if (msg) setMessage(msg, true);
    },
    onNeedsReauth(): void {
      if (mode !== "trusted") return;
      lock();
      setMessage("Reconnect and enter your PIN again before refunds or approvals.", true);
    },
    onSaleStateChanged(): void {
      tryPendingLock();
      if (pad?.kind === "unlock") renderPadState();
    },
  };
}

export type PinScreen = ReturnType<typeof createPinScreen>;
