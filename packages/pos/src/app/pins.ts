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
  parseTillHeaders,
  parseTillState,
  remainingWaitSeconds,
  SALE_OPEN_PIN_MESSAGE,
  sameHex,
  waitMessage,
  type NumberedTillState,
  type OfflinePinTries,
  type PinSession,
  type TillApiError,
  type TillHeaders,
  type TillMode,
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

export interface LockedResponseInfo {
  headers?: TillHeaders;
  requestStaffId?: string | null;
}

export interface PinScreenOptions {
  store: PosStore;
  hasOpenSale: () => boolean;
  hasOpenRefund: () => boolean;
  canLockNow: () => { cardOpen: boolean; hasPartPayment: boolean; unfinishedRefundOnScreen: boolean };
  /** True while a refund POST request is waiting for its answer. */
  isRefundRequestInFlight?: () => boolean;
  /** Called whenever a Lock press or quiet-time lock starts or stops waiting for a refund answer. */
  onLockWaitingChange?: (waiting: boolean) => void;
  announce: (message: string) => void;
  alertUser: (message: string) => void;
  /** Called whenever mode or signed-in person changes so the main app can update status/focus. */
  onChange: () => void;
  /** Called when `/api/till/state` answers 401 or 403 `not_a_till` and saved state/hashes were removed. */
  onTillRemoved: () => void;
  /** Returns focus to the appropriate control when the pad closes. */
  onClosePad: () => void;
}

type PadKind =
  | { kind: "unlock" }
  | { kind: "change"; step: "old" | "new" | "confirm" }
  | { kind: "approve"; submit: (pin: string) => Promise<ApprovalSubmitResult> };

interface PadInstance {
  mode: PadKind;
  busy: boolean;
  busyText: string;
}

const ACTIVITY_PERSIST_MS = 5_000;
const PENDING_LOCK_MS = 1_000;
const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "clear", "0", "back"] as const;
export const LOCK_WAITING_MESSAGE = "The till will lock when the refund is answered.";

export function createPinScreen(options: PinScreenOptions) {
  const { store, announce, alertUser } = options;

  let mode: TillMode = "legacy";
  let tillState: TillState | null = null;
  let seenTillId: string | null = null;
  let seenSeq: number | null = null;
  let lockedHere = false;
  let onlineUnlockCount = 0;
  let session: PinSession | null = null;
  let pad: PadInstance | null = null;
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
  let stateSkippedDuringUnlock = false;
  let needRefreshAfterCurrent = false;
  let approvalResolve: ((ok: boolean) => void) | null = null;
  let pendingLock = false;
  let pendingLockTimer: unknown;
  let lockWaiting = false;

  function setLockWaiting(next: boolean): void {
    if (lockWaiting === next) return;
    lockWaiting = next;
    options.onLockWaitingChange?.(next);
    if (next) announce(LOCK_WAITING_MESSAGE);
  }

  function seedSeen(saved: TillState | undefined): void {
    seenTillId = typeof saved?.till_id === "string" && saved.till_id !== "" ? saved.till_id : null;
    seenSeq =
      typeof saved?.seq === "number" && Number.isSafeInteger(saved.seq) && saved.seq >= 0
        ? saved.seq
        : null;
  }

  function isStateFresh(next: NumberedTillState): boolean {
    if (seenTillId === null || next.till_id !== seenTillId) return true;
    if (seenSeq === null) return true;
    return next.seq >= seenSeq;
  }

  function recordStateSeq(next: NumberedTillState): void {
    if (seenTillId === null || next.till_id !== seenTillId) {
      seenTillId = next.till_id;
      seenSeq = next.seq;
      return;
    }
    if (seenSeq === null || next.seq > seenSeq) {
      seenSeq = next.seq;
    }
  }

  function setLockedHereState(next: boolean): void {
    lockedHere = next;
    void store.setLockedHere(next).catch(() => {});
  }

  /**
   * Non-state responses never advance `seenSeq`; a different till id or newer seq only triggers a state fetch.
   */
  function observeHeaders(headers: TillHeaders): void {
    if (headers.till_id !== null && seenTillId !== null && headers.till_id !== seenTillId) {
      void refreshState();
      return;
    }
    if (headers.seq !== null && (seenSeq === null || headers.seq > seenSeq)) {
      void refreshState();
    }
  }

  function setPadBusy(target: PadInstance, nextBusy: boolean, text = ""): void {
    target.busy = nextBusy;
    target.busyText = nextBusy ? text : "";
    if (pad === target) renderPadState();
  }

  function scheduleRefreshAfterUnlock(): void {
    if (!stateSkippedDuringUnlock) return;
    stateSkippedDuringUnlock = false;
    if (mode === "legacy") return;
    if (refreshingState !== null) {
      needRefreshAfterCurrent = true;
      return;
    }
    void refreshState();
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
    lockNow();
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
      statusEl.textContent = pad?.busy ? pad.busyText : !error ? text : "";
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
    if (pad.mode.kind === "approve") {
      return { heading: "Approver PIN", note: "Ask someone who may approve to enter their PIN." };
    }
    if (pad.mode.kind === "change") {
      const note =
        pad.mode.step === "old"
          ? "Enter your current PIN."
          : pad.mode.step === "new"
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
    screen.setAttribute("aria-busy", pad.busy ? "true" : "false");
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
    if (statusEl) statusEl.textContent = pad.busy ? pad.busyText : !isError ? message : "";
    if (cancelBtn) {
      cancelBtn.hidden = pad.mode.kind === "unlock";
      cancelBtn.disabled = pad.busy;
    }
    const disabled = pad.busy || waitLeft > 0;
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
            if (!pad || pad.busy || waitLeft > 0) return;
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
            if (!pad || pad.busy || waitLeft > 0) return;
            recordActivity();
            buffer.backspace();
          },
        }, "Back");
      }
      return h("button", {
        type: "button",
        className: "pin-key",
        onclick: () => {
          if (!pad || pad.busy || waitLeft > 0) return;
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

  function openPad(next: PadKind): PadInstance {
    if (!headingEl) buildPadDom();
    const instance: PadInstance = { mode: next, busy: false, busyText: "" };
    pad = instance;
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
    return instance;
  }

  function closeSubPad(ok: boolean, expectedPad?: PadInstance): void {
    // An answer for a pad that has been replaced does not touch the current pad.
    if (expectedPad && pad !== expectedPad) return;
    if (!pad || pad.mode.kind === "unlock") return;
    if (mode === "trusted" && session === null) return;
    const resolve = approvalResolve;
    approvalResolve = null;
    pendingOldPin = null;
    pendingNewPin = null;
    buffer.reset(tillState?.pin_length ?? 6);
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
      if (pad?.mode.kind === "change") {
        pendingOldPin = null;
        pendingNewPin = null;
        pad.mode = { kind: "change", step: "old" };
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

  async function applyTillState(next: TillState, isOnlineFetch: boolean): Promise<boolean> {
    if (isOnlineFetch) {
      const numbered = next as NumberedTillState;
      if (!isStateFresh(numbered)) return false;
      recordStateSeq(numbered);
      if (!next.pins) {
        onlineUnlockCount += 1;
        setLockedHereState(false);
        void store.saveTillStateAndLocked(next, false).catch(() => {});
      } else {
        void store.saveTillState(next).catch(() => {});
      }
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
      // Reloading shows the lock pad until the server answers (or an offline PIN opens it).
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
        // Keep posting lock if locked_here is still set and the server shows someone signed in.
        if (lockedHere && next.signed_in !== null) void postLock((next as NumberedTillState).seq);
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
      lockNow();
      return true;
    }
    if (next.signed_in === null) {
      clearPendingLock();
      session = null;
      offlineHash = null;
      if (pad?.mode.kind !== "unlock") openPad({ kind: "unlock" });
      else renderPadState();
      renderTopBar();
      options.onChange();
      return true;
    }
    if (lockedHere) {
      clearPendingLock();
      session = null;
      offlineHash = null;
      if (pad?.mode.kind !== "unlock") openPad({ kind: "unlock" });
      else renderPadState();
      renderTopBar();
      options.onChange();
      void postLock((next as NumberedTillState).seq);
      return true;
    }
    const numbered = next as NumberedTillState;
    const sendingRefund = options.isRefundRequestInFlight?.() === true;
    if ((sendingRefund || canAutoLock(options.canLockNow())) && (await isStillAutoLockDue(next.lock_minutes))) {
      if (unlockInFlight > 0) {
        stateSkippedDuringUnlock = true;
        return false;
      }
      if (!isStateFresh(numbered) || lockedHere) return false;
      if (options.isRefundRequestInFlight?.()) {
        setLockWaiting(true);
      } else if (canAutoLock(options.canLockNow())) {
        lockNow();
        return true;
      }
    }
    if (unlockInFlight > 0) {
      stateSkippedDuringUnlock = true;
      return false;
    }
    if (!isStateFresh(numbered) || lockedHere) return false;
    clearPendingLock();
    offlineHash = null;
    session = { staff: next.signed_in, offline: false };
    if (lastActivityAt === undefined) recordActivity(true);
    if (pad?.mode.kind === "unlock") {
      pad = null;
      renderPadState();
    }
    renderTopBar();
    options.onChange();
    return true;
  }

  async function removeTillLocally(): Promise<void> {
    clearPendingLock();
    setLockWaiting(false);
    lockedHere = false;
    seenTillId = null;
    seenSeq = null;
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
      if (unlockInFlight > 0) {
        stateSkippedDuringUnlock = true;
        return "dropped";
      }
      const applied = await applyTillState(parsed, true);
      return applied ? "ok" : "dropped";
    } catch {
      return "offline";
    }
  }

  function refreshState(): Promise<void> {
    if (!navigator.onLine) return Promise.resolve();
    if (refreshingState !== null) return refreshingState;
    refreshingState = fetchState()
      .then(() => {})
      .finally(() => {
        refreshingState = null;
        if (needRefreshAfterCurrent) {
          needRefreshAfterCurrent = false;
          void refreshState();
        }
      });
    return refreshingState;
  }

  /** Confirms any 401 from another request with `/api/till/state` before deleting saved state. */
  function confirmUnauthorized(): Promise<void> {
    if (mode !== "trusted" && mode !== "pins_off") return Promise.resolve();
    confirmingAuth ??= fetchState().then(() => {}).finally(() => { confirmingAuth = null; });
    return confirmingAuth;
  }

  async function postLock(seq?: number | null): Promise<void> {
    const lockSeq = seq !== undefined ? seq : seenSeq;
    try {
      const response = await fetch("/api/till/lock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(lockSeq !== null ? { seq: lockSeq } : {}),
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
        if (!parsed) return;
        if (unlockInFlight > 0) {
          stateSkippedDuringUnlock = true;
          return;
        }
        if (!isStateFresh(parsed)) return;
        if (!parsed.pins) {
          await applyTillState(parsed, true);
          return;
        }
        recordStateSeq(parsed);
        setTillState(parsed);
        void store.saveTillState(parsed).catch(() => {});
      }
    } catch {
      // Already locked locally with locked_here set; next online state check will post the lock.
    }
  }

  async function unlockOffline(pin: string, thisPad: PadInstance): Promise<void> {
    if (pad !== thisPad) return;
    if (!tillState) {
      setMessage("Cannot check PIN offline on this device.", true);
      buffer.reset();
      return;
    }
    const nowMs = Date.now();
    const activeWait = remainingWaitSeconds(offlineTries, nowMs);
    if (activeWait > 0) {
      buffer.reset();
      startWait(activeWait);
      return;
    }
    setPadBusy(thisPad, true, "Checking PIN offline…");
    try {
      const matched = await matchOfflinePin(pin, tillState).catch(() => null);
      if (pad !== thisPad) return;
      const step = nextOfflineTries(offlineTries, Date.now(), matched !== null);
      offlineTries = step.tries;
      await store.saveOfflinePinTries(offlineTries).catch(() => {});
      if (pad !== thisPad) return;
      if (step.blocked) {
        buffer.reset();
        startWait(step.waitSeconds);
        return;
      }
      if (matched) {
        // Offline unlock never clears locked_here.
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
    } finally {
      setPadBusy(thisPad, false);
    }
  }

  async function submitUnlock(pin: string, thisPad: PadInstance): Promise<void> {
    if (!navigator.onLine) {
      await unlockOffline(pin, thisPad);
      return;
    }
    setMessage("", false);
    setPadBusy(thisPad, true, "Checking PIN…");
    unlockInFlight += 1;
    let decremented = false;
    const endUnlock = () => {
      if (!decremented) {
        decremented = true;
        unlockInFlight -= 1;
        if (unlockInFlight === 0) scheduleRefreshAfterUnlock();
      }
    };
    try {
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
        await unlockOffline(pin, thisPad);
        return;
      }
      const body: unknown = await response.json().catch(() => null);
      const err = parseTillError(response.status, body, response.headers.get("Retry-After"));
      if (response.status === 401 || (response.status === 403 && err.code === "not_a_till")) {
        endUnlock();
        if (pad === thisPad) buffer.reset();
        await confirmUnauthorized();
        return;
      }
      if (response.ok) {
        const parsed = parseTillState(body);
        if (!parsed || (!parsed.signed_in && parsed.pins)) {
          if (pad === thisPad) {
            buffer.reset();
            setMessage("Could not read the till reply. Try again.", true);
            renderPadState();
          }
          return;
        }
        if (!isStateFresh(parsed)) {
          if (pad === thisPad) {
            buffer.reset();
            setMessage("Could not sign in. Try again.", true);
            renderPadState();
          }
          endUnlock();
          void refreshState();
          return;
        }
        if (pad !== thisPad) {
          if (mode === "legacy") return;
          if (!parsed.pins) {
            await applyTillState(parsed, true);
            return;
          }
          if (parsed.signed_in !== null) {
            recordStateSeq(parsed);
            void postLock(parsed.seq);
          }
          return;
        }
        if (!parsed.pins) {
          onlineUnlockCount += 1;
          recordStateSeq(parsed);
          lockedHere = false;
          void store.saveTillStateAndLocked(parsed, false).catch(() => {});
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
        onlineUnlockCount += 1;
        recordStateSeq(parsed);
        lockedHere = false;
        void store.saveTillStateAndLocked(parsed, false).catch(() => {});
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
        options.onClosePad();
        return;
      }
      if (pad !== thisPad) return;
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
      if (pad === thisPad) await unlockOffline(pin, thisPad);
    } finally {
      endUnlock();
      setPadBusy(thisPad, false);
    }
  }

  async function submitChangePin(pin: string, thisPad: PadInstance): Promise<void> {
    if (thisPad.mode.kind !== "change") return;
    if (!navigator.onLine) {
      pendingOldPin = null;
      pendingNewPin = null;
      thisPad.mode = { kind: "change", step: "old" };
      buffer.reset();
      setMessage(OFFLINE_CHANGE_PIN_MESSAGE, true);
      renderPadState();
      return;
    }
    if (thisPad.mode.step === "old") {
      pendingOldPin = pin;
      pendingNewPin = null;
      thisPad.mode = { kind: "change", step: "new" };
      setMessage("", false);
      buffer.reset();
      renderPadState();
      announce("Enter your new PIN.");
      return;
    }
    if (thisPad.mode.step === "new") {
      pendingNewPin = pin;
      thisPad.mode = { kind: "change", step: "confirm" };
      setMessage("", false);
      buffer.reset();
      renderPadState();
      announce("Enter your new PIN again.");
      return;
    }
    if (pin !== pendingNewPin) {
      pendingNewPin = null;
      thisPad.mode = { kind: "change", step: "new" };
      buffer.reset();
      setMessage("Those were different. Choose your new PIN again.", true);
      renderPadState();
      return;
    }
    const old_pin = pendingOldPin ?? "";
    setMessage("", false);
    setPadBusy(thisPad, true, "Saving new PIN…");
    try {
      const response = await fetch("/api/till/pin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ old_pin, pin }),
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      const tillHeaders = parseTillHeaders(response.headers);
      const body: unknown = await response.json().catch(() => null);
      const err = parseTillError(response.status, body, response.headers.get("Retry-After"));
      if (response.status === 401 || (response.status === 403 && err.code === "not_a_till")) {
        if (pad === thisPad) {
          pendingOldPin = null;
          pendingNewPin = null;
          buffer.reset();
        }
        await confirmUnauthorized();
        return;
      }
      if (pad !== thisPad) {
        observeHeaders(tillHeaders);
        return;
      }
      if (response.ok) {
        pendingOldPin = null;
        pendingNewPin = null;
        closeSubPad(true, thisPad);
        announce("Your PIN is changed.");
        void refreshState();
        return;
      }
      observeHeaders(tillHeaders);
      buffer.reset();
      if (response.status === 429 && err.code === "pin_wait") {
        pendingOldPin = null;
        pendingNewPin = null;
        thisPad.mode = { kind: "change", step: "old" };
        startWait(err.waitSeconds ?? 30);
        return;
      }
      if (err.code === "pin_taken" || err.code === "invalid") {
        // Keep old PIN in memory so the person can just choose a different new PIN.
        pendingNewPin = null;
        thisPad.mode = { kind: "change", step: "new" };
        setMessage(err.message, true);
        renderPadState();
        if (err.waitSeconds !== undefined) startWait(err.waitSeconds);
        return;
      }
      pendingOldPin = null;
      pendingNewPin = null;
      thisPad.mode = { kind: "change", step: "old" };
      setMessage(err.message, true);
      renderPadState();
      if (err.waitSeconds !== undefined) startWait(err.waitSeconds);
    } catch {
      if (pad !== thisPad) return;
      pendingOldPin = null;
      pendingNewPin = null;
      thisPad.mode = { kind: "change", step: "old" };
      buffer.reset();
      setMessage(OFFLINE_CHANGE_PIN_MESSAGE, true);
      renderPadState();
    } finally {
      setPadBusy(thisPad, false);
    }
  }

  async function submitApproval(pin: string, thisPad: PadInstance): Promise<void> {
    if (thisPad.mode.kind !== "approve") return;
    if (!navigator.onLine) {
      buffer.reset();
      setMessage(OFFLINE_APPROVAL_MESSAGE, true);
      renderPadState();
      return;
    }
    const handler = thisPad.mode.submit;
    setMessage("", false);
    setPadBusy(thisPad, true, "Checking approval…");
    try {
      const result = await handler(pin);
      if (pad !== thisPad) return;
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
    } catch {
      if (pad !== thisPad) return;
      buffer.reset();
      setMessage("Could not check approval. Try again.", true);
      renderPadState();
    } finally {
      setPadBusy(thisPad, false);
    }
  }

  async function handlePinSubmit(pin: string): Promise<void> {
    const current = pad;
    if (!current || current.busy || waitLeft > 0) return;
    recordActivity();
    if (current.mode.kind === "unlock") await submitUnlock(pin, current);
    else if (current.mode.kind === "change") await submitChangePin(pin, current);
    else await submitApproval(pin, current);
  }

  function lockNow(): void {
    if (mode !== "trusted") return;
    clearPendingLock();
    setLockWaiting(false);
    const resolve = approvalResolve;
    approvalResolve = null;
    pendingOldPin = null;
    pendingNewPin = null;
    session = null;
    offlineHash = null;
    setLockedHereState(true);
    openPad({ kind: "unlock" });
    announce("Till locked.");
    options.onChange();
    if (navigator.onLine) void postLock();
    resolve?.(false);
  }

  function lock(): void {
    if (mode !== "trusted") return;
    if (options.isRefundRequestInFlight?.()) {
      setLockWaiting(true);
      return;
    }
    lockNow();
  }

  function onRefundRequestSettled(): void {
    if (!lockWaiting) return;
    setLockWaiting(false);
    if (mode === "trusted" && session !== null) {
      lockNow();
    }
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
      lockNow();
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
      if (pad.mode.kind !== "unlock") {
        event.preventDefault();
        closeSubPad(false);
      }
      return true;
    }
    if (key === "Backspace") {
      event.preventDefault();
      if (!pad.busy && waitLeft === 0) buffer.backspace();
      return true;
    }
    const digit = digitKey(key);
    if (digit !== null) {
      event.preventDefault();
      if (!pad.busy && waitLeft === 0) {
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
    get lockedHere() { return lockedHere; },
    get seenSeq() { return seenSeq; },
    isLockWaiting: (): boolean => lockWaiting,
    /** The signed-in person's id when on a trusted till with PINs on, else null. */
    staffId: (): string | null => (mode === "trusted" && session ? session.staff.id : null),
    isTrustedTill: (): boolean => mode === "trusted" || mode === "pins_off",
    isOfflinePin: (): boolean => mode === "trusted" && session?.offline === true,

    async boot(): Promise<void> {
      const [saved, tries, activity, savedLockedHere] = await Promise.all([
        store.loadTillState().catch(() => undefined),
        store.loadOfflinePinTries().catch(() => undefined),
        store.loadLastActivity().catch(() => undefined),
        store.loadLockedHere().catch(() => false),
      ]);
      seedSeen(saved);
      lockedHere = savedLockedHere;
      offlineTries = tries ?? EMPTY_OFFLINE_TRIES;
      lastActivityAt = activity;
      lockButton().onclick = () => lock();
      changePinButton().onclick = () => openChangePin();
      if (saved?.pins) {
        await applyTillState(saved, false);
        if (!navigator.onLine) {
          setLockedHereState(true);
        } else {
          // A server that cannot be reached sets locked_here only if no online unlock succeeded meanwhile.
          const unlocksBefore = onlineUnlockCount;
          if ((await fetchState()) === "offline" && onlineUnlockCount === unlocksBefore) {
            setLockedHereState(true);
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
    onRefundRequestSettled,
    openChangePin,
    requestApproval,
    refreshState,
    confirmUnauthorized,
    observeHeaders,
    recordActivity,
    handleKeydown,
    async checkAutoLock(): Promise<void> {
      if (mode !== "trusted" || !session || !tillState) return;
      const sendingRefund = options.isRefundRequestInFlight?.() === true;
      if (!sendingRefund && !canAutoLock(options.canLockNow())) return;
      const startedStaffId = session.staff.id;
      const startedSeq = seenSeq;
      if (!(await isStillAutoLockDue(tillState.lock_minutes))) return;
      if (mode !== "trusted" || !session || !tillState) return;
      if (session.staff.id !== startedStaffId || seenSeq !== startedSeq) return;
      if (options.isRefundRequestInFlight?.()) {
        setLockWaiting(true);
        return;
      }
      if (!canAutoLock(options.canLockNow())) return;
      lockNow();
    },
    onServerLocked(msg?: string, info?: LockedResponseInfo): void {
      if (mode !== "trusted") return;
      const headers = info?.headers;
      if (headers) {
        if (headers.till_id !== null && seenTillId !== null && headers.till_id !== seenTillId) {
          void refreshState();
          return;
        }
        if (seenSeq !== null && (headers.seq === null || headers.seq < seenSeq)) {
          return;
        }
      }
      const currentStaffId = session ? session.staff.id : null;
      if (info && info.requestStaffId !== undefined && info.requestStaffId !== currentStaffId) {
        if (headers) observeHeaders(headers);
        return;
      }
      lockNow();
      if (msg) setMessage(msg, true);
      if (headers) observeHeaders(headers);
    },
    onNeedsReauth(): void {
      if (mode !== "trusted") return;
      lockNow();
      setMessage("Reconnect and enter your PIN again before refunds or approvals.", true);
    },
    onSaleStateChanged(): void {
      tryPendingLock();
      if (pad?.mode.kind === "unlock") renderPadState();
    },
  };
}

export type PinScreen = ReturnType<typeof createPinScreen>;
