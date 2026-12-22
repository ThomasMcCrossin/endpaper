import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  build850Body, stageInterchanges, VirtualPartnerTransport, type EdiTransportObject, type VirtualPartnerConfig,
} from "../../src/index.ts";
import { runs, SEED } from "./support/config.ts";
import { DATE, DISTRIBUTOR, STORE, group, isbn13 } from "./support/gen.ts";

const order = (po: string, qty: number, book = 1) => build850Body({
  po_number: po, order_date: DATE, currency: "CAD", backorder: "O",
  bill_to_san: STORE.san, ship_to_san: STORE.san, vendor_san: DISTRIBUTOR.san,
  lines: [{ isbn13: isbn13(book), qty, price_basis: "SR", unit_price_cents: 2499 }],
});
const file = (pos: string[], isa13 = 1) => group("PO", "850", pos.map((po) => order(po, 3)), { isa13 });
const partner = (config: VirtualPartnerConfig = {}) => new VirtualPartnerTransport({ now: () => new Date("2026-01-15T10:30:00Z"), ...config });
const put = (t: VirtualPartnerTransport, payload: string) => t.put({ filename: "po.edi", payload });

async function stageAll(t: VirtualPartnerTransport, objects: EdiTransportObject[]) {
  const out: { key: string; type: string; po: string[] }[] = [];
  for (const object of objects) {
    const staged = stageInterchanges(await t.get(object.id));
    expect(staged.ok).toBe(true);
    for (const tx of staged.transactions) out.push({ key: tx.key, type: tx.st01, po: tx.po_references });
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

describe("virtual partner", () => {
  it("answers a replayed file again under new control numbers", async () => {
    const t = partner();
    await put(t, file(["PO-1"]));
    const first = await stageAll(t, await t.list());
    await put(t, file(["PO-1"]));
    const all = await stageAll(t, await t.list());
    expect(all).toHaveLength(first.length * 2);
    expect(new Set(all.map((x) => x.key)).size).toBe(all.length);
  });

  it("gives the same bytes for the same history", async () => {
    const [a, b] = [partner(), partner()];
    for (const t of [a, b]) await put(t, file(["PO-1", "PO-2"]));
    for (const object of await a.list()) expect(await b.get(object.id)).toEqual(await a.get(object.id));
  });

  it("reads the same whatever order files arrive in and are settled", async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1, max: 3 }).chain((n) => fc.tuple(fc.constant(n), fc.shuffledSubarray(Array.from({ length: n * 4 }, (_, i) => i), { minLength: n * 4 }))),
      async ([orders, shuffle]) => {
        const t = partner();
        for (let i = 0; i < orders; i++) await put(t, file([`PO-${i + 1}`], i + 1));
        const inbox = await t.list();
        const straight = await stageAll(t, inbox);
        const mixed = shuffle.map((i) => inbox[i]!);
        expect(await stageAll(t, mixed)).toEqual(straight);
        for (const [done, object] of mixed.entries()) {
          await t.settle(object.id, { outcome: "accepted" });
          expect((await t.list()).length).toBe(inbox.length - done - 1);
        }
      }), { seed: SEED, numRuns: runs(20) });
  });

  it("settles once, even when asked twice at the same time, and keeps the bytes", async () => {
    const t = partner();
    await put(t, file(["PO-1"]));
    const object = (await t.list())[0]!;
    const bytes = await t.get(object.id);
    const twice = await Promise.allSettled([t.settle(object.id, { outcome: "accepted" }), t.settle(object.id, { outcome: "rejected" })]);
    expect(twice.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    await expect(t.settle(object.id, { outcome: "archived" })).rejects.toThrow("already settled");
    expect(await t.get(object.id)).toEqual(bytes);
    expect(t.getHistory().find((h) => h.id === object.id)!.settlement!.outcome).toBe("accepted");
  });

  it("does not hand out its own buffer", async () => {
    const t = partner();
    await put(t, file(["PO-1"]));
    const object = (await t.list())[0]!;
    const bytes = await t.get(object.id);
    bytes.fill(0);
    expect((await t.get(object.id))[0]).not.toBe(0);
  });
});
