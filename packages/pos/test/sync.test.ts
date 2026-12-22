import { describe, expect, it } from "vitest";
import { openStore, type PosStore } from "../src/store.ts";
import { backoffMs, createSync, httpTransport, type Locks, type SaleTransport, type SyncOptions } from "../src/sync.ts";
import { createReceiver, receiverFetch } from "./support/receiver.ts";
import { newTill, ring } from "./support/till.ts";

function harness(store: PosStore, transport: SaleTransport, extra: Partial<SyncOptions> = {}) {
  const clock = { now: 1_000_000 };
  const timers: number[] = [];
  const sync = createSync({
    store,
    transport,
    now: () => clock.now,
    random: () => 0.5,
    setTimer: (_run, ms) => timers.push(ms),
    clearTimer: () => {},
    ...extra,
  });
  return { sync, clock, timers };
}

/** A transport to the reference receiver; `reply` can replace or lose its answer. */
function wired(reply?: (send: () => Promise<Response>) => Promise<Response>) {
  const receiver = createReceiver();
  const real = receiverFetch(receiver);
  const sent: string[] = [];
  const transport = httpTransport({
    fetch: async (url, init) => {
      sent.push(String(init!.body));
      return reply ? reply(() => real(url, init)) : real(url, init);
    },
  });
  return { receiver, transport, sent };
}

describe("crash points", () => {
  it("sends a sale committed before any sync, after a restart", async () => {
    const { factory, store } = await newTill();
    const sold = await ring(store);
    store.close();
    const again = await openStore({ factory });
    const { receiver, transport } = wired();
    await harness(again, transport).sync.drain();
    expect([...receiver.sales.keys()]).toEqual([sold.sale_id]);
    expect((await again.getSale(sold.sale_id))!.state).toBe("synced");
  });

  it("ends with one sale when the server accepted and the reply was lost", async () => {
    const { store } = await newTill();
    await ring(store);
    let lose = true;
    const { receiver, transport, sent } = wired(async (send) => {
      const response = await send();
      if (lose) throw new TypeError("connection reset");
      return response;
    });
    const { sync } = harness(store, transport);
    await sync.drain();
    expect(await store.outbox("pending")).toHaveLength(1);
    lose = false;
    await sync.drain({ ignoreBackoff: true });
    expect(receiver.sales.size).toBe(1);
    expect(sent[1]).toBe(sent[0]);
    expect(await store.outbox("synced")).toHaveLength(1);
  });

  it("replays after a tab closed mid-sync", async () => {
    const { factory, store } = await newTill();
    await ring(store);
    const receiver = createReceiver();
    let arrived!: () => void;
    const reached = new Promise<void>((resolve) => (arrived = resolve));
    const never = httpTransport({
      fetch: async (url, init) => {
        await receiverFetch(receiver)(url, init);
        arrived();
        return new Promise<Response>(() => {});
      },
    });
    void harness(store, never).sync.drain();
    await reached;
    store.close();
    const next = await openStore({ factory });
    const outcomes: string[] = [];
    const inner = httpTransport({ fetch: receiverFetch(receiver) });
    const recording: SaleTransport = {
      send: async (s) => {
        const outcome = await inner.send(s);
        outcomes.push(outcome.kind);
        return outcome;
      },
    };
    await harness(next, recording).sync.drain();
    expect(outcomes).toEqual(["already_accepted"]);
    expect(receiver.sales.size).toBe(1);
  });

  it.each([
    ["with Web Locks", true],
    ["without them", false],
  ])("handles two drains at once %s", async (_name, locked) => {
    const { factory, store } = await newTill();
    for (let i = 0; i < 10; i++) await ring(store);
    let tail: Promise<unknown> = Promise.resolve();
    const locks: Locks = {
      request: <T>(_lock: string, run: () => Promise<T>) => {
        const next = tail.then(run);
        tail = next.catch(() => {});
        return next;
      },
    };
    const { receiver, transport, sent } = wired();
    const extra = locked ? { locks } : {};
    const other = await openStore({ factory });
    await Promise.all([harness(store, transport, extra).sync.drain(), harness(other, transport, extra).sync.drain()]);
    expect(receiver.sales.size).toBe(10);
    expect(await store.outbox("synced")).toHaveLength(10);
    // Without locks a sale may be sent twice; the receiver still holds one.
    if (locked) expect(sent).toHaveLength(10);
  });
});

it("replays 200 sales through random failures to exactly 200 with identical totals", async () => {
  let seed = 20260115;
  const random = () => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
  const { store } = await newTill();
  let total = 0;
  for (let i = 0; i < 200; i++) total += (await ring(store, 100 + Math.floor(random() * 5000))).totals.total_cents;
  const failed = new Set<number>();
  const { receiver, transport } = wired(async (send) => {
    const roll = Math.floor(random() * 10);
    if (roll <= 5) failed.add(roll);
    if (roll === 0) throw new TypeError("offline");
    if (roll === 1) {
      await send();
      throw new TypeError("reply lost");
    }
    if (roll === 2) return Response.json({}, { status: 500 });
    if (roll === 3) return Response.json({}, { status: 503, headers: { "Retry-After": "30" } });
    if (roll === 4) return new Response("<html>Hotel wifi</html>", { status: 200 });
    if (roll === 5) return Response.json({}, { status: 429 });
    return send();
  });
  const { sync, clock } = harness(store, transport);
  for (let round = 0; round < 2000 && (await store.outbox("pending")).length > 0; round++) {
    clock.now += 10 * 60 * 1000;
    await sync.drain();
  }
  expect(failed.size).toBe(6);
  expect(await store.outbox("synced")).toHaveLength(200);
  expect(receiver.sales.size).toBe(200);
  const received = [...receiver.sales.values()].reduce((sum, body) => sum + JSON.parse(body).totals.total_cents, 0);
  expect(received).toBe(total);
}, 60_000);

describe("outcomes", () => {
  const answer = (status: number, body: unknown = {}, headers: Record<string, string> = {}) =>
    httpTransport({ fetch: async () => Response.json(body, { status, headers }), now: () => 0 }).send({
      sale_id: "k",
      body: "{}",
    });

  it("maps HTTP answers", async () => {
    expect(await answer(201, { sale_id: "k", status: "accepted" })).toEqual({ kind: "accepted" });
    expect(await answer(200, { sale_id: "k", status: "already_accepted" })).toEqual({ kind: "already_accepted" });
    expect((await answer(200, { sale_id: "other", status: "accepted" })).kind).toBe("retry");
    for (const s of [400, 404, 410, 413, 422]) expect((await answer(s)).kind, String(s)).toBe("rejected");
    expect((await answer(409, { error: "idempotency_conflict" })).kind).toBe("conflict");
    for (const s of [401, 403]) expect((await answer(s)).kind).toBe("sign_in");
    for (const s of [408, 409, 425, 429, 500, 503]) expect((await answer(s)).kind, String(s)).toBe("retry");
    expect(await answer(429, {}, { "Retry-After": "120" })).toMatchObject({ retry_after_ms: 120_000 });
    expect(await answer(503, {}, { "Retry-After": new Date(5000).toUTCString() })).toMatchObject({ retry_after_ms: 5000 });
  });

  it("parks a rejected sale without blocking later ones, and can requeue it", async () => {
    const { store } = await newTill();
    const [first, second] = [await ring(store), await ring(store)];
    let reject = true;
    const { transport, receiver } = wired(async (send) => {
      if (!reject) return send();
      reject = false;
      return Response.json({ message: "Unknown register." }, { status: 422 });
    });
    const { sync } = harness(store, transport);
    await sync.drain();
    expect(await store.outbox("parked")).toMatchObject([{ sale_id: first.sale_id, problem: "Unknown register." }]);
    expect((await store.getSale(second.sale_id))!.state).toBe("synced");
    await store.requeue(first.sale_id);
    await sync.drain();
    expect(receiver.sales.size).toBe(2);
  });

  it("parks a key the server holds with a different body", async () => {
    const { store } = await newTill();
    const sold = await ring(store);
    const { transport, receiver } = wired();
    receiver.sales.set(sold.sale_id, "{}");
    await harness(store, transport).sync.drain();
    expect(await store.outbox("parked")).toHaveLength(1);
    expect(receiver.sales.get(sold.sale_id)).toBe("{}");
  });

  it("stops for sign-in, keeps everything and sets no timer", async () => {
    const { store } = await newTill();
    await ring(store);
    await ring(store);
    const { transport, sent } = wired(async () => Response.json({}, { status: 401 }));
    const { sync, timers } = harness(store, transport);
    await sync.drain();
    expect(sent).toHaveLength(1);
    expect(timers).toEqual([]);
    expect(await store.outbox("pending")).toHaveLength(2);
    expect((await store.syncState()).blocked).toBe("sign_in");
  });

  it("sends a sale still in its retry wait once signed in, but only when the wait is set aside", async () => {
    const { store } = await newTill();
    await ring(store);
    let status = 500;
    const { transport, receiver } = wired((send) => (status === 200 ? send() : Promise.resolve(Response.json({}, { status }))));
    const { sync } = harness(store, transport);
    await sync.drain();
    status = 401;
    await sync.drain({ ignoreBackoff: true });
    status = 200; // signed in; the till does this after a catalogue download when sync is blocked on sign-in
    await sync.drain();
    expect((await store.syncState()).blocked).toBe("sign_in");
    await sync.drain({ ignoreBackoff: true });
    expect(receiver.sales.size).toBe(1);
    expect((await store.syncState()).blocked).toBeNull();
  });

  it("honours Retry-After even when asked to send now", async () => {
    const { store } = await newTill();
    await ring(store);
    const { transport, sent } = wired(async () => Response.json({}, { status: 429, headers: { "Retry-After": "600" } }));
    const { sync, clock, timers } = harness(store, transport);
    await sync.drain();
    await sync.drain({ ignoreBackoff: true });
    expect(sent).toHaveLength(1);
    expect(timers.at(-1)).toBe(600_000);
    clock.now += 600_000;
    await sync.drain();
    expect(sent).toHaveLength(2);
  });

  it("backs off with jitter and has no timer when nothing is pending", async () => {
    expect([1, 2, 3].map((n) => backoffMs(n, 0))).toEqual([1000, 2000, 4000]);
    expect(backoffMs(30, 1)).toBe(300_000);
    const { store } = await newTill();
    const { sync, timers } = harness(store, wired().transport);
    await sync.drain();
    await ring(store);
    await sync.drain();
    expect(timers).toEqual([]);
  });
});

describe("found in review", () => {
  it.each([
    ["a browser's opaque redirect", { type: "opaqueredirect", status: 0 }],
    ["a visible redirect", { type: "default", status: 302 }],
  ])("asks for sign-in on %s", async (_, answer) => {
    const reply = { ...answer, headers: new Headers(), json: () => Promise.reject(new SyntaxError()) } as unknown as Response;
    const transport = httpTransport({ fetch: async () => reply });
    expect(await transport.send({ sale_id: "a", body: "{}" })).toEqual({ kind: "sign_in" });
  });

  it("holds the whole queue for Retry-After", async () => {
    const { store } = await newTill();
    await ring(store);
    await ring(store);
    const { transport, sent } = wired(async () => new Response("{}", { status: 500, headers: { "Retry-After": "60" } }));
    const { sync, clock } = harness(store, transport);
    await sync.drain();
    expect(sent).toHaveLength(1);
    clock.now += 59_000;
    await sync.drain({ ignoreBackoff: true });
    expect(sent).toHaveLength(1);
  });
});

describe("a device clock that moves", () => {
  const HOUR = 60 * 60 * 1000;
  const failing = (status: number, headers: Record<string, string> = {}) => {
    const down = { yes: true };
    const wire = wired((send) => (down.yes ? Promise.resolve(Response.json({}, { status, headers })) : send()));
    return { ...wire, down };
  };

  it.each([
    ["a backoff", 500, {}],
    ["a Retry-After", 429, { "Retry-After": "600" }],
  ] as const)("sends the sale after a one-hour correction during %s", async (_name, status, headers) => {
    const { store } = await newTill();
    await ring(store);
    const { transport, receiver, down } = failing(status, headers);
    const { sync, clock } = harness(store, transport);
    clock.now = 100 * HOUR;
    await sync.drain();
    down.yes = false;
    clock.now -= HOUR;
    await sync.drain();
    expect(receiver.sales.size).toBe(1);
  });

  it.each([
    ["back", -1],
    ["forward", 1],
  ])("never waits more than a day after a year's jump %s", async (_name, direction) => {
    const { store } = await newTill();
    await ring(store);
    const { transport, sent } = failing(429, { "Retry-After": "86400" });
    const { sync, clock, timers } = harness(store, transport);
    clock.now = 1000 * 24 * HOUR;
    await sync.drain();
    clock.now += direction * 365 * 24 * HOUR;
    await sync.drain();
    await sync.drain();
    // One try before the jump and one after: the new wait is then honoured.
    expect(sent).toHaveLength(2);
    expect(Math.max(...timers)).toBeLessThanOrEqual(24 * HOUR);
  });

  it("does not trust a longer wait saved without the time it was set", async () => {
    const { store } = await newTill();
    const sold = await ring(store);
    await store.updatePending(sold.sale_id, { next_attempt_at: 365 * 24 * HOUR });
    await store.setSyncState({ hold_until: 365 * 24 * HOUR, blocked: "unreachable" });
    const { transport, receiver } = wired();
    await harness(store, transport).sync.drain();
    expect(receiver.sales.size).toBe(1);
  });
});
