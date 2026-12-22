import { PROVINCES, type Province, type TaxClass } from "@endpaper/domain";
import type { CatalogueRecord } from "@endpaper/migration";
import { parseCatalogue, type CatalogueSnapshot } from "@endpaper/pos/catalogue";
import * as sale from "@endpaper/pos/sale";
import { parseScan } from "@endpaper/pos/scan";
import { describe, expect, it } from "vitest";
import { getItem, listNeedsReview, putItem, putStock } from "../src/catalogue/items.ts";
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
    expect(snapshot.needs_review).toEqual([{ sku: "NL-HMM", title: "A Quiet Harbour" }]);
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
      total_cents: doc.totals.total_cents, received_at: ctx.now().toISOString(), flag: null, ...stamp,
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

describe("items awaiting a tax decision", () => {
  it("are listed with the same codes as items for sale, and one with an unusable price is not", () => {
    const ctx = store();
    add(ctx, { sku: "NL-DUP" });
    ctx.sql.tx(() => putItem(ctx.sql, "sku:other", record({ sku: "NL-DUP", tax_class: "needs_review" })));
    add(ctx, { sku: "012345678905", title: "Candle", tax_class: "needs_review" });
    add(ctx, { isbn13: ISBN, title: "Atlas", tax_class: "needs_review" });
    add(ctx, { sku: "NL-GOLD", tax_class: "needs_review", price_cents: -1 });
    const snapshot = posCatalogue(ctx);
    expect(snapshot.items.map((i) => i.sku)).toEqual(["NL-DUP"]);
    expect(snapshot.needs_review).toEqual([
      { sku: "ITEM.2", title: "A Quiet Harbour" }, { sku: "ITEM.3", title: "Candle", barcode: "012345678905" }, { sku: "ITEM.4", title: "Atlas", isbn: ISBN },
    ]);
  });

  it("leaves the list out when there are none", () => {
    expect(posCatalogue(stocked())).not.toHaveProperty("needs_review");
  });
});

describe("a store not registered for GST/HST", () => {
  const unregistered = (province: Province) => {
    const ctx = stocked(province);
    writeSetting(ctx, "setup.tax", { gst_hst_registered: false, gst_hst_number: null, provincial_tax_number: null, confirmed_at: "2026-12-01T00:00:00.000Z" });
    return ctx;
  };

  it.each([["ON", 0], ["QC", 100], ["BC", 70]] as const)("gives the till a null number in %s and takes what it rings up", (province, tax) => {
    const ctx = unregistered(province);
    expect(parseCatalogue(JSON.parse(JSON.stringify(posCatalogue(ctx)))).store.gst_hst_number).toBeNull();
    const doc = ring(ctx);
    expect(doc.totals.tax_cents).toBe(tax);
    expect(post(ctx, doc).status).toBe(201);
    expect(listSales(ctx).items[0]!.flag).toBeNull();
  });

  it("is not assumed from a missing number", () => {
    const ctx = store();
    writeSetting(ctx, "setup.tax", { gst_hst_number: null, provincial_tax_number: null, confirmed_at: "2026-12-01T00:00:00.000Z" });
    expect(failure(() => posCatalogue(ctx))).toMatchObject({ status: 409, code: "tax_number_missing" });
  });
});

/** The same sale as a till with other rates would have written it, paid with $100 cash. */
function atRates(doc: sale.SaleDocument, rates: { kind: string; jurisdiction: string; rate: number; rebate?: number; books?: boolean }[]): sale.SaleDocument {
  const copy = structuredClone(doc);
  const at = (cents: number, rate: number) => Math.round((cents * rate) / 100_000);
  copy.lines.forEach((line) => { line.tax_cents = 0; });
  copy.totals.tax_components = rates.map(({ kind, jurisdiction, rate, rebate = 0, books = true }) => {
    const sum = { kind, jurisdiction, rate_tenths_bp: rate, base_cents: 0, gross_cents: 0, rebate_cents: 0, collected_cents: 0 };
    for (const line of copy.lines) {
      if (line.tax_class !== "standard" && !(line.tax_class === "book" && books)) continue;
      const gross = at(line.net_cents, rate), collected = line.tax_class === "book" ? at(line.net_cents, rate - rebate) : gross;
      line.tax_cents += collected;
      sum.base_cents += line.net_cents;
      sum.gross_cents += gross;
      sum.rebate_cents += gross - collected;
      sum.collected_cents += collected;
    }
    return sum;
  }) as sale.SaleDocument["totals"]["tax_components"];
  const tax = copy.totals.tax_components.reduce((n, c) => n + c.collected_cents, 0);
  copy.totals.tax_cents = tax;
  copy.totals.total_cents = copy.totals.subtotal_cents + tax;
  const paid = sale.settle(copy.totals.total_cents, copy.tenders);
  copy.totals.cash_rounding_cents = paid.cash_rounding_cents;
  copy.change_cents = paid.change_cents;
  return copy;
}

describe("a sale rung up at rates from before a correction", () => {
  const OLD = { kind: "HST", jurisdiction: "NS", rate: 15000, rebate: 10000 };
  /** A discounted book and a tote in Nova Scotia, which now charges 14%. */
  function old() {
    const ctx = stocked("NS");
    const book = sale.addItem(sale.emptyCart(), { sku: "ITEM.1", isbn: ISBN, barcode: null, title: "A Quiet Harbour", unit_cents: 2000, tax_class: "book" });
    const both = sale.addItem(book, { sku: "NL-TOTE", isbn: null, barcode: null, title: "Tote", unit_cents: 1001, tax_class: "standard" });
    const now = ring(ctx, undefined, sale.setDiscount(both, "L1", { kind: "percent", percent: 10 }));
    return { ctx, now, doc: atRates(now, [OLD]) };
  }

  it("is recorded and flagged, and a replay answers like any other", () => {
    const { ctx, doc, now } = old();
    expect(doc.totals.tax_cents).not.toBe(now.totals.tax_cents);
    expect(post(ctx, doc)).toEqual({ status: 201, body: { sale_id: doc.sale_id, status: "accepted" } });
    expect(post(ctx, doc)).toEqual({ status: 200, body: { sale_id: doc.sale_id, status: "already_accepted" } });
    expect(listSales(ctx).items).toMatchObject([{ id: doc.sale_id, flag: "own_rates" }]);
  });

  it("is flagged with a tax that leaves books out", () => {
    const ctx = stocked("BC");
    const doc = atRates(ring(ctx), [{ kind: "GST", jurisdiction: "CA", rate: 5000 }, { kind: "PST", jurisdiction: "BC", rate: 8000, books: false }]);
    expect(post(ctx, doc).status).toBe(201);
    expect(listSales(ctx).items[0]!.flag).toBe("own_rates");
  });

  it("is refused when any amount is a cent out", () => {
    const { ctx, doc } = old();
    const altered: ((d: sale.SaleDocument) => void)[] = [
      (d) => { d.totals.tax_cents += 1; }, (d) => { d.totals.total_cents -= 1; }, (d) => { d.totals.subtotal_cents += 1; },
      (d) => { d.totals.discount_cents += 1; }, (d) => { d.totals.cash_rounding_cents += 1; }, (d) => { d.change_cents += 5; },
      (d) => { d.lines[0]!.net_cents -= 1; }, (d) => { d.lines[0]!.discount_cents += 1; }, (d) => { d.lines[0]!.tax_cents += 1; },
      // The sum still agrees, but the tax on goods that are never rebated does not.
      (d) => { d.lines[0]!.tax_cents += 1; d.lines[1]!.tax_cents -= 1; },
      (d) => { d.totals.tax_components[0]!.base_cents += 1; }, (d) => { d.totals.tax_components[0]!.gross_cents += 1; },
      (d) => { d.totals.tax_components[0]!.rebate_cents += 1; }, (d) => { d.totals.tax_components[0]!.collected_cents += 1; },
      (d) => { d.business_date = "2025-03-31"; },
      (d) => { d.tenders = [{ kind: "card", amount_cents: d.totals.total_cents + 1, approval_ref: "A-1", terminal: "standalone" }]; d.change_cents = 0; d.totals.cash_rounding_cents = 0; },
      (d) => { d.tenders = []; d.change_cents = 0; d.totals.cash_rounding_cents = 0; },
    ];
    for (const [i, change] of altered.entries()) {
      const copy = structuredClone(doc);
      change(copy);
      expect(failure(() => post(ctx, copy)), `change ${i}`).toMatchObject({ status: 422, code: "totals_mismatch" });
    }
    expect(salesCount(ctx)).toBe(0);
  });

  it("is refused for components no store could have charged, however consistent the sums", () => {
    const { ctx, now } = old();
    const bad = [
      [{ ...OLD, rate: -1000, rebate: 0 }], [{ ...OLD, rate: 30000 }], [{ ...OLD, kind: "VAT" }], [{ ...OLD, jurisdiction: "ON" }],
      [{ kind: "PST", jurisdiction: "NS", rate: 7000 }], [{ ...OLD, rebate: -1000 }], [OLD, OLD], [OLD, { ...OLD, rate: 5000 }],
      [{ ...OLD, rebate: 20000 }],
    ];
    for (const [i, rates] of bad.entries()) {
      expect(failure(() => post(ctx, atRates(now, rates))), `rates ${i}`).toMatchObject({ status: 422, code: "totals_mismatch" });
    }
    const huge = atRates(now, [OLD]);
    huge.totals.tax_components[0]!.gross_cents = Number.MAX_SAFE_INTEGER;
    expect(failure(() => post(ctx, huge))).toMatchObject({ status: 422 });
    const unregistered = atRates(now, [OLD]);
    unregistered.store.gst_hst_number = null;
    expect(failure(() => post(ctx, unregistered))).toMatchObject({ status: 422, code: "totals_mismatch" });
    expect(salesCount(ctx)).toBe(0);
  });
});

describe("GST/HST on a sale that adds up only at its own rates", () => {
  const goods = (tax_class: TaxClass, unit_cents = 10000): sale.Cart => sale.addItem(sale.emptyCart(), {
    sku: null, isbn: null, barcode: null, title: "Typed by a cashier", unit_cents, tax_class,
  });
  const refused = { status: 422, code: "totals_mismatch" };

  it.each(["standard", "book"] as const)("cannot be left off or shrunk on a %s line", (tax_class) => {
    const ctx = stocked("NS");
    const now = ring(ctx, (c) => sale.addCashTender(c, 20000), goods(tax_class));
    const hst = { kind: "HST", jurisdiction: "NS" };
    const bad = [
      [], [{ ...hst, rate: 1 }], [{ ...hst, rate: 4999 }],
      // A rebate that hands back all, or nearly all, of it.
      ...(tax_class === "book" ? [[{ ...hst, rate: 14000, rebate: 14000 }], [{ ...hst, rate: 14000, rebate: 10000 }]] : []),
    ];
    for (const [i, rates] of bad.entries()) {
      expect(failure(() => post(ctx, atRates(now, rates))), `rates ${i}`).toMatchObject(refused);
    }
    expect(salesCount(ctx)).toBe(0);
  });

  it("must cover every such line, not only some", () => {
    const ctx = stocked("BC");
    const cart = sale.addItem(goods("standard"), { sku: null, isbn: null, barcode: null, title: "Old map", unit_cents: 5000, tax_class: "book" });
    const now = ring(ctx, (c) => sale.addCashTender(c, 20000), cart);
    const doc = atRates(now, [{ kind: "PST", jurisdiction: "BC", rate: 7000, books: false }]);
    expect(failure(() => post(ctx, doc))).toMatchObject(refused);
  });

  it("is not asked of zero-rated, exempt or fully discounted lines", () => {
    const ctx = stocked("NS");
    const free = sale.setDiscount(goods("standard"), "L1", { kind: "percent", percent: 100 });
    const rest = (["zero", "exempt", "book"] as const).reduce((c, tax_class) => sale.addItem(c, {
      sku: null, isbn: null, barcode: null, title: tax_class, unit_cents: 1000, tax_class,
    }), free);
    const doc = atRates(ring(ctx, undefined, rest), [{ kind: "HST", jurisdiction: "NS", rate: 15000, rebate: 10000 }]);
    expect(post(ctx, doc).status).toBe(201);
    expect(listSales(ctx).items[0]!.flag).toBe("own_rates");
  });
});

describe("a sale rung up under settings the store no longer has", () => {
  const register = (ctx: TestTenant, gst_hst_registered: boolean, gst_hst_number: string | null = gst_hst_registered ? "123456782RT0001" : null) =>
    writeSetting(ctx, "setup.tax", { gst_hst_registered, gst_hst_number, provincial_tax_number: null, confirmed_at: "2026-12-01T00:00:00.000Z" });
  const move = (ctx: TestTenant, province: Province) => writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", province, timezone: "America/Toronto", street: null, city: null, postal_code: "A1A 1A1",
  });
  const flags = (ctx: TestTenant) => listSales(ctx).items.map((item) => item.flag);

  it("is recorded and flagged when it has no number in a registered store, so no tax was charged", () => {
    const ctx = stocked("NS");
    register(ctx, false);
    const doc = ring(ctx);
    expect(doc.totals.tax_cents).toBe(0);
    register(ctx, true);
    expect(post(ctx, doc).status).toBe(201);
    expect(flags(ctx)).toEqual(["store_settings"]);
  });

  it("is flagged for another province, and the flag outlasts the settings and a replay", () => {
    const ctx = stocked("AB");
    const doc = ring(ctx);
    move(ctx, "NS");
    expect(post(ctx, doc).status).toBe(201);
    move(ctx, "AB");
    expect(post(ctx, doc).status).toBe(200);
    expect(flags(ctx)).toEqual(["store_settings"]);
  });

  it("is flagged for a number while the store is unregistered", () => {
    const ctx = stocked("NS");
    const doc = ring(ctx);
    register(ctx, false);
    expect(post(ctx, doc).status).toBe(201);
    expect(flags(ctx)).toEqual(["store_settings"]);
  });

  it("outranks own_rates", () => {
    const ctx = stocked("NS");
    const doc = atRates(ring(ctx), [{ kind: "HST", jurisdiction: "NS", rate: 15000, rebate: 10000 }]);
    move(ctx, "ON");
    expect(post(ctx, doc).status).toBe(201);
    expect(flags(ctx)).toEqual(["store_settings"]);
  });

  it("is not flagged for a changed number alone", () => {
    const ctx = stocked("NS");
    const doc = ring(ctx);
    register(ctx, true, "987654324RT0001");
    expect(post(ctx, doc).status).toBe(201);
    expect(flags(ctx)).toEqual([null]);
  });
});

describe("a sale dated after the server's clock", () => {
  const flags = (ctx: TestTenant) => listSales(ctx).items.map((item) => item.flag);
  /** The till's clock reading `at` while the server's stays where it was. */
  const ahead = (ctx: TestTenant, at: string | number): TestTenant => ({ ...ctx, now: () => new Date(at) });

  it("is recorded and flagged, and a replay keeps the flag once the clock has caught up", () => {
    const ctx = stocked();
    const doc = ring(ahead(ctx, "2031-03-04T15:00:00.000Z"));
    expect(doc.business_date).toBe("2031-03-04");
    expect(post(ctx, doc)).toEqual({ status: 201, body: { sale_id: doc.sale_id, status: "accepted" } });
    expect(flags(ctx)).toEqual(["future_dated"]);
    expect(post(ahead(ctx, "2031-03-05T15:00:00.000Z"), doc)).toEqual({ status: 200, body: { sale_id: doc.sale_id, status: "already_accepted" } });
    expect(flags(ctx)).toEqual(["future_dated"]);
  });

  it.each([[3_600_000, null], [3_600_001, "future_dated"]] as const)("by %i ms has the flag %s", (by, flag) => {
    const ctx = stocked();
    const doc = ring(ahead(ctx, ctx.now().getTime() + by));
    expect(post(ctx, doc).status).toBe(201);
    expect(flags(ctx)).toEqual([flag]);
  });

  it("outranks store_settings and own_rates", () => {
    const ctx = stocked("NS");
    const later = ahead(ctx, "2031-03-04T15:00:00.000Z");
    const oldRates = atRates(ring(later), [{ kind: "HST", jurisdiction: "NS", rate: 15000, rebate: 10000 }]);
    expect(post(ctx, oldRates).status).toBe(201);
    const moved = ring(later);
    writeSetting(ctx, "setup.profile", {
      store_name: "Northern Leaf Books", province: "ON", timezone: "America/Toronto", street: null, city: null, postal_code: "A1A 1A1",
    });
    expect(post(ctx, moved).status).toBe(201);
    expect(flags(ctx)).toEqual(["future_dated", "future_dated"]);
  });
});

describe("the tax review queue", () => {
  it("refuses a bad cursor instead of starting over", () => {
    const ctx = stocked();
    for (const cursor of ["abc", "-1", "1.5", "9".repeat(16)]) {
      expect(failure(() => listNeedsReview(ctx, { cursor })), cursor).toMatchObject({ status: 400, code: "bad_cursor" });
    }
    expect(listNeedsReview(ctx, { cursor: "" }).items).toEqual([]);
  });
});
