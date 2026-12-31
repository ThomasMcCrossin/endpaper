import { expect, it } from "vitest";
import { openStore, type PosStore } from "../src/store.ts";
import { createSync, httpTransport, type Locks, type SyncOptions } from "../src/sync.ts";
import { createReceiver, receiverFetch } from "./support/receiver.ts";
import { newTill, ring } from "./support/till.ts";

const HOUR = 60 * 60 * 1000;

function harness(store: PosStore, wire: ReturnType<typeof wired>, extra: Partial<SyncOptions> = {}) {
  const clock = { now: 1_000_000 };
  const timers: number[] = [];
  const sync = createSync({
    store,
    transport: wire.transport,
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

const answering = (status: number, headers: Record<string, string> = {}) =>
  wired(async () => Response.json({}, { status, headers }));

it("sends a sale that was committed before a crash once the till restarts", async () => {
  const { factory, store } = await newTill();
  const sold = await ring(store);
  store.close();
  const again = await openStore({ factory });
  const wire = wired();
  await harness(again, wire).sync.drain();
  expect([...wire.receiver.sales.keys()]).toEqual([sold.sale_id]);
  expect((await again.getSale(sold.sale_id))!.state).toBe("synced");
});

it("ends with one sale when the server accepted it and the reply was lost", async () => {
  const { store } = await newTill();
  await ring(store);
  let lose = true;
  const wire = wired(async (send) => {
    const response = await send();
    if (lose) throw new TypeError("connection reset");
    return response;
  });
  const { sync } = harness(store, wire);
  await sync.drain();
  expect(await store.outbox("pending")).toHaveLength(1);
  lose = false;
  await sync.drain({ ignoreBackoff: true });
  expect(wire.receiver.sales.size).toBe(1);
  expect(wire.sent[1]).toBe(wire.sent[0]);
  expect(await store.outbox("synced")).toHaveLength(1);
});

it("keeps a sale waiting when a 200 reply does not name it", async () => {
  const { store } = await newTill();
  await ring(store);
  await harness(store, wired(async () => Response.json({ status: "accepted" }))).sync.drain();
  expect(await store.outbox("pending")).toHaveLength(1);
});

it("sends each sale once when two tabs drain together", async () => {
  const { factory, store } = await newTill();
  for (let i = 0; i < 3; i++) await ring(store);
  let tail: Promise<unknown> = Promise.resolve();
  const locks: Locks = {
    request: <T>(_name: string, run: () => Promise<T>) => {
      const next = tail.then(run);
      tail = next.catch(() => {});
      return next;
    },
  };
  const wire = wired();
  const other = await openStore({ factory });
  await Promise.all([harness(store, wire, { locks }).sync.drain(), harness(other, wire, { locks }).sync.drain()]);
  expect(wire.sent).toHaveLength(3);
  expect(await store.outbox("synced")).toHaveLength(3);
});

it.each([
  ["a 401", { type: "default", status: 401 }],
  ["a redirect to a sign-in page", { type: "opaqueredirect", status: 0 }],
])("stops on %s and keeps every sale", async (_name, answer) => {
  const { store } = await newTill();
  await ring(store);
  await ring(store);
  const wire = wired(async () => ({ ...answer, headers: new Headers(), json: async () => ({}) }) as Response);
  const { sync, timers } = harness(store, wire);
  await sync.drain();
  expect(wire.sent).toHaveLength(1);
  expect(timers).toEqual([]);
  expect(await store.outbox("pending")).toHaveLength(2);
  expect((await store.syncState()).blocked).toBe("sign_in");
});

it("parks a rejected sale without blocking later ones, and can send it again", async () => {
  const { store } = await newTill();
  const [first, second] = [await ring(store), await ring(store)];
  let reject = true;
  const wire = wired(async (send) => {
    if (!reject) return send();
    reject = false;
    return Response.json({ message: "Unknown register." }, { status: 422 });
  });
  const { sync } = harness(store, wire);
  await sync.drain();
  expect(await store.outbox("parked")).toMatchObject([{ sale_id: first.sale_id, problem: "Unknown register." }]);
  expect((await store.getSale(second.sale_id))!.state).toBe("synced");
  await store.requeue(first.sale_id);
  await sync.drain();
  expect(wire.receiver.sales.size).toBe(2);
});

it("parks a sale whose key the server holds with a different body", async () => {
  const { store } = await newTill();
  const sold = await ring(store);
  const wire = wired();
  wire.receiver.sales.set(sold.sale_id, "{}");
  await harness(store, wire).sync.drain();
  expect(await store.outbox("parked")).toHaveLength(1);
  expect(wire.receiver.sales.get(sold.sale_id)).toBe("{}");
});

it("holds the whole queue for as long as Retry-After says, even when asked to send now", async () => {
  const { store } = await newTill();
  await ring(store);
  await ring(store);
  const wire = answering(500, { "Retry-After": "600" });
  const { sync, clock, timers } = harness(store, wire);
  await sync.drain();
  clock.now += 599_000;
  await sync.drain({ ignoreBackoff: true });
  expect(wire.sent).toHaveLength(1);
  expect(timers.at(-1)).toBe(1000);
  clock.now += 1000;
  await sync.drain();
  expect(wire.sent).toHaveLength(2);
});

it("waits longer after each failure before trying again", async () => {
  const { store } = await newTill();
  await ring(store);
  const wire = answering(500);
  const { sync, clock, timers } = harness(store, wire);
  // Steps of 2, 4 and 8 seconds, each taken at three quarters.
  for (const wait of [1500, 3000, 6000]) {
    await sync.drain();
    expect(timers.at(-1)).toBe(wait);
    const tries = wire.sent.length;
    clock.now += wait - 1;
    await sync.drain();
    expect(wire.sent).toHaveLength(tries);
    clock.now += 1;
  }
});

it("does not strand the queue when the device clock is moved back", async () => {
  const { store } = await newTill();
  const sold = await ring(store);
  let down = true;
  const wire = wired(async (send) =>
    down ? Response.json({}, { status: 429, headers: { "Retry-After": "600" } }) : send(),
  );
  const { sync, clock } = harness(store, wire);
  clock.now = 100 * HOUR;
  await sync.drain();
  down = false;
  clock.now -= HOUR;
  await sync.drain();
  expect(wire.receiver.sales.size).toBe(1);

  // A wait saved without the time it was set, longer than any server can ask for.
  const next = await ring(store);
  await store.updatePending(next.sale_id, { next_attempt_at: clock.now + 25 * HOUR });
  await store.setSyncState({ hold_until: clock.now + 25 * HOUR, blocked: "unreachable" });
  await sync.drain();
  expect([...wire.receiver.sales.keys()]).toEqual([sold.sale_id, next.sale_id]);
});

it("gets every sale through random failures exactly once with the same totals", async () => {
  let seed = 20260115;
  const random = () => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
  const { store } = await newTill();
  for (let i = 1; i <= 12; i++) await ring(store, i * 100);
  const failed = new Set<number>();
  const wire = wired(async (send) => {
    const roll = Math.floor(random() * 8);
    if (roll <= 4) failed.add(roll);
    if (roll === 0) throw new TypeError("offline");
    if (roll === 1) {
      await send();
      throw new TypeError("reply lost");
    }
    if (roll === 2) return Response.json({}, { status: 500 });
    if (roll === 3) return Response.json({}, { status: 503, headers: { "Retry-After": "30" } });
    if (roll === 4) return new Response("<html>Hotel wifi</html>", { status: 200 });
    return send();
  });
  const { sync, clock } = harness(store, wire);
  for (let round = 0; round < 200 && (await store.outbox("pending")).length > 0; round++) {
    clock.now += 10 * 60 * 1000;
    await sync.drain();
  }
  expect(failed.size).toBe(5);
  expect(await store.outbox("synced")).toHaveLength(12);
  const totals = [...wire.receiver.sales.values()].map((body) => JSON.parse(body).totals.total_cents);
  expect(totals.sort((a, b) => a - b)).toEqual([113, 226, 339, 452, 565, 678, 791, 904, 1017, 1130, 1243, 1356]);
});
