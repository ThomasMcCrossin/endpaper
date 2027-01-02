import {
  canAutoLock, createPinKeyBuffer, digitKey, EMPTY_OFFLINE_TRIES, isAutoLockDue, matchOfflinePin, nextOfflineTries,
  OFFLINE_APPROVAL_MESSAGE, OFFLINE_CHANGE_PIN_MESSAGE, OFFLINE_REAUTH_MESSAGE, parseTillError, parseTillHeaders,
  parseTillState, remainingWaitSeconds, SALE_OPEN_PIN_MESSAGE, waitMessage, type NumberedTillState,
  type OfflinePinTries, type PinSession, type TillApiError, type TillHeaders, type TillMode,
} from "../pin-pad.ts";
import type { PosStore } from "../store.ts";
import type { TillState } from "../till-state.ts";
import { byId, h } from "./dom.ts";
export interface ApprovalSubmitResult { ok: boolean; pinError?: TillApiError; close?: boolean; }
export interface PinScreenOptions {
  store: PosStore;
  hasOpenSale: () => boolean;
  hasOpenRefund: () => boolean;
  canLockNow: () => { cardOpen: boolean; hasPartPayment: boolean; unfinishedRefundOnScreen: boolean };
  announce: (message: string) => void;
  alertUser: (message: string) => void;
  onChange: () => void;
  onTillRemoved: () => void;
  onClosePad: () => void;
  onReload?: () => void;
}
type PadMode =
  | { kind: "unlock" }
  | { kind: "change"; step: "old" | "new" | "confirm" }
  | { kind: "approve"; submit: (pin: string) => Promise<ApprovalSubmitResult> };
type Session = PinSession & { offlineHash?: string };
const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "clear", "0", "back"] as const;
const REQUEST_TIMEOUT_MS = 10_000;
export function createPinScreen(options: PinScreenOptions) {
  const { store, announce, alertUser } = options;
  let mode: TillMode = "legacy";
  let tillState: TillState | null = null;
  let session: Session | null = null;
  let pad: PadMode | null = null;
  let busy = false;
  let busyText = "";
  let message = "";
  let isError = false;
  let waitLeft = 0;
  let waitTimer: unknown;
  let pendingOldPin: string | null = null;
  let pendingNewPin: string | null = null;
  let offlineTries: OfflinePinTries = EMPTY_OFFLINE_TRIES;
  let lastActivityAt: number | undefined;
  let approvalResolve: ((ok: boolean) => void) | null = null;
  let dead = false;
  let ready = false;
  let padAbort: AbortController | null = null;
  const pinScreen = () => byId("pin-screen");
  const appRoot = () => byId("app");
  const staffInfo = () => byId("staff-info");
  const staffName = () => byId("staff-name");
  const changePinButton = () => byId("change-pin-button");
  const lockButton = () => byId<HTMLButtonElement>("lock-button");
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
      if (dead) return;
      setMessage("That looked like a barcode. Type your PIN on the pad.", true);
      announce("Barcode ignored. Type your PIN on the pad.");
    },
  });
  function plain(text?: string): void {
    if (dead) return;
    const box = document.getElementById("window-lock");
    if (text !== undefined) {
      appRoot().hidden = true;
      pinScreen().hidden = true;
      alertUser(text);
    }
    if (box) { box.hidden = text === undefined; box.textContent = text ?? ""; }
  }
  function clearWaitTimer(): void {
    if (waitTimer === undefined) return;
    clearInterval(waitTimer as ReturnType<typeof setInterval>);
    waitTimer = undefined;
  }
  function abortPadRequest(): void {
    if (!padAbort) return;
    padAbort.abort();
    padAbort = null;
  }
  function stopWait(): void { clearWaitTimer(); waitLeft = 0; }
  function idle(): void {
    busy = false;
    busyText = "";
  }
  function refreshUi(): void {
    renderPadState();
    renderTopBar();
    options.onChange();
  }
  function reloadPage(): void {
    type Location = { reload?: () => void };
    const scope = globalThis as { location?: Location; window?: { location?: Location } };
    const where = scope.location ?? scope.window?.location;
    try { where?.reload?.(); } catch { /* Page is torn down. */ }
  }
  function lockAndReload(seq: number | null, beforeReload?: () => Promise<unknown>): void {
    if (dead) return;
    dead = true;
    abortPadRequest();
    stopWait();
    const resolve = approvalResolve;
    approvalResolve = null;
    resolve?.(false);
    session = null;
    pad = null;
    for (const id of ["app", "print"]) {
      const el = document.getElementById(id);
      if (el) { el.replaceChildren(); el.innerHTML = ""; }
    }
    const app = document.getElementById("app");
    if (app) app.hidden = true;
    if (document.getElementById("pin-screen")) document.getElementById("pin-screen")!.hidden = true;
    const finish = () => {
      const go = () => { options.onReload?.(); reloadPage(); };
      if (navigator.onLine) { postLock(seq, true); go(); return; }
      const sw = (navigator as Navigator & { serviceWorker?: { controller?: unknown } }).serviceWorker;
      if (sw?.controller) { go(); return; }
      const box = document.getElementById("window-lock");
      if (box) { box.textContent = "Locked. Reconnect to continue."; box.hidden = false; }
      let fired = false;
      window.addEventListener("online", () => { if (!fired) { fired = true; go(); } }, { once: true });
    };
    if (beforeReload) {
      void beforeReload().catch(() => {}).finally(finish);
      return;
    }
    finish();
  }
  function postLock(seq: number | null, keepalive = false): void {
    if (!navigator.onLine) return;
    const init: RequestInit = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(seq !== null ? { seq } : {}),
      redirect: "manual",
      ...(keepalive ? { keepalive: true } : {}),
    };
    void fetch("/api/till/lock", init).catch(() => {});
  }
  function startWait(seconds: number): void {
    clearWaitTimer();
    waitLeft = Math.max(1, Math.ceil(seconds));
    renderPadState();
    announce(waitMessage(waitLeft));
    waitTimer = setInterval(() => {
      if (dead) { clearWaitTimer(); return; }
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
    if (dead) return;
    message = text;
    isError = error;
    if (errorEl) {
      const next = error ? text : "";
      if (next !== "" && errorEl.textContent === next) { errorEl.textContent = ""; void errorEl.offsetHeight; }
      errorEl.textContent = next;
    }
    if (statusEl) statusEl.textContent = busy ? busyText : !error ? text : "";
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
    if (dead) return;
    const show = mode === "trusted" && session !== null;
    staffInfo().hidden = !show;
    lockButton().hidden = !show;
    changePinButton().hidden = !show;
    lockButton().disabled = show && !canAutoLock(options.canLockNow());
    staffName().textContent = show ? (session!.offline ? `${session!.staff.name} (offline)` : session!.staff.name) : "";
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
    return { heading: "Enter your PIN", note: notes.join(" ") };
  }
  function renderPadState(): void {
    if (dead) return;
    const screen = pinScreen();
    if (!pad) { screen.hidden = true; appRoot().hidden = false; return; }
    appRoot().hidden = true;
    screen.hidden = false;
    screen.setAttribute("aria-busy", busy ? "true" : "false");
    const { heading, note } = padHeadingAndNote();
    if (headingEl) headingEl.textContent = heading;
    if (noteEl) { noteEl.textContent = note; noteEl.hidden = note === ""; }
    if (waitEl) { waitEl.textContent = waitLeft > 0 ? waitMessage(waitLeft) : ""; waitEl.hidden = waitLeft <= 0; }
    if (errorEl) errorEl.textContent = isError ? message : "";
    if (statusEl) statusEl.textContent = busy ? busyText : !isError ? message : "";
    if (cancelBtn) { cancelBtn.hidden = pad.kind === "unlock"; cancelBtn.disabled = busy; }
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
      const clear = key === "clear";
      const back = key === "back";
      return h("button", {
        type: "button",
        className: clear || back ? "pin-key pin-key-action" : "pin-key",
        ...(back ? { aria: { label: "Backspace" } } : {}),
        onclick: () => {
          if (dead || busy || waitLeft > 0) return;
          recordActivity();
          if (clear) { buffer.reset(); setMessage("", false); }
          else if (back) buffer.backspace();
          else { if (isError) setMessage("", false); buffer.tapDigit(key); }
        },
      }, clear ? "Clear" : back ? "Back" : key);
    });
    cancelBtn = h("button", { type: "button", className: "pin-cancel", onclick: () => closeSubPad(false) }, "Cancel");
    screen.replaceChildren(h("div", { className: "pin-card" },
      headingEl, noteEl, dotsEl, dotCountEl, errorEl, waitEl, statusEl,
      h("div", { className: "pin-grid" }, ...keyButtons), h("div", { className: "pin-footer" }, cancelBtn)));
  }
  function openPad(next: PadMode): void {
    if (dead) return;
    if (!headingEl) buildPadDom();
    pad = next;
    idle();
    setMessage("", false);
    buffer.reset(tillState?.pin_length ?? 6);
    const activeWait = remainingWaitSeconds(offlineTries, Date.now());
    if (activeWait > 0 && next.kind === "unlock" && !navigator.onLine) startWait(activeWait);
    else stopWait();
    renderPadState();
    renderTopBar();
    headingEl?.focus();
  }
  function closeSubPad(ok: boolean): void {
    if (dead) return;
    const resolve = approvalResolve;
    approvalResolve = null;
    pendingOldPin = null;
    pendingNewPin = null;
    abortPadRequest();
    buffer.reset(tillState?.pin_length ?? 6);
    idle();
    setMessage("", false);
    pad = null;
    stopWait();
    renderPadState();
    renderTopBar();
    options.onClosePad();
    resolve?.(ok);
  }
  function changeStep(step: "old" | "new" | "confirm", said = ""): void {
    if (step === "old") pendingOldPin = pendingNewPin = null;
    else if (step === "new") pendingNewPin = null;
    pad = { kind: "change", step };
    buffer.reset();
    setMessage(said, said !== "");
    renderPadState();
  }
  function recordActivity(_immediate = false): void {
    if (!dead && mode === "trusted" && session !== null) lastActivityAt = Date.now();
  }
  async function applyState(next: NumberedTillState, headers?: TillHeaders): Promise<void> {
    if (dead) return;
    if (headers?.till_id && next.till_id !== headers.till_id) {
      if (session) lockAndReload(headers.seq ?? next.seq);
      return;
    }
    const knownTill = tillState?.till_id;
    const tillChanged = Boolean(knownTill && next.till_id !== knownTill);
    const staleHeader = headers?.seq !== null && headers?.seq !== undefined && headers.seq > next.seq;
    if (tillChanged) {
      if (session) {
        lockAndReload(headers?.seq ?? next.seq, async () => {
          await store.clearTillState();
          if (!staleHeader) await store.saveTillState({ ...next, signed_in: null });
        });
        return;
      }
      if (staleHeader) {
        if (ready && (mode === "pins_off" || mode === "legacy")) {
          lockAndReload(headers!.seq, () => store.clearTillState());
          return;
        }
        abortPadRequest();
        offlineTries = EMPTY_OFFLINE_TRIES;
        stopWait();
        tillState = null;
        await store.clearTillState().catch(() => {});
        return;
      }
      if (next.pins && ready && (mode === "pins_off" || mode === "legacy")) {
        lockAndReload(next.seq, async () => {
          await store.clearTillState();
          await store.saveTillState({ ...next, signed_in: null });
        });
        return;
      }
      abortPadRequest();
      offlineTries = EMPTY_OFFLINE_TRIES;
      stopWait();
      tillState = null;
      await store.clearTillState().catch(() => {});
      if (dead) return;
    }
    if (staleHeader) {
      if (session && !session.offline) lockAndReload(headers!.seq);
      return;
    }
    if (tillState?.seq !== undefined && next.seq < tillState.seq) return;
    const oldLength = tillState?.pin_length;
    const wasReady = ready;
    if (session?.offline) {
      const row = next.offline.find((entry) => entry.staff_id === session!.staff.id);
      const valid = next.pins && row !== undefined && row.hash.toLowerCase() === session.offlineHash?.toLowerCase() &&
        (!tillState ||
          (next.pin_length === tillState.pin_length && (!tillState.till_id || next.till_id === tillState.till_id)));
      if (!valid) { lockAndReload(next.seq); return; }
      tillState = next;
      await store.saveTillState({ ...next, signed_in: null }).catch(() => {});
      if (dead) return;
      plain();
      options.onChange();
      return;
    }
    if (session) {
      const who = next.signed_in;
      const samePerson =
        who !== null &&
        who.id === session.staff.id &&
        who.name === session.staff.name &&
        who.may_approve === session.staff.may_approve;
      const sameSettings =
        tillState !== null &&
        next.pins === tillState.pins &&
        next.pin_length === tillState.pin_length &&
        next.lock_minutes === tillState.lock_minutes &&
        next.till === tillState.till &&
        next.till_id === tillState.till_id;
      if (!samePerson || next.seq > (tillState?.seq ?? -1) || !sameSettings) { lockAndReload(next.seq); return; }
      tillState = next;
      return;
    }
    if (next.pins && wasReady && (mode === "pins_off" || mode === "legacy")) { lockAndReload(next.seq); return; }
    tillState = next;
    await store.saveTillState({ ...next, signed_in: null }).catch(() => {});
    if (dead) return;
    ready = true;
    plain();
    if (!next.pins) {
      if (mode !== "pins_off") pad = null;
      mode = "pins_off";
      stopWait();
      refreshUi();
      return;
    }
    mode = "trusted";
    if (tillChanged || !pad || pad.kind !== "unlock") openPad({ kind: "unlock" });
    else {
      if (oldLength !== next.pin_length) buffer.reset(next.pin_length);
      renderPadState();
    }
    renderTopBar();
    if (next.signed_in !== null) postLock(next.seq);
    options.onChange();
  }
  async function removeTillLocally(): Promise<void> {
    if (dead) return;
    await store.clearTillState().catch(() => {});
    if (dead) return;
    mode = "legacy";
    ready = true;
    tillState = null;
    session = null;
    pad = null;
    offlineTries = EMPTY_OFFLINE_TRIES;
    stopWait();
    plain();
    refreshUi();
    options.onTillRemoved();
  }
  async function tillGone(seq: number | null): Promise<void> {
    if (dead) return;
    if (!session) { await removeTillLocally(); return; }
    await store.clearTillState().catch(() => {});
    if (!dead) lockAndReload(seq);
  }
  function showUnreachable(): void {
    if (!dead) { ready = false; plain("The server could not be reached. Connect to start this till."); }
  }
  async function fetchState(): Promise<"ok" | "not_a_till" | "removed" | "offline"> {
    if (dead) return "offline";
    const failed = () => { if (!dead && !tillState && !ready) showUnreachable(); return "offline" as const; };
    try {
      const response = await fetch("/api/till/state", {
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (dead) return "offline";
      if (response.status === 401) { await tillGone(tillState?.seq ?? null); return "removed"; }
      const headers = parseTillHeaders(response.headers);
      if (response.status === 403 || response.status === 404) {
        if (
          response.status === 403 &&
          parseTillError(403, await response.json().catch(() => null)).code !== "not_a_till"
        ) {
          return failed();
        }
        if (dead) return "not_a_till";
        await tillGone(headers.seq ?? tillState?.seq ?? null);
        return "not_a_till";
      }
      if (!response.ok) return failed();
      const parsed = parseTillState(await response.json().catch(() => null));
      if (dead) return "offline";
      if (!parsed) return failed();
      await applyState(parsed, headers);
      return "ok";
    } catch { return failed(); }
  }
  function refreshState(): Promise<void> {
    return dead || !navigator.onLine ? Promise.resolve() : fetchState().then(() => {});
  }
  function confirmUnauthorized(): Promise<void> {
    return dead || (mode !== "trusted" && mode !== "pins_off") ? Promise.resolve() : fetchState().then(() => {});
  }
  function observeHeaders(headers: TillHeaders): void {
    if (dead || (headers.seq === null && headers.till_id === null)) return;
    const changedTill = Boolean(headers.till_id !== null && tillState?.till_id && headers.till_id !== tillState.till_id);
    const newer = headers.seq !== null && (tillState?.seq === undefined || headers.seq > tillState.seq);
    if (!changedTill && !newer) return;
    if (session && !session.offline) {
      if (changedTill) lockAndReload(headers.seq ?? null, () => store.clearTillState());
      else lockAndReload(headers.seq ?? tillState?.seq ?? null);
    }
    else void refreshState();
  }
  async function unlockOffline(pin: string): Promise<void> {
    if (dead) return;
    if (!tillState) { setMessage("Cannot check PIN offline on this device.", true); buffer.reset(); return; }
    const activeWait = remainingWaitSeconds(offlineTries, Date.now());
    if (activeWait > 0) { buffer.reset(); startWait(activeWait); return; }
    busy = true;
    busyText = "Checking PIN offline…";
    renderPadState();
    const matched = await matchOfflinePin(pin, tillState).catch(() => null);
    if (dead) return;
    idle();
    const step = nextOfflineTries(offlineTries, Date.now(), matched !== null);
    offlineTries = step.tries;
    await store.saveOfflinePinTries(offlineTries).catch(() => {});
    if (dead) return;
    if (step.blocked) { buffer.reset(); startWait(step.waitSeconds); return; }
    if (matched) {
      session = { staff: matched.person, offline: true, offlineHash: matched.hash };
      pad = null;
      stopWait();
      buffer.reset();
      recordActivity(true);
      refreshUi();
      announce(`Signed in offline as ${matched.person.name}. Sales only.`);
      options.onClosePad();
      return;
    }
    buffer.reset();
    const waitAfter = remainingWaitSeconds(offlineTries, Date.now());
    if (waitAfter > 0) { startWait(waitAfter); return; }
    setMessage("That PIN is not right.", true);
    renderPadState();
  }
  function requestTimedOut(): void {
    buffer.reset(tillState?.pin_length ?? 6);
    idle();
    setMessage("The server did not answer. Try again.", true);
    renderPadState();
  }
  function padRequest(url: string, init: RequestInit): Promise<Response | "failed" | "stale" | "timeout" | null> {
    abortPadRequest();
    const controller = new AbortController();
    padAbort = controller;
    let timedOut = false;
    const timer = setTimeout(() => {
      if (padAbort !== controller) return;
      timedOut = true;
      controller.abort();
      padAbort = null;
      if (!dead) requestTimedOut();
    }, REQUEST_TIMEOUT_MS);
    return fetch(url, { ...init, signal: controller.signal }).then(
      (response) => (dead ? null : timedOut || padAbort !== controller ? "stale" : response),
      (error) => {
        if (dead) return null;
        if (timedOut || padAbort !== controller) return "stale";
        return error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")
          ? "timeout"
          : "failed";
      },
    ).finally(() => { clearTimeout(timer); if (padAbort === controller) padAbort = null; });
  }
  async function submitUnlock(pin: string): Promise<void> {
    if (dead) return;
    if (!navigator.onLine) { await unlockOffline(pin); return; }
    busy = true;
    busyText = "Checking PIN…";
    setMessage("", false);
    renderPadState();
    const response = await padRequest("/api/till/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin }),
      redirect: "manual",
    });
    if (dead || response === "stale") return;
    idle();
    if (response === "timeout") return requestTimedOut();
    if (response === null) { renderPadState(); return; }
    if (response === "failed") { await unlockOffline(pin); return; }
    const headers = parseTillHeaders(response.headers);
    const body: unknown = await response.json().catch(() => null);
    if (dead) return;
    if (response.status === 401) { buffer.reset(); await confirmUnauthorized(); renderPadState(); return; }
    if (response.ok) {
      const parsed = parseTillState(body);
      if (!parsed || (!parsed.signed_in && parsed.pins)) {
        buffer.reset();
        setMessage("Could not read the till reply. Try again.", true);
        renderPadState();
        return;
      }
      const headerMismatch = headers.till_id !== null && headers.till_id !== parsed.till_id;
      const tillChanged = Boolean(tillState?.till_id && parsed.till_id !== tillState.till_id);
      if (tillChanged && !headerMismatch) {
        buffer.reset();
        await applyState(parsed, headers);
        return;
      }
      const stale = headerMismatch ||
        (headers.seq !== null && headers.seq > parsed.seq) ||
        (tillState?.seq !== undefined && parsed.seq < tillState.seq);
      if (stale) { buffer.reset(); renderPadState(); void refreshState(); return; }
      tillState = parsed;
      if (!parsed.pins) {
        mode = "pins_off";
        ready = true;
        pad = null;
        await store.saveTillState({ ...parsed, signed_in: null }).catch(() => {});
        if (dead) return;
        refreshUi();
        options.onClosePad();
        return;
      }
      session = { staff: parsed.signed_in!, offline: false };
      pad = null;
      stopWait();
      buffer.reset();
      await store.saveTillState({ ...parsed, signed_in: null }).catch(() => {});
      if (dead) return;
      recordActivity(true);
      refreshUi();
      announce(`Signed in as ${parsed.signed_in!.name}.`);
      options.onClosePad();
      return;
    }
    const err = parseTillError(response.status, body, response.headers.get("Retry-After"));
    buffer.reset();
    if (response.status === 403 && err.code === "not_a_till") { await confirmUnauthorized(); return; }
    if (err.code === "pins_off") { await refreshState(); return; }
    observeHeaders(headers);
    if (dead) return;
    if (err.code === "pin_wait" || err.waitSeconds !== undefined) { startWait(err.waitSeconds ?? 30); return; }
    setMessage(err.message, true);
    renderPadState();
  }
  async function submitChangePin(pin: string): Promise<void> {
    if (dead || !pad || pad.kind !== "change") return;
    if (!navigator.onLine) { changeStep("old", OFFLINE_CHANGE_PIN_MESSAGE); return; }
    if (pad.step === "old") { pendingOldPin = pin; changeStep("new"); return; }
    if (pad.step === "new") { pendingNewPin = pin; changeStep("confirm"); return; }
    if (pin !== pendingNewPin) { changeStep("new", "Those were different. Choose your new PIN again."); return; }
    busy = true;
    busyText = "Saving new PIN…";
    setMessage("", false);
    renderPadState();
    const response = await padRequest("/api/till/pin", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ old_pin: pendingOldPin ?? "", pin }), redirect: "manual",
    });
    if (dead || response === "stale") return;
    idle();
    if (response === "timeout") return requestTimedOut();
    if (response === null) { renderPadState(); return; }
    if (response === "failed") { changeStep("old", OFFLINE_CHANGE_PIN_MESSAGE); return; }
    const headers = parseTillHeaders(response.headers);
    const body: unknown = await response.json().catch(() => null);
    if (dead) return;
    if (response.status === 401) { changeStep("old"); await confirmUnauthorized(); return; }
    if (response.ok) {
      if (
        tillState &&
        (headers.till_id === null || !tillState.till_id || headers.till_id === tillState.till_id) &&
        headers.seq !== null &&
        (tillState.seq === undefined || headers.seq > tillState.seq)
      ) {
        tillState = { ...tillState, seq: headers.seq };
      }
      closeSubPad(true);
      announce("Your PIN is changed.");
      void refreshState();
      return;
    }
    const err = parseTillError(response.status, body, response.headers.get("Retry-After"));
    if (response.status === 403 && err.code === "not_a_till") {
      changeStep("old");
      await confirmUnauthorized();
      return;
    }
    observeHeaders(headers);
    if (dead) return;
    if (response.status === 429 && err.code === "pin_wait") {
      changeStep("old");
      startWait(err.waitSeconds ?? 30);
      return;
    }
    if (err.code === "pin_taken" || err.code === "invalid") changeStep("new", err.message);
    else changeStep("old", err.message);
    if (err.waitSeconds !== undefined) startWait(err.waitSeconds);
  }
  async function submitApproval(pin: string): Promise<void> {
    if (dead || !pad || pad.kind !== "approve") return;
    if (!navigator.onLine) { buffer.reset(); setMessage(OFFLINE_APPROVAL_MESSAGE, true); renderPadState(); return; }
    const handler = pad.submit;
    abortPadRequest();
    const controller = new AbortController();
    padAbort = controller;
    const timer = setTimeout(() => {
      if (padAbort !== controller) return;
      controller.abort();
      padAbort = null;
      if (!dead) requestTimedOut();
    }, REQUEST_TIMEOUT_MS);
    busy = true;
    busyText = "Checking approval…";
    setMessage("", false);
    renderPadState();
    const result = await Promise.resolve().then(() => handler(pin)).catch(() => null);
    clearTimeout(timer);
    if (dead || padAbort !== controller) return;
    padAbort = null;
    idle();
    if (!result) { setMessage("That PIN did not work. Try again.", true); renderPadState(); return; }
    if (result.ok) { closeSubPad(true); return; }
    buffer.reset();
    if (result.close) { closeSubPad(false); return; }
    if (result.pinError) {
      if (result.pinError.code === "pin_wait" || result.pinError.waitSeconds !== undefined) {
        return startWait(result.pinError.waitSeconds ?? 30);
      }
      setMessage(result.pinError.message, true);
      return void renderPadState();
    }
    setMessage("That PIN did not work. Try again.", true);
    renderPadState();
  }
  async function handlePinSubmit(pin: string): Promise<void> {
    if (dead || busy || waitLeft > 0 || !pad) return;
    recordActivity();
    if (pad.kind === "unlock") await submitUnlock(pin);
    else if (pad.kind === "change") await submitChangePin(pin);
    else await submitApproval(pin);
  }
  function lock(): void {
    if (dead || mode !== "trusted" || !canAutoLock(options.canLockNow())) return;
    lockAndReload(tillState?.seq ?? null);
  }
  function openChangePin(): void {
    if (dead || mode !== "trusted" || !session) return;
    if (session.offline) {
      alertUser("You signed in offline. Lock and enter your PIN online before changing it.");
      return;
    }
    if (!navigator.onLine) { alertUser(OFFLINE_CHANGE_PIN_MESSAGE); return; }
    openPad({ kind: "change", step: "old" });
    announce("Enter your current PIN.");
  }
  function requestApproval(submit: (pin: string) => Promise<ApprovalSubmitResult>): Promise<boolean> {
    if (dead) return Promise.resolve(false);
    if (mode !== "pins_off" && (mode !== "trusted" || !session)) return Promise.resolve(false);
    if (session?.offline) {
      alertUser("You signed in offline. Reconnect and enter your PIN again before approvals.");
      lockAndReload(tillState?.seq ?? null);
      return Promise.resolve(false);
    }
    if (!navigator.onLine) { alertUser(OFFLINE_APPROVAL_MESSAGE); return Promise.resolve(false); }
    return new Promise<boolean>((resolve) => {
      approvalResolve = resolve;
      openPad({ kind: "approve", submit });
      announce("Ask someone who may approve to enter their PIN.");
    });
  }
  function handleKeydown(event: KeyboardEvent): boolean {
    if (dead) return true;
    if (!pad) { recordActivity(); return false; }
    if (event.ctrlKey || event.altKey || event.metaKey) return true;
    const key = event.key;
    if (key === "Escape") { if (pad.kind !== "unlock") { event.preventDefault(); closeSubPad(false); } return true; }
    if (key === "Backspace") { event.preventDefault(); if (!busy && waitLeft === 0) buffer.backspace(); return true; }
    const digit = digitKey(key);
    if (digit !== null) {
      event.preventDefault();
      if (!busy && waitLeft === 0) { if (isError) setMessage("", false); buffer.typeDigit(digit); }
      return true;
    }
    if (key === "Tab" || key === "Enter") {
      buffer.noteKey(key);
      if (key === "Enter") event.preventDefault();
      return true;
    }
    if (key.length === 1) { event.preventDefault(); buffer.noteKey(key); return true; }
    return false;
  }
  function requestStaffId(): string | null {
    if (mode === "trusted" && session) return session.staff.id;
    if (mode === "pins_off") return tillState?.till_id ?? null;
    return null;
  }
  function onServerLocked(info?: { headers?: TillHeaders; requestStaffId?: string | null }): void {
    if (dead) return;
    const headers = info?.headers;
    if (headers?.till_id && tillState?.till_id && headers.till_id !== tillState.till_id) {
      if (session && !session.offline) lockAndReload(headers.seq ?? null, () => store.clearTillState());
      else void refreshState();
      return;
    }
    if (
      headers?.seq !== null &&
      headers?.seq !== undefined &&
      tillState?.seq !== undefined &&
      headers.seq < tillState.seq
    ) {
      return;
    }
    if (
      info?.requestStaffId !== undefined &&
      info.requestStaffId !== null &&
      info.requestStaffId !== requestStaffId()
    ) {
      return;
    }
    if ((session && !session.offline) || mode === "pins_off" || mode === "legacy") {
      lockAndReload(headers?.seq ?? tillState?.seq ?? null);
    }
    else void refreshState();
  }
  return {
    get mode() { return mode; },
    get state() { return tillState; },
    get session() { return session; },
    get locked() { return dead || (mode === "trusted" && session === null); },
    get padOpen() { return pad !== null; },
    get dead() { return dead; },
    get ready() { return ready; },
    staffId: (): string | null => (mode === "trusted" && session ? session.staff.id : null),
    requestStaffId,
    isTrustedTill: (): boolean => mode === "trusted" || mode === "pins_off",
    isOfflinePin: (): boolean => mode === "trusted" && session?.offline === true,
    async boot(): Promise<void> {
      const [saved, tries] = await Promise.all([
        store.loadTillState().catch(() => undefined),
        store.loadOfflinePinTries().catch(() => undefined),
      ]);
      if (dead) return;
      offlineTries = tries ?? EMPTY_OFFLINE_TRIES;
      lockButton().onclick = () => lock();
      changePinButton().onclick = () => openChangePin();
      if (saved) {
        tillState = { ...saved, signed_in: null };
        ready = true;
        if (saved.pins) { mode = "trusted"; openPad({ kind: "unlock" }); renderTopBar(); options.onChange(); }
        else { mode = "pins_off"; refreshUi(); }
        if (navigator.onLine) void refreshState();
        return;
      }
      if (navigator.onLine) await fetchState();
      else showUnreachable();
    },
    lock,
    lockAndReload,
    openChangePin,
    requestApproval,
    refreshState,
    confirmUnauthorized,
    observeHeaders,
    recordActivity,
    handleKeydown,
    setOnline(online: boolean): void { if (!dead && online) void refreshState(); },
    checkAutoLock(): void {
      if (dead || mode !== "trusted" || !session || !tillState || !canAutoLock(options.canLockNow())) return;
      if (isAutoLockDue(lastActivityAt, tillState.lock_minutes, Date.now())) lockAndReload(tillState?.seq ?? null);
    },
    onServerLocked,
    onNeedsReauth(): void {
      if (dead || mode !== "trusted" || !session) return;
      alertUser(OFFLINE_REAUTH_MESSAGE);
      lockAndReload(tillState?.seq ?? null);
    },
    onSaleStateChanged(): void {
      if (dead) return;
      renderTopBar();
      if (pad?.kind === "unlock") renderPadState();
    },
  };
}
export type PinScreen = ReturnType<typeof createPinScreen>;
