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
  let approvalResolve: ((ok: boolean) => void) | null = null;
  let pendingLock = false;
  let pendingLockTimer: unknown;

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

  function closeSubPad(ok: boolean): void {
    const resolve = approvalResolve;
    approvalResolve = null;
    pendingOldPin = null;
    pendingNewPin = null;
    buffer.reset(tillState?.pin_length ?? 6);
    busy = false;
    busyText = "";
    message = "";
    isError = false;
    if (mode === "trusted" && session === null) {
      pad = { kind: "unlock" };
      renderPadState();
      headingEl?.focus();
    } else {
      pad = null;
      clearWaitTimer();
      waitLeft = 0;
      renderPadState();
      renderTopBar();
      options.onClosePad();
    }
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

  async function applyTillState(next: TillState, isOnlineFetch: boolean, lockUnsent?: boolean): Promise<void> {
    setTillState(next);
    if (isOnlineFetch) await store.saveTillState(next).catch(() => {});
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
      return;
    }
    mode = "trusted";
    if (!isOnlineFetch) {
      // Reloading offline always requires entering the PIN again.
      clearPendingLock();
      session = null;
      offlineHash = null;
      openPad({ kind: "unlock" });
      options.onChange();
      return;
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
        return;
      }
      if (!canAutoLock(options.canLockNow())) {
        startPendingLock();
        renderTopBar();
        options.onChange();
        return;
      }
      clearPendingLock();
      lockInternal({ notifyServer: true, broadcast: true });
      return;
    }
    if (next.signed_in === null) {
      clearPendingLock();
      session = null;
      offlineHash = null;
      if (pad?.kind !== "unlock") openPad({ kind: "unlock" });
      else renderPadState();
      renderTopBar();
      options.onChange();
      return;
    }
    if (lockUnsent ?? (await store.loadLockUnsent().catch(() => false))) {
      clearPendingLock();
      session = null;
      offlineHash = null;
      if (pad?.kind !== "unlock") openPad({ kind: "unlock" });
      else renderPadState();
      renderTopBar();
      options.onChange();
      void postLock();
      return;
    }
    if (canAutoLock(options.canLockNow()) && (await isStillAutoLockDue(next.lock_minutes)) && canAutoLock(options.canLockNow())) {
      lockInternal({ notifyServer: true, broadcast: true });
      return;
    }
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
  }

  async function removeTillLocally(): Promise<void> {
    clearPendingLock();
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
    const epochBefore = await store.loadLockEpoch().catch(() => 0);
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
      if (unlockInFlight > 0) return "dropped";
      const lock = await store.loadLockStatus().catch(() => null);
      if (!lock) return "dropped";
      if (unlockInFlight > 0 || lock.epoch !== epochBefore) return "dropped";
      await applyTillState(parsed, true, lock.lockUnsent);
      return "ok";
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
        await store.saveLockUnsent(false).catch(() => {});
        const parsed = parseTillState(await response.json().catch(() => null));
        if (parsed) {
          setTillState(parsed);
          await store.saveTillState(parsed).catch(() => {});
        }
      }
    } catch {
      // Already locked locally; online check will sync later.
    }
  }

  async function unlockOffline(pin: string): Promise<void> {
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
    busy = true;
    busyText = "Checking PIN offline…";
    renderPadState();
    const matched = await matchOfflinePin(pin, tillState).catch(() => null);
    busy = false;
    busyText = "";
    const step = nextOfflineTries(offlineTries, Date.now(), matched !== null);
    offlineTries = step.tries;
    await store.saveOfflinePinTries(offlineTries).catch(() => {});
    if (step.blocked) {
      buffer.reset();
      startWait(step.waitSeconds);
      return;
    }
    if (matched) {
      clearPendingLock();
      await store.bumpLockEpoch().catch(() => {});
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
    busy = true;
    busyText = "Checking PIN…";
    setMessage("", false);
    renderPadState();
    unlockInFlight += 1;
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
      unlockInFlight -= 1;
      busy = false;
      busyText = "";
      await unlockOffline(pin);
      return;
    }
    unlockInFlight -= 1;
    try {
      const body: unknown = await response.json().catch(() => null);
      busy = false;
      busyText = "";
      const err = parseTillError(response.status, body, response.headers.get("Retry-After"));
      if (response.status === 401) {
        buffer.reset();
        await confirmUnauthorized();
        renderPadState();
        return;
      }
      if (response.status === 403 && err.code === "not_a_till") {
        buffer.reset();
        await confirmUnauthorized();
        renderPadState();
        return;
      }
      if (response.ok) {
        const parsed = parseTillState(body);
        if (!parsed || (!parsed.signed_in && parsed.pins)) {
          buffer.reset();
          setMessage("Could not read the till reply. Try again.", true);
          renderPadState();
          return;
        }
        setTillState(parsed);
        await store.saveTillState(parsed).catch(() => {});
        if (!parsed.pins) {
          clearPendingLock();
          await store.bumpLockEpoch().catch(() => {});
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
        clearPendingLock();
        await store.saveLockUnsent(false).catch(() => {});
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
      busy = false;
      busyText = "";
      await unlockOffline(pin);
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
      busy = false;
      busyText = "";
      const err = parseTillError(response.status, body, response.headers.get("Retry-After"));
      if (response.status === 401) {
        pendingOldPin = null;
        pendingNewPin = null;
        buffer.reset();
        await confirmUnauthorized();
        return;
      }
      if (response.status === 403 && err.code === "not_a_till") {
        pendingOldPin = null;
        pendingNewPin = null;
        buffer.reset();
        await confirmUnauthorized();
        return;
      }
      if (response.ok) {
        pendingOldPin = null;
        pendingNewPin = null;
        closeSubPad(true);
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
    const handler = pad.submit;
    busy = true;
    busyText = "Checking approval…";
    setMessage("", false);
    renderPadState();
    const result = await handler(pin);
    busy = false;
    busyText = "";
    if (result.ok) {
      closeSubPad(true);
      return;
    }
    buffer.reset();
    if (result.close) {
      closeSubPad(false);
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
      void store.saveLockUnsent(true).catch(() => {});
      if (navigator.onLine) void postLock();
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
        if (!navigator.onLine) await store.saveLockUnsent(true).catch(() => {});
        await applyTillState(saved, false);
        // A server that cannot be reached is the same as no connection: the PIN is needed again.
        if (navigator.onLine) {
          const epochBefore = await store.loadLockEpoch().catch(() => 0);
          if ((await fetchState()) === "offline") {
            const epochAfter = await store.loadLockEpoch().catch(() => 0);
            if (epochAfter === epochBefore) await store.saveLockUnsent(true).catch(() => {});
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
    recordActivity,
    handleKeydown,
    async checkAutoLock(): Promise<void> {
      if (mode !== "trusted" || !session || !tillState) return;
      if (!canAutoLock(options.canLockNow())) return;
      if (!(await isStillAutoLockDue(tillState.lock_minutes))) return;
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
