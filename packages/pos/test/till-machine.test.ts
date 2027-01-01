import { describe, expect, it } from "vitest";
import type { NumberedTillState } from "../src/pin-pad.ts";
import {
  initialTillMachineState,
  LOCK_WAITING_MESSAGE,
  step,
  type TillEvent,
  type TillMachineState,
} from "../src/till-machine.ts";

const casey = { id: "s_1", name: "Casey", may_approve: false };
const robin = { id: "s_2", name: "Robin", may_approve: true };

function tillState(signed_in: NumberedTillState["signed_in"], overrides: Partial<NumberedTillState> = {}): NumberedTillState {
  return {
    till_id: "t_1",
    seq: 1,
    till: "Counter",
    pins: true,
    pin_length: 4,
    lock_minutes: 15,
    signed_in,
    offline: [],
    iterations: 1000,
    ...overrides,
  };
}

function boot(saved: NumberedTillState | undefined, overrides: Partial<Extract<TillEvent, { type: "boot" }>> = {}): TillMachineState {
  return step(initialTillMachineState(), {
    type: "boot",
    saved,
    tries: undefined,
    activity: 1_000,
    savedLockedHere: false,
    online: true,
    nowMs: 1_000,
    ...overrides,
  }).state;
}

describe("waiting to lock and old refunds", () => {
  it("clears waiting on a forced lock and person change, and ignores the old refund without locking or suppressing the new one", () => {
    let s = boot(tillState(casey));
    s = step(s, { type: "state_answered", purpose: "boot", parsed: tillState(casey), nowMs: 1_000, persistedActivityAt: 1_000 }).state;
    expect(s.session?.staff.id).toBe("s_1");

    s = step(s, { type: "refund_sent" }).state;
    s = step(s, { type: "lock", nowMs: 2_000 }).state;
    expect(s.lockWaiting).toBe(true);

    // Server forces the till locked while Casey's refund is still unanswered.
    s = step(s, { type: "refresh_state" }).state;
    s = step(s, {
      type: "state_answered",
      purpose: "refresh",
      parsed: tillState(null, { seq: 2 }),
      nowMs: 3_000,
      persistedActivityAt: 1_000,
    }).state;
    expect(s.session).toBeNull();
    expect(s.lockWaiting).toBe(false);
    expect(s.refundInFlight).toBe(false);
    expect(s.staleRefundCount).toBe(1);

    // Robin signs in and starts their own refund.
    const padId = s.pad!.id;
    s = step(s, { type: "unlock_sent", nowMs: 4_000 }).state;
    s = step(s, {
      type: "unlock_answered",
      padId,
      ok: true,
      status: 200,
      parsed: tillState(robin, { seq: 3 }),
      err: null,
      nowMs: 4_100,
    }).state;
    expect(s.session?.staff.id).toBe("s_2");
    s = step(s, { type: "refund_sent" }).state;
    expect(s.refundInFlight).toBe(true);

    // Casey's old refund settles: it neither locks Robin nor clears Robin's refund.
    const stale = step(s, { type: "refund_settled", nowMs: 5_000 });
    expect(stale.state.session?.staff.id).toBe("s_2");
    expect(stale.state.lockWaiting).toBe(false);
    expect(stale.state.refundInFlight).toBe(true);
    expect(stale.effects.some((effect) => effect.type === "notify_lock_waiting" || (effect.type === "announce" && effect.message === LOCK_WAITING_MESSAGE))).toBe(false);

    // Robin's own refund still settles normally.
    const own = step(stale.state, { type: "refund_settled", nowMs: 6_000 });
    expect(own.state.refundInFlight).toBe(false);
    expect(own.state.session?.staff.id).toBe("s_2");
  });
});

describe("locked here follows the machine state", () => {
  it("sets locked here on a forced server lock and on an offline unlock before the start-up check settles", () => {
    let s = boot(tillState(casey));
    s = step(s, { type: "state_answered", purpose: "boot", parsed: tillState(casey), nowMs: 1_000, persistedActivityAt: 1_000 }).state;
    expect(s.lockedHere).toBe(false);
    s = step(s, { type: "refresh_state" }).state;
    const forced = step(s, {
      type: "state_answered",
      purpose: "refresh",
      parsed: tillState(null, { seq: 2 }),
      nowMs: 2_000,
      persistedActivityAt: 1_000,
    });
    expect(forced.state.lockedHere).toBe(true);
    expect(forced.effects).toContainEqual({ type: "persist_locked_here", locked: true });

    const pending = boot(tillState(null), { savedLockedHere: false });
    expect(pending.lockedHere).toBe(false);
    const padId = pending.pad!.id;
    const offline = step(pending, {
      type: "offline_pin_checked",
      padId,
      matched: { person: casey, hash: "abc" },
      nowMs: 2_000,
      fromOnlineFallback: false,
    });
    expect(offline.state.session?.offline).toBe(true);
    expect(offline.state.lockedHere).toBe(true);
    expect(offline.effects).toContainEqual({ type: "persist_locked_here", locked: true });
  });
});

describe("refused unlock and locked here", () => {
  it("puts a message on the pad for a refused unlock and keeps locked here across 401 and till removal", () => {
    let s = boot(tillState(null), { savedLockedHere: true });
    expect(s.lockedHere).toBe(true);
    const padId = s.pad!.id;
    s = step(s, { type: "unlock_sent", nowMs: 2_000 }).state;
    const refused = step(s, {
      type: "unlock_answered",
      padId,
      ok: false,
      status: 401,
      parsed: null,
      err: { code: "unauthorized", message: "You have been signed out. Sign in again." },
      nowMs: 2_100,
    });
    expect(refused.state.pad?.id).toBe(padId);
    expect(refused.state.pad?.busy).toBe(false);
    expect(refused.state.message).not.toBe("");
    expect(refused.state.isError).toBe(true);
    expect(refused.state.lockedHere).toBe(true);

    const removed = step(refused.state, { type: "state_removed", purpose: "confirm_auth" });
    expect(removed.state.mode).toBe("legacy");
    expect(removed.state.lockedHere).toBe(true);
    expect(removed.effects).toContainEqual({ type: "persist_locked_here", locked: true });
    const clearIndex = removed.effects.findIndex((effect) => effect.type === "clear_till_state");
    const keepIndex = removed.effects.findIndex((effect) => effect.type === "persist_locked_here" && effect.locked);
    expect(clearIndex).toBeGreaterThanOrEqual(0);
    expect(keepIndex).toBeGreaterThan(clearIndex);
  });
});

describe("409 locked while the till thinks PINs are off", () => {
  it("records the headers, fetches state, and opens the pad when PINs are actually on", () => {
    let s = boot(tillState(null, { pins: false }));
    s = step(s, {
      type: "state_answered",
      purpose: "refresh",
      parsed: tillState(null, { pins: false, seq: 1 }),
      nowMs: 1_000,
      persistedActivityAt: 1_000,
    }).state;
    expect(s.mode).toBe("pins_off");

    const seen = step(s, {
      type: "server_locked",
      message: "Enter your PIN on the till first.",
      info: { headers: { till_id: "t_1", seq: 2 }, requestStaffId: null },
      nowMs: 2_000,
    });
    expect(seen.effects).toContainEqual({ type: "fetch_state", purpose: "refresh" });
    expect(seen.state.refreshingState).toBe(true);

    const pad = step(seen.state, {
      type: "state_answered",
      purpose: "refresh",
      parsed: tillState(null, { pins: true, seq: 2 }),
      nowMs: 2_100,
      persistedActivityAt: 1_000,
    }).state;
    expect(pad.mode).toBe("trusted");
    expect(pad.pad?.mode.kind).toBe("unlock");
    expect(pad.lockedHere).toBe(true);
  });
});
