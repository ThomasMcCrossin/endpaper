/** Trusted till PIN state, offline verification, wait tracking, auto-lock, and scanner-safe key buffering. */
import type { OfflinePin, TillPerson, TillState } from "./till-state.ts";

export const TILL_STATE_KEY = "till_state";
export const OFFLINE_TRIES_KEY = "pin_tries";
export const LAST_ACTIVITY_KEY = "last_activity_at";
export const LOCKED_HERE_KEY = "locked_here";

const IN_A_ROW = 5;
const FIRST_WAIT_MS = 30_000;
const WAIT_MS = 60_000;
const IN_AN_HOUR = 20;
const HOUR_MS = 60 * 60_000;
/** Longest believable wait from a clock that has not been moved far back. */
const MAX_WAIT_SPAN_MS = 60 * 60_000;

export type TillMode = "legacy" | "pins_off" | "trusted";

export interface OfflinePinTries {
  fails: number;
  wait_until: string | null;
  recent: string[];
}

export interface PinSession {
  staff: TillPerson;
  /** True when opened with an offline hash; refunds and approvals require re-entering the PIN online. */
  offline: boolean;
}

export interface TillApiError {
  code: string;
  message: string;
  waitSeconds?: number;
}

/** A till state reply carrying the server's till id and change number. */
export interface NumberedTillState extends TillState {
  readonly till_id: string;
  readonly seq: number;
}

/** Trusted-till headers attached to every `/api/*` response. */
export interface TillHeaders {
  readonly till_id: string | null;
  readonly seq: number | null;
}

export function parseTillHeaders(headers: { get(name: string): string | null } | undefined | null): TillHeaders {
  if (!headers || typeof headers.get !== "function") return { till_id: null, seq: null };
  const rawId = headers.get("x-till-id");
  const till_id = rawId !== null && rawId.trim() !== "" ? rawId.trim() : null;
  const rawSeq = headers.get("x-till-seq");
  let seq: number | null = null;
  if (rawSeq !== null && /^\d+$/.test(rawSeq.trim())) {
    const parsed = Number(rawSeq.trim());
    if (Number.isSafeInteger(parsed) && parsed >= 0) seq = parsed;
  }
  return { till_id, seq };
}

export const EMPTY_OFFLINE_TRIES: OfflinePinTries = { fails: 0, wait_until: null, recent: [] };

export const OFFLINE_REAUTH_MESSAGE =
  "You signed in offline. Reconnect and enter your PIN again before refunds or approvals.";
export const OFFLINE_CHANGE_PIN_MESSAGE =
  "Changing your PIN needs a connection to the server.";
export const OFFLINE_APPROVAL_MESSAGE =
  "Approvals need a connection to the server.";
export const SALE_OPEN_PIN_MESSAGE =
  "A sale is open. The next PIN carries it on.";

/** Validates a JSON reply from `/api/till/state`, `/api/till/unlock`, or `/api/till/lock`. */
export function parseTillState(raw: unknown): NumberedTillState | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (
    typeof value.till_id !== "string" ||
    value.till_id.trim() === "" ||
    typeof value.seq !== "number" ||
    !Number.isSafeInteger(value.seq) ||
    value.seq < 0 ||
    typeof value.till !== "string" ||
    typeof value.pins !== "boolean" ||
    (value.pin_length !== 4 && value.pin_length !== 6) ||
    typeof value.lock_minutes !== "number" ||
    !Number.isInteger(value.lock_minutes) ||
    value.lock_minutes < 1 ||
    value.lock_minutes > 60 ||
    typeof value.iterations !== "number" ||
    !Number.isInteger(value.iterations) ||
    value.iterations < 1 ||
    !Array.isArray(value.offline)
  ) {
    return null;
  }
  const signedIn = parsePerson(value.signed_in);
  if (value.signed_in !== null && signedIn === null) return null;
  const offline: OfflinePin[] = [];
  for (const row of value.offline) {
    if (typeof row !== "object" || row === null) return null;
    const entry = row as Record<string, unknown>;
    if (
      typeof entry.staff_id !== "string" ||
      typeof entry.name !== "string" ||
      typeof entry.may_approve !== "boolean" ||
      typeof entry.salt !== "string" ||
      typeof entry.hash !== "string"
    ) {
      return null;
    }
    offline.push({
      staff_id: entry.staff_id,
      name: entry.name,
      may_approve: entry.may_approve,
      salt: entry.salt,
      hash: entry.hash,
    });
  }
  return {
    till_id: value.till_id,
    seq: value.seq,
    till: value.till,
    pins: value.pins,
    pin_length: value.pin_length,
    lock_minutes: value.lock_minutes,
    signed_in: signedIn,
    offline,
    iterations: value.iterations,
  };
}

function parsePerson(raw: unknown): TillPerson | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (
    typeof value.id !== "string" ||
    typeof value.name !== "string" ||
    typeof value.may_approve !== "boolean"
  ) {
    return null;
  }
  return { id: value.id, name: value.name, may_approve: value.may_approve };
}

/**
 * Reads either `/api/till/*` errors (`{ error: { code, message, fields } }`)
 * or `/api/pos/*` errors (`{ error: code, message }`).
 */
export function parseTillError(
  status: number,
  body: unknown,
  retryAfterHeader?: string | null,
): TillApiError {
  const obj = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const nested = typeof obj.error === "object" && obj.error !== null ? (obj.error as Record<string, unknown>) : null;
  const code = nested
    ? typeof nested.code === "string" ? nested.code : `http_${status}`
    : typeof obj.error === "string" ? obj.error : `http_${status}`;
  const message = nested
    ? typeof nested.message === "string" ? nested.message : `The server answered ${status}.`
    : typeof obj.message === "string" ? obj.message : `The server answered ${status}.`;
  let waitSeconds: number | undefined;
  const fields = nested && typeof nested.fields === "object" && nested.fields !== null
    ? (nested.fields as Record<string, unknown>)
    : null;
  if (fields && typeof fields.seconds === "string" && /^\d+$/.test(fields.seconds.trim())) {
    waitSeconds = Math.max(1, Number(fields.seconds.trim()));
  } else if (retryAfterHeader && /^\d+$/.test(retryAfterHeader.trim())) {
    waitSeconds = Math.max(1, Number(retryAfterHeader.trim()));
  } else if (status === 429 && code === "pin_wait") {
    const match = /\b(\d+)\s+second/i.exec(message);
    if (match) waitSeconds = Math.max(1, Number(match[1]));
  }
  return waitSeconds === undefined ? { code, message } : { code, message, waitSeconds };
}

export function waitMessage(seconds: number): string {
  const safe = Math.max(1, Math.ceil(seconds));
  return `Too many wrong PINs. Wait ${safe} ${safe === 1 ? "second" : "seconds"}.`;
}

// --- Offline PIN verification (PBKDF2-SHA256) --------------------------------------------------

const encoder = new TextEncoder();

function toHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time comparison for equal-length hex strings. */
export function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** PBKDF2-SHA256 of `pin` with UTF-8 bytes of `salt`, 256 bits, lowercase hex. */
export async function derivePinHash(pin: string, salt: string, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(pin), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: encoder.encode(salt), iterations },
    key,
    256,
  );
  return toHex(bits);
}

/** Checks a PIN against `state.offline` hashes. Returns the matching person and hash, or null. */
export async function matchOfflinePin(
  pin: string,
  state: TillState,
): Promise<{ person: TillPerson; hash: string } | null> {
  if (!state.pins || !/^\d+$/.test(pin) || pin.length !== state.pin_length) return null;
  let matched: { person: TillPerson; hash: string } | null = null;
  for (const row of state.offline) {
    const derived = await derivePinHash(pin, row.salt, state.iterations);
    if (sameHex(derived, row.hash.toLowerCase()) && matched === null) {
      matched = {
        person: { id: row.staff_id, name: row.name, may_approve: row.may_approve },
        hash: row.hash,
      };
    }
  }
  return matched;
}

/** Checks a PIN against `state.offline` hashes. Returns the matching person, or null. */
export async function checkOfflinePin(pin: string, state: TillState): Promise<TillPerson | null> {
  return (await matchOfflinePin(pin, state))?.person ?? null;
}

// --- Offline wrong-try tracking ----------------------------------------------------------------

/** Seconds left in an active offline wait, or 0 when the pad may accept tries. */
export function remainingWaitSeconds(tries: OfflinePinTries | undefined, nowMs: number): number {
  if (!tries?.wait_until) return 0;
  const until = Date.parse(tries.wait_until);
  if (!Number.isFinite(until)) return 0;
  const delta = until - nowMs;
  if (delta <= 0 || delta > MAX_WAIT_SPAN_MS) return 0;
  return Math.ceil(delta / 1000);
}

/**
 * Mirrors the server's wrong-PIN rule on this device:
 * - After 5 wrong in a row, wait 30 s, then 60 s for each further one.
 * - More than 20 wrong in an hour (not cleared by a right PIN) waits 60 s each.
 * - A right PIN clears only the in-a-row count and wait.
 */
export function nextOfflineTries(
  current: OfflinePinTries | undefined,
  nowMs: number,
  matched: boolean,
): { blocked: true; waitSeconds: number; tries: OfflinePinTries } | { blocked: false; tries: OfflinePinTries } {
  const base = current ?? EMPTY_OFFLINE_TRIES;
  const activeWait = remainingWaitSeconds(base, nowMs);
  if (activeWait > 0) return { blocked: true, waitSeconds: activeWait, tries: base };
  const recent = base.recent.filter((iso) => {
    const then = Date.parse(iso);
    return Number.isFinite(then) && then > nowMs - HOUR_MS;
  });
  if (matched) {
    return { blocked: false, tries: { fails: 0, wait_until: null, recent } };
  }
  const fails = base.fails + 1;
  const updatedRecent = [...recent, new Date(nowMs).toISOString()];
  const waitMs = fails > IN_A_ROW || updatedRecent.length > IN_AN_HOUR
    ? WAIT_MS
    : fails === IN_A_ROW
      ? FIRST_WAIT_MS
      : 0;
  const wait_until = waitMs > 0 ? new Date(nowMs + waitMs).toISOString() : null;
  return { blocked: false, tries: { fails, wait_until, recent: updatedRecent } };
}

// --- Auto-lock rules ---------------------------------------------------------------------------

export function isAutoLockDue(
  lastActivityMs: number | undefined,
  lockMinutes: number,
  nowMs: number,
): boolean {
  if (lastActivityMs === undefined || !Number.isFinite(lastActivityMs)) return false;
  return nowMs - lastActivityMs >= lockMinutes * 60_000;
}

/** Never lock while a card step, a part payment, or an unfinished refund step is on screen. */
export function canAutoLock(context: {
  cardOpen: boolean;
  hasPartPayment: boolean;
  unfinishedRefundOnScreen: boolean;
}): boolean {
  return !(context.cardOpen || context.hasPartPayment || context.unfinishedRefundOnScreen);
}

// --- Physical keyboard vs barcode scanner guard ------------------------------------------------

export function digitKey(key: string): string | null {
  return key.length === 1 && key >= "0" && key <= "9" ? key : null;
}

export interface PinKeyBufferOptions {
  /** Maximum pause between consecutive scanner characters (matches `createScanCollector`). */
  maxGapMs?: number;
  /** Quiet time after the final digit from a physical keyboard before auto-submitting. */
  settleMs?: number;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  onDigits: (digits: string) => void;
  onSubmit: (pin: string) => void;
  onBarcodeBlocked: () => void;
}

/**
 * Accepts digits typed on the number pad or a physical keyboard, supports Backspace,
 * submits automatically on the last digit (no Enter key), and rejects rapid barcode bursts
 * so a scanned barcode can never be submitted as a PIN.
 */
export function createPinKeyBuffer(options: PinKeyBufferOptions) {
  const maxGapMs = options.maxGapMs ?? 50;
  const settleMs = options.settleMs ?? 90;
  const now = options.now ?? (() => performance.now());
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let length: 4 | 6 = 6;
  let value = "";
  let beforeBurst = "";
  let burstCount = 0;
  let lastKeyAt = 0;
  let inBarcode = false;
  let pendingTimer: unknown;

  function cancelPending(): void {
    if (pendingTimer !== undefined) {
      clearTimer(pendingTimer);
      pendingTimer = undefined;
    }
  }

  function reset(nextLength?: 4 | 6): void {
    cancelPending();
    if (nextLength !== undefined) length = nextLength;
    value = "";
    beforeBurst = "";
    burstCount = 0;
    lastKeyAt = 0;
    inBarcode = false;
    options.onDigits(value);
  }

  function appendDigit(digit: string, fromTap: boolean): void {
    if (fromTap) {
      const blocked = inBarcode;
      inBarcode = false;
      lastKeyAt = 0;
      cancelPending();
      burstCount = 0;
      if (blocked) value = "";
      if (value.length >= length) return;
      value += digit;
      options.onDigits(value);
      if (value.length === length) {
        const pin = value;
        options.onSubmit(pin);
      }
      return;
    }

    const at = now();
    const fast = lastKeyAt > 0 && at - lastKeyAt <= maxGapMs;
    if (inBarcode) {
      if (fast) {
        lastKeyAt = at;
        return;
      }
      // A key after the scanner burst gap starts a new entry; the pad is not stuck ignoring digits.
      inBarcode = false;
      lastKeyAt = at;
      beforeBurst = "";
      burstCount = 1;
      value = "";
    } else {
      lastKeyAt = at;
    }

    if (fast) {
      burstCount += 1;
      // More characters than a PIN arriving at scanner speed: discard the whole burst.
      if (pendingTimer !== undefined || burstCount >= length + 1) {
        cancelPending();
        inBarcode = true;
        value = beforeBurst;
        options.onDigits(value);
        options.onBarcodeBlocked();
        return;
      }
    } else {
      beforeBurst = value;
      burstCount = 1;
    }

    if (value.length >= length) {
      if (fast) {
        cancelPending();
        inBarcode = true;
        value = beforeBurst;
        options.onDigits(value);
        options.onBarcodeBlocked();
      }
      return;
    }

    value += digit;
    options.onDigits(value);
    if (value.length === length) {
      const pin = value;
      cancelPending();
      pendingTimer = setTimer(() => {
        pendingTimer = undefined;
        if (!inBarcode && value === pin) options.onSubmit(pin);
      }, settleMs);
    }
  }

  function backspace(): void {
    cancelPending();
    inBarcode = false;
    burstCount = 0;
    if (value.length === 0) return;
    value = value.slice(0, -1);
    beforeBurst = value;
    options.onDigits(value);
  }

  /** Called when a scanner burst finishes (Enter/Tab) or non-digit burst is detected. */
  function blockBarcodeBurst(): void {
    cancelPending();
    inBarcode = false;
    burstCount = 0;
    value = "";
    beforeBurst = "";
    lastKeyAt = 0;
    options.onDigits(value);
    options.onBarcodeBlocked();
  }

  /** Feeds a non-digit key so a fast barcode burst clears even if it only started with digits. */
  function noteKey(key: string): void {
    if (key === "Shift" || key === "CapsLock") {
      const at = now();
      if (!(lastKeyAt > 0 && at - lastKeyAt <= maxGapMs)) {
        inBarcode = false;
        burstCount = 0;
      }
      return;
    }
    const at = now();
    const fast = lastKeyAt > 0 && at - lastKeyAt <= maxGapMs;
    if (!fast) inBarcode = false;
    if ((key === "Enter" || key === "Tab") && (inBarcode || (fast && burstCount >= 4))) {
      blockBarcodeBurst();
      return;
    }
    if (key === "Enter" || key === "Tab") {
      inBarcode = false;
      burstCount = 0;
      lastKeyAt = 0;
      return;
    }
    if (key.length === 1 && digitKey(key) === null) {
      if (fast && pendingTimer !== undefined) {
        blockBarcodeBurst();
        return;
      }
      lastKeyAt = at;
      if (fast) burstCount += 1;
      else burstCount = 1;
      return;
    }
    if (!fast) inBarcode = false;
  }

  return {
    get value() { return value; },
    get length() { return length; },
    reset,
    tapDigit: (digit: string) => {
      const d = digitKey(digit);
      if (d !== null) appendDigit(d, true);
    },
    typeDigit: (digit: string) => {
      const d = digitKey(digit);
      if (d !== null) appendDigit(d, false);
    },
    backspace,
    noteKey,
    blockBarcodeBurst,
    cancel: () => cancelPending(),
  };
}
