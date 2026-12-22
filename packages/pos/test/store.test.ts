import { describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { parseCatalogue } from "../src/catalogue.ts";
import { clockProblem } from "../src/clock.ts";
import * as sale from "../src/sale.ts";
import { parseScan } from "../src/scan.ts";
import { MIGRATIONS, openStore, requestPersistence } from "../src/store.ts";
import { fakeIsbn, syntheticCatalogue } from "./support/catalogue.ts";
import { item, newTill, ring } from "./support/till.ts";

const paid = (cart: sale.Cart) => sale.addCashTender(sale.addItem(cart, item(1000)), 2000);
const complete = { sale_id: "00000000-0000-4000-8000-0000000000aa", sold_at: new Date("2026-01-15T17:00:00Z") };

describe("open cart and completion", () => {
  it("keeps the cart across a reload", async () => {
    const { factory, store } = await newTill();
    await store.updateCart(paid);
    store.close();
    const again = await openStore({ factory });
    expect((await again.loadCart()).cart.lines).toHaveLength(1);
  });

  it("writes sale, outbox, number and cleared cart together", async () => {
    const { store } = await newTill();
    const { rev } = await store.updateCart(paid);
    const result = await store.completeSale({ rev, ...complete });
    if (!result.ok) throw new Error(result.error.kind);
    const stored = await store.getSale(complete.sale_id);
    expect(stored).toMatchObject({ state: "pending", seq: 1 });
    expect(JSON.parse(stored!.body)).toEqual(result.sale);
    expect(result.sale.receipt_number).toMatch(/^[A-Z2-9]{4}-000001$/);
    expect(sale.isEmptyCart((await store.loadCart()).cart)).toBe(true);
    expect((await ring(store)).receipt_number.endsWith("-000002")).toBe(true);
  });

  it.each([
    ["quota", () => { throw new DOMException("full", "QuotaExceededError"); }, /out of storage/],
    ["abort", (tx: IDBTransaction) => tx.abort(), /could not write/],
  ])("reports %s as not saved and changes nothing", async (name, fail, reason) => {
    let broken = true;
    const { store } = await newTill({ beforeSaleCommit: (tx) => { if (broken) fail(tx); } });
    const { rev } = await store.updateCart(paid);
    const result = await store.completeSale({ rev, ...complete });
    expect(result).toMatchObject({ ok: false, error: { kind: "not_saved", reason: expect.stringMatching(reason) } });
    expect(result).toMatchObject({ error: { advice: name === "quota" ? "free_storage" : "retry" } });
    expect(await store.outbox("pending")).toEqual([]);
    expect(await store.getSale(complete.sale_id)).toBeUndefined();
    expect((await store.loadCart()).cart.lines).toHaveLength(1);
    broken = false;
    const retried = await store.completeSale({ rev, ...complete });
    expect(retried).toMatchObject({ ok: true, sale: { receipt_number: expect.stringMatching(/000001$/) } });
  });

  it("will not complete a cart another tab changed or already sold", async () => {
    const { factory, store } = await newTill();
    const other = await openStore({ factory });
    const seen = await store.updateCart(paid);
    expect((await other.completeSale({ rev: seen.rev, ...complete })).ok).toBe(true);
    const second = await store.completeSale({ rev: seen.rev, ...complete, sale_id: crypto.randomUUID() });
    expect(second).toEqual({ ok: false, error: { kind: "cart_changed" } });
    expect(await store.outbox("pending")).toHaveLength(1);
  });

  it("gives unique receipt numbers to two tabs selling at once", async () => {
    const { factory, store } = await newTill();
    const other = await openStore({ factory });
    const numbers: string[] = [];
    const sell = async (tab: typeof store, times: number) => {
      for (let done = 0; done < times; ) {
        const { rev } = await tab.updateCart((cart) => (cart.lines.length ? cart : paid(cart)));
        const result = await tab.completeSale({ rev, sale_id: crypto.randomUUID(), sold_at: complete.sold_at });
        if (result.ok) {
          numbers.push(result.sale.receipt_number);
          done++;
        }
      }
    };
    await Promise.all([sell(store, 15), sell(other, 15)]);
    expect(new Set(numbers).size).toBe(30);
    expect((await store.outbox("pending")).map((e) => e.seq)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
  });
});

describe("catalogue", () => {
  it("finds by ISBN, barcode, SKU and word prefixes without accents", async () => {
    const { store } = await newTill();
    const titles = async (found: Promise<{ title: string }[]>) => (await found).map((i) => i.title);
    expect(await titles(store.findByCode(parseScan(fakeIsbn(4))))).toEqual(["Winter at Cinder Point"]);
    expect(await titles(store.findByCode(parseScan("036000291452")))).toEqual(["Canvas tote bag"]);
    expect(await titles(store.findByCode(parseScan("NL-3001")))).toEqual(["Gift wrapping"]);
    expect(await titles(store.search("eloise phare"))).toEqual(["Les jardins du phare oublié"]);
    expect(await titles(store.search("cin win"))).toEqual(["Winter at Cinder Point"]);
    expect(await store.search("the", 1)).toHaveLength(1);
    expect(await store.search("   ")).toEqual([]);
  });

  it("keeps the old snapshot when a replacement fails part way", async () => {
    const { store } = await newTill();
    const broken = syntheticCatalogue({ name: "Other" });
    // The duplicate SKU fails inside the transaction, after the old items were cleared.
    broken.items = [broken.items[0]!, { ...broken.items[0]! }];
    await expect(store.replaceCatalogue(broken)).rejects.toBeTruthy();
    expect((await store.profile())!.name).toBe("Northern Leaf Books");
    expect(await store.findByCode(parseScan("NL-2002"))).toHaveLength(1);
  });

  it("rejects a bad download before touching storage", () => {
    const good = syntheticCatalogue();
    expect(parseCatalogue(JSON.parse(JSON.stringify(good))).items).toHaveLength(good.items.length);
    for (const bad of [
      "<html>sign in</html>",
      { ...good, schema: "other" },
      { ...good, store: { ...good.store, province: "ZZ" } },
      { ...good, store: { ...good.store, time_zone: "Nowhere/None" } },
      { ...good, items: [{ ...good.items[0], price_cents: 12.5 }] },
    ]) {
      expect(() => parseCatalogue(bad)).toThrow(/Catalogue not usable/);
    }
  });
});

it("upgrades a database that holds sales without losing them", async () => {
  const { factory, store } = await newTill();
  await ring(store);
  store.close();
  const upgraded = await openStore({ factory, migrations: [...MIGRATIONS, (db) => db.createObjectStore("added")] });
  expect(await upgraded.outbox("pending")).toHaveLength(1);
});

it("prunes only old acknowledged sales", async () => {
  const { store } = await newTill();
  const [a, b] = [await ring(store), await ring(store)];
  await ring(store);
  await store.markSynced(a.sale_id, 100);
  await store.markSynced(b.sale_id, 900);
  expect(await store.prune(500)).toBe(1);
  expect(await store.getSale(a.sale_id)).toBeUndefined();
  expect(await store.getSale(b.sale_id)).toBeDefined();
  expect(await store.outbox("pending")).toHaveLength(1);
});

it("asks for persistent storage and copes without it", async () => {
  expect(await requestPersistence({ persist: async () => true } as StorageManager)).toBe(true);
  expect(await requestPersistence(undefined)).toBe(false);
});

/** A factory that keeps each connection, so a test can close one the way a browser does. */
function watched() {
  const real = new IDBFactory();
  const opened: IDBOpenDBRequest[] = [];
  const factory = {
    open: (name: string, version?: number) => {
      const req = real.open(name, version);
      opened.push(req);
      return req;
    },
  } as IDBFactory;
  return { factory, opened };
}

describe("a closed database", () => {
  it("is reopened, and the sale is recorded once", async () => {
    const { factory, opened } = watched();
    const { store } = await newTill({ factory });
    const { rev } = await store.updateCart(paid);
    opened.at(-1)!.result.close();
    expect((await store.completeSale({ rev, ...complete })).ok).toBe(true);
    expect(opened).toHaveLength(2);
    expect(await store.completeSale({ rev, ...complete })).toEqual({ ok: false, error: { kind: "cart_changed" } });
    expect(await store.outbox("pending")).toHaveLength(1);
  });

  it("asks for a reload once a newer till has upgraded it", async () => {
    const { factory, store } = await newTill();
    const { rev } = await store.updateCart(paid);
    const newer = await openStore({ factory, migrations: [...MIGRATIONS, (db) => db.createObjectStore("added")] });
    for (let tries = 0; tries < 2; tries++) {
      expect(await store.completeSale({ rev, ...complete })).toMatchObject({
        ok: false,
        error: { kind: "not_saved", advice: "reload" },
      });
    }
    expect(await newer.outbox("pending")).toEqual([]);
  });

  it("stays closed after close()", async () => {
    const { store } = await newTill();
    store.close();
    await expect(store.loadCart()).rejects.toMatchObject({ name: "InvalidStateError" });
  });
});

describe("device clock", () => {
  it("is behind only when more than an hour earlier than the catalogue", () => {
    const at = "2026-01-15T12:00:00.000Z";
    expect(clockProblem(new Date("2026-01-15T11:00:00Z"), at)).toBeNull();
    expect(clockProblem(new Date("2026-01-15T10:59:59Z"), at)).toBe("behind");
    expect(clockProblem(new Date("2027-01-15T12:00:00Z"), at)).toBeNull();
    expect(clockProblem(new Date(0), undefined)).toBeNull();
  });

  it("stops a sale while behind", async () => {
    const { store } = await newTill();
    expect(await store.catalogueAt()).toBe("2026-01-15T12:00:00.000Z");
    const { rev } = await store.updateCart(paid);
    const result = await store.completeSale({ rev, ...complete, sold_at: new Date("2025-01-15T12:00:00Z") });
    expect(result).toEqual({ ok: false, error: { kind: "clock_behind" } });
    expect(await store.outbox("pending")).toEqual([]);
    expect((await store.loadCart()).cart.lines).toHaveLength(1);
  });
});

it("finds items held for a tax decision without offering them for sale", async () => {
  const { store } = await newTill();
  const download = syntheticCatalogue();
  const held = [
    { sku: "NL-9001", title: "Undecided almanac", isbn: fakeIsbn(90), tax_class: "needs_review" },
    { sku: "NL-9002", title: "Undecided candle", barcode: "5012345678900", tax_class: "needs_review" },
  ];
  // Parsed once by the app and again before storing.
  await store.replaceCatalogue(parseCatalogue({ ...download, items: [...download.items, ...held] }));
  expect(await store.findHeld(parseScan(fakeIsbn(90)))).toMatchObject({ sku: "NL-9001" });
  expect(await store.findHeld(parseScan("5012345678900"))).toMatchObject({ sku: "NL-9002" });
  expect(await store.findHeld(parseScan("NL-9002"))).toMatchObject({ title: "Undecided candle" });
  expect(await store.findHeld(parseScan("NL-1001"))).toBeUndefined();
  expect(await store.findByCode(parseScan(fakeIsbn(90)))).toEqual([]);
  expect(await store.findByCode(parseScan("NL-9001"))).toEqual([]);
  expect(await store.search("undecided")).toEqual([]);
  await store.replaceCatalogue(download);
  expect(await store.findHeld(parseScan("NL-9001"))).toBeUndefined();
});
