import { IDBFactory } from "fake-indexeddb";
import { expect, it } from "vitest";
import { parseCatalogue } from "../src/catalogue.ts";
import * as sale from "../src/sale.ts";
import { parseScan } from "../src/scan.ts";
import { MIGRATIONS, openStore, type PosStore } from "../src/store.ts";
import { createSync } from "../src/sync.ts";
import { fakeIsbn, syntheticCatalogue } from "./support/catalogue.ts";
import { item, newTill, ring } from "./support/till.ts";

const paid = (cart: sale.Cart) => sale.addCashTender(sale.addItem(cart, item(1000)), 2000);
const complete = { sale_id: "00000000-0000-4000-8000-0000000000aa", sold_at: new Date("2026-01-15T17:00:00Z") };

it("keeps the open cart across a reload", async () => {
  const { factory, store } = await newTill();
  await store.updateCart(paid);
  store.close();
  const again = await openStore({ factory });
  expect((await again.loadCart()).cart.lines).toMatchObject([{ unit_cents: 1000, quantity: 1 }]);
});

it("saves the sale, its queue entry, its number and the cleared cart together or not at all", async () => {
  let broken = true;
  const { store } = await newTill({ beforeSaleCommit: (tx) => { if (broken) tx.abort(); } });
  const { rev } = await store.updateCart(paid);
  expect(await store.completeSale({ rev, ...complete })).toMatchObject({ ok: false, error: { kind: "not_saved" } });
  expect(await store.outbox("pending")).toEqual([]);
  expect(await store.getSale(complete.sale_id)).toBeUndefined();
  expect((await store.loadCart()).cart.lines).toHaveLength(1);

  broken = false;
  const result = await store.completeSale({ rev, ...complete });
  if (!result.ok) throw new Error(result.error.kind);
  expect(result.sale.receipt_number).toMatch(/^[A-Z2-9]{4}-000001$/);
  const stored = await store.getSale(complete.sale_id);
  expect(stored).toMatchObject({ state: "pending", seq: 1 });
  expect(JSON.parse(stored!.body)).toEqual(result.sale);
  expect((await store.loadCart()).cart.lines).toEqual([]);
  expect((await ring(store)).receipt_number).toBe(result.sale.receipt_number.replace("000001", "000002"));
});

it("refuses to complete a cart that another tab has changed or already sold", async () => {
  const { factory, store } = await newTill();
  const other = await openStore({ factory });
  const seen = await store.updateCart(paid);
  const changed = await other.updateCart((cart) => sale.addItem(cart, item(500)));
  const refused = { ok: false, error: { kind: "cart_changed" } };
  expect(await store.completeSale({ rev: seen.rev, ...complete })).toEqual(refused);
  await other.updateCart((cart) => sale.addCashTender(cart, 1000));
  expect((await other.completeSale({ rev: changed.rev + 1, ...complete })).ok).toBe(true);
  expect(await store.completeSale({ rev: changed.rev + 1, ...complete, sale_id: "second" })).toEqual(refused);
  expect(await store.outbox("pending")).toHaveLength(1);
});

it("gives two tabs selling at once different receipt numbers", async () => {
  const { factory, store } = await newTill();
  const other = await openStore({ factory });
  const numbers: string[] = [];
  const sell = async (tab: PosStore) => {
    for (let done = 0; done < 5; ) {
      const { rev } = await tab.updateCart((cart) => (cart.lines.length ? cart : paid(cart)));
      const result = await tab.completeSale({ rev, sale_id: crypto.randomUUID(), sold_at: complete.sold_at });
      if (result.ok) {
        numbers.push(result.sale.receipt_number.slice(5));
        done++;
      }
    }
  };
  await Promise.all([sell(store), sell(other)]);
  expect(numbers.sort()).toEqual([
    "000001", "000002", "000003", "000004", "000005", "000006", "000007", "000008", "000009", "000010",
  ]);
});

it("finds an item by scanned code or title words", async () => {
  const { store } = await newTill();
  for (const code of [fakeIsbn(4), "NL-1004"]) {
    expect(await store.findByCode(parseScan(code))).toMatchObject([{ sku: "NL-1004", price_cents: 1899 }]);
  }
  expect(await store.findByCode(parseScan("036000291452"))).toMatchObject([{ sku: "NL-2001" }]);
  expect(await store.search("eloise pha")).toMatchObject([{ sku: "NL-1005" }]);
});

it("handles empty, punctuation, wildcard, accented, and zero-limit POS search queries", async () => {
  const { store } = await newTill();
  for (const empty of ["", "   \t\n ", "%", "_", '"""', "---", "!!!"]) {
    expect(await store.search(empty), JSON.stringify(empty)).toEqual([]);
  }
  // NFD combining accent matches precomposed French words.
  expect(await store.search("e\u0301loi\u0308se")).toMatchObject([{ sku: "NL-1005" }]);
  expect(await store.search("eloise", 0)).toEqual([]);
  expect(await store.search("z".repeat(500))).toEqual([]);
});

it("keeps the old catalogue when a replacement fails part way or the download is bad", async () => {
  const { store } = await newTill();
  const good = syntheticCatalogue({ name: "Other" });
  // A repeated SKU fails inside the transaction, after the old items were cleared.
  await expect(store.replaceCatalogue({ ...good, items: [good.items[0]!, good.items[0]!] })).rejects.toBeTruthy();
  const badPrice = { ...good, items: [{ ...good.items[0]!, price_cents: 12.5 }] };
  await expect(store.replaceCatalogue(badPrice)).rejects.toThrow(/price_cents/);
  // A missing registration number must not be read as "not registered".
  const noNumber = { ...good, store: { ...good.store, gst_hst_number: "" } };
  await expect(store.replaceCatalogue(noNumber)).rejects.toThrow(/gst_hst_number/);
  expect((await store.profile())!.name).toBe("Northern Leaf Books");
  expect(await store.findByCode(parseScan("NL-2002"))).toHaveLength(1);
});

it("lists items held for a tax decision without offering them for sale", async () => {
  const { store } = await newTill();
  const download = syntheticCatalogue();
  const held = { sku: "NL-9001", title: "Undecided almanac", isbn: fakeIsbn(90), tax_class: "needs_review" };
  // The app parses a download once and the store parses it again.
  await store.replaceCatalogue(parseCatalogue({ ...download, items: [...download.items, held] }));
  expect(await store.findHeld(parseScan(fakeIsbn(90)))).toMatchObject({ sku: "NL-9001" });
  expect(await store.findByCode(parseScan(fakeIsbn(90)))).toEqual([]);
  expect(await store.search("undecided")).toEqual([]);
});

it("keeps unsent sales through a database upgrade", async () => {
  const { factory, store } = await newTill();
  const sold = await ring(store);
  store.close();
  const upgraded = await openStore({ factory, migrations: [...MIGRATIONS, (db) => db.createObjectStore("added")] });
  expect(await upgraded.outbox("pending")).toMatchObject([{ sale_id: sold.sale_id }]);
  expect(await upgraded.getSale(sold.sale_id)).toBeDefined();
});

it("prunes only sales the server acknowledged more than 30 days ago", async () => {
  const DAY = 24 * 60 * 60 * 1000;
  const { store } = await newTill();
  const [old, recent, unsent] = [await ring(store), await ring(store), await ring(store)];
  await store.markSynced(old.sale_id, 1 * DAY);
  await store.markSynced(recent.sale_id, 3 * DAY);
  const sync = createSync({
    store,
    transport: { send: async () => ({ kind: "rejected", message: "No." }) },
    now: () => 32 * DAY,
  });
  await sync.drain();
  expect(await store.getSale(old.sale_id)).toBeUndefined();
  expect(await store.getSale(recent.sale_id)).toBeDefined();
  expect(await store.getSale(unsent.sale_id)).toMatchObject({ state: "parked" });
});

it("reopens a database the browser closed and records the sale once", async () => {
  const real = new IDBFactory();
  const opened: IDBOpenDBRequest[] = [];
  const factory = {
    open: (name: string, version?: number) => {
      opened.push(real.open(name, version));
      return opened.at(-1)!;
    },
  } as IDBFactory;
  const { store } = await newTill({ factory });
  const { rev } = await store.updateCart(paid);
  opened.at(-1)!.result.close();
  expect((await store.completeSale({ rev, ...complete })).ok).toBe(true);
  expect(await store.outbox("pending")).toHaveLength(1);
});

it("stops a sale while the device clock is over an hour behind the catalogue", async () => {
  const { store } = await newTill();
  const { rev } = await store.updateCart(paid);
  // The catalogue was made at 12:00.
  const early = await store.completeSale({ rev, ...complete, sold_at: new Date("2026-01-15T10:59:00Z") });
  expect(early).toEqual({ ok: false, error: { kind: "clock_behind" } });
  expect(await store.outbox("pending")).toEqual([]);
  expect((await store.completeSale({ rev, ...complete, sold_at: new Date("2026-01-15T11:00:00Z") })).ok).toBe(true);
});
