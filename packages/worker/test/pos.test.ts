import { PROVINCES, type Province } from "@endpaper/domain";
import type { CatalogueRecord } from "@endpaper/migration";
import { parseCatalogue, type CatalogueSnapshot } from "@endpaper/pos/catalogue";
import * as sale from "@endpaper/pos/sale";
import { parseScan } from "@endpaper/pos/scan";
import { describe, expect, it } from "vitest";
import { getItem, putItem, putStock } from "../src/catalogue/items.ts";
import { writeSetting } from "../src/db/store.ts";
import { AppError } from "../src/errors.ts";
import { posCatalogue, resolveLine } from "../src/pos/catalogue.ts";
import { listSales, recordSale } from "../src/pos/sales.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const ISBN = "9780000000019";
const record = (over: Partial<CatalogueRecord> = {}): CatalogueRecord => ({
  isbn13: null, sku: null, title: "A Quiet Harbour", contributors: null, publisher: null, format: null,
  product_type: null, price_cents: 2000, tax_class: "book", publication_date: null, ...over,
});
function add(ctx: TestTenant, over: Partial<CatalogueRecord>): string {
  const full = record(over), key = full.isbn13 ?? `sku:${full.sku}`;
  ctx.sql.tx(() => putItem(ctx.sql, key, full));
  return key;
}
function store(province: Province = "ON", gst: string | null = "123456782RT0001"): TestTenant {
  const ctx = testTenant();
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", province, timezone: "America/Toronto", street: "12 Example Lane", city: "Harbourton", postal_code: "A1A 1A1",
  });
  writeSetting(ctx, "setup.tax", { gst_hst_number: gst, provincial_tax_number: null, confirmed_at: "2026-12-01T00:00:00.000Z" });
  return ctx;
}
/** A store with a book (ISBN) and a tote (own SKU). */
function stocked(province: Province = "ON"): TestTenant {
  const ctx = store(province);
  add(ctx, { isbn13: ISBN, contributors: ["A. Writer", "B. Painter"] });
  add(ctx, { sku: "NL-TOTE", title: "Tote", price_cents: 1001, tax_class: "standard" });
  return ctx;
}

let serial = 0;
function ring(ctx: TestTenant, tender: (cart: sale.Cart, total: number) => sale.Cart = (cart) => sale.addCashTender(cart, 10000), lines?: sale.Cart): sale.SaleDocument {
  const snapshot = posCatalogue(ctx);
  const cart = lines ?? snapshot.items.reduce((c, i) => sale.addItem(c, {
    sku: i.sku, isbn: i.isbn ?? null, barcode: i.barcode ?? null, title: i.title, unit_cents: i.price_cents, tax_class: i.tax_class,
  }), sale.emptyCart());
  const total = sale.cartTotals(cart, snapshot.store.province, sale.storeDate(ctx.now(), snapshot.store.time_zone)).total_cents;
  serial += 1;
  const built = sale.buildSale(tender(cart, total), {
    sale_id: `sale-${serial}`, register_id: "TEST", receipt_number: `TEST-${serial}`, sold_at: ctx.now(), store: snapshot.store,
  });
  if (!built.ok) throw new Error(built.error.kind);
  return built.sale;
}
const bytes = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const post = (ctx: TestTenant, doc: sale.SaleDocument, body: unknown = doc) => recordSale(ctx, doc.sale_id, bytes(body));
function failure(run: () => unknown): AppError {
  try { run(); } catch (error) { expect(error).toBeInstanceOf(AppError); return error as AppError; }
  throw new Error("expected a failure");
}
const salesCount = (ctx: TestTenant) => ctx.sql.all("SELECT command_id FROM sales ORDER BY command_id LIMIT 100").length;
const shelf = (ctx: TestTenant, item: string, location: string, on_hand: number) =>
  ctx.sql.tx(() => putStock(ctx.sql, { item, location, on_hand, unit_cost_cents: null }));
const shelves = (ctx: TestTenant, item: string) => ctx.sql.all("SELECT location, on_hand FROM inventory WHERE item = ? ORDER BY location", item);

describe("till catalogue", () => {
  it("is readable by the till and leaves out what needs review or cannot be priced", () => {
    const ctx = stocked();
    add(ctx, { sku: "NL-HMM", tax_class: "needs_review" });
    add(ctx, { sku: "NL-GOLD", price_cents: sale.MAX_UNIT_CENTS + 1 });
    const snapshot: CatalogueSnapshot = parseCatalogue(JSON.parse(JSON.stringify(posCatalogue(ctx))));
    expect(snapshot.store).toEqual({
      name: "Northern Leaf Books", address: ["12 Example Lane", "Harbourton, ON  A1A 1A1"],
      gst_hst_number: "123456782RT0001", province: "ON", time_zone: "America/Toronto",
    });
    expect(snapshot.items.map((i) => [i.sku, i.isbn, i.author])).toEqual([
      ["ITEM.1", ISBN, "A. Writer, B. Painter"], ["NL-TOTE", undefined, undefined],
    ]);
  });

  it("has no address lines without a street or city, and needs a profile and tax number", () => {
    const ctx = store();
    writeSetting(ctx, "setup.profile", { store_name: "Northern Leaf Books", province: "ON", timezone: "America/Toronto", street: null, city: null, postal_code: "A1A 1A1" });
    expect(posCatalogue(ctx).store.address).toEqual([]);
    expect(failure(() => posCatalogue(testTenant()))).toMatchObject({ status: 409, code: "store_not_set_up" });
    expect(failure(() => posCatalogue(store("ON", null)))).toMatchObject({ status: 409, code: "tax_number_missing" });
  });

  it("carries the QST number for a Quebec store only, and records the sale that prints it", () => {
    const withNumber = (province: Province) => {
      const ctx = stocked(province);
      writeSetting(ctx, "setup.tax", { gst_hst_number: "123456782RT0001", provincial_tax_number: "0000000000 TQ0000", confirmed_at: "2026-12-01T00:00:00.000Z" });
      return ctx;
    };
    const quebec = withNumber("QC");
    const doc = ring(quebec);
    expect(parseCatalogue(JSON.parse(JSON.stringify(posCatalogue(quebec)))).store.qst_number).toBe("0000000000 TQ0000");
    expect(doc.store.qst_number).toBe("0000000000 TQ0000");
    expect(post(quebec, doc).status).toBe(201);
    expect(posCatalogue(withNumber("BC")).store).not.toHaveProperty("qst_number");
    expect(posCatalogue(stocked("QC")).store).not.toHaveProperty("qst_number");
  });

  it("gives unreadable, barcode, repeated and reserved SKUs a generated one that leads back to the item", () => {
    const ctx = store();
    const skus = ["012345678905", "NL 1", "ITEM.1", "NL-DUP"];
    for (const sku of skus) add(ctx, { sku });
    ctx.sql.tx(() => putItem(ctx.sql, "sku:other", record({ sku: "NL-DUP" })));
    const items = posCatalogue(ctx).items;
    expect(items.map((i) => i.sku)).toEqual(["ITEM.1", "ITEM.2", "ITEM.3", "NL-DUP", "ITEM.5"]);
    expect(items[0]!.barcode).toBe("012345678905");
    const keys = [...skus.map((sku) => `sku:${sku}`), "sku:other"];
    items.forEach((item, i) => {
      expect(parseScan(item.sku)).toEqual({ kind: "sku", sku: item.sku });
      expect(resolveLine(ctx.sql, { sku: item.sku, isbn: null, barcode: null })).toBe(keys[i]);
    });
    for (const sku of [null, "NL-NONE", "ITEM.999"]) expect(resolveLine(ctx.sql, { sku, isbn: null, barcode: null })).toBeNull();
  });
});

describe("recording sales", () => {
  it("accepts once, answers a replay, and refuses a different body", () => {
    const ctx = stocked();
    shelf(ctx, ISBN, "floor", 3);
    const doc = ring(ctx);
    expect(post(ctx, doc)).toEqual({ status: 201, body: { sale_id: doc.sale_id, status: "accepted" } });
    expect(post(ctx, doc)).toEqual({ status: 200, body: { sale_id: doc.sale_id, status: "already_accepted" } });
    expect(failure(() => post(ctx, doc, `${JSON.stringify(doc)} `))).toMatchObject({ status: 409, code: "idempotency_conflict" });
    expect(getItem(ctx.sql, ISBN)!.on_hand).toBe(2);
    expect(salesCount(ctx)).toBe(1);
  });

  it("takes stock across locations, goes negative when oversold, and leaves uncounted items alone", () => {
    const ctx = stocked();
    shelf(ctx, ISBN, "back", 1);
    shelf(ctx, ISBN, "floor", 2);
    const cart = sale.addItem(sale.emptyCart(), { sku: "ITEM.1", isbn: ISBN, barcode: null, title: "A Quiet Harbour", unit_cents: 2000, tax_class: "book" }, 5);
    post(ctx, ring(ctx, (c) => sale.addCashTender(c, 20000), sale.addItem(cart, { sku: "NL-TOTE", isbn: null, barcode: null, title: "Tote", unit_cents: 900, tax_class: "standard" })));
    expect(shelves(ctx, ISBN)).toEqual([{ location: "back", on_hand: 0 }, { location: "floor", on_hand: -2 }]);
    expect(getItem(ctx.sql, ISBN)!.on_hand).toBe(-2);
    expect(getItem(ctx.sql, "sku:NL-TOTE")!.on_hand).toBeNull();
  });

  it("accepts a hand-typed line and an item the catalogue no longer has", () => {
    const ctx = stocked();
    const typed = sale.addItem(sale.emptyCart(), { sku: null, isbn: null, barcode: null, title: "Old map", unit_cents: 500, tax_class: "standard" });
    const gone = sale.addItem(typed, { sku: "NL-GONE", isbn: null, barcode: null, title: "Gone", unit_cents: 1, tax_class: "zero" });
    expect(post(ctx, ring(ctx, undefined, gone)).status).toBe(201);
  });

  it.each(PROVINCES)("accepts cash and split sales in %s", (province) => {
    const ctx = stocked(province);
    expect(post(ctx, ring(ctx)).status).toBe(201);
    const split = ring(ctx, (cart, total) => sale.addCashTender(sale.addStandaloneCardTender(cart, total - 1003, "A-77"), 2000));
    expect(post(ctx, split).status).toBe(201);
  });

  it("refuses altered amounts and stores nothing", () => {
    const ctx = stocked();
    const doc = ring(ctx);
    const altered: ((d: sale.SaleDocument) => void)[] = [
      (d) => { d.totals.tax_cents += 1; }, (d) => { d.totals.cash_rounding_cents += 1; },
      (d) => { d.change_cents += 5; }, (d) => { d.lines[0]!.net_cents -= 1; }, (d) => { d.lines[1]!.line_id = d.lines[0]!.line_id; d.lines[0]!.tax_cents += 1; },
    ];
    for (const change of altered) {
      const copy = structuredClone(doc);
      change(copy);
      expect(failure(() => post(ctx, copy))).toMatchObject({ status: 422, code: "totals_mismatch" });
    }
    expect(salesCount(ctx)).toBe(0);
  });

  it("accepts a connected terminal's own reference, but never a card number", () => {
    const ctx = stocked();
    const paid = (approval_ref: string) => {
      const doc = ring(ctx, (cart, total) => sale.addStandaloneCardTender(cart, total, "A-77"));
      return { ...doc, tenders: [{ ...doc.tenders[0]!, terminal: "integrated" as const, approval_ref }] };
    };
    expect(post(ctx, paid("12345678-1234-4234-8234-123456789012")).status).toBe(201);
    expect(post(ctx, paid("terminal:payment/pi_0000000000000000000000000000000000000000")).status).toBe(201);
    expect(failure(() => post(ctx, paid("4111-1111-1111-1111")))).toMatchObject({ status: 422, code: "bad_sale" });
  });

  it("answers for a stored sale before checking the document", () => {
    const ctx = stocked(), doc = ring(ctx);
    post(ctx, doc);
    const { currency: _currency, ...broken } = doc;
    expect(failure(() => recordSale(ctx, doc.sale_id, bytes(broken)))).toMatchObject({ status: 409, code: "idempotency_conflict" });
  });

  it("finds a book by an ISBN-10 kept as a SKU, and one scanned before the till knew it", () => {
    const ctx = store();
    const key = add(ctx, { sku: "0-00-000001-9" }), id = getItem(ctx.sql, key)!.id;
    const [item] = parseCatalogue(posCatalogue(ctx)).items;
    expect(item).toMatchObject({ sku: `ITEM.${id}`, isbn: "9780000000019" });
    expect(resolveLine(ctx.sql, { sku: item!.sku, isbn: item!.isbn!, barcode: null })).toBe(key);
    add(ctx, { isbn13: ISBN });
    expect(resolveLine(ctx.sql, { sku: item!.sku, isbn: ISBN, barcode: null })).toBe(key);
    expect(resolveLine(ctx.sql, { sku: null, isbn: ISBN, barcode: null })).toBe(ISBN);
    expect(resolveLine(ctx.sql, { sku: null, isbn: null, barcode: null })).toBeNull();
  });

  it("refuses unreadable documents without repeating what was in them", () => {
    const ctx = stocked();
    const doc = ring(ctx, (cart, total) => sale.addStandaloneCardTender(cart, total, "A-77"));
    expect(failure(() => recordSale(ctx, "x", new Uint8Array([0xff])))).toMatchObject({ status: 400, code: "bad_json" });
    expect(failure(() => recordSale(ctx, "x", bytes("{")))).toMatchObject({ status: 400, code: "bad_json" });
    expect(failure(() => recordSale(ctx, null, bytes(doc)))).toMatchObject({ status: 422, code: "bad_sale" });
    const number = { ...doc, tenders: [{ ...doc.tenders[0]!, approval_ref: "4111 1111 1111 1111" }] };
    const error = failure(() => post(ctx, doc, number));
    expect(error).toMatchObject({ status: 422, code: "bad_sale" });
    expect(error.message).toContain("tenders.0.approval_ref");
    expect(error.message).not.toContain("4111");
    const pennies = { ...doc, tenders: [{ kind: "cash", tendered_cents: 10001 }] };
    expect(failure(() => post(ctx, doc, pennies)).message).toContain("tenders.0.tendered_cents");
    const zero = structuredClone(doc);
    zero.lines[0]!.quantity = 0;
    expect(failure(() => post(ctx, zero)).message).toContain("lines.0.quantity");
    expect(salesCount(ctx)).toBe(0);
  });
});

describe("who sold", () => {
  const robin = { id: "staff_1", name: "Robin Example", role: "associate" } as const;
  const sam = { id: "staff_2", name: "Sam Example", role: "manager" } as const;
  const stamp = { actor_id: "staff_1", actor_name: "Robin Example" };
  const nobody = { actor_id: null, actor_name: null };

  it("stamps a sale and keeps the first person on a replay", () => {
    const ctx = stocked();
    const doc = ring(ctx);
    post({ ...ctx, actor: robin }, doc);
    expect(post({ ...ctx, actor: sam }, doc)).toEqual({ status: 200, body: { sale_id: doc.sale_id, status: "already_accepted" } });
    expect(listSales(ctx).items).toEqual([{
      id: doc.sale_id, register_id: "TEST", receipt_number: doc.receipt_number, sold_at: doc.sold_at,
      total_cents: doc.totals.total_cents, received_at: ctx.now().toISOString(), ...stamp,
    }]);
    expect(ctx.sql.get<{ body: string }>("SELECT body FROM sales WHERE command_id = ?", doc.sale_id)!.body).toBe(JSON.stringify(doc));
  });

  it("lists newest first in pages", () => {
    const ctx = stocked();
    const docs = [ring(ctx), ring(ctx), ring(ctx)];
    for (const doc of docs) post({ ...ctx, actor: null }, doc);
    const first = listSales(ctx, { limit: 2 });
    expect(first.items.map((item) => item.id)).toEqual([docs[2]!.sale_id, docs[1]!.sale_id]);
    expect(first.items[0]).toMatchObject(nobody);
    const rest = listSales(ctx, { limit: 2, cursor: first.next_cursor });
    expect(rest.items.map((item) => item.id)).toEqual([docs[0]!.sale_id]);
    expect(rest.next_cursor).toBeNull();
    expect(failure(() => listSales(ctx, { cursor: "abc" }))).toMatchObject({ status: 400 });
  });
});
