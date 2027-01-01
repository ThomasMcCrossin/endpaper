/** Pure state machine for trusted-till sign-in, locking, headers, waits, and refund-lock coordination. */
import {
  canAutoLock,
  EMPTY_OFFLINE_TRIES,
  isAutoLockDue,
  OFFLINE_APPROVAL_MESSAGE,
  OFFLINE_CHANGE_PIN_MESSAGE,
  remainingWaitSeconds,
  sameHex,
  waitMessage,
  type NumberedTillState,
  type OfflinePinTries,
  type PinSession,
  type TillApiError,
  type TillHeaders,
  type TillMode,
} from "./pin-pad.ts";
import type { RefundNotice } from "./refund-desk.ts";
import type { TillPerson, TillState } from "./till-state.ts";

export const ACTIVITY_PERSIST_MS = 5_000;
export const LOCK_WAITING_MESSAGE = "The till will lock when the refund is answered.";

export type PadMode =
  | { readonly kind: "unlock" }
  | { readonly kind: "change"; readonly step: "old" | "new" | "confirm" }
  | { readonly kind: "approve" };

export interface PadState {
  readonly id: number;
  readonly mode: PadMode;
  readonly busy: boolean;
  readonly busyText: string;
}

export interface LockContext {
  readonly cardOpen: boolean;
  readonly hasPartPayment: boolean;
  readonly unfinishedRefundOnScreen: boolean;
}

export interface LockedResponseInfo {
  readonly headers?: TillHeaders;
  readonly requestStaffId?: string | null;
}

export interface PendingAutoLockCheck {
  readonly kind: "idle" | "state_apply";
  readonly startedStaffId?: string;
  readonly startedSeq?: number | null;
  readonly tillState?: NumberedTillState;
  readonly refreshPurpose?: "refresh" | "confirm_auth" | "boot";
  readonly nowMs: number;
}

export interface TillMachineState {
  readonly mode: TillMode;
  readonly tillState: TillState | null;
  readonly seenTillId: string | null;
  readonly seenSeq: number | null;
  readonly lockedHere: boolean;
  readonly bootSignInPending: boolean;
  readonly onlineUnlockCount: number;
  readonly session: PinSession | null;
  readonly offlineHash: string | null;
  readonly offlineTries: OfflinePinTries;
  readonly lastActivityAt: number | undefined;
  readonly lastSavedActivityAt: number;
  readonly online: boolean;
  readonly pad: PadState | null;
  readonly nextPadId: number;
  readonly message: string;
  readonly isError: boolean;
  readonly waitLeft: number;
  readonly confirmingAuth: boolean;
  readonly refreshingState: boolean;
  readonly unlockInFlight: number;
  readonly stateSkippedDuringUnlock: boolean;
  readonly needRefreshAfterCurrent: boolean;
  readonly newerHeaderSeq: number | null;
  readonly refreshRetryCount: number;
  readonly pendingLock: boolean;
  readonly lockWaiting: boolean;
  readonly refundInFlight: boolean;
  readonly refundId: string | null;
  readonly staleRefundCount: number;
  readonly bootStateCheckUnlocksBefore: number | null;
  readonly lockContext: LockContext;
  readonly hasOpenSale: boolean;
  readonly hasOpenRefund: boolean;
  readonly hasApprovalPending: boolean;
  readonly notices: readonly RefundNotice[];
  readonly pendingAutoLockCheck: PendingAutoLockCheck | null;
  readonly bufferLength: 4 | 6;
}

export type TillEvent =
  | {
      readonly type: "boot";
      readonly saved: TillState | undefined;
      readonly tries: OfflinePinTries | undefined;
      readonly activity: number | undefined;
      readonly savedLockedHere: boolean;
      readonly online: boolean;
      readonly nowMs: number;
    }
  | { readonly type: "online" }
  | { readonly type: "offline" }
  | { readonly type: "lock"; readonly nowMs: number }
  | { readonly type: "quiet_time"; readonly nowMs: number; readonly persistedActivityAt?: number }
  | {
      readonly type: "persisted_activity_loaded";
      readonly purpose: "idle" | "state_apply";
      readonly savedAt: number | undefined;
      readonly nowMs: number;
    }
  | { readonly type: "server_locked"; readonly message?: string; readonly info?: LockedResponseInfo; readonly nowMs: number }
  | { readonly type: "needs_reauth"; readonly nowMs: number }
  | { readonly type: "activity"; readonly nowMs: number; readonly immediate?: boolean }
  | { readonly type: "unlock_sent"; readonly nowMs: number; readonly hasPin?: boolean }
  | {
      readonly type: "unlock_answered";
      readonly padId: number;
      readonly ok: boolean;
      readonly status: number;
      readonly parsed: NumberedTillState | null;
      readonly err: TillApiError | null;
      readonly nowMs: number;
    }
  | { readonly type: "unlock_timed_out"; readonly padId: number; readonly nowMs: number }
  | {
      readonly type: "offline_pin_checked";
      readonly padId: number;
      readonly matched: { readonly person: TillPerson; readonly hash: string } | null;
      readonly nowMs: number;
      readonly fromOnlineFallback: boolean;
    }
  | {
      readonly type: "state_answered";
      readonly purpose: "refresh" | "confirm_auth" | "boot";
      readonly parsed: NumberedTillState;
      readonly nowMs: number;
      readonly persistedActivityAt?: number;
    }
  | { readonly type: "state_failed"; readonly purpose: "refresh" | "confirm_auth" | "boot"; readonly nowMs: number }
  | { readonly type: "state_not_a_till"; readonly purpose: "refresh" | "confirm_auth" | "boot"; readonly hasSavedState: boolean }
  | { readonly type: "state_removed"; readonly purpose: "refresh" | "confirm_auth" | "boot" }
  | { readonly type: "till_removed" }
  | { readonly type: "refresh_state" }
  | { readonly type: "confirm_unauthorized" }
  | { readonly type: "lock_answered"; readonly parsed: NumberedTillState | null; readonly nowMs: number }
  | { readonly type: "lock_failed" }
  | { readonly type: "lock_unauthorized" }
  | { readonly type: "headers_seen"; readonly headers: TillHeaders }
  | { readonly type: "pins_toggled"; readonly parsed: NumberedTillState; readonly nowMs: number }
  | { readonly type: "person_deactivated"; readonly parsed: NumberedTillState; readonly nowMs: number }
  | { readonly type: "pin_changed_seen"; readonly parsed: NumberedTillState; readonly nowMs: number }
  | { readonly type: "refund_sent"; readonly refundId?: string }
  | { readonly type: "refund_settled"; readonly nowMs: number; readonly refundId?: string }
  | { readonly type: "refund_refused"; readonly nowMs: number; readonly refundId?: string }
  | { readonly type: "lock_context_changed"; readonly lockContext: LockContext; readonly hasOpenSale?: boolean; readonly hasOpenRefund?: boolean; readonly nowMs: number }
  | { readonly type: "sale_state_changed"; readonly lockContext: LockContext; readonly hasOpenSale: boolean; readonly hasOpenRefund: boolean; readonly nowMs: number }
  | { readonly type: "pending_lock_tick"; readonly nowMs: number }
  | { readonly type: "wait_tick" }
  | { readonly type: "message_set"; readonly message: string; readonly isError: boolean }
  | { readonly type: "change_pin_open"; readonly nowMs: number }
  | { readonly type: "change_pin_step"; readonly padId: number; readonly step: "old" | "new" | "confirm"; readonly nowMs: number; readonly message?: string; readonly isError?: boolean; readonly waitSeconds?: number }
  | { readonly type: "change_pin_sent"; readonly padId: number; readonly nowMs: number }
  | {
      readonly type: "change_pin_answered";
      readonly padId: number;
      readonly ok: boolean;
      readonly status: number;
      readonly err: TillApiError | null;
      readonly headers: TillHeaders;
      readonly nowMs: number;
    }
  | { readonly type: "change_pin_failed"; readonly padId: number; readonly nowMs: number }
  | { readonly type: "approval_open"; readonly nowMs: number }
  | { readonly type: "approval_sent"; readonly padId: number; readonly nowMs: number }
  | {
      readonly type: "approval_answered";
      readonly padId: number;
      readonly ok: boolean;
      readonly close?: boolean;
      readonly pinError?: TillApiError;
      readonly nowMs: number;
    }
  | { readonly type: "approval_failed"; readonly padId: number; readonly nowMs: number }
  | { readonly type: "close_sub_pad"; readonly ok: boolean; readonly expectedPadId?: number }
  | { readonly type: "notices_loaded"; readonly notices: readonly RefundNotice[] }
  | { readonly type: "notice_recorded"; readonly notice: RefundNotice }
  | { readonly type: "notice_dismissed"; readonly refundId: string };

export type TillEffect =
  | { readonly type: "persist_till_state"; readonly state: TillState }
  | { readonly type: "persist_till_state_and_locked"; readonly state: TillState; readonly locked: boolean }
  | { readonly type: "persist_locked_here"; readonly locked: boolean }
  | { readonly type: "clear_till_state" }
  | { readonly type: "persist_offline_tries"; readonly tries: OfflinePinTries }
  | { readonly type: "persist_last_activity"; readonly atMs: number }
  | { readonly type: "load_last_activity"; readonly purpose: "idle" | "state_apply"; readonly nowMs: number }
  | { readonly type: "persist_dismiss_notice"; readonly refundId: string }
  | { readonly type: "fetch_state"; readonly purpose: "refresh" | "confirm_auth" | "boot" }
  | { readonly type: "post_lock"; readonly seq: number | null }
  | { readonly type: "post_unlock"; readonly padId: number }
  | { readonly type: "verify_offline_pin"; readonly padId: number; readonly tillState: TillState; readonly fromOnlineFallback: boolean }
  | { readonly type: "post_change_pin"; readonly padId: number }
  | { readonly type: "submit_approval"; readonly padId: number }
  | { readonly type: "start_wait_timer"; readonly seconds: number }
  | { readonly type: "stop_wait_timer" }
  | { readonly type: "start_pending_lock_timer" }
  | { readonly type: "stop_pending_lock_timer" }
  | { readonly type: "reset_buffer"; readonly length?: 4 | 6 }
  | { readonly type: "render_pad" }
  | { readonly type: "render_top_bar" }
  | { readonly type: "render_notices" }
  | { readonly type: "focus_pad_heading" }
  | { readonly type: "announce"; readonly message: string }
  | { readonly type: "alert"; readonly message: string }
  | { readonly type: "notify_change" }
  | { readonly type: "notify_lock_waiting"; readonly waiting: boolean }
  | { readonly type: "notify_till_removed" }
  | { readonly type: "notify_close_pad" }
  | { readonly type: "resolve_approval"; readonly ok: boolean }
  | { readonly type: "clear_pending_pins" };

export interface StepResult {
  readonly state: TillMachineState;
  readonly effects: TillEffect[];
}

export function initialTillMachineState(): TillMachineState {
  return {
    mode: "legacy",
    tillState: null,
    seenTillId: null,
    seenSeq: null,
    lockedHere: false,
    bootSignInPending: false,
    onlineUnlockCount: 0,
    session: null,
    offlineHash: null,
    offlineTries: EMPTY_OFFLINE_TRIES,
    lastActivityAt: undefined,
    lastSavedActivityAt: 0,
    online: true,
    pad: null,
    nextPadId: 1,
    message: "",
    isError: false,
    waitLeft: 0,
    confirmingAuth: false,
    refreshingState: false,
    unlockInFlight: 0,
    stateSkippedDuringUnlock: false,
    needRefreshAfterCurrent: false,
    newerHeaderSeq: null,
    refreshRetryCount: 0,
    pendingLock: false,
    lockWaiting: false,
    refundInFlight: false,
    refundId: null,
    staleRefundCount: 0,
    bootStateCheckUnlocksBefore: null,
    lockContext: { cardOpen: false, hasPartPayment: false, unfinishedRefundOnScreen: false },
    hasOpenSale: false,
    hasOpenRefund: false,
    hasApprovalPending: false,
    notices: [],
    pendingAutoLockCheck: null,
    bufferLength: 6,
  };
}

function isStateFresh(state: TillMachineState, next: NumberedTillState): boolean {
  if (state.seenTillId === null || next.till_id !== state.seenTillId) return true;
  if (state.seenSeq === null) return true;
  return next.seq >= state.seenSeq;
}

function recordStateSeq(state: TillMachineState, next: NumberedTillState): TillMachineState {
  if (state.seenTillId === null || next.till_id !== state.seenTillId) {
    return { ...state, seenTillId: next.till_id, seenSeq: next.seq };
  }
  if (state.seenSeq === null || next.seq > state.seenSeq) {
    return { ...state, seenSeq: next.seq };
  }
  return state;
}

function seedSeen(saved: TillState | undefined): { seenTillId: string | null; seenSeq: number | null } {
  const seenTillId = typeof saved?.till_id === "string" && saved.till_id !== "" ? saved.till_id : null;
  const seenSeq =
    typeof saved?.seq === "number" && Number.isSafeInteger(saved.seq) && saved.seq >= 0
      ? saved.seq
      : null;
  return { seenTillId, seenSeq };
}

/** Whether this device must ask for an online PIN after a reload. Derived from sign-in state. */
function lockedHereOf(state: TillMachineState): boolean {
  if (state.mode === "pins_off") return false;
  if (state.mode !== "trusted") return state.lockedHere;
  if (state.session !== null) return state.session.offline;
  if (state.bootSignInPending) return false;
  return true;
}

function setLockWaiting(state: TillMachineState, effects: TillEffect[], next: boolean): TillMachineState {
  if (state.lockWaiting === next) return state;
  effects.push({ type: "notify_lock_waiting", waiting: next });
  if (next) effects.push({ type: "announce", message: LOCK_WAITING_MESSAGE });
  return { ...state, lockWaiting: next };
}

function clearPendingLock(state: TillMachineState, effects: TillEffect[]): TillMachineState {
  if (state.pendingLock) effects.push({ type: "stop_pending_lock_timer" });
  return { ...state, pendingLock: false };
}

function startPendingLock(state: TillMachineState, effects: TillEffect[]): TillMachineState {
  const wasPending = state.pendingLock;
  if (!wasPending) effects.push({ type: "start_pending_lock_timer" });
  return { ...state, pendingLock: true };
}

function stopWait(state: TillMachineState, effects: TillEffect[]): TillMachineState {
  effects.push({ type: "stop_wait_timer" });
  return { ...state, waitLeft: 0 };
}

function startWait(state: TillMachineState, effects: TillEffect[], seconds: number): TillMachineState {
  const waitLeft = Math.max(1, Math.ceil(seconds));
  const next = { ...state, waitLeft };
  effects.push({ type: "start_wait_timer", seconds: waitLeft });
  effects.push({ type: "render_pad" });
  effects.push({ type: "announce", message: waitMessage(waitLeft) });
  return next;
}

function setTillData(state: TillMachineState, effects: TillEffect[], next: TillState): TillMachineState {
  const prevLength = state.bufferLength;
  let s: TillMachineState = { ...state, tillState: next };
  if (next.pin_length !== prevLength) {
    s = { ...s, bufferLength: next.pin_length };
    effects.push({ type: "reset_buffer", length: next.pin_length });
    if (s.pad?.mode.kind === "change") {
      effects.push({ type: "clear_pending_pins" });
      s = { ...s, pad: { ...s.pad, mode: { kind: "change", step: "old" } } };
    }
    if (s.pad) effects.push({ type: "render_pad" });
  }
  return s;
}

function recordActivity(state: TillMachineState, effects: TillEffect[], nowMs: number, immediate = false): TillMachineState {
  if (state.mode !== "trusted" || state.session === null) return state;
  let s: TillMachineState = { ...state, lastActivityAt: nowMs };
  if (immediate || nowMs - s.lastSavedActivityAt >= ACTIVITY_PERSIST_MS) {
    s = { ...s, lastSavedActivityAt: nowMs };
    effects.push({ type: "persist_last_activity", atMs: nowMs });
  }
  return s;
}

function openPad(state: TillMachineState, effects: TillEffect[], mode: PadMode, nowMs: number): { state: TillMachineState; padId: number } {
  const id = state.nextPadId;
  const length: 4 | 6 = state.tillState?.pin_length ?? 6;
  let s: TillMachineState = {
    ...state,
    nextPadId: id + 1,
    pad: { id, mode, busy: false, busyText: "" },
    message: "",
    isError: false,
    bufferLength: length,
  };
  effects.push({ type: "clear_pending_pins" });
  effects.push({ type: "reset_buffer", length });
  const activeWait = remainingWaitSeconds(s.offlineTries, nowMs);
  if (activeWait > 0 && mode.kind === "unlock" && !s.online) {
    s = startWait(s, effects, activeWait);
  } else {
    s = stopWait(s, effects);
  }
  effects.push({ type: "render_pad" });
  effects.push({ type: "render_top_bar" });
  effects.push({ type: "focus_pad_heading" });
  return { state: s, padId: id };
}

function closeSubPad(state: TillMachineState, effects: TillEffect[], ok: boolean, expectedPadId?: number): TillMachineState {
  if (expectedPadId !== undefined && state.pad?.id !== expectedPadId) return state;
  if (!state.pad || state.pad.mode.kind === "unlock") return state;
  if (state.mode === "trusted" && state.session === null) return state;
  const length: 4 | 6 = state.tillState?.pin_length ?? 6;
  const hadApproval = state.hasApprovalPending;
  let s: TillMachineState = {
    ...state,
    hasApprovalPending: false,
    pad: null,
    message: "",
    isError: false,
    bufferLength: length,
  };
  effects.push({ type: "clear_pending_pins" });
  effects.push({ type: "reset_buffer", length });
  s = stopWait(s, effects);
  effects.push({ type: "render_pad" });
  effects.push({ type: "render_top_bar" });
  effects.push({ type: "notify_close_pad" });
  if (hadApproval) effects.push({ type: "resolve_approval", ok });
  return s;
}

function triggerRefreshState(state: TillMachineState, effects: TillEffect[]): TillMachineState {
  if (!state.online) return state;
  if (state.refreshingState) return { ...state, needRefreshAfterCurrent: true };
  effects.push({ type: "fetch_state", purpose: "refresh" });
  return { ...state, refreshingState: true };
}

function finishRefreshState(state: TillMachineState, effects: TillEffect[], purpose: "refresh" | "confirm_auth" | "boot"): TillMachineState {
  let s = state;
  if (purpose === "confirm_auth") s = { ...s, confirmingAuth: false };
  if (purpose === "refresh") {
    s = { ...s, refreshingState: false };
    const behindNewerHeader =
      s.newerHeaderSeq !== null && (s.seenSeq === null || s.seenSeq < s.newerHeaderSeq);
    if (s.needRefreshAfterCurrent || behindNewerHeader) {
      s = { ...s, needRefreshAfterCurrent: false };
      if (s.refreshRetryCount < 8) {
        s = { ...s, refreshRetryCount: s.refreshRetryCount + 1 };
        s = triggerRefreshState(s, effects);
      }
    }
  }
  return s;
}

function triggerConfirmUnauthorized(state: TillMachineState, effects: TillEffect[]): TillMachineState {
  if (state.mode !== "trusted" && state.mode !== "pins_off") return state;
  if (state.confirmingAuth) return state;
  effects.push({ type: "fetch_state", purpose: "confirm_auth" });
  return { ...state, confirmingAuth: true };
}

function scheduleRefreshAfterUnlock(state: TillMachineState, effects: TillEffect[]): TillMachineState {
  if (!state.stateSkippedDuringUnlock) return state;
  let s: TillMachineState = { ...state, stateSkippedDuringUnlock: false };
  if (s.mode === "legacy") return s;
  if (s.refreshingState) {
    return { ...s, needRefreshAfterCurrent: true };
  }
  return triggerRefreshState(s, effects);
}

function endUnlock(state: TillMachineState, effects: TillEffect[]): TillMachineState {
  const nextCount = Math.max(0, state.unlockInFlight - 1);
  let s: TillMachineState = { ...state, unlockInFlight: nextCount };
  if (nextCount === 0) s = scheduleRefreshAfterUnlock(s, effects);
  return s;
}

function observeHeaders(state: TillMachineState, effects: TillEffect[], headers: TillHeaders): TillMachineState {
  if (headers.till_id !== null && state.seenTillId !== null && headers.till_id !== state.seenTillId) {
    return triggerRefreshState(state, effects);
  }
  if (headers.seq !== null && (state.seenSeq === null || headers.seq > state.seenSeq)) {
    const newer = state.newerHeaderSeq === null ? headers.seq : Math.max(state.newerHeaderSeq, headers.seq);
    const changed = { ...state, newerHeaderSeq: newer };
    if (changed.refreshingState) return { ...changed, needRefreshAfterCurrent: true };
    return triggerRefreshState(changed, effects);
  }
  return state;
}

function lockNow(state: TillMachineState, effects: TillEffect[], nowMs: number): TillMachineState {
  if (state.mode !== "trusted") return state;
  let s = clearPendingLock(state, effects);
  s = setLockWaiting(s, effects, false);
  const hadApproval = s.hasApprovalPending;
  s = {
    ...s,
    hasApprovalPending: false,
    session: null,
    offlineHash: null,
    bootSignInPending: false,
  };
  effects.push({ type: "clear_pending_pins" });
  s = openPad(s, effects, { kind: "unlock" }, nowMs).state;
  effects.push({ type: "announce", message: "Till locked." });
  effects.push({ type: "notify_change" });
  if (s.online) effects.push({ type: "post_lock", seq: s.seenSeq });
  if (hadApproval) effects.push({ type: "resolve_approval", ok: false });
  return s;
}

function removeTillLocally(state: TillMachineState, effects: TillEffect[]): TillMachineState {
  const keepLockedHere = lockedHereOf(state);
  let s = clearPendingLock(state, effects);
  s = setLockWaiting(s, effects, false);
  effects.push({ type: "clear_till_state" });
  if (keepLockedHere) effects.push({ type: "persist_locked_here", locked: true });
  effects.push({ type: "clear_pending_pins" });
  s = {
    ...s,
    seenTillId: null,
    seenSeq: null,
    mode: "legacy",
    tillState: null,
    session: null,
    offlineHash: null,
    pad: null,
    lastActivityAt: undefined,
    offlineTries: EMPTY_OFFLINE_TRIES,
    pendingAutoLockCheck: null,
    bootStateCheckUnlocksBefore: null,
    bootSignInPending: false,
  };
  s = stopWait(s, effects);
  effects.push({ type: "render_pad" });
  effects.push({ type: "render_top_bar" });
  effects.push({ type: "notify_till_removed" });
  effects.push({ type: "notify_change" });
  return s;
}

function tryPendingLock(state: TillMachineState, effects: TillEffect[], nowMs: number): TillMachineState {
  if (!state.pendingLock) return state;
  if (state.mode !== "trusted" || !state.session?.offline) {
    return clearPendingLock(state, effects);
  }
  if (!canAutoLock(state.lockContext)) return state;
  const s = clearPendingLock(state, effects);
  return lockNow(s, effects, nowMs);
}

function finishApplyOnlineSignedIn(
  state: TillMachineState,
  effects: TillEffect[],
  numbered: NumberedTillState,
  nowMs: number,
): TillMachineState {
  if (state.unlockInFlight > 0) {
    return { ...state, stateSkippedDuringUnlock: true };
  }
  if (!isStateFresh(state, numbered) || lockedHereOf(state)) return state;
  let s = clearPendingLock(state, effects);
  s = {
    ...s,
    offlineHash: null,
    session: { staff: numbered.signed_in!, offline: false },
    bootSignInPending: false,
  };
  if (s.lastActivityAt === undefined) {
    s = recordActivity(s, effects, nowMs, true);
  }
  if (s.pad?.mode.kind === "unlock") {
    s = { ...s, pad: null };
    effects.push({ type: "render_pad" });
  }
  effects.push({ type: "render_top_bar" });
  effects.push({ type: "notify_change" });
  return s;
}

function applyTillState(
  state: TillMachineState,
  effects: TillEffect[],
  next: TillState,
  isOnlineFetch: boolean,
  nowMs: number,
  persistedActivity?: { readonly value: number | undefined; readonly purpose?: "refresh" | "confirm_auth" | "boot" },
  refreshPurpose?: "refresh" | "confirm_auth" | "boot",
): TillMachineState {
  let s = state;
  if (isOnlineFetch) {
    const numbered = next as NumberedTillState;
    if (!isStateFresh(s, numbered)) return s;
    s = recordStateSeq(s, numbered);
    if (!next.pins) {
      s = { ...s, onlineUnlockCount: s.onlineUnlockCount + 1, bootSignInPending: false };
      effects.push({ type: "persist_till_state_and_locked", state: next, locked: false });
    } else {
      effects.push({ type: "persist_till_state", state: next });
    }
  }
  s = setTillData(s, effects, next);
  if (!next.pins) {
    s = clearPendingLock(s, effects);
    s = setLockWaiting(s, effects, false);
    s = {
      ...s,
      mode: "pins_off",
      session: null,
      offlineHash: null,
      pad: null,
      bootSignInPending: false,
    };
    effects.push({ type: "clear_pending_pins" });
    s = stopWait(s, effects);
    effects.push({ type: "render_pad" });
    effects.push({ type: "render_top_bar" });
    effects.push({ type: "notify_change" });
    return s;
  }
  s = { ...s, mode: "trusted" };
  if (!isOnlineFetch) {
    s = clearPendingLock(s, effects);
    s = { ...s, session: null, offlineHash: null };
    s = openPad(s, effects, { kind: "unlock" }, nowMs).state;
    effects.push({ type: "notify_change" });
    return s;
  }
  const numbered = next as NumberedTillState;
  if (s.session?.offline) {
    const stillValidOffline =
      s.offlineHash !== null &&
      next.offline.some(
        (row) => row.staff_id === s.session!.staff.id && sameHex(row.hash.toLowerCase(), s.offlineHash!.toLowerCase()),
      );
    if (stillValidOffline) {
      s = clearPendingLock(s, effects);
      if (lockedHereOf(s) && next.signed_in !== null) {
        effects.push({ type: "post_lock", seq: numbered.seq });
      }
      effects.push({ type: "render_top_bar" });
      effects.push({ type: "notify_change" });
      return s;
    }
    if (!canAutoLock(s.lockContext)) {
      s = startPendingLock(s, effects);
      effects.push({ type: "render_top_bar" });
      effects.push({ type: "notify_change" });
      return s;
    }
    s = clearPendingLock(s, effects);
    return lockNow(s, effects, nowMs);
  }
  if (next.signed_in === null) {
    s = clearPendingLock(s, effects);
    s = setLockWaiting(s, effects, false);
    s = { ...s, session: null, offlineHash: null, bootSignInPending: false };
    if (s.pad?.mode.kind !== "unlock") s = openPad(s, effects, { kind: "unlock" }, nowMs).state;
    else effects.push({ type: "render_pad" });
    effects.push({ type: "render_top_bar" });
    effects.push({ type: "notify_change" });
    return s;
  }
  if (lockedHereOf(s)) {
    s = clearPendingLock(s, effects);
    s = setLockWaiting(s, effects, false);
    s = { ...s, session: null, offlineHash: null };
    if (s.pad?.mode.kind !== "unlock") s = openPad(s, effects, { kind: "unlock" }, nowMs).state;
    else effects.push({ type: "render_pad" });
    effects.push({ type: "render_top_bar" });
    effects.push({ type: "notify_change" });
    effects.push({ type: "post_lock", seq: numbered.seq });
    return s;
  }
  if ((s.refundInFlight || canAutoLock(s.lockContext)) && isAutoLockDue(s.lastActivityAt, next.lock_minutes, nowMs)) {
    if (persistedActivity !== undefined) {
      const savedAt = persistedActivity.value;
      if (savedAt !== undefined && (s.lastActivityAt === undefined || savedAt > s.lastActivityAt)) {
        s = { ...s, lastActivityAt: savedAt };
      }
      if (isAutoLockDue(s.lastActivityAt, next.lock_minutes, nowMs)) {
        if (s.unlockInFlight > 0) return { ...s, stateSkippedDuringUnlock: true };
        if (!isStateFresh(s, numbered) || lockedHereOf(s)) return s;
      }
    } else {
      s = {
        ...s,
        pendingAutoLockCheck: {
          kind: "state_apply",
          tillState: numbered,
          nowMs,
          ...(refreshPurpose ? { refreshPurpose } : {}),
        },
      };
      effects.push({ type: "load_last_activity", purpose: "state_apply", nowMs });
      return s;
    }
  }
  return finishApplyOnlineSignedIn(s, effects, numbered, nowMs);
}

function setPadBusy(state: TillMachineState, effects: TillEffect[], padId: number, busy: boolean, text = ""): TillMachineState {
  if (state.pad?.id !== padId) return state;
  effects.push({ type: "render_pad" });
  return { ...state, pad: { ...state.pad, busy, busyText: busy ? text : "" } };
}

function startOfflineCheck(
  state: TillMachineState,
  effects: TillEffect[],
  padId: number,
  nowMs: number,
  fromOnlineFallback: boolean,
): TillMachineState {
  if (state.pad?.id !== padId) return state;
  const tillData = state.tillState;
  if (!tillData) {
    effects.push({ type: "reset_buffer" });
    effects.push({ type: "render_pad" });
    return { ...state, message: "Cannot check PIN offline on this device.", isError: true };
  }
  const activeWait = remainingWaitSeconds(state.offlineTries, nowMs);
  if (activeWait > 0) {
    effects.push({ type: "reset_buffer" });
    return startWait(state, effects, activeWait);
  }
  const s = setPadBusy(state, effects, padId, true, "Checking PIN offline…");
  effects.push({ type: "verify_offline_pin", padId, tillState: tillData, fromOnlineFallback });
  return s;
}

function stepCore(state: TillMachineState, event: TillEvent): StepResult {
  const effects: TillEffect[] = [];
  let s = state;

  switch (event.type) {
    case "boot": {
      const seen = seedSeen(event.saved);
      s = {
        ...s,
        seenTillId: seen.seenTillId,
        seenSeq: seen.seenSeq,
        lockedHere: event.savedLockedHere,
        bootSignInPending: false,
        offlineTries: event.tries ?? EMPTY_OFFLINE_TRIES,
        lastActivityAt: event.activity,
        online: event.online,
        bootStateCheckUnlocksBefore: null,
      };
      if (event.saved?.pins) {
        s = applyTillState(s, effects, event.saved, false, event.nowMs);
        if (!event.online) {
          s = { ...s, bootSignInPending: false };
        } else {
          s = {
            ...s,
            bootSignInPending: !event.savedLockedHere,
            bootStateCheckUnlocksBefore: s.onlineUnlockCount,
          };
          effects.push({ type: "fetch_state", purpose: "boot" });
        }
        return { state: s, effects };
      }
      if (event.saved) {
        s = setTillData(s, effects, event.saved);
        s = { ...s, mode: "pins_off", bootSignInPending: false };
      } else {
        s = { ...s, mode: "legacy", bootSignInPending: event.online };
      }
      effects.push({ type: "render_pad" });
      effects.push({ type: "render_top_bar" });
      effects.push({ type: "notify_change" });
      if (event.online) s = triggerRefreshState(s, effects);
      return { state: s, effects };
    }

    case "online": {
      s = { ...s, online: true };
      s = triggerRefreshState(s, effects);
      return { state: s, effects };
    }

    case "offline": {
      return { state: { ...s, online: false }, effects };
    }

    case "lock": {
      if (s.mode !== "trusted") return { state: s, effects };
      if (s.refundInFlight) {
        s = setLockWaiting(s, effects, true);
        return { state: s, effects };
      }
      s = lockNow(s, effects, event.nowMs);
      return { state: s, effects };
    }

    case "quiet_time": {
      if (s.mode !== "trusted" || !s.session || !s.tillState) return { state: s, effects };
      if (!s.refundInFlight && !canAutoLock(s.lockContext)) return { state: s, effects };
      if (!isAutoLockDue(s.lastActivityAt, s.tillState.lock_minutes, event.nowMs)) return { state: s, effects };
      if ("persistedActivityAt" in event) {
        const lockMinutes = s.tillState.lock_minutes;
        if (event.persistedActivityAt !== undefined && (s.lastActivityAt === undefined || event.persistedActivityAt > s.lastActivityAt)) {
          s = { ...s, lastActivityAt: event.persistedActivityAt };
        }
        if (!isAutoLockDue(s.lastActivityAt, lockMinutes, event.nowMs)) return { state: s, effects };
        if (s.refundInFlight) {
          s = setLockWaiting(s, effects, true);
          return { state: s, effects };
        }
        if (!canAutoLock(s.lockContext)) return { state: s, effects };
        s = lockNow(s, effects, event.nowMs);
        return { state: s, effects };
      }
      s = {
        ...s,
        pendingAutoLockCheck: {
          kind: "idle",
          startedStaffId: s.session.staff.id,
          startedSeq: s.seenSeq,
          nowMs: event.nowMs,
        },
      };
      effects.push({ type: "load_last_activity", purpose: "idle", nowMs: event.nowMs });
      return { state: s, effects };
    }

    case "persisted_activity_loaded": {
      const check = s.pendingAutoLockCheck;
      if (!check || check.kind !== event.purpose) return { state: s, effects };
      s = { ...s, pendingAutoLockCheck: null };
      if (event.savedAt !== undefined && (s.lastActivityAt === undefined || event.savedAt > s.lastActivityAt)) {
        s = { ...s, lastActivityAt: event.savedAt };
      }
      if (check.kind === "idle") {
        if (s.mode !== "trusted" || !s.session || !s.tillState) return { state: s, effects };
        if (!isAutoLockDue(s.lastActivityAt, s.tillState.lock_minutes, event.nowMs)) return { state: s, effects };
        if (s.session.staff.id !== check.startedStaffId || s.seenSeq !== check.startedSeq) return { state: s, effects };
        if (s.refundInFlight) {
          s = setLockWaiting(s, effects, true);
          return { state: s, effects };
        }
        if (!canAutoLock(s.lockContext)) return { state: s, effects };
        s = lockNow(s, effects, event.nowMs);
        return { state: s, effects };
      }
      const numbered = check.tillState!;
      if (isAutoLockDue(s.lastActivityAt, numbered.lock_minutes, event.nowMs)) {
        if (s.unlockInFlight > 0) {
          s = { ...s, stateSkippedDuringUnlock: true };
          if (check.refreshPurpose) s = finishRefreshState(s, effects, check.refreshPurpose);
          return { state: s, effects };
        }
        if (!isStateFresh(s, numbered) || lockedHereOf(s)) {
          if (check.refreshPurpose) s = finishRefreshState(s, effects, check.refreshPurpose);
          return { state: s, effects };
        }
        if (s.refundInFlight) {
          s = setLockWaiting(s, effects, true);
        } else if (canAutoLock(s.lockContext)) {
          s = lockNow(s, effects, event.nowMs);
          if (check.refreshPurpose) s = finishRefreshState(s, effects, check.refreshPurpose);
          return { state: s, effects };
        }
      }
      s = finishApplyOnlineSignedIn(s, effects, numbered, event.nowMs);
      if (check.refreshPurpose) s = finishRefreshState(s, effects, check.refreshPurpose);
      return { state: s, effects };
    }

    case "activity": {
      s = recordActivity(s, effects, event.nowMs, event.immediate === true);
      return { state: s, effects };
    }

    case "unlock_sent": {
      const current = s.pad;
      if (!current || current.mode.kind !== "unlock" || current.busy || s.waitLeft > 0) return { state: s, effects };
      s = recordActivity(s, effects, event.nowMs);
      if (!s.online) {
        s = startOfflineCheck(s, effects, current.id, event.nowMs, false);
        return { state: s, effects };
      }
      s = { ...s, message: "", isError: false, unlockInFlight: s.unlockInFlight + 1 };
      s = setPadBusy(s, effects, current.id, true, "Checking PIN…");
      effects.push({ type: "post_unlock", padId: current.id });
      return { state: s, effects };
    }

    case "unlock_answered": {
      if (event.status === 401 || (event.status === 403 && event.err?.code === "not_a_till")) {
        if (s.pad?.id === event.padId) {
          effects.push({ type: "reset_buffer" });
          s = {
            ...s,
            message: event.err?.message ?? "You have been signed out. Sign in again.",
            isError: true,
          };
          effects.push({ type: "render_pad" });
        }
        s = endUnlock(s, effects);
        s = triggerConfirmUnauthorized(s, effects);
        s = setPadBusy(s, effects, event.padId, false);
        return { state: s, effects };
      }
      if (event.ok) {
        const parsed = event.parsed;
        if (!parsed || (!parsed.signed_in && parsed.pins)) {
          if (s.pad?.id === event.padId) {
            effects.push({ type: "reset_buffer" });
            s = { ...s, message: "Could not read the till reply. Try again.", isError: true };
            effects.push({ type: "render_pad" });
          }
          s = endUnlock(s, effects);
          s = setPadBusy(s, effects, event.padId, false);
          return { state: s, effects };
        }
        if (!isStateFresh(s, parsed)) {
          if (s.pad?.id === event.padId) {
            effects.push({ type: "reset_buffer" });
            s = { ...s, message: "Could not sign in. Try again.", isError: true };
            effects.push({ type: "render_pad" });
          }
          s = endUnlock(s, effects);
          s = triggerRefreshState(s, effects);
          s = setPadBusy(s, effects, event.padId, false);
          return { state: s, effects };
        }
        if (s.pad?.id !== event.padId) {
          if (s.mode !== "legacy") {
            if (!parsed.pins) {
              s = applyTillState(s, effects, parsed, true, event.nowMs);
            } else if (parsed.signed_in !== null) {
              s = recordStateSeq(s, parsed);
              effects.push({ type: "post_lock", seq: parsed.seq });
            }
          }
          s = endUnlock(s, effects);
          return { state: s, effects };
        }
        if (!parsed.pins) {
          s = { ...s, onlineUnlockCount: s.onlineUnlockCount + 1, bootSignInPending: false };
          s = recordStateSeq(s, parsed);
          effects.push({ type: "persist_till_state_and_locked", state: parsed, locked: false });
          s = clearPendingLock(s, effects);
          s = setLockWaiting(s, effects, false);
          s = setTillData(s, effects, parsed);
          s = { ...s, mode: "pins_off", session: null, offlineHash: null, pad: null };
          effects.push({ type: "render_pad" });
          effects.push({ type: "render_top_bar" });
          effects.push({ type: "notify_change" });
          effects.push({ type: "notify_close_pad" });
          s = endUnlock(s, effects);
          return { state: s, effects };
        }
        s = { ...s, onlineUnlockCount: s.onlineUnlockCount + 1, bootSignInPending: false };
        s = recordStateSeq(s, parsed);
        effects.push({ type: "persist_till_state_and_locked", state: parsed, locked: false });
        s = clearPendingLock(s, effects);
        s = setLockWaiting(s, effects, false);
        s = setTillData(s, effects, parsed);
        s = {
          ...s,
          offlineHash: null,
          session: { staff: parsed.signed_in!, offline: false },
          pad: null,
          message: "",
          isError: false,
        };
        s = stopWait(s, effects);
        effects.push({ type: "reset_buffer" });
        s = recordActivity(s, effects, event.nowMs, true);
        effects.push({ type: "render_pad" });
        effects.push({ type: "render_top_bar" });
        effects.push({ type: "announce", message: `Signed in as ${parsed.signed_in!.name}.` });
        effects.push({ type: "notify_change" });
        effects.push({ type: "notify_close_pad" });
        s = endUnlock(s, effects);
        return { state: s, effects };
      }
      if (s.pad?.id !== event.padId) {
        s = endUnlock(s, effects);
        return { state: s, effects };
      }
      effects.push({ type: "reset_buffer" });
      if (event.err?.code === "pins_off") {
        s = { ...s, message: event.err.message || "This store does not use PINs.", isError: true };
        effects.push({ type: "render_pad" });
        s = endUnlock(s, effects);
        s = triggerRefreshState(s, effects);
        s = setPadBusy(s, effects, event.padId, false);
        return { state: s, effects };
      }
      if (event.err?.code === "pin_wait" || event.err?.waitSeconds !== undefined) {
        s = startWait(s, effects, event.err.waitSeconds ?? 30);
      } else {
        s = { ...s, message: event.err?.message ?? "That PIN is not right.", isError: true };
        effects.push({ type: "render_pad" });
      }
      s = endUnlock(s, effects);
      s = setPadBusy(s, effects, event.padId, false);
      return { state: s, effects };
    }

    case "unlock_timed_out": {
      if (s.pad?.id === event.padId) {
        const before = effects.length;
        s = startOfflineCheck(s, effects, event.padId, event.nowMs, true);
        if (!effects.slice(before).some((effect) => effect.type === "verify_offline_pin")) {
          s = endUnlock(s, effects);
          s = setPadBusy(s, effects, event.padId, false);
        }
      } else {
        s = endUnlock(s, effects);
      }
      return { state: s, effects };
    }

    case "offline_pin_checked": {
      if (s.pad?.id === event.padId) {
        const tries = s.offlineTries;
        const activeWait = remainingWaitSeconds(tries, event.nowMs);
        if (activeWait > 0) {
          effects.push({ type: "reset_buffer" });
          s = startWait(s, effects, activeWait);
        } else {
          // Mirror nextOfflineTries without importing redundant date logic.
          const recent = tries.recent.filter((iso) => {
            const then = Date.parse(iso);
            return Number.isFinite(then) && then > event.nowMs - 60 * 60_000;
          });
          if (event.matched) {
            const nextTries: OfflinePinTries = { fails: 0, wait_until: null, recent };
            s = { ...s, offlineTries: nextTries };
            effects.push({ type: "persist_offline_tries", tries: nextTries });
            s = clearPendingLock(s, effects);
            s = setLockWaiting(s, effects, false);
            s = {
              ...s,
              offlineHash: event.matched.hash,
              session: { staff: event.matched.person, offline: true },
              pad: null,
              message: "",
              isError: false,
            };
            s = stopWait(s, effects);
            effects.push({ type: "reset_buffer" });
            s = recordActivity(s, effects, event.nowMs, true);
            effects.push({ type: "render_pad" });
            effects.push({ type: "render_top_bar" });
            effects.push({ type: "announce", message: `Signed in offline as ${event.matched.person.name}. Sales only.` });
            effects.push({ type: "notify_change" });
            effects.push({ type: "notify_close_pad" });
          } else {
            const fails = tries.fails + 1;
            const updatedRecent = [...recent, new Date(event.nowMs).toISOString()];
            const waitMs = fails > 5 || updatedRecent.length > 20 ? 60_000 : fails === 5 ? 30_000 : 0;
            const nextTries: OfflinePinTries = {
              fails,
              wait_until: waitMs > 0 ? new Date(event.nowMs + waitMs).toISOString() : null,
              recent: updatedRecent,
            };
            s = { ...s, offlineTries: nextTries };
            effects.push({ type: "persist_offline_tries", tries: nextTries });
            effects.push({ type: "reset_buffer" });
            const waitAfter = remainingWaitSeconds(nextTries, event.nowMs);
            if (waitAfter > 0) {
              s = startWait(s, effects, waitAfter);
            } else {
              s = { ...s, message: "That PIN is not right.", isError: true };
              effects.push({ type: "render_pad" });
            }
          }
        }
      }
      if (event.fromOnlineFallback) s = endUnlock(s, effects);
      s = setPadBusy(s, effects, event.padId, false);
      return { state: s, effects };
    }

    case "state_answered":
    case "pins_toggled":
    case "person_deactivated":
    case "pin_changed_seen": {
      const purpose = event.type === "state_answered" ? event.purpose : "refresh";
      if (event.type === "state_answered") {
        if (purpose === "boot" && s.bootStateCheckUnlocksBefore === null && !s.bootSignInPending) {
          return { state: s, effects };
        }
        if (purpose === "refresh" && !s.refreshingState) return { state: s, effects };
        if (purpose === "confirm_auth" && !s.confirmingAuth) return { state: s, effects };
      }
      if (purpose === "boot") s = { ...s, bootStateCheckUnlocksBefore: null };
      if (s.unlockInFlight > 0) {
        s = { ...s, stateSkippedDuringUnlock: true, ...(purpose === "boot" ? { bootSignInPending: false } : {}) };
        if (event.type === "state_answered") s = finishRefreshState(s, effects, purpose);
        return { state: s, effects };
      }
      if (event.type === "state_answered" && "persistedActivityAt" in event) {
        s = applyTillState(s, effects, event.parsed, true, event.nowMs, { value: event.persistedActivityAt, purpose }, purpose);
      } else {
        s = applyTillState(s, effects, event.parsed, true, event.nowMs, undefined, purpose);
      }
      if (purpose === "boot") s = { ...s, bootSignInPending: false };
      if (s.newerHeaderSeq !== null && s.seenSeq !== null && s.seenSeq >= s.newerHeaderSeq) {
        s = { ...s, newerHeaderSeq: null, refreshRetryCount: 0 };
      }
      if (event.type === "state_answered" && s.pendingAutoLockCheck?.kind !== "state_apply") {
        s = finishRefreshState(s, effects, purpose);
      }
      return { state: s, effects };
    }

    case "state_failed": {
      if (event.purpose === "boot") {
        s = { ...s, bootStateCheckUnlocksBefore: null, bootSignInPending: false };
      }
      s = finishRefreshState(s, effects, event.purpose);
      return { state: s, effects };
    }

    case "state_not_a_till": {
      if (event.purpose === "boot") s = { ...s, bootStateCheckUnlocksBefore: null, bootSignInPending: false };
      if (s.tillState !== null || event.hasSavedState) {
        s = removeTillLocally(s, effects);
      } else {
        s = { ...s, mode: "legacy", session: null, offlineHash: null, pad: null };
        effects.push({ type: "render_pad" });
        effects.push({ type: "render_top_bar" });
        effects.push({ type: "notify_change" });
      }
      s = finishRefreshState(s, effects, event.purpose);
      return { state: s, effects };
    }

    case "state_removed": {
      if (event.purpose === "boot") s = { ...s, bootStateCheckUnlocksBefore: null, bootSignInPending: false };
      s = removeTillLocally(s, effects);
      s = finishRefreshState(s, effects, event.purpose);
      return { state: s, effects };
    }

    case "till_removed": {
      s = removeTillLocally(s, effects);
      return { state: s, effects };
    }

    case "refresh_state": {
      s = triggerRefreshState(s, effects);
      return { state: s, effects };
    }

    case "confirm_unauthorized": {
      s = triggerConfirmUnauthorized(s, effects);
      return { state: s, effects };
    }

    case "lock_answered": {
      const parsed = event.parsed;
      if (!parsed) return { state: s, effects };
      if (s.unlockInFlight > 0) {
        return { state: { ...s, stateSkippedDuringUnlock: true }, effects };
      }
      if (!isStateFresh(s, parsed)) return { state: s, effects };
      if (!parsed.pins) {
        s = applyTillState(s, effects, parsed, true, event.nowMs);
        return { state: s, effects };
      }
      s = recordStateSeq(s, parsed);
      s = setTillData(s, effects, parsed);
      effects.push({ type: "persist_till_state", state: parsed });
      return { state: s, effects };
    }

    case "lock_failed": {
      return { state: s, effects };
    }

    case "lock_unauthorized": {
      s = triggerConfirmUnauthorized(s, effects);
      return { state: s, effects };
    }

    case "headers_seen": {
      s = observeHeaders(s, effects, event.headers);
      return { state: s, effects };
    }

    case "server_locked": {
      const headers = event.info?.headers;
      if (s.mode !== "trusted") {
        if (headers) s = observeHeaders(s, effects, headers);
        return { state: s, effects };
      }
      if (headers) {
        if (headers.till_id !== null && s.seenTillId !== null && headers.till_id !== s.seenTillId) {
          s = triggerRefreshState(s, effects);
          return { state: s, effects };
        }
        if (s.seenSeq !== null && (headers.seq === null || headers.seq < s.seenSeq)) {
          return { state: s, effects };
        }
      }
      const currentStaffId = s.session ? s.session.staff.id : null;
      if (event.info && event.info.requestStaffId !== undefined && event.info.requestStaffId !== currentStaffId) {
        if (headers) s = observeHeaders(s, effects, headers);
        return { state: s, effects };
      }
      s = lockNow(s, effects, event.nowMs);
      if (event.message) {
        s = { ...s, message: event.message, isError: true };
        effects.push({ type: "render_pad" });
      }
      if (headers) s = observeHeaders(s, effects, headers);
      return { state: s, effects };
    }

    case "needs_reauth": {
      if (s.mode !== "trusted") return { state: s, effects };
      s = lockNow(s, effects, event.nowMs);
      s = { ...s, message: "Reconnect and enter your PIN again before refunds or approvals.", isError: true };
      effects.push({ type: "render_pad" });
      return { state: s, effects };
    }

    case "refund_sent": {
      return {
        state: { ...s, refundInFlight: true, refundId: event.refundId ?? null },
        effects,
      };
    }

    case "refund_settled":
    case "refund_refused": {
      const id = event.refundId;
      if (id !== undefined) {
        if (s.refundInFlight && s.refundId === id) {
          s = { ...s, refundInFlight: false, refundId: null };
        } else {
          return { state: s, effects };
        }
      } else if (s.staleRefundCount > 0) {
        // An answer for a refund sent before the last lock or person change does not touch this person.
        return { state: { ...s, staleRefundCount: s.staleRefundCount - 1 }, effects };
      } else if (s.refundInFlight) {
        s = { ...s, refundInFlight: false, refundId: null };
      } else {
        return { state: s, effects };
      }
      if (s.lockWaiting) {
        s = setLockWaiting(s, effects, false);
        if (s.mode === "trusted" && s.session !== null) {
          s = lockNow(s, effects, event.nowMs);
        }
      }
      return { state: s, effects };
    }

    case "lock_context_changed": {
      s = {
        ...s,
        lockContext: event.lockContext,
        ...(event.hasOpenSale !== undefined ? { hasOpenSale: event.hasOpenSale } : {}),
        ...(event.hasOpenRefund !== undefined ? { hasOpenRefund: event.hasOpenRefund } : {}),
      };
      s = tryPendingLock(s, effects, event.nowMs);
      return { state: s, effects };
    }

    case "sale_state_changed": {
      s = {
        ...s,
        lockContext: event.lockContext,
        hasOpenSale: event.hasOpenSale,
        hasOpenRefund: event.hasOpenRefund,
      };
      s = tryPendingLock(s, effects, event.nowMs);
      if (s.pad?.mode.kind === "unlock") effects.push({ type: "render_pad" });
      return { state: s, effects };
    }

    case "pending_lock_tick": {
      s = tryPendingLock(s, effects, event.nowMs);
      return { state: s, effects };
    }

    case "wait_tick": {
      if (s.waitLeft <= 0) return { state: s, effects };
      const nextWait = s.waitLeft - 1;
      if (nextWait <= 0) {
        s = { ...s, waitLeft: 0, message: "", isError: false };
        effects.push({ type: "stop_wait_timer" });
        effects.push({ type: "announce", message: "You can try your PIN again." });
      } else {
        s = { ...s, waitLeft: nextWait };
      }
      effects.push({ type: "render_pad" });
      return { state: s, effects };
    }

    case "message_set": {
      s = { ...s, message: event.message, isError: event.isError };
      effects.push({ type: "render_pad" });
      return { state: s, effects };
    }

    case "change_pin_open": {
      if (s.mode !== "trusted" || !s.session) return { state: s, effects };
      if (s.session.offline) {
        effects.push({ type: "alert", message: "You signed in offline. Lock and enter your PIN online before changing it." });
        return { state: s, effects };
      }
      if (!s.online) {
        effects.push({ type: "alert", message: OFFLINE_CHANGE_PIN_MESSAGE });
        return { state: s, effects };
      }
      s = openPad(s, effects, { kind: "change", step: "old" }, event.nowMs).state;
      effects.push({ type: "announce", message: "Enter your current PIN." });
      return { state: s, effects };
    }

    case "change_pin_step": {
      if (s.pad?.id !== event.padId || s.pad.mode.kind !== "change") return { state: s, effects };
      s = {
        ...s,
        pad: { ...s.pad, mode: { kind: "change", step: event.step } },
        message: event.message ?? "",
        isError: event.isError ?? false,
      };
      effects.push({ type: "reset_buffer" });
      if (event.waitSeconds !== undefined) {
        s = startWait(s, effects, event.waitSeconds);
      } else {
        effects.push({ type: "render_pad" });
      }
      return { state: s, effects };
    }

    case "change_pin_sent": {
      const currentPad = s.pad;
      if (!currentPad || currentPad.id !== event.padId || currentPad.mode.kind !== "change") return { state: s, effects };
      s = recordActivity(s, effects, event.nowMs);
      if (!s.online) {
        effects.push({ type: "clear_pending_pins" });
        effects.push({ type: "reset_buffer" });
        s = { ...s, pad: { ...currentPad, mode: { kind: "change", step: "old" } }, message: OFFLINE_CHANGE_PIN_MESSAGE, isError: true };
        effects.push({ type: "render_pad" });
        return { state: s, effects };
      }
      s = { ...s, message: "", isError: false };
      s = setPadBusy(s, effects, event.padId, true, "Saving new PIN…");
      effects.push({ type: "post_change_pin", padId: event.padId });
      return { state: s, effects };
    }

    case "change_pin_answered": {
      if (event.status === 401 || (event.status === 403 && event.err?.code === "not_a_till")) {
        if (s.pad?.id === event.padId) {
          effects.push({ type: "clear_pending_pins" });
          effects.push({ type: "reset_buffer" });
        }
        s = triggerConfirmUnauthorized(s, effects);
        s = setPadBusy(s, effects, event.padId, false);
        return { state: s, effects };
      }
      const currentPad = s.pad;
      if (!currentPad || currentPad.id !== event.padId) {
        s = observeHeaders(s, effects, event.headers);
        return { state: s, effects };
      }
      if (event.ok) {
        effects.push({ type: "clear_pending_pins" });
        s = closeSubPad(s, effects, true, event.padId);
        effects.push({ type: "announce", message: "Your PIN is changed." });
        s = triggerRefreshState(s, effects);
        return { state: s, effects };
      }
      s = observeHeaders(s, effects, event.headers);
      effects.push({ type: "reset_buffer" });
      const err = event.err;
      if (event.status === 429 && err?.code === "pin_wait") {
        effects.push({ type: "clear_pending_pins" });
        s = { ...s, pad: { ...currentPad, mode: { kind: "change", step: "old" } } };
        s = startWait(s, effects, err.waitSeconds ?? 30);
      } else if (err?.code === "pin_taken" || err?.code === "invalid") {
        s = { ...s, pad: { ...currentPad, mode: { kind: "change", step: "new" } }, message: err.message, isError: true };
        effects.push({ type: "render_pad" });
        if (err.waitSeconds !== undefined) s = startWait(s, effects, err.waitSeconds);
      } else {
        effects.push({ type: "clear_pending_pins" });
        s = { ...s, pad: { ...currentPad, mode: { kind: "change", step: "old" } }, message: err?.message ?? "Could not change PIN.", isError: true };
        effects.push({ type: "render_pad" });
        if (err?.waitSeconds !== undefined) s = startWait(s, effects, err.waitSeconds);
      }
      s = setPadBusy(s, effects, event.padId, false);
      return { state: s, effects };
    }

    case "change_pin_failed": {
      if (s.pad?.id === event.padId) {
        effects.push({ type: "clear_pending_pins" });
        effects.push({ type: "reset_buffer" });
        s = { ...s, pad: { ...s.pad, mode: { kind: "change", step: "old" } }, message: OFFLINE_CHANGE_PIN_MESSAGE, isError: true };
        effects.push({ type: "render_pad" });
      }
      s = setPadBusy(s, effects, event.padId, false);
      return { state: s, effects };
    }

    case "approval_open": {
      if (s.mode !== "pins_off" && (s.mode !== "trusted" || !s.session)) return { state: s, effects };
      if (s.session?.offline) {
        effects.push({ type: "alert", message: "You signed in offline. Reconnect and enter your PIN again before approvals." });
        s = lockNow(s, effects, event.nowMs);
        return { state: s, effects };
      }
      if (!s.online) {
        effects.push({ type: "alert", message: OFFLINE_APPROVAL_MESSAGE });
        return { state: s, effects };
      }
      s = { ...s, hasApprovalPending: true };
      s = openPad(s, effects, { kind: "approve" }, event.nowMs).state;
      effects.push({ type: "announce", message: "Ask someone who may approve to enter their PIN." });
      return { state: s, effects };
    }

    case "approval_sent": {
      if (s.pad?.id !== event.padId || s.pad.mode.kind !== "approve") return { state: s, effects };
      s = recordActivity(s, effects, event.nowMs);
      if (!s.online) {
        effects.push({ type: "reset_buffer" });
        s = { ...s, message: OFFLINE_APPROVAL_MESSAGE, isError: true };
        effects.push({ type: "render_pad" });
        return { state: s, effects };
      }
      s = { ...s, message: "", isError: false };
      s = setPadBusy(s, effects, event.padId, true, "Checking approval…");
      effects.push({ type: "submit_approval", padId: event.padId });
      return { state: s, effects };
    }

    case "approval_answered": {
      if (s.pad?.id !== event.padId) return { state: s, effects };
      if (event.ok) {
        s = closeSubPad(s, effects, true, event.padId);
        return { state: s, effects };
      }
      effects.push({ type: "reset_buffer" });
      if (event.close) {
        s = closeSubPad(s, effects, false, event.padId);
        return { state: s, effects };
      }
      if (event.pinError) {
        if (event.pinError.code === "pin_wait" || event.pinError.waitSeconds !== undefined) {
          s = startWait(s, effects, event.pinError.waitSeconds ?? 30);
        } else {
          s = { ...s, message: event.pinError.message, isError: true };
          effects.push({ type: "render_pad" });
        }
      } else {
        s = { ...s, message: "That PIN did not work. Try again.", isError: true };
        effects.push({ type: "render_pad" });
      }
      s = setPadBusy(s, effects, event.padId, false);
      return { state: s, effects };
    }

    case "approval_failed": {
      if (s.pad?.id === event.padId) {
        effects.push({ type: "reset_buffer" });
        s = { ...s, message: "Could not check approval. Try again.", isError: true };
        effects.push({ type: "render_pad" });
      }
      s = setPadBusy(s, effects, event.padId, false);
      return { state: s, effects };
    }

    case "close_sub_pad": {
      s = closeSubPad(s, effects, event.ok, event.expectedPadId);
      return { state: s, effects };
    }

    case "notices_loaded": {
      s = { ...s, notices: event.notices };
      effects.push({ type: "render_notices" });
      return { state: s, effects };
    }

    case "notice_recorded": {
      if (s.notices.some((n) => n.refund_id === event.notice.refund_id)) return { state: s, effects };
      s = { ...s, notices: [...s.notices, event.notice] };
      effects.push({ type: "render_notices" });
      return { state: s, effects };
    }

    case "notice_dismissed": {
      const next = s.notices.filter((n) => n.refund_id !== event.refundId);
      if (next.length !== s.notices.length) {
        s = { ...s, notices: next };
        effects.push({ type: "persist_dismiss_notice", refundId: event.refundId });
        effects.push({ type: "render_notices" });
      }
      return { state: s, effects };
    }
  }
}

/** Applies cross-cutting rules after every event: locked-here, waiting-to-lock, and stale refunds. */
export function step(state: TillMachineState, event: TillEvent): StepResult {
  const previous = state;
  const result = stepCore(state, event);
  let s = result.state;
  let effects = result.effects;

  const previousLocked = previous.lockedHere;
  const nextLocked = lockedHereOf(s);
  if (s.lockedHere !== nextLocked) s = { ...s, lockedHere: nextLocked };
  if (nextLocked !== previousLocked) effects = [...effects, { type: "persist_locked_here", locked: nextLocked }];

  // Any lock, sign-in change, or mode change ends a waiting-to-lock request and makes an old refund answer stale.
  const prevPerson = previous.session ? `${previous.session.staff.id}:${previous.session.offline ? "offline" : "online"}` : null;
  const nextPerson = s.session ? `${s.session.staff.id}:${s.session.offline ? "offline" : "online"}` : null;
  const changedHands = prevPerson !== nextPerson || previous.mode !== s.mode || (previous.session !== null && s.session === null);
  if (changedHands) {
    if (s.lockWaiting) {
      s = { ...s, lockWaiting: false };
      effects = [...effects, { type: "notify_lock_waiting", waiting: false }];
    }
    if (s.refundInFlight) {
      s = { ...s, refundInFlight: false, refundId: null, staleRefundCount: s.staleRefundCount + 1 };
    }
  }
  return { state: s, effects };
}
