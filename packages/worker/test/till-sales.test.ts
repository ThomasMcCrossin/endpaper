import { PROVINCES, type Province } from "@endpaper/domain";
import type { CatalogueRecord } from "@endpaper/migration";
import { parseCatalogue } from "@endpaper/pos/catalogue";
import * as sale from "@endpaper/pos/sale";
import { describe, expect, it } from "vitest";
import { getItem, isbnItemsBySku, putItem, putStock } from "../src/catalogue/items.ts";
import { writeSetting } from "../src/db/store.ts";
import { posCatalogue, resolveLine } from "../src/pos/catalogue.ts";
import { listSales, recordSale } from "../src/pos/sales.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const ISBN = "9780000000019";
function add(ctx: TestTenant, over: Partial<CatalogueRecord>) {
  const record: CatalogueRecord = {
    isbn13: null, sku: null, title: "A Quiet Harbour", contributors: null, publisher: null, format: null,
    product_type: null, price_cents: 2000, tax_class: "book", publication_date: null, ...over,
  };
  ctx.sql.tx(() => putItem(ctx.sql, record.isbn13 ?? `sku:${record.sku}`, record));
}
const register = (
  ctx: TestTenant, gst_hst_registered: boolean | undefined, gst_hst_number: string | null,
) => writeSetting(ctx, "setup.tax", {
  gst_hst_registered, gst_hst_number, provincial_tax_number: null, confirmed_at: "2026-12-01T00:00:00.000Z",
});
const move = (ctx: TestTenant, province: Province) => writeSetting(ctx, "setup.profile", {
  store_name: "Northern Leaf Books", province, timezone: "America/Toronto", street: null, city: null,
  postal_code: "A1A 1A1",
});
/** A $20.00 book and a $10.01 tote. */
function store(province: Province = "ON"): TestTenant {
  const ctx = testTenant();
  move(ctx, province);
  register(ctx, true, "123456782RT0001");
  add(ctx, { isbn13: ISBN });
  add(ctx, { sku: "NL-TOTE", title: "Tote", price_cents: 1001, tax_class: "standard" });
  return ctx;
}

let serial = 0;
/** One of each catalogue item, or `cart`, rung up by the till's own code. */
function ring(
  ctx: TestTenant, tender = (cart: sale.Cart, _total: number) => sale.addCashTender(cart, 20000), cart?: sale.Cart,
): sale.SaleDocument {
  const snapshot = posCatalogue(ctx);
  const full = cart ?? snapshot.items.reduce((c, i) => sale.addItem(c, {
    sku: i.sku, isbn: i.isbn ?? null, barcode: i.barcode ?? null, title: i.title, unit_cents: i.price_cents,
    tax_class: i.tax_class,
  }), sale.emptyCart());
  const { total_cents } = sale.cartTotals(
    full, snapshot.store.province, sale.storeDate(ctx.now(), snapshot.store.time_zone),
  );
  serial += 1;
  const built = sale.buildSale(tender(full, total_cents), {
    sale_id: `sale-${serial}`, register_id: "TEST", receipt_number: `TEST-${serial}`, sold_at: ctx.now(),
    store: snapshot.store,
  });
  if (!built.ok) throw new Error(built.error.kind);
  return built.sale;
}
const post = (
  ctx: TestTenant, doc: sale.SaleDocument, body = JSON.stringify(doc),
) => recordSale(ctx, doc.sale_id, new TextEncoder().encode(body));
const flags = (ctx: TestTenant) => listSales(ctx).items.map((item) => item.flag);
const refusal = (ctx: TestTenant, doc: sale.SaleDocument) => {
  try { post(ctx, doc); } catch (error) { return (error as { code: string }).code; }
  return "accepted";
};
const altered = (doc: sale.SaleDocument, change: (copy: sale.SaleDocument) => void) => {
  const copy = structuredClone(doc);
  change(copy);
  return copy;
};
/** The Nova Scotia sale of the book and tote as a till still on 15% HST wrote it: $30.01 of goods, $2.50 tax. */
function atOldRates(doc: sale.SaleDocument): sale.SaleDocument {
  return altered(doc, (copy) => {
    copy.lines[0]!.tax_cents = 100;
    copy.lines[1]!.tax_cents = 150;
    copy.totals.tax_components = [
      {
        kind: "HST", jurisdiction: "NS", rate_tenths_bp: 15000, base_cents: 3001, gross_cents: 450, rebate_cents: 200,
        collected_cents: 250,
      },
    ] as sale.SaleDocument["totals"]["tax_components"];
    Object.assign(copy.totals, { tax_cents: 250, total_cents: 3251, cash_rounding_cents: -1 });
    copy.change_cents = 16750;
  });
}

describe("till sales", () => {
  it("accepts a sale once, answers a replay and refuses a different sale under the same id", () => {
    const ctx = store();
    ctx.sql.tx(() => putStock(ctx.sql, { item: ISBN, location: "floor", on_hand: 3, unit_cost_cents: null }));
    const doc = ring(ctx);
    expect(post(ctx, doc)).toEqual({ status: 201, body: { sale_id: doc.sale_id, status: "accepted" } });
    expect(post(ctx, doc)).toEqual({ status: 200, body: { sale_id: doc.sale_id, status: "already_accepted" } });
    expect(() => post(ctx, doc, `${JSON.stringify(doc)} `)).toThrow(expect.objectContaining(
      { status: 409, code: "idempotency_conflict" },
    ));
    expect(getItem(ctx.sql, ISBN)!.on_hand).toBe(2);
    expect(listSales(ctx).items).toMatchObject([{ id: doc.sale_id, flag: null, actor_id: ctx.actor!.id }]);
  });

  it("takes stock of what was sold, whether it goes by an ISBN, a SKU or both", () => {
    const ctx = store();
    add(ctx, { isbn13: "9780000000026", sku: "NL-26" });
    const items = [ISBN, "sku:NL-TOTE", "9780000000026"];
    ctx.sql.tx(() => { for (const item of items) putStock(ctx.sql, { item, location: "floor", on_hand: 5, unit_cost_cents: null }); });
    post(ctx, ring(ctx));
    expect(items.map((item) => getItem(ctx.sql, item)!.on_hand)).toEqual([4, 4, 4]);
  });

  it("takes stock across locations and lets it go negative when oversold", () => {
    const ctx = store();
    ctx.sql.tx(() => {
      putStock(ctx.sql, { item: ISBN, location: "back", on_hand: 1, unit_cost_cents: null });
      putStock(ctx.sql, { item: ISBN, location: "floor", on_hand: 2, unit_cost_cents: null });
    });
    const five = sale.addItem(
      sale.emptyCart(),
      { sku: "ITEM.1", isbn: ISBN, barcode: null, title: "A Quiet Harbour", unit_cents: 2000, tax_class: "book" }, 5,
    );
    post(ctx, ring(ctx, undefined, five));
    expect(ctx.sql.all("SELECT location, on_hand FROM inventory WHERE item = ? ORDER BY location", ISBN))
      .toEqual([{ location: "back", on_hand: 0 }, { location: "floor", on_hand: -2 }]);
    expect(getItem(ctx.sql, ISBN)!.on_hand).toBe(-2);
  });

  it("finds the item sold under a made-up SKU or an ISBN-10 kept as the SKU", () => {
    const ctx = store();
    add(ctx, { sku: "0-00-000002-7" });
    add(ctx, { sku: "012345678905" });
    const sold = posCatalogue(ctx).items.slice(2);
    expect(sold.map((i) => [i.sku, i.isbn, i.barcode])).toEqual([
      ["ITEM.3", "9780000000026", undefined], ["ITEM.4", undefined, "012345678905"],
    ]);
    expect(sold.map(
      (i) => resolveLine(ctx.sql, { sku: i.sku, isbn: i.isbn ?? null, barcode: i.barcode ?? null }),
    )).toEqual(["sku:0-00-000002-7", "sku:012345678905"]);
  });

  it.each([
    ["012345678905", null, "0012345678905", null], ["0012345678905", null, "0012345678905", null],
    ["0-00-000002-7", "9780000000026", null, null], ["012345678905", null, "0012345678905", "9780000000026"],
    ["012-345 678905", null, "0012345678905", "9780000000026"],
  ])("takes stock of goods typed in after a scan the till did not know, stored as %s", (sku, isbn, barcode, isbn13) => {
    const ctx = store();
    add(ctx, { sku, isbn13 });
    const item = isbn13 ?? `sku:${sku}`;
    ctx.sql.tx(() => putStock(ctx.sql, { item, location: "floor", on_hand: 5, unit_cost_cents: null }));
    const typed = sale.addItem(sale.emptyCart(), {
      sku: null, isbn, barcode, title: "Mug", unit_cents: 1500, tax_class: "standard",
    });
    post(ctx, ring(ctx, undefined, typed));
    expect(getItem(ctx.sql, item)!.on_hand).toBe(4);
  });

  it("uses catalogue_isbn_bare_sku for barcode-only lookups and refuses ambiguous barcode SKUs", () => {
    const ctx = store();
    add(ctx, { isbn13: "9780000000026", sku: "036-000-291452" });
    const plan = ctx.sql.all<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT id, key FROM catalogue_items INDEXED BY catalogue_isbn_bare_sku
       WHERE isbn13 IS NOT NULL AND sku IS NOT NULL
         AND replace(replace(upper(sku), '-', ''), ' ', '') IN (?, ?) LIMIT 2`,
      "0036000291452", "036000291452",
    );
    expect(plan.map((row) => row.detail).join("\n")).toContain("SEARCH catalogue_items USING INDEX catalogue_isbn_bare_sku");
    expect(isbnItemsBySku(ctx.sql, "0036000291452").map((item) => item.key)).toEqual(["9780000000026"]);
    expect(resolveLine(ctx.sql, { sku: null, isbn: null, barcode: "0036000291452" })).toBe("9780000000026");

    // A second ISBN item sharing the normalized barcode makes the lookup ambiguous, so resolveLine returns null.
    add(ctx, { isbn13: "9780000000033", sku: "0036000291452" });
    expect(isbnItemsBySku(ctx.sql, "0036000291452")).toHaveLength(2);
    expect(resolveLine(ctx.sql, { sku: null, isbn: null, barcode: "0036000291452" })).toBeNull();
  });

  it("refuses an altered amount and stores nothing", () => {
    const ctx = store();
    const doc = ring(ctx);
    const changes: ((copy: sale.SaleDocument) => void)[] = [
      (d) => { d.totals.total_cents -= 1; },
      (d) => { d.totals.cash_rounding_cents += 1; },
      (d) => { d.change_cents += 5; },
    ];
    for (const change of changes) expect(refusal(ctx, altered(doc, change))).toBe("totals_mismatch");
    expect(listSales(ctx).items).toEqual([]);
  });

  it("goes by the ISBN or barcode when a restore gave the item's number to another", () => {
    const ctx = store();
    add(ctx, { isbn13: "9780000000026" });
    // ITEM.1 is the first book's number here, but the sale was of something else.
    const sold = (isbn: string | null, barcode: string | null) => resolveLine(ctx.sql, { sku: "ITEM.1", isbn, barcode });
    expect([sold(ISBN, null), sold("9780000000026", null), sold("9780000000033", null), sold(null, "0012345678905"), sold(null, null)])
      .toEqual([ISBN, "9780000000026", null, null, null]);
  });

  it("refuses a card number where an approval code belongs", () => {
    const ctx = store();
    const doc = ring(ctx, (cart, total) => sale.addStandaloneCardTender(cart, total, "A-77"));
    for (const terminal of ["standalone", "integrated"] as const) {
      const leaked = altered(
        doc, (d) => { Object.assign(d.tenders[0]!, { terminal, approval_ref: "4111 1111 1111 1111" }); },
      );
      expect(refusal(ctx, leaked), terminal).toBe("bad_sale");
    }
    expect(listSales(ctx).items).toEqual([]);
  });

  it.each(PROVINCES)("accepts cash and split sales in %s", (province) => {
    const ctx = store(province);
    expect(post(ctx, ring(ctx)).status).toBe(201);
    const split = ring(
      ctx, (cart, total) => sale.addCashTender(sale.addStandaloneCardTender(cart, total - 1003, "A-77"), 2000),
    );
    expect(post(ctx, split).status).toBe(201);
  });

  it("lists items awaiting a tax decision apart from those for sale", () => {
    const ctx = store();
    add(ctx, { sku: "NL-HMM", title: "Candle", tax_class: "needs_review" });
    const snapshot = parseCatalogue(posCatalogue(ctx));
    expect(snapshot.items.map((i) => i.title)).toEqual(["A Quiet Harbour", "Tote"]);
    expect(snapshot.needs_review).toEqual([{ sku: "NL-HMM", title: "Candle" }]);
  });

  it("charges no GST or HST for a declared unregistered store, and never assumes it from a missing number", () => {
    const ctx = store("BC");
    register(ctx, undefined, null);
    expect(() => posCatalogue(ctx)).toThrow(expect.objectContaining({ status: 409, code: "tax_number_missing" }));
    register(ctx, false, null);
    const doc = ring(ctx);
    // Only BC's 7% PST on the $10.01 tote.
    expect([doc.store.gst_hst_number, doc.totals.tax_cents]).toEqual([null, 70]);
    expect(post(ctx, doc).status).toBe(201);
    expect(flags(ctx)).toEqual([null]);
  });

  it("charges QST in a Quebec store with no GST number only while it has a QST number", () => {
    const ctx = store("QC");
    const qst = (provincial_tax_number: string | null) => writeSetting(ctx, "setup.tax", {
      gst_hst_registered: false, gst_hst_number: null, provincial_tax_number, confirmed_at: "2026-12-01T00:00:00.000Z",
    });
    qst(null);
    const neither = ring(ctx);
    qst("1000000000TQ0001");
    const only = ring(ctx);
    // 9.975% of the $10.01 tote. Books bear no QST.
    expect([neither.totals.tax_cents, only.totals.tax_cents]).toEqual([0, 100]);
    expect(post(ctx, only).status).toBe(201);
    // Rung up before the till heard of the number.
    expect(post(ctx, neither).status).toBe(201);
    expect(flags(ctx).sort()).toEqual([null, "store_settings"].sort());
  });

  it("records and flags a sale that adds up only at old rates", () => {
    const ctx = store("NS");
    expect(post(ctx, atOldRates(ring(ctx))).status).toBe(201);
    expect(flags(ctx)).toEqual(["own_rates"]);
  });

  it("refuses an old-rate sale that is a cent out or names a tax that could not exist", () => {
    const ctx = store("NS");
    const doc = atOldRates(ring(ctx));
    const changes: ((copy: sale.SaleDocument) => void)[] = [
      (d) => { d.totals.total_cents += 1; d.totals.cash_rounding_cents -= 1; },
      (d) => { d.lines[0]!.tax_cents += 1; d.lines[1]!.tax_cents -= 1; },
      (d) => { d.totals.tax_components[0]!.rebate_cents -= 1; },
      (d) => { d.change_cents += 5; },
      (d) => { d.totals.tax_components[0]!.jurisdiction = "ON"; },
      // HST at 30% with every sum agreeing: $6.00 and $3.00 on $30.01.
      (d) => {
        d.lines[0]!.tax_cents = 600;
        d.lines[1]!.tax_cents = 300;
        Object.assign(
          d.totals.tax_components[0]!,
          { rate_tenths_bp: 30000, gross_cents: 900, rebate_cents: 0, collected_cents: 900 },
        );
        Object.assign(d.totals, { tax_cents: 900, total_cents: 3901 });
        d.change_cents = 16100;
      },
    ];
    for (const [i, change] of changes.entries()) expect(
      refusal(ctx, altered(doc, change)), `change ${i}`,
    ).toBe("totals_mismatch");
    expect(listSales(ctx).items).toEqual([]);
  });

  it("refuses a registered store's sale with GST left off a taxable line", () => {
    const ctx = store("BC");
    register(ctx, false, null);
    // PST alone, as an unregistered till rings it, but claiming a GST/HST number.
    const doc = altered(ring(ctx), (d) => { d.store.gst_hst_number = "123456782RT0001"; });
    register(ctx, true, "123456782RT0001");
    expect(refusal(ctx, doc)).toBe("totals_mismatch");
  });

  it("flags a sale dated more than an hour ahead", () => {
    const ctx = store();
    const at = (ms: number) => ring({ ...ctx, now: () => new Date(ctx.now().getTime() + ms) });
    post(ctx, at(3_600_000));
    post(ctx, at(3_600_001));
    expect(flags(ctx)).toEqual(["future_dated", null]);
  });

  it("flags a sale rung up under another province or registration", () => {
    const ctx = store("AB");
    const elsewhere = ring(ctx), registered = ring(ctx);
    move(ctx, "NS");
    post(ctx, elsewhere);
    move(ctx, "AB");
    register(ctx, false, null);
    post(ctx, registered);
    expect(flags(ctx)).toEqual(["store_settings", "store_settings"]);
  });
});
