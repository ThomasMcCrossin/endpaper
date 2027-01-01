import { parseTillHeaders, type TillHeaders } from "./pin-pad.ts";
import type { OutboxEntry, PosStore } from "./store.ts";

export type SendOutcome =
  | { kind: "accepted" }
  | { kind: "already_accepted" }
  | { kind: "rejected"; message: string }
  | { kind: "conflict"; message: string }
  | { kind: "sign_in" }
  /** `server_wide` means other sales would fail the same way right now. */
  | { kind: "retry"; message: string; server_wide: boolean; retry_after_ms?: number };

export interface SaleTransport {
  send(sale: { sale_id: string; body: string; staff_id?: string | null }): Promise<SendOutcome>;
}

const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

/** The device clock can be moved, so a wait it cannot explain is over. Records from older versions have no `since`. */
function stillWaiting(until: number, since: number | undefined, at: number): boolean {
  return at < until && until - at <= MAX_RETRY_AFTER_MS && !(since !== undefined && at < since);
}

export function parseRetryAfter(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - now;
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS) : undefined;
}

export interface HttpTransportOptions {
  fetch?: typeof fetch;
  url?: string;
  timeoutMs?: number;
  now?: () => number;
  /** Called on 401 so a trusted till confirms with `/api/till/state` before clearing saved state. */
  onUnauthorized?: () => void;
  /** Called with `x-till-id` and `x-till-seq` on every response. */
  onTillHeaders?: (headers: TillHeaders) => void;
}

export function httpTransport(options: HttpTransportOptions = {}): SaleTransport {
  const send = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const now = options.now ?? Date.now;
  return {
    async send(sale) {
      let response: Response;
      let reply: { sale_id?: unknown; status?: unknown; error?: unknown; message?: unknown } = {};
      try {
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          "Idempotency-Key": sale.sale_id,
        };
        if (sale.staff_id) headers["X-Till-Staff"] = sale.staff_id;
        response = await send(options.url ?? "/api/pos/sales", {
          method: "POST",
          headers,
          body: sale.body,
          redirect: "manual",
          signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
        });
        const parsed: unknown = await response.json().catch(() => null);
        if (typeof parsed === "object" && parsed !== null) reply = parsed;
      } catch {
        return { kind: "retry", message: "The server could not be reached.", server_wide: true };
      }
      const { status } = response;
      options.onTillHeaders?.(parseTillHeaders(response.headers));
      // An expired session is often a redirect to a sign-in page, which browsers report as status 0.
      if (response.type === "opaqueredirect" || (status >= 300 && status < 400)) return { kind: "sign_in" };
      const said = typeof reply.message === "string" ? reply.message : `The server answered ${status}.`;
      if (status >= 200 && status < 300) {
        // A captive portal also answers 200, so the reply must name this sale.
        if (reply.sale_id === sale.sale_id && reply.status === "accepted") return { kind: "accepted" };
        if (reply.sale_id === sale.sale_id && reply.status === "already_accepted") {
          return { kind: "already_accepted" };
        }
        return { kind: "retry", message: "The reply did not confirm the sale.", server_wide: true };
      }
      if (status === 401) {
        options.onUnauthorized?.();
        return { kind: "sign_in" };
      }
      if (status === 403) return { kind: "sign_in" };
      if (status === 409 && reply.error === "idempotency_conflict") return { kind: "conflict", message: said };
      if (status >= 400 && status < 500 && ![408, 409, 425, 429].includes(status)) {
        return { kind: "rejected", message: said };
      }
      const wait = parseRetryAfter(response.headers.get("Retry-After"), now());
      return {
        kind: "retry",
        message: said,
        server_wide: [408, 425, 429, 502, 503, 504].includes(status),
        ...(wait === undefined ? {} : { retry_after_ms: wait }),
      };
    },
  };
}

/** Exponential from 2 seconds to 5 minutes, spread over the upper half of each step. */
export function backoffMs(attempts: number, random: number): number {
  const step = Math.min(2000 * 2 ** Math.min(attempts - 1, 20), 5 * 60 * 1000);
  return Math.round(step / 2 + random * (step / 2));
}

/** The part of `navigator.locks` used here. */
export interface Locks {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

export const SYNCED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface SyncOptions {
  store: PosStore;
  transport: SaleTransport;
  now?: () => number;
  random?: () => number;
  locks?: Locks | undefined;
  onChange?: () => void;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export function createSync(options: SyncOptions) {
  const { store, transport } = options;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let timer: unknown;
  let tail: Promise<void> = Promise.resolve();
  let stopped = false;

  async function deliver(entry: OutboxEntry): Promise<SendOutcome> {
    const sale = await store.getSale(entry.sale_id);
    if (!sale || sale.state !== "pending") return { kind: "already_accepted" };
    let outcome: SendOutcome;
    try {
      outcome = await transport.send({
        sale_id: sale.sale_id,
        body: sale.body,
        ...(sale.staff_id ? { staff_id: sale.staff_id } : {}),
      });
    } catch {
      outcome = { kind: "retry", message: "The server could not be reached.", server_wide: true };
    }
    if (outcome.kind === "accepted" || outcome.kind === "already_accepted") {
      await store.markSynced(entry.sale_id, now());
    } else if (outcome.kind === "rejected" || outcome.kind === "conflict") {
      await store.updatePending(entry.sale_id, { state: "parked", problem: outcome.message });
    } else if (outcome.kind === "retry") {
      const attempts = entry.attempts + 1;
      const wait = Math.min(Math.max(backoffMs(attempts, random()), outcome.retry_after_ms ?? 0), MAX_RETRY_AFTER_MS);
      const at = now();
      await store.updatePending(entry.sale_id, {
        attempts,
        next_attempt_at: at + wait,
        waiting_since: at,
        problem: outcome.message,
      });
    }
    return outcome;
  }

  async function run(ignoreBackoff: boolean): Promise<void> {
    const held = await store.syncState();
    if (stillWaiting(held.hold_until, held.held_since, now())) return;
    const tried = new Set<string>();
    let failures = 0;
    for (;;) {
      // Read again each time: sales completed during the drain join it.
      const entry = (await store.outbox("pending")).find(
        (e) => !tried.has(e.sale_id) && (ignoreBackoff || !stillWaiting(e.next_attempt_at, e.waiting_since, now())),
      );
      if (!entry || stopped) break;
      tried.add(entry.sale_id);
      const outcome = await deliver(entry);
      options.onChange?.();
      if (outcome.kind === "sign_in") {
        await store.setSyncState({ hold_until: 0, blocked: "sign_in" });
        return;
      }
      if (outcome.kind === "retry") {
        failures += 1;
        const at = now();
        const hold =
          outcome.retry_after_ms === undefined
            ? { hold_until: 0 }
            : { hold_until: at + Math.min(outcome.retry_after_ms, MAX_RETRY_AFTER_MS), held_since: at };
        if (outcome.server_wide || outcome.retry_after_ms !== undefined || failures >= 3) {
          await store.setSyncState({ ...hold, blocked: "unreachable" });
          return;
        }
      } else {
        failures = 0;
        await store.setSyncState({ hold_until: 0, blocked: null });
      }
    }
    if ((await store.outbox("pending")).length === 0) await store.setSyncState({ hold_until: 0, blocked: null });
    await store.prune(now() - SYNCED_RETENTION_MS);
  }

  /** A timer exists only while something is pending and a retry could help. */
  async function schedule(): Promise<void> {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
    if (stopped) return;
    const state = await store.syncState();
    const pending = await store.outbox("pending");
    if (pending.length === 0 || state.blocked === "sign_in") return;
    const at = now();
    const left = (until: number, since: number | undefined) => (stillWaiting(until, since, at) ? until - at : 0);
    const soonest = Math.min(...pending.map((e) => left(e.next_attempt_at, e.waiting_since)));
    const wait = Math.max(soonest, left(state.hold_until, state.held_since), 1000);
    timer = setTimer(() => {
      timer = undefined;
      drain().catch(() => {});
    }, wait);
  }

  /**
   * Sends what is due. The Web Lock keeps two tabs from draining at once. Without it two tabs may
   * send the same sale, and the server's idempotency key is what keeps that to one sale.
   */
  function drain(drainOptions: { ignoreBackoff?: boolean } = {}): Promise<void> {
    const work = async () => {
      try {
        await run(drainOptions.ignoreBackoff === true);
      } finally {
        await schedule();
        options.onChange?.();
      }
    };
    const next = tail.then(() => (options.locks ? options.locks.request("endpaper-pos-sync", work) : work()));
    tail = next.catch(() => {});
    return next;
  }

  return {
    drain,
    stop() {
      stopped = true;
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
    },
  };
}
