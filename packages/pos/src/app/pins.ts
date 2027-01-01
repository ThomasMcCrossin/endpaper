/** Trusted-till PIN screen: thin shell over `step` in `../till-machine.ts`. */
import {
  createPinKeyBuffer,
  digitKey,
  matchOfflinePin,
  parseTillError,
  parseTillHeaders,
  parseTillState,
  SALE_OPEN_PIN_MESSAGE,
  waitMessage,
  type TillApiError,
  type TillHeaders,
} from "../pin-pad.ts";
import type { RefundNotice } from "../refund-desk.ts";
import type { PosStore } from "../store.ts";
import {
  initialTillMachineState,
  LOCK_WAITING_MESSAGE,
  step,
  type LockedResponseInfo,
  type TillEffect,
  type TillEvent,
  type TillMachineState,
} from "../till-machine.ts";
import type { TillState } from "../till-state.ts";
import { byId, h } from "./dom.ts";

export { LOCK_WAITING_MESSAGE };
export type { LockedResponseInfo };

export interface ApprovalSubmitResult {
  ok: boolean;
  pinError?: TillApiError;
  /** True when the dialog should close (e.g. refund completed, locked, or offline). */
  close?: boolean;
}

export interface PinScreenOptions {
  store: PosStore;
  hasOpenSale: () => boolean;
  hasOpenRefund: () => boolean;
  canLockNow: () => { cardOpen: boolean; hasPartPayment: boolean; unfinishedRefundOnScreen: boolean };
  /** Called whenever a Lock press or quiet-time lock starts or stops waiting for a refund answer. */
  onLockWaitingChange?: (waiting: boolean) => void;
  /** Called whenever refund notices change or need rendering. */
  onNoticesChange?: (notices: readonly RefundNotice[], locked: boolean) => void;
  announce: (message: string) => void;
  alertUser: (message: string) => void;
  /** Called whenever mode or signed-in person changes so the main app can update status/focus. */
  onChange: () => void;
  /** Called when `/api/till/state` answers 401 or 403 `not_a_till` and saved state/hashes were removed. */
  onTillRemoved: () => void;
  /** Returns focus to the appropriate control when the pad closes. */
  onClosePad: () => void;
}

const PENDING_LOCK_MS = 1_000;
const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "clear", "0", "back"] as const;

interface EffectContext {
  pin?: string;
  oldPin?: string;
  approvalSubmit?: (pin: string) => Promise<ApprovalSubmitResult>;
}

export function createPinScreen(options: PinScreenOptions) {
  const { store, announce, alertUser } = options;

  let machine: TillMachineState = initialTillMachineState();

  // Shell-only transient handles: never duplicate state owned by `till-machine.ts`.
  let waitTimer: unknown;
  let pendingLockTimer: unknown;
  let pendingOldPin: string | null = null;
  let pendingNewPin: string | null = null;
  let approvalResolve: ((ok: boolean) => void) | null = null;
  let approvalSubmitHandler: ((pin: string) => Promise<ApprovalSubmitResult>) | null = null;
  let activeRefreshPromise: Promise<void> | null = null;
  let resolveRefreshPromise: (() => void) | null = null;
  let activeConfirmPromise: Promise<void> | null = null;
  let resolveConfirmPromise: (() => void) | null = null;
  let activeBootFetchPromise: Promise<void> | null = null;
  let resolveBootFetchPromise: (() => void) | null = null;
  let pendingLoadActivityPromise: Promise<void> | null = null;
  let pendingPinSubmissionPromise: Promise<void> | null = null;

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
      dispatch({ type: "message_set", message: "That looked like a barcode. Type your PIN on the pad.", isError: true });
      announce("Barcode ignored. Type your PIN on the pad.");
    },
  });

  function isLocked(): boolean {
    return machine.mode === "trusted" && machine.session === null;
  }

  function dispatch(event: TillEvent, ctx?: EffectContext): TillEffect[] {
    const result = step(machine, event);
    machine = result.state;
    runEffects(result.effects, ctx);
    return result.effects;
  }

  function ensurePadDom(): void {
    if (!headingEl) buildPadDom();
  }

  function clearWaitTimer(): void {
    if (waitTimer !== undefined) {
      clearInterval(waitTimer as ReturnType<typeof setInterval>);
      waitTimer = undefined;
    }
  }

  function clearPendingLockTimer(): void {
    if (pendingLockTimer !== undefined) {
      clearInterval(pendingLockTimer as ReturnType<typeof setInterval>);
      pendingLockTimer = undefined;
    }
  }

  function renderDots(count: number): void {
    const length = machine.tillState?.pin_length ?? 6;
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
    const show = machine.mode === "trusted" && machine.session !== null;
    staffInfo().hidden = !show;
    lockButton().hidden = !show;
    changePinButton().hidden = !show;
    if (show) {
      staffName().textContent = machine.session!.offline
        ? `${machine.session!.staff.name} (offline)`
        : machine.session!.staff.name;
    } else {
      staffName().textContent = "";
    }
  }

  function padHeadingAndNote(): { heading: string; note: string } {
    const pad = machine.pad;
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
    const pad = machine.pad;
    if (!pad) {
      screen.hidden = true;
      appRoot().hidden = false;
      return;
    }
    ensurePadDom();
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
      waitEl.textContent = machine.waitLeft > 0 ? waitMessage(machine.waitLeft) : "";
      waitEl.hidden = machine.waitLeft <= 0;
    }
    if (errorEl) {
      const next = machine.isError ? machine.message : "";
      if (next !== "" && errorEl.textContent === next) {
        errorEl.textContent = "";
        void errorEl.offsetHeight;
      }
      errorEl.textContent = next;
    }
    if (statusEl) {
      statusEl.textContent = pad.busy ? pad.busyText : !machine.isError ? machine.message : "";
    }
    if (cancelBtn) {
      cancelBtn.hidden = pad.mode.kind === "unlock";
      cancelBtn.disabled = pad.busy;
    }
    const disabled = pad.busy || machine.waitLeft > 0;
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
            if (!machine.pad || machine.pad.busy || machine.waitLeft > 0) return;
            recordActivity();
            buffer.reset();
            dispatch({ type: "message_set", message: "", isError: false });
          },
        }, "Clear");
      }
      if (key === "back") {
        return h("button", {
          type: "button",
          className: "pin-key pin-key-action",
          aria: { label: "Backspace" },
          onclick: () => {
            if (!machine.pad || machine.pad.busy || machine.waitLeft > 0) return;
            recordActivity();
            buffer.backspace();
          },
        }, "Back");
      }
      return h("button", {
        type: "button",
        className: "pin-key",
        onclick: () => {
          if (!machine.pad || machine.pad.busy || machine.waitLeft > 0) return;
          recordActivity();
          if (machine.isError) dispatch({ type: "message_set", message: "", isError: false });
          buffer.tapDigit(key);
        },
      }, key);
    });
    cancelBtn = h("button", {
      type: "button",
      className: "pin-cancel",
      onclick: () => dispatch({ type: "close_sub_pad", ok: false }),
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

  function syncOnline(): void {
    const isOnline = navigator.onLine;
    if (machine.online !== isOnline) {
      dispatch({ type: isOnline ? "online" : "offline" });
    }
  }

  async function runFetchState(purpose: "refresh" | "confirm_auth" | "boot"): Promise<void> {
    try {
      const response = await fetch("/api/till/state", {
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 401) {
        dispatch({ type: "state_removed", purpose });
        return;
      }
      if (response.status === 403) {
        const err = parseTillError(response.status, await response.json().catch(() => null));
        if (err.code === "not_a_till") {
          const hasSavedState = Boolean(await store.loadTillState().catch(() => undefined));
          dispatch({ type: "state_not_a_till", purpose, hasSavedState });
          return;
        }
        dispatch({ type: "state_failed", purpose, nowMs: Date.now() });
        return;
      }
      if (!response.ok) {
        dispatch({ type: "state_failed", purpose, nowMs: Date.now() });
        return;
      }
      const parsed = parseTillState(await response.json().catch(() => null));
      if (!parsed) {
        dispatch({ type: "state_failed", purpose, nowMs: Date.now() });
        return;
      }
      dispatch({ type: "state_answered", purpose, parsed, nowMs: Date.now() });
      if (pendingLoadActivityPromise) await pendingLoadActivityPromise;
    } catch {
      dispatch({ type: "state_failed", purpose, nowMs: Date.now() });
    } finally {
      if (purpose === "refresh" && !machine.refreshingState && resolveRefreshPromise) {
        const done = resolveRefreshPromise;
        resolveRefreshPromise = null;
        activeRefreshPromise = null;
        done();
      }
      if (purpose === "confirm_auth" && !machine.confirmingAuth && resolveConfirmPromise) {
        const done = resolveConfirmPromise;
        resolveConfirmPromise = null;
        activeConfirmPromise = null;
        done();
      }
      if (purpose === "boot" && resolveBootFetchPromise) {
        const done = resolveBootFetchPromise;
        resolveBootFetchPromise = null;
        activeBootFetchPromise = null;
        done();
      }
    }
  }

  async function runPostLock(seq: number | null): Promise<void> {
    try {
      const response = await fetch("/api/till/lock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(seq !== null ? { seq } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 401) {
        dispatch({ type: "lock_unauthorized" });
        return;
      }
      if (response.status === 403) {
        const body: unknown = await response.json().catch(() => null);
        if (parseTillError(response.status, body).code === "not_a_till") {
          dispatch({ type: "lock_unauthorized" });
        }
        return;
      }
      if (response.ok) {
        const parsed = parseTillState(await response.json().catch(() => null));
        dispatch({ type: "lock_answered", parsed, nowMs: Date.now() });
      }
    } catch {
      dispatch({ type: "lock_failed" });
    }
  }

  async function runVerifyOfflinePin(
    padId: number,
    pin: string,
    tillState: TillState,
    fromOnlineFallback: boolean,
  ): Promise<void> {
    const matched = await matchOfflinePin(pin, tillState).catch(() => null);
    dispatch({
      type: "offline_pin_checked",
      padId,
      matched,
      nowMs: Date.now(),
      fromOnlineFallback,
    });
  }

  async function runPostUnlock(padId: number, pin: string): Promise<void> {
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
      dispatch({ type: "unlock_timed_out", padId, nowMs: Date.now() }, { pin });
      if (pendingPinSubmissionPromise) await pendingPinSubmissionPromise;
      return;
    }
    try {
      const body: unknown = await response.json().catch(() => null);
      const err = parseTillError(response.status, body, response.headers.get("Retry-After"));
      const parsed = response.ok ? parseTillState(body) : null;
      dispatch({
        type: "unlock_answered",
        padId,
        ok: response.ok,
        status: response.status,
        parsed,
        err: response.ok ? null : err,
        nowMs: Date.now(),
      });
      if (activeConfirmPromise && (response.status === 401 || (response.status === 403 && err.code === "not_a_till"))) {
        await activeConfirmPromise;
      }
    } catch {
      dispatch({ type: "unlock_timed_out", padId, nowMs: Date.now() }, { pin });
      if (pendingPinSubmissionPromise) await pendingPinSubmissionPromise;
    }
  }

  async function runPostChangePin(padId: number, old_pin: string, pin: string): Promise<void> {
    try {
      const response = await fetch("/api/till/pin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ old_pin, pin }),
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      const headers = parseTillHeaders(response.headers);
      const body: unknown = await response.json().catch(() => null);
      const err = parseTillError(response.status, body, response.headers.get("Retry-After"));
      dispatch({
        type: "change_pin_answered",
        padId,
        ok: response.ok,
        status: response.status,
        err: response.ok ? null : err,
        headers,
        nowMs: Date.now(),
      });
      if (activeConfirmPromise && (response.status === 401 || (response.status === 403 && err.code === "not_a_till"))) {
        await activeConfirmPromise;
      }
    } catch {
      dispatch({ type: "change_pin_failed", padId, nowMs: Date.now() });
    }
  }

  async function runSubmitApproval(
    padId: number,
    pin: string,
    handler: (pin: string) => Promise<ApprovalSubmitResult>,
  ): Promise<void> {
    try {
      const result = await handler(pin);
      dispatch({
        type: "approval_answered",
        padId,
        ok: result.ok,
        ...(result.close !== undefined ? { close: result.close } : {}),
        ...(result.pinError !== undefined ? { pinError: result.pinError } : {}),
        nowMs: Date.now(),
      });
    } catch {
      dispatch({ type: "approval_failed", padId, nowMs: Date.now() });
    }
  }

  function runEffects(effects: TillEffect[], ctx?: EffectContext): void {
    for (const effect of effects) {
      switch (effect.type) {
        case "persist_till_state":
          void store.saveTillState(effect.state).catch(() => {});
          break;
        case "persist_till_state_and_locked":
          void store.saveTillStateAndLocked(effect.state, effect.locked).catch(() => {});
          break;
        case "persist_locked_here":
          void store.setLockedHere(effect.locked).catch(() => {});
          break;
        case "clear_till_state":
          void store.clearTillState().catch(() => {});
          break;
        case "persist_offline_tries":
          void store.saveOfflinePinTries(effect.tries).catch(() => {});
          break;
        case "persist_last_activity":
          void store.saveLastActivity(effect.atMs).catch(() => {});
          break;
        case "load_last_activity": {
          const p = store
            .loadLastActivity()
            .catch(() => undefined)
            .then((savedAt) => {
              dispatch({
                type: "persisted_activity_loaded",
                purpose: effect.purpose,
                savedAt,
                nowMs: Date.now(),
              });
            })
            .finally(() => {
              if (pendingLoadActivityPromise === p) pendingLoadActivityPromise = null;
            });
          pendingLoadActivityPromise = p;
          break;
        }
        case "persist_dismiss_notice":
          void store.dismissRefundNotice(effect.refundId).catch(() => {});
          break;
        case "fetch_state": {
          if (effect.purpose === "refresh") {
            if (!activeRefreshPromise) {
              activeRefreshPromise = new Promise<void>((resolve) => {
                resolveRefreshPromise = resolve;
              });
            }
          } else if (effect.purpose === "confirm_auth") {
            if (!activeConfirmPromise) {
              activeConfirmPromise = new Promise<void>((resolve) => {
                resolveConfirmPromise = resolve;
              });
            }
          } else if (effect.purpose === "boot") {
            if (!activeBootFetchPromise) {
              activeBootFetchPromise = new Promise<void>((resolve) => {
                resolveBootFetchPromise = resolve;
              });
            }
          }
          void runFetchState(effect.purpose);
          break;
        }
        case "post_lock":
          void runPostLock(effect.seq);
          break;
        case "post_unlock":
          if (ctx?.pin !== undefined) {
            pendingPinSubmissionPromise = runPostUnlock(effect.padId, ctx.pin);
          }
          break;
        case "verify_offline_pin":
          if (ctx?.pin !== undefined) {
            pendingPinSubmissionPromise = runVerifyOfflinePin(
              effect.padId,
              ctx.pin,
              effect.tillState,
              effect.fromOnlineFallback,
            );
          }
          break;
        case "post_change_pin":
          if (ctx?.pin !== undefined && ctx.oldPin !== undefined) {
            pendingPinSubmissionPromise = runPostChangePin(effect.padId, ctx.oldPin, ctx.pin);
          }
          break;
        case "submit_approval":
          if (ctx?.pin !== undefined && approvalSubmitHandler) {
            pendingPinSubmissionPromise = runSubmitApproval(effect.padId, ctx.pin, approvalSubmitHandler);
          }
          break;
        case "start_wait_timer":
          clearWaitTimer();
          waitTimer = setInterval(() => dispatch({ type: "wait_tick" }), 1000);
          break;
        case "stop_wait_timer":
          clearWaitTimer();
          break;
        case "start_pending_lock_timer":
          if (pendingLockTimer === undefined) {
            pendingLockTimer = setInterval(
              () => dispatch({ type: "pending_lock_tick", nowMs: Date.now() }),
              PENDING_LOCK_MS,
            );
          }
          break;
        case "stop_pending_lock_timer":
          clearPendingLockTimer();
          break;
        case "reset_buffer":
          buffer.reset(effect.length);
          break;
        case "render_pad":
          renderPadState();
          break;
        case "render_top_bar":
          renderTopBar();
          break;
        case "render_notices":
          options.onNoticesChange?.(machine.notices, isLocked());
          break;
        case "focus_pad_heading":
          headingEl?.focus();
          break;
        case "announce":
          announce(effect.message);
          break;
        case "alert":
          alertUser(effect.message);
          break;
        case "notify_change":
          options.onChange();
          break;
        case "notify_lock_waiting":
          options.onLockWaitingChange?.(effect.waiting);
          break;
        case "notify_till_removed":
          options.onTillRemoved();
          break;
        case "notify_close_pad":
          options.onClosePad();
          break;
        case "resolve_approval": {
          const resolve = approvalResolve;
          approvalResolve = null;
          approvalSubmitHandler = null;
          resolve?.(effect.ok);
          break;
        }
        case "clear_pending_pins":
          pendingOldPin = null;
          pendingNewPin = null;
          break;
      }
    }
  }

  function recordActivity(immediate = false): void {
    dispatch({ type: "activity", nowMs: Date.now(), immediate });
  }

  function refreshState(): Promise<void> {
    if (!navigator.onLine) {
      if (machine.online) dispatch({ type: "offline" });
      return Promise.resolve();
    }
    if (!machine.online) dispatch({ type: "online" });
    else dispatch({ type: "refresh_state" });
    return activeRefreshPromise ?? Promise.resolve();
  }

  function confirmUnauthorized(): Promise<void> {
    dispatch({ type: "confirm_unauthorized" });
    return activeConfirmPromise ?? Promise.resolve();
  }

  function observeHeaders(headers: TillHeaders): void {
    if (navigator.onLine && !machine.online) dispatch({ type: "online" });
    else if (!navigator.onLine && machine.online) dispatch({ type: "offline" });
    dispatch({ type: "headers_seen", headers });
  }

  async function handlePinSubmit(pin: string): Promise<void> {
    const current = machine.pad;
    if (!current || current.busy || machine.waitLeft > 0) return;
    const nowMs = Date.now();
    if (current.mode.kind === "unlock") {
      if (navigator.onLine !== machine.online) {
        dispatch({ type: navigator.onLine ? "online" : "offline" });
      }
      pendingPinSubmissionPromise = null;
      dispatch({ type: "unlock_sent", nowMs }, { pin });
      if (pendingPinSubmissionPromise) await pendingPinSubmissionPromise;
      return;
    }
    if (current.mode.kind === "change") {
      recordActivity();
      if (!navigator.onLine) {
        if (machine.online) dispatch({ type: "offline" });
        dispatch({ type: "change_pin_sent", padId: current.id, nowMs });
        return;
      }
      if (!machine.online) dispatch({ type: "online" });
      if (current.mode.step === "old") {
        pendingOldPin = pin;
        pendingNewPin = null;
        dispatch({ type: "change_pin_step", padId: current.id, step: "new", nowMs });
        announce("Enter your new PIN.");
        return;
      }
      if (current.mode.step === "new") {
        pendingNewPin = pin;
        dispatch({ type: "change_pin_step", padId: current.id, step: "confirm", nowMs });
        announce("Enter your new PIN again.");
        return;
      }
      if (pin !== pendingNewPin) {
        pendingNewPin = null;
        dispatch({
          type: "change_pin_step",
          padId: current.id,
          step: "new",
          message: "Those were different. Choose your new PIN again.",
          isError: true,
          nowMs,
        });
        return;
      }
      const oldPin = pendingOldPin ?? "";
      pendingPinSubmissionPromise = null;
      dispatch({ type: "change_pin_sent", padId: current.id, nowMs }, { oldPin, pin });
      if (pendingPinSubmissionPromise) await pendingPinSubmissionPromise;
      return;
    }
    if (navigator.onLine !== machine.online) {
      dispatch({ type: navigator.onLine ? "online" : "offline" });
    }
    pendingPinSubmissionPromise = null;
    dispatch({ type: "approval_sent", padId: current.id, nowMs }, { pin });
    if (pendingPinSubmissionPromise) await pendingPinSubmissionPromise;
  }

  function lock(): void {
    syncOnline();
    dispatch({ type: "lock", nowMs: Date.now() });
  }

  function onRefundSent(): void {
    dispatch({ type: "refund_sent" });
  }

  function onRefundRequestSettled(): void {
    dispatch({ type: "refund_settled", nowMs: Date.now() });
  }

  function onRefundRefused(): void {
    dispatch({ type: "refund_refused", nowMs: Date.now() });
  }

  function openChangePin(): void {
    syncOnline();
    dispatch({ type: "change_pin_open", nowMs: Date.now() });
  }

  function requestApproval(submit: (pin: string) => Promise<ApprovalSubmitResult>): Promise<boolean> {
    if (machine.mode !== "pins_off" && (machine.mode !== "trusted" || !machine.session)) {
      return Promise.resolve(false);
    }
    syncOnline();
    if (machine.session?.offline || !machine.online) {
      dispatch({ type: "approval_open", nowMs: Date.now() });
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      approvalResolve = resolve;
      approvalSubmitHandler = submit;
      dispatch({ type: "approval_open", nowMs: Date.now() });
    });
  }

  function handleKeydown(event: KeyboardEvent): boolean {
    if (!machine.pad) {
      recordActivity();
      return false;
    }
    if (event.ctrlKey || event.altKey || event.metaKey) return true;
    const key = event.key;
    if (key === "Escape") {
      if (machine.pad.mode.kind !== "unlock") {
        event.preventDefault();
        dispatch({ type: "close_sub_pad", ok: false });
      }
      return true;
    }
    if (key === "Backspace") {
      event.preventDefault();
      if (!machine.pad.busy && machine.waitLeft === 0) buffer.backspace();
      return true;
    }
    const digit = digitKey(key);
    if (digit !== null) {
      event.preventDefault();
      if (!machine.pad.busy && machine.waitLeft === 0) {
        if (machine.isError) dispatch({ type: "message_set", message: "", isError: false });
        buffer.typeDigit(digit);
      }
      return true;
    }
    if (key === "Tab" || key === "Enter") {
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
    get mode() { return machine.mode; },
    get state() { return machine.tillState; },
    get session() { return machine.session; },
    get locked() { return isLocked(); },
    get padOpen() { return machine.pad !== null; },
    get lockedHere() { return machine.lockedHere; },
    get seenSeq() { return machine.seenSeq; },
    get notices() { return machine.notices; },
    isLockWaiting: (): boolean => machine.lockWaiting,
    isRefundInFlight: (): boolean => machine.refundInFlight,
    /** The signed-in person's id when on a trusted till with PINs on, else null. */
    staffId: (): string | null => (machine.mode === "trusted" && machine.session ? machine.session.staff.id : null),
    isTrustedTill: (): boolean => machine.mode === "trusted" || machine.mode === "pins_off",
    isOfflinePin: (): boolean => machine.mode === "trusted" && machine.session?.offline === true,

    async boot(): Promise<void> {
      const [saved, tries, activity, savedLockedHere] = await Promise.all([
        store.loadTillState().catch(() => undefined),
        store.loadOfflinePinTries().catch(() => undefined),
        store.loadLastActivity().catch(() => undefined),
        store.loadLockedHere().catch(() => false),
      ]);
      lockButton().onclick = () => lock();
      changePinButton().onclick = () => openChangePin();
      dispatch({
        type: "boot",
        saved,
        tries,
        activity,
        savedLockedHere,
        online: navigator.onLine,
        nowMs: Date.now(),
      });
      if (activeBootFetchPromise) await activeBootFetchPromise;
    },

    lock,
    onRefundSent,
    onRefundRequestSettled,
    onRefundRefused,
    openChangePin,
    requestApproval,
    refreshState,
    confirmUnauthorized,
    observeHeaders,
    recordActivity,
    handleKeydown,
    setOnline(online: boolean): void {
      dispatch({ type: online ? "online" : "offline" });
    },
    setNotices(notices: readonly RefundNotice[]): void {
      dispatch({ type: "notices_loaded", notices });
    },
    recordNotice(notice: RefundNotice): void {
      dispatch({ type: "notice_recorded", notice });
    },
    dismissNotice(refundId: string): void {
      dispatch({ type: "notice_dismissed", refundId });
    },
    async checkAutoLock(): Promise<void> {
      dispatch({
        type: "lock_context_changed",
        lockContext: options.canLockNow(),
        hasOpenSale: options.hasOpenSale(),
        hasOpenRefund: options.hasOpenRefund(),
        nowMs: Date.now(),
      });
      pendingLoadActivityPromise = null;
      dispatch({ type: "quiet_time", nowMs: Date.now() });
      if (pendingLoadActivityPromise) await pendingLoadActivityPromise;
    },
    onServerLocked(msg?: string, info?: LockedResponseInfo): void {
      syncOnline();
      dispatch({
        type: "server_locked",
        ...(msg !== undefined ? { message: msg } : {}),
        ...(info !== undefined ? { info } : {}),
        nowMs: Date.now(),
      });
    },
    onNeedsReauth(): void {
      syncOnline();
      dispatch({ type: "needs_reauth", nowMs: Date.now() });
    },
    onSaleStateChanged(): void {
      dispatch({
        type: "sale_state_changed",
        lockContext: options.canLockNow(),
        hasOpenSale: options.hasOpenSale(),
        hasOpenRefund: options.hasOpenRefund(),
        nowMs: Date.now(),
      });
    },
  };
}

export type PinScreen = ReturnType<typeof createPinScreen>;
