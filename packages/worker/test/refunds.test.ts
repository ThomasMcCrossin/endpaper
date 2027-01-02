import { type PostingBatch, verifyPostingBatch } from "@endpaper/contracts";
import { cashRound, type Province } from "@endpaper/domain";
import type { CatalogueRecord } from "@endpaper/migration";
import {
  REFUND_REQUEST_SCHEMA,
  type RefundDocument,
  type RefundLineSelection,
  type RefundRequest,
  type RefundTenderInput,
  selectAllRemaining,
} from "@endpaper/pos/refund";
import * as sale from "@endpaper/pos/sale";
import { describe, expect, it } from "vitest";
import { restoreBackup } from "../src/backup.ts";
import { fileJournal, journalDay, listRevisions } from "../src/books/filing.ts";
import { buildJournal } from "../src/books/journal.ts";
import { getItem, putItem, putStock } from "../src/catalogue/items.ts";
import { writeSetting } from "../src/db/store.ts";
import { createStaff, setStaffPermissions } from "../src/staff.ts";
import { attention } from "../src/edi/attention.ts";
import { posCatalogue } from "../src/pos/catalogue.ts";
import { getRefund, listRefunds, lookupSaleForRefund, recordRefund } from "../src/pos/refunds.ts";
import { recordSale } from "../src/pos/sales.ts";
import { takeBackup } from "./support/backup.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const BOOK_ISBN = "9780000000019";
const BOOK_2_ISBN = "9780000000026";
const TOTE_SKU = "NL-TOTE";
const DATE = "2026-12-21";
const SALE_AT = "2026-12-21T19:00:00.000Z";
const NOW = "2026-12-22T15:00:00.000Z";
const ACCOUNTING = {
  export: "borealbooks",
  source_tenant: "northern-leaf",
  legal_entity_ref: "northern-leaf-books",
  start_date: "2026-12-01",
};

function addItem(ctx: TestTenant, over: Partial<CatalogueRecord>): void {
  const record: CatalogueRecord = {
    isbn13: null,
    sku: null,
    title: "A Quiet Harbour",
    contributors: null,
    publisher: "Maple Book Distribution",
    format: null,
    product_type: null,
    price_cents: 2000,
    tax_class: "book",
    publication_date: null,
    ...over,
  };
  ctx.sql.tx(() => putItem(ctx.sql, record.isbn13 ?? `sku:${record.sku}`, record));
}

function setProfile(ctx: TestTenant, province: Province = "NS", timezone = "America/Halifax"): void {
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books",
    province,
    timezone,
    street: null,
    city: null,
    postal_code: "B3H 1A1",
  });
}

function setTax(ctx: TestTenant, registered = true, number: string | null = "123456782RT0001"): void {
  writeSetting(ctx, "setup.tax", {
    gst_hst_registered: registered,
    gst_hst_number: number,
    provincial_tax_number: null,
    confirmed_at: "2026-12-01T00:00:00.000Z",
  });
}

function makeStore(options: { province?: Province; timezone?: string; now?: string; books?: boolean } = {}): TestTenant {
  const province = options.province ?? "NS";
  const timezone = options.timezone ?? (province === "NS" ? "America/Halifax" : "America/Toronto");
  const ctx = testTenant({ now: options.now ?? SALE_AT });
  setProfile(ctx, province, timezone);
  setTax(ctx, true, "123456782RT0001");
  if (options.books) writeSetting(ctx, "setup.accounting", ACCOUNTING);
  addItem(ctx, { isbn13: BOOK_ISBN, title: "A Quiet Harbour", price_cents: 2000, tax_class: "book" });
  addItem(ctx, { sku: TOTE_SKU, title: "Canvas Tote", price_cents: 1001, tax_class: "standard" });
  return ctx;
}

let saleSeq = 0;
let refundSeq = 0;
const nextSaleId = () => `sale-${++saleSeq}`;
const nextRefundId = () => `ref-${++refundSeq}`;

function buildDoc(
  ctx: TestTenant,
  cart: sale.Cart,
  tender: (c: sale.Cart, total: number) => sale.Cart,
  over: Partial<{ sale_id: string; register_id: string; receipt_number: string; sold_at: Date; province: Province }> = {},
): sale.SaleDocument {
  const snapshot = posCatalogue(ctx);
  const storeInfo = over.province ? { ...snapshot.store, province: over.province } : snapshot.store;
  const soldAt = over.sold_at ?? ctx.now();
  const { total_cents } = sale.cartTotals(cart, storeInfo.province, sale.storeDate(soldAt, storeInfo.time_zone));
  const id = over.sale_id ?? nextSaleId();
  const built = sale.buildSale(tender(cart, total_cents), {
    sale_id: id,
    register_id: over.register_id ?? "TILL-1",
    receipt_number: over.receipt_number ?? `T1-${saleSeq}`,
    sold_at: soldAt,
    store: storeInfo,
  });
  if (!built.ok) throw new Error(`buildSale failed: ${built.error.kind}`);
  return built.sale;
}

function defaultCart(ctx: TestTenant): sale.Cart {
  return posCatalogue(ctx).items.reduce(
    (c, i) =>
      sale.addItem(c, {
        sku: i.sku,
        isbn: i.isbn ?? null,
        barcode: i.barcode ?? null,
        title: i.title,
        unit_cents: i.price_cents,
        tax_class: i.tax_class,
      }),
    sale.emptyCart(),
  );
}

function postSale(ctx: TestTenant, doc: sale.SaleDocument): sale.SaleDocument {
  const res = recordSale(ctx, doc.sale_id, new TextEncoder().encode(JSON.stringify(doc)));
  expect(res.status).toBe(201);
  return doc;
}

function makeRefundRequest(
  doc: sale.SaleDocument,
  lines: RefundLineSelection[],
  tenders: RefundTenderInput[],
  over: Partial<RefundRequest> = {},
): RefundRequest {
  return {
    schema: REFUND_REQUEST_SCHEMA,
    refund_id: nextRefundId(),
    register_id: doc.register_id,
    sale_id: doc.sale_id,
    receipt_number: doc.receipt_number,
    lines,
    tenders,
    reason: "Customer changed mind",
    ...over,
  };
}

function postRefund(ctx: TestTenant, req: RefundRequest, key = req.refund_id, body = JSON.stringify(req)) {
  return recordRefund(ctx, key, new TextEncoder().encode(body));
}

function foundLookup(ctx: TestTenant, receipt_number: string, sale_id?: string) {
  const out = lookupSaleForRefund(ctx, { receipt_number, sale_id: sale_id ?? null });
  if (out.kind !== "found") throw new Error(`Expected found, got ${out.kind}`);
  return out.lookup;
}

const cash = (amount_cents: number): RefundTenderInput => ({ kind: "cash", amount_cents });
const card = (
  amount_cents: number,
  approval_ref = "REF-1",
  original_tender_index?: number,
  terminal: "standalone" | "integrated" = "standalone",
): RefundTenderInput => ({
  kind: "card",
  amount_cents,
  approval_ref,
  terminal,
  ...(original_tender_index !== undefined ? { original_tender_index } : {}),
});

/** Nova Scotia sale of a $20.00 book and a $10.01 tote at the historical 15% HST (10% book rebate). */
function nsOldRateSale(doc: sale.SaleDocument, asCash = true): sale.SaleDocument {
  const copy = structuredClone(doc);
  copy.lines[0]!.tax_cents = 100;
  copy.lines[1]!.tax_cents = 150;
  copy.totals.tax_components = [
    {
      kind: "HST",
      jurisdiction: "NS",
      rate_tenths_bp: 15000,
      base_cents: 3001,
      gross_cents: 450,
      rebate_cents: 200,
      collected_cents: 250,
    },
  ];
  copy.totals.tax_cents = 250;
  copy.totals.total_cents = 3251;
  if (asCash) {
    copy.totals.cash_rounding_cents = -1;
    copy.tenders = [{ kind: "cash", tendered_cents: 4000 }];
    copy.change_cents = 750;
  } else {
    copy.totals.cash_rounding_cents = 0;
    copy.tenders = [{ kind: "card", amount_cents: 3251, approval_ref: "OLD15", terminal: "standalone" }];
    copy.change_cents = 0;
  }
  return copy;
}

const lineSummary = (batch: PostingBatch) =>
  batch.lines
    .map((l) => [l.role, l.side, l.amount, l.category ?? "-"].join(" "))
    .sort();

describe("sale lookup for refunds", () => {
  it("finds a sale with its refundable state and prior refunds, and returns 404 when unknown", () => {
    const ctx = makeStore();
    const doc = postSale(ctx, buildDoc(ctx, defaultCart(ctx), (c, total) => sale.addStandaloneCardTender(c, total, "A1")));

    const first = foundLookup(ctx, doc.receipt_number);
    expect(first.sale.sale_id).toBe(doc.sale_id);
    expect(first.sale_meta.actor_id).toBe(ctx.actor!.id);
    expect(first.refunds).toEqual([]);
    expect(first.refundable.remaining_total_cents).toBe(doc.totals.total_cents);
    expect(first.refundable.remaining_card_cents).toBe(doc.totals.total_cents);

    const r1 = postRefund(
      ctx,
      makeRefundRequest(doc, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2100, "R1")]),
    );
    expect(r1.status).toBe(201);

    const second = foundLookup(ctx, doc.receipt_number);
    expect(second.refunds).toHaveLength(1);
    expect(second.refunds[0]).toMatchObject({ refund_number: "R-1", sale_id: doc.sale_id, total_cents: 2100 });
    expect(second.refundable.lines[0]!.remaining_quantity).toBe(0);
    expect(second.refundable.lines[1]!.remaining_quantity).toBe(1);
    expect(second.refundable.remaining_total_cents).toBe(doc.totals.total_cents - 2100);

    expect(() => lookupSaleForRefund(ctx, { receipt_number: "NO-SUCH-RECEIPT" })).toThrow(
      expect.objectContaining({ status: 404 }),
    );
  });

  it("reports ambiguity when two sales share a receipt number and disambiguates by sale_id", () => {
    const ctx = makeStore();
    const shared = "DUP-100";
    const s1 = postSale(
      ctx,
      buildDoc(ctx, defaultCart(ctx), (c) => sale.addCashTender(c, 5000), {
        register_id: "TILL-1",
        receipt_number: shared,
      }),
    );
    const s2 = postSale(
      ctx,
      buildDoc(ctx, defaultCart(ctx), (c) => sale.addCashTender(c, 5000), {
        register_id: "TILL-2",
        receipt_number: shared,
      }),
    );

    const amb = lookupSaleForRefund(ctx, { receipt_number: shared });
    expect(amb.kind).toBe("ambiguous");
    if (amb.kind !== "ambiguous") throw new Error("expected ambiguous");
    expect(amb.sales.map((s) => s.sale_id).sort()).toEqual([s1.sale_id, s2.sale_id].sort());

    expect(foundLookup(ctx, shared, s1.sale_id).sale.sale_id).toBe(s1.sale_id);
    expect(foundLookup(ctx, shared, s2.sale_id).sale.sale_id).toBe(s2.sale_id);
  });
});

describe("partial and full refunds", () => {
  it("telescopes discounted lines to 0 remaining, increments R-N, supports getRefund and listRefunds pagination", () => {
    const ctx = makeStore();
    const cart = sale.setDiscount(
      sale.addItem(sale.emptyCart(), {
        sku: "BOOK.1",
        isbn: BOOK_ISBN,
        barcode: null,
        title: "A Quiet Harbour",
        unit_cents: 1000,
        tax_class: "book",
      }, 3),
      "L1",
      { kind: "cents", cents: 100 }, // 3000 - 100 = 2900 net across 3 copies
    );
    const doc = postSale(ctx, buildDoc(ctx, cart, (c, total) => sale.addStandaloneCardTender(c, total, "PAY1")));
    const other = postSale(ctx, buildDoc(ctx, defaultCart(ctx), (c, total) => sale.addStandaloneCardTender(c, total, "PAY2")));

    const refundedDocs: RefundDocument[] = [];
    for (let i = 0; i < 3; i += 1) {
      const rem = foundLookup(ctx, doc.receipt_number).refundable;
      const netBefore = rem.lines[0]!.remaining_net_cents;
      const taxBefore = rem.lines[0]!.remaining_tax_cents;
      const res = postRefund(
        ctx,
        makeRefundRequest(
          doc,
          [{ line_id: "L1", quantity: 1, restock_quantity: 1 }],
          // Let expected amount be computed from remaining: 1 copy of 2900 net with 5% NS book HST.
          [card(1015, `C-${i}`)],
        ),
      );
      expect(res.status).toBe(201);
      expect(res.body.refund.refund_number).toBe(`R-${i + 1}`);
      expect(res.body.refund.lines[0]!.net_cents).toBeLessThanOrEqual(netBefore);
      expect(res.body.refund.lines[0]!.tax_cents).toBeLessThanOrEqual(taxBefore);
      refundedDocs.push(res.body.refund);
    }

    const sumNet = refundedDocs.reduce((s, r) => s + r.lines[0]!.net_cents, 0);
    const sumTax = refundedDocs.reduce((s, r) => s + r.lines[0]!.tax_cents, 0);
    const sumTotal = refundedDocs.reduce((s, r) => s + r.totals.total_cents, 0);
    expect([sumNet, sumTax, sumTotal]).toEqual([doc.lines[0]!.net_cents, doc.lines[0]!.tax_cents, doc.totals.total_cents]);

    const after = foundLookup(ctx, doc.receipt_number).refundable;
    expect(after.lines[0]).toMatchObject({
      remaining_quantity: 0,
      remaining_net_cents: 0,
      remaining_tax_cents: 0,
    });
    expect(after.remaining_total_cents).toBe(0);

    // One refund on a second sale so filtering by sale_id is exercised.
    const r4 = postRefund(
      ctx,
      makeRefundRequest(other, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2100, "OTHER-1")]),
    );
    expect(r4.body.refund.refund_number).toBe("R-4");

    // getRefund works by refund_id and refund_number.
    expect(getRefund(ctx, refundedDocs[0]!.refund_id)).toEqual(refundedDocs[0]);
    expect(getRefund(ctx, "R-2")).toEqual(refundedDocs[1]);

    // listRefunds paginates newest first.
    const page1 = listRefunds(ctx, { limit: 2 });
    expect(page1.items.map((r) => r.refund_number)).toEqual(["R-4", "R-3"]);
    expect(page1.next_cursor).not.toBeNull();
    const page2 = listRefunds(ctx, { limit: 2, cursor: page1.next_cursor! });
    expect(page2.items.map((r) => r.refund_number)).toEqual(["R-2", "R-1"]);
    expect(page2.next_cursor).toBeNull();

    // listRefunds filters by sale_id.
    const filtered = listRefunds(ctx, { sale_id: doc.sale_id });
    expect(filtered.items.map((r) => r.refund_number)).toEqual(["R-3", "R-2", "R-1"]);
  });

  it("refuses over-refunding, changed totals, unknown sales and mismatched receipt numbers", () => {
    const ctx = makeStore();
    const cart = sale.addItem(sale.emptyCart(), {
      sku: "BOOK.1",
      isbn: BOOK_ISBN,
      barcode: null,
      title: "A Quiet Harbour",
      unit_cents: 2000,
      tax_class: "book",
    }, 2);
    const doc = postSale(ctx, buildDoc(ctx, cart, (c, total) => sale.addStandaloneCardTender(c, total, "A1")));

    // Exceeds sold quantity.
    expect(() =>
      postRefund(ctx, makeRefundRequest(doc, [{ line_id: "L1", quantity: 3, restock_quantity: 0 }], [card(6300)])),
    ).toThrow(expect.objectContaining({ status: 409, code: "exceeds_remaining" }));

    // expected_total_cents mismatch.
    expect(() =>
      postRefund(
        ctx,
        makeRefundRequest(doc, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2100)], {
          expected_total_cents: 2099,
        }),
      ),
    ).toThrow(expect.objectContaining({ status: 409, code: "totals_changed" }));

    // Unknown sale.
    expect(() =>
      postRefund(
        ctx,
        makeRefundRequest(
          { ...doc, sale_id: "missing-sale" },
          [{ line_id: "L1", quantity: 1, restock_quantity: 1 }],
          [card(2100)],
        ),
      ),
    ).toThrow(expect.objectContaining({ status: 404 }));

    // Mismatched receipt_number.
    expect(() =>
      postRefund(
        ctx,
        makeRefundRequest(doc, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2100)], {
          receipt_number: "WRONG-999",
        }),
      ),
    ).toThrow(expect.objectContaining({ status: 422 }));
    // Refund ID matching the server's R-N format is refused so it cannot shadow another refund's number.
    expect(() =>
      postRefund(
        ctx,
        makeRefundRequest(doc, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2100, "R-SHADOW")], {
          refund_id: "R-2",
        }),
      ),
    ).toThrow(expect.objectContaining({ status: 422, code: "bad_refund" }));
  });
});

describe("historical tax rates and price changes", () => {
  it("refunds an NS 2025-03-15 sale at 15% HST + 10% book rebate and original prices after catalogue changes", () => {
    const ctx = makeStore({ province: "NS", now: "2025-03-15T18:00:00.000Z" });
    const doc = postSale(ctx, buildDoc(ctx, defaultCart(ctx), (c, total) => sale.addStandaloneCardTender(c, total, "HIST")));
    // Book: $20.00 + $1.00 (5% net HST after 10% rebate) = $21.00; Tote: $10.01 + $1.50 (15% HST) = $11.51.
    expect(doc.totals.total_cents).toBe(3251);

    // Move forward and change catalogue prices.
    ctx.at(SALE_AT);
    addItem(ctx, { isbn13: BOOK_ISBN, title: "A Quiet Harbour", price_cents: 2500, tax_class: "book" });
    addItem(ctx, { sku: TOTE_SKU, title: "Canvas Tote", price_cents: 1400, tax_class: "standard" });

    const res = postRefund(
      ctx,
      makeRefundRequest(
        doc,
        [
          { line_id: "L1", quantity: 1, restock_quantity: 1 },
          { line_id: "L2", quantity: 1, restock_quantity: 1 },
        ],
        [card(3251, "HIST-R")],
      ),
    );
    expect(res.status).toBe(201);
    const r = res.body.refund;
    expect(r.lines.map((l) => [l.unit_cents, l.net_cents, l.tax_cents])).toEqual([
      [2000, 2000, 100],
      [1001, 1001, 150],
    ]);
    expect(r.totals.total_cents).toBe(3251);
    expect(r.totals.tax_breakdown).toMatchObject([
      { tax_class: "book", kind: "HST", jurisdiction: "NS", rate_tenths_bp: 15000, gross_cents: 300, rebate_cents: 200, collected_cents: 100 },
      { tax_class: "standard", kind: "HST", jurisdiction: "NS", rate_tenths_bp: 15000, gross_cents: 150, rebate_cents: 0, collected_cents: 150 },
    ]);
  });

  it("refunds an own_rates NS 15% sale on 2026-12-21 at 15% with tax_class 'mixed' and rule 'NS@15%'", () => {
    const ctx = makeStore({ province: "NS", now: SALE_AT });
    const doc = postSale(ctx, nsOldRateSale(buildDoc(ctx, defaultCart(ctx), (c) => sale.addCashTender(c, 4000)), false));
    expect(foundLookup(ctx, doc.receipt_number).sale_meta.flag).toBe("own_rates");

    const res = postRefund(
      ctx,
      makeRefundRequest(
        doc,
        [
          { line_id: "L1", quantity: 1, restock_quantity: 1 },
          { line_id: "L2", quantity: 1, restock_quantity: 1 },
        ],
        [card(3251, "OWN-R")],
      ),
    );
    expect(res.status).toBe(201);
    expect(res.body.refund.totals.tax_cents).toBe(250);
    expect(res.body.refund.totals.tax_breakdown).toEqual([
      {
        kind: "HST",
        jurisdiction: "NS",
        rate_tenths_bp: 15000,
        base_cents: 3001,
        gross_cents: 450,
        rebate_cents: 200,
        collected_cents: 250,
        tax_class: "mixed",
        rule: "NS@15%",
      },
    ]);
  });
});

describe("cash rounding and card caps", () => {
  it("rounds cash refunds down, up, and rounds a 2-cent refund to 0 cash", () => {
    const ctx = makeStore({ province: "AB" });
    const downCart = sale.addItem(sale.emptyCart(), {
      sku: "ZERO-1",
      isbn: null,
      barcode: null,
      title: "Bookmark A",
      unit_cents: 1001,
      tax_class: "zero",
    });
    const upCart = sale.addItem(sale.emptyCart(), {
      sku: "ZERO-2",
      isbn: null,
      barcode: null,
      title: "Bookmark B",
      unit_cents: 1003,
      tax_class: "zero",
    });
    const tinyCart = sale.addItem(sale.emptyCart(), {
      sku: "ZERO-3",
      isbn: null,
      barcode: null,
      title: "Tiny Sticker",
      unit_cents: 2,
      tax_class: "zero",
    });
    const sDown = postSale(ctx, buildDoc(ctx, downCart, (c) => sale.addCashTender(c, 1500)));
    const sUp = postSale(ctx, buildDoc(ctx, upCart, (c) => sale.addCashTender(c, 1500)));
    const sTiny = postSale(ctx, buildDoc(ctx, tinyCart, (c) => sale.addCashTender(c, 5)));

    const rDown = postRefund(ctx, makeRefundRequest(sDown, [{ line_id: "L1", quantity: 1, restock_quantity: 0 }], [cash(1000)]));
    expect(rDown.body.refund.totals.cash_rounding_cents).toBe(-1);

    const rUp = postRefund(ctx, makeRefundRequest(sUp, [{ line_id: "L1", quantity: 1, restock_quantity: 0 }], [cash(1005)]));
    expect(rUp.body.refund.totals.cash_rounding_cents).toBe(2);

    const rTiny = postRefund(ctx, makeRefundRequest(sTiny, [{ line_id: "L1", quantity: 1, restock_quantity: 0 }], [cash(0)]));
    expect(rTiny.status).toBe(201);
    expect(rTiny.body.refund.totals.total_cents).toBe(2);
    expect(rTiny.body.refund.totals.cash_rounding_cents).toBe(-2);
    expect(rTiny.body.refund.tenders).toEqual([{ kind: "cash", amount_cents: 0 }]);
    // 10 copies at $1.03 ($10.30 cash) refunded one at a time cumulatively rounds to $10.30, never $10.50.
    const ctxCum = makeStore({ province: "NS", now: SALE_AT, books: true });
    const tenCart = sale.addItem(sale.emptyCart(), { sku: "POSTCARD", isbn: null, barcode: null, title: "Postcard", unit_cents: 103, tax_class: "zero" }, 10);
    const tenDoc = postSale(ctxCum, buildDoc(ctxCum, tenCart, (c) => sale.addCashTender(c, 1030)));
    let paidOut = 0;
    for (let i = 0; i < 10; i += 1) {
      const state = foundLookup(ctxCum, tenDoc.receipt_number).refundable;
      const due = cashRound(state.cash_refunded_exact_cents + 103) - state.cash_refunded_cents;
      const r = postRefund(ctxCum, makeRefundRequest(tenDoc, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [cash(due)]));
      expect(r.status).toBe(201);
      paidOut += due;
    }
    expect(paidOut).toBe(1030);
    // Attempting to over-pay 105 on a step where cumulative cash rounding requires 100 is refused.
    const twoCart = sale.addItem(sale.emptyCart(), { sku: "POSTCARD2", isbn: null, barcode: null, title: "Postcard 2", unit_cents: 103, tax_class: "zero" }, 2);
    const twoDoc = postSale(ctxCum, buildDoc(ctxCum, twoCart, (c) => sale.addCashTender(c, 210)));
    postRefund(ctxCum, makeRefundRequest(twoDoc, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [cash(105)]));
    expect(() => postRefund(ctxCum, makeRefundRequest(twoDoc, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [cash(105)])))
      .toThrow(expect.objectContaining({ status: 422, code: "tenders_mismatch" }));
  });

  it("enforces cash-only, single-card cumulative, two-card per-card caps, ambiguity and approval_ref checks", () => {
    const ctx = makeStore();
    // Cash-only sale refuses card refund.
    const cashSale = postSale(ctx, buildDoc(ctx, defaultCart(ctx), (c) => sale.addCashTender(c, 4000)));
    expect(() =>
      postRefund(ctx, makeRefundRequest(cashSale, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2100)])),
    ).toThrow(expect.objectContaining({ status: 409, code: "card_exceeds_paid" }));

    // Single-card split sale refuses over-refund across multiple refunds.
    const splitSale = postSale(
      ctx,
      buildDoc(ctx, defaultCart(ctx), (c, total) =>
        sale.addCashTender(sale.addStandaloneCardTender(c, 2500, "ONLY-CARD"), Math.ceil((total - 2500) / 5) * 5 + 500),
      ),
    );
    expect(
      postRefund(ctx, makeRefundRequest(splitSale, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2100, "C1")])).status,
    ).toBe(201);
    expect(() =>
      postRefund(ctx, makeRefundRequest(splitSale, [{ line_id: "L2", quantity: 1, restock_quantity: 1 }], [card(500, "C2")])),
    ).toThrow(expect.objectContaining({ status: 409, code: "card_exceeds_paid" }));

    // Two-card sale: ambiguous card refund refused; per-card cap enforced.
    const twoCard = postSale(
      ctx,
      buildDoc(ctx, defaultCart(ctx), (c, total) =>
        sale.addStandaloneCardTender(sale.addStandaloneCardTender(c, 2000, "CARD-A"), total - 2000, "CARD-B"),
      ),
    );
    expect(() =>
      postRefund(ctx, makeRefundRequest(twoCard, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2100, "AMB")])),
    ).toThrow(expect.objectContaining({ status: 422, code: "bad_refund" }));
    expect(() =>
      postRefund(ctx, makeRefundRequest(twoCard, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2100, "OVR", 0)])),
    ).toThrow(expect.objectContaining({ status: 409, code: "card_exceeds_paid" }));
    expect(
      postRefund(
        ctx,
        makeRefundRequest(twoCard, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2000, "OK-A", 0), card(100, "OK-B", 1)]),
      ).status,
    ).toBe(201);

    // Card number in approval_ref refused for both terminal kinds.
    for (const terminal of ["standalone", "integrated"] as const) {
      expect(() =>
        postRefund(
          ctx,
          makeRefundRequest(
            splitSale,
            [{ line_id: "L2", quantity: 1, restock_quantity: 1 }],
            [card(400, "4111 1111 1111 1111", undefined, terminal)],
          ),
        ),
      ).toThrow(expect.objectContaining({ status: 422, code: "bad_refund" }));
    }
  });
});

describe("card money and who may refund", () => {
  async function counter() {
    const ctx = makeStore();
    const add = async (name: string, role: "manager" | "associate") => {
      const made = await createStaff(ctx, { name, email: `${name.toLowerCase()}@example.com`, role });
      const actor = { id: made.staff.id, name, role };
      return { id: made.staff.id, actor, till: { ...ctx, actor } as TestTenant };
    };
    const manager = await add("Sam", "manager");
    const clerk = await add("Kit", "associate");
    const sold = postSale(ctx, buildDoc(ctx, defaultCart(ctx), (c, total) => sale.addStandaloneCardTender(c, total, "SALE-CARD")));
    const line = (line_id: string) => [{ line_id, quantity: 1, restock_quantity: 1 }];
    const bookCash = () => makeRefundRequest(sold, line("L1"), [cash(2100)]);
    return { ctx, manager, clerk, sold, bookCash, line };
  }
  const turnOn = (ctx: TestTenant) => writeSetting(ctx, "approvals.refunds", true);
  const refused = (code: string) => expect.objectContaining({ status: 409, code });
  const NOT_RECORDED = { items: [] };

  it("lets anyone who may refund give card money back as cash while the setting is off", async () => {
    const { ctx, clerk, bookCash } = await counter();
    const made = postRefund(clerk.till, bookCash());
    expect(made.status).toBe(201);
    expect(made.body.refund).toMatchObject({ card_money_as_cash_cents: 2100, actor_name: "Kit" });
    expect(made.body.refund).not.toHaveProperty("approved_by_id");
    expect(made.body.refund).not.toHaveProperty("approved_by_name");
    expect(listRefunds(ctx).items[0]!.approved_by_name).toBeNull();
  });

  it("asks someone who may not approve for approval once the setting is on", async () => {
    const { ctx, manager, clerk, bookCash, line, sold } = await counter();
    turnOn(ctx);
    expect(() => postRefund(clerk.till, bookCash())).toThrow(refused("approval_needed"));
    expect(listRefunds(ctx)).toMatchObject(NOT_RECORDED);

    const own = postRefund(manager.till, bookCash()).body.refund;
    expect(own).toMatchObject({ approved_by_id: manager.id, approved_by_name: "Sam", card_money_as_cash_cents: 2100 });

    const toteCard = makeRefundRequest(sold, line("L2"), [card(1141)]);
    const approved = postRefund({ ...clerk.till, approver: () => manager.actor }, toteCard).body.refund;
    expect(approved).toMatchObject({ actor_id: clerk.id, approved_by_id: manager.id, approved_by_name: "Sam" });
    expect(listRefunds(ctx).items.map((r) => r.approved_by_name)).toEqual(["Sam", "Sam"]);
  });

  it("records a cashier who was granted may_approve as the approver", async () => {
    const { ctx, clerk, bookCash } = await counter();
    turnOn(ctx);
    setStaffPermissions(ctx, clerk.id, { may_approve: true });
    expect(postRefund(clerk.till, bookCash()).body.refund).toMatchObject({ approved_by_id: clerk.id, approved_by_name: "Kit" });
  });

  it.each([false, true])("refuses someone who may not refund, even after they looked the sale up (setting on: %s)", async (on) => {
    const { ctx, clerk, sold, bookCash } = await counter();
    if (on) turnOn(ctx);
    foundLookup(clerk.till, sold.receipt_number);
    setStaffPermissions(ctx, clerk.id, { may_refund: false });
    expect(() => postRefund(clerk.till, bookCash())).toThrow(refused("refund_not_allowed"));
    expect(listRefunds(ctx)).toMatchObject(NOT_RECORDED);
  });

  it("answers a replay already_accepted without asking again", async () => {
    const { ctx, clerk, bookCash } = await counter();
    const request = bookCash();
    postRefund(clerk.till, request);
    turnOn(ctx);
    setStaffPermissions(ctx, clerk.id, { may_refund: false });
    expect(postRefund(clerk.till, request)).toMatchObject({ status: 200, body: { status: "already_accepted" } });
  });
});

describe("stock handling", () => {
  it("restocks to the fullest shelf including multi-location and negative stock", () => {
    const ctx = makeStore();
    addItem(ctx, { isbn13: BOOK_2_ISBN, title: "Winter Tide", price_cents: 2000, tax_class: "book" });
    ctx.sql.tx(() => {
      putStock(ctx.sql, { item: BOOK_ISBN, location: "back", on_hand: 3, unit_cost_cents: null });
      putStock(ctx.sql, { item: BOOK_ISBN, location: "floor", on_hand: 5, unit_cost_cents: null });
      putStock(ctx.sql, { item: BOOK_2_ISBN, location: "back", on_hand: 1, unit_cost_cents: null });
      putStock(ctx.sql, { item: BOOK_2_ISBN, location: "floor", on_hand: 2, unit_cost_cents: null });
    });

    const cart = sale.addItem(
      sale.addItem(sale.emptyCart(), { sku: "ITEM.1", isbn: BOOK_ISBN, barcode: null, title: "A Quiet Harbour", unit_cents: 2000, tax_class: "book" }, 1),
      { sku: "ITEM.3", isbn: BOOK_2_ISBN, barcode: null, title: "Winter Tide", unit_cents: 2000, tax_class: "book" },
      5,
    );
    const doc = postSale(ctx, buildDoc(ctx, cart, (c, total) => sale.addStandaloneCardTender(c, total, "STK")));
    expect(ctx.sql.all("SELECT location, on_hand FROM inventory WHERE item = ? ORDER BY location", BOOK_ISBN)).toEqual([
      { location: "back", on_hand: 3 },
      { location: "floor", on_hand: 4 },
    ]);
    expect(ctx.sql.all("SELECT location, on_hand FROM inventory WHERE item = ? ORDER BY location", BOOK_2_ISBN)).toEqual([
      { location: "back", on_hand: 0 },
      { location: "floor", on_hand: -2 },
    ]);

    postRefund(
      ctx,
      makeRefundRequest(
        doc,
        [
          { line_id: "L1", quantity: 1, restock_quantity: 1 },
          { line_id: "L2", quantity: 2, restock_quantity: 2 },
        ],
        [card(6300, "STK-R")],
      ),
    );
    expect(ctx.sql.all("SELECT location, on_hand FROM inventory WHERE item = ? ORDER BY location", BOOK_ISBN)).toEqual([
      { location: "back", on_hand: 3 },
      { location: "floor", on_hand: 5 },
    ]);
    // Fullest shelf (back at 0 vs floor at -2) receives the 2 returned copies.
    expect(ctx.sql.all("SELECT location, on_hand FROM inventory WHERE item = ? ORDER BY location", BOOK_2_ISBN)).toEqual([
      { location: "back", on_hand: 2 },
      { location: "floor", on_hand: -2 },
    ]);
    expect(getItem(ctx.sql, BOOK_2_ISBN)!.on_hand).toBe(0);
  });

  it("does not restock damaged copies, keeps uncounted items null, and refunds manually typed items", () => {
    const ctx = makeStore();
    ctx.sql.tx(() => {
      putStock(ctx.sql, { item: BOOK_ISBN, location: "floor", on_hand: 5, unit_cost_cents: null });
      // TOTE_SKU left uncounted (on_hand === null).
    });
    const cart = sale.addItem(
      sale.addItem(
        sale.addItem(sale.emptyCart(), { sku: "ITEM.1", isbn: BOOK_ISBN, barcode: null, title: "A Quiet Harbour", unit_cents: 2000, tax_class: "book" }, 3),
        { sku: TOTE_SKU, isbn: null, barcode: null, title: "Canvas Tote", unit_cents: 1001, tax_class: "standard" },
        1,
      ),
      { sku: null, isbn: null, barcode: null, title: "Used Paperback", unit_cents: 500, tax_class: "book" },
      1,
    );
    const doc = postSale(ctx, buildDoc(ctx, cart, (c, total) => sale.addStandaloneCardTender(c, total, "DMG")));
    expect(getItem(ctx.sql, BOOK_ISBN)!.on_hand).toBe(2);
    expect(getItem(ctx.sql, `sku:${TOTE_SKU}`)!.on_hand).toBeNull();

    // Return 3 books: 1 restocked, 2 damaged; 1 uncounted tote; 1 manual non-catalogue item.
    postRefund(
      ctx,
      makeRefundRequest(
        doc,
        [
          { line_id: "L1", quantity: 3, restock_quantity: 1 },
          { line_id: "L2", quantity: 1, restock_quantity: 1 },
          { line_id: "L3", quantity: 1, restock_quantity: 0 },
        ],
        [card(doc.totals.total_cents, "DMG-R")],
      ),
    );
    expect(getItem(ctx.sql, BOOK_ISBN)!.on_hand).toBe(3);
    expect(getItem(ctx.sql, `sku:${TOTE_SKU}`)!.on_hand).toBeNull();
  });
});

describe("idempotency and concurrency", () => {
  it("replays the same key and body even at 0 remaining without restocking twice, rejects conflicts and duplicate refunds", () => {
    const ctx = makeStore();
    ctx.sql.tx(() => putStock(ctx.sql, { item: BOOK_ISBN, location: "floor", on_hand: 3, unit_cost_cents: null }));
    const cart = sale.addItem(sale.emptyCart(), { sku: "ITEM.1", isbn: BOOK_ISBN, barcode: null, title: "A Quiet Harbour", unit_cents: 2000, tax_class: "book" });
    const doc = postSale(ctx, buildDoc(ctx, cart, (c, total) => sale.addStandaloneCardTender(c, total, "IDEMP")));
    const req = makeRefundRequest(doc, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2100, "R-IDEMP")]);

    const first = postRefund(ctx, req);
    expect(first.status).toBe(201);
    expect(first.body.refund.refund_number).toBe("R-1");
    expect(getItem(ctx.sql, BOOK_ISBN)!.on_hand).toBe(3);

    // Retry with same key and same body (even reordered JSON keys) when 0 copies remain.
    const reordered = JSON.stringify({
      reason: req.reason,
      tenders: req.tenders,
      lines: req.lines,
      receipt_number: req.receipt_number,
      sale_id: req.sale_id,
      refund_id: req.refund_id,
      register_id: req.register_id,
      schema: req.schema,
    });
    const replay = postRefund(ctx, req, req.refund_id, reordered);
    expect(replay).toEqual({
      status: 200,
      body: { refund_id: req.refund_id, status: "already_accepted", refund: first.body.refund },
    });
    expect(getItem(ctx.sql, BOOK_ISBN)!.on_hand).toBe(3);

    // Same key, different body -> 409 idempotency_conflict.
    const altered = { ...req, reason: "Different reason" };
    expect(() => postRefund(ctx, altered, req.refund_id)).toThrow(
      expect.objectContaining({ status: 409, code: "idempotency_conflict" }),
    );

    // Different key against the same already-refunded copy -> 409 exceeds_remaining with clear message.
    const secondTill = makeRefundRequest(doc, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2100, "R-2")]);
    expect(() => postRefund(ctx, secondTill)).toThrow(
      expect.objectContaining({
        status: 409,
        code: "exceeds_remaining",
        message: 'All copies of "A Quiet Harbour" have already been refunded.',
      }),
    );
  });
});

describe("mistaken sale", () => {
  it("undoes the entire sale with selectAllRemaining, restores stock, records actor and reason", () => {
    const ctx = makeStore();
    ctx.sql.tx(() => putStock(ctx.sql, { item: BOOK_ISBN, location: "floor", on_hand: 4, unit_cost_cents: null }));
    const doc = postSale(ctx, buildDoc(ctx, defaultCart(ctx), (c, total) => sale.addStandaloneCardTender(c, total, "MIST")));
    expect(getItem(ctx.sql, BOOK_ISBN)!.on_hand).toBe(3);

    const before = foundLookup(ctx, doc.receipt_number).refundable;
    const selections = selectAllRemaining(before);
    const res = postRefund(
      ctx,
      makeRefundRequest(doc, selections, [card(before.remaining_total_cents, "VOID-1")], {
        reason: "Mistaken sale — wrong title scanned",
      }),
    );
    expect(res.status).toBe(201);
    expect(res.body.refund).toMatchObject({
      actor_id: ctx.actor!.id,
      actor_name: ctx.actor!.name,
      reason: "Mistaken sale — wrong title scanned",
    });
    expect(getItem(ctx.sql, BOOK_ISBN)!.on_hand).toBe(4);
    const after = foundLookup(ctx, doc.receipt_number).refundable;
    expect(after.remaining_total_cents).toBe(0);
    expect(after.lines.every((l) => l.remaining_quantity === 0)).toBe(true);
  });
});

describe("books journal with refunds", () => {
  it("balances mixed sales and refunds with exact signs, rounding, NS rebate and historical 15% refund", async () => {
    const ctx = makeStore({ province: "NS", now: SALE_AT, books: true });
    // Sale 1: standard NS 14% book+tote paid by card ($32.41).
    const s1 = postSale(ctx, buildDoc(ctx, defaultCart(ctx), (c, total) => sale.addStandaloneCardTender(c, total, "S1")));
    // Sale 2: historical NS 15% book+tote paid in cash ($32.51 -> $32.50, rounding -1).
    const s2 = postSale(ctx, nsOldRateSale(buildDoc(ctx, defaultCart(ctx), (c) => sale.addCashTender(c, 4000)), true));
    // Sale 3: BC split sale ($32.21, $10.00 card + rest cash $22.20, rounding -1).
    const bcCart = sale.addItem(sale.emptyCart(), { sku: "ZERO", isbn: null, barcode: null, title: "Sticker", unit_cents: 1003, tax_class: "zero" });
    const s3 = postSale(ctx, buildDoc(ctx, bcCart, (c) => sale.addCashTender(c, 1500))); // $10.03 -> $10.05 cash, rounding +2

    // Refund 1: full refund of s1 by card (NS 14% book rebate).
    postRefund(ctx, makeRefundRequest(s1, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }, { line_id: "L2", quantity: 1, restock_quantity: 1 }], [card(3241, "R1")]));
    // Refund 2: full refund of s2 by cash (historical 15%, cash rounding -1).
    postRefund(ctx, makeRefundRequest(s2, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }, { line_id: "L2", quantity: 1, restock_quantity: 1 }], [cash(3250)]));
    // Refund 3: full refund of s3 by cash (cash rounding +2).
    postRefund(ctx, makeRefundRequest(s3, [{ line_id: "L1", quantity: 1, restock_quantity: 0 }], [cash(1005)]));

    ctx.at(NOW);
    const { batch, sale_count, refund_count } = await buildJournal(ctx, DATE, true);
    expect([sale_count, refund_count]).toEqual([3, 3]);
    expect(batch.totals.balanced).toBe(true);
    expect((await verifyPostingBatch(batch)).ok).toBe(true);

    // Check exact refund lines exist with the right roles, sides, and negative tax details.
    const findLine = (predicate: (l: PostingBatch["lines"][number]) => boolean) => batch.lines.find(predicate);
    expect(findLine((l) => l.role === "till_cash" && l.side === "credit" && l.memo === "Cash refunded at the till"))
      .toMatchObject({ amount: "42.55" });
    expect(findLine((l) => l.role === "processor_clearing" && l.side === "credit" && l.memo === "Card refunds issued at the till"))
      .toMatchObject({ amount: "32.41" });
    expect(findLine((l) => l.role === "revenue" && l.side === "debit" && l.category === "book"))
      .toMatchObject({ amount: "40.00" });
    expect(findLine((l) => l.role === "tax_component" && l.side === "debit" && l.category === "book"))
      .toMatchObject({
        amount: "2.80",
        tax: { tax_kind: "HST", jurisdiction: "NS", tax_class: "book", base: "-20.00", gross: "-2.80", rebate: "-1.80", collected: "-1.00" },
      });
    expect(findLine((l) => l.role === "pos_rebate" && l.side === "credit" && l.category === "book"))
      .toMatchObject({
        amount: "1.80",
        tax: { tax_kind: "HST", jurisdiction: "NS", tax_class: "book", base: "-20.00", gross: "-2.80", rebate: "-1.80", collected: "-1.00" },
      });
    expect(findLine((l) => l.role === "tax_component" && l.side === "debit" && l.category === "mixed"))
      .toMatchObject({
        amount: "4.50",
        tax: { tax_kind: "HST", jurisdiction: "NS", rule: "NS@15%", tax_class: "mixed", base: "-30.01", gross: "-4.50", rebate: "-2.00", collected: "-2.50" },
      });
    expect(findLine((l) => l.role === "pos_rebate" && l.side === "credit" && l.category === "mixed"))
      .toMatchObject({ amount: "2.00" });
    // Refund rounding net: -1 (s2) + +2 (s3) = +1 debit.
    expect(findLine((l) => l.role === "rounding" && l.memo === "Cash rounding on refunds"))
      .toMatchObject({ side: "debit", amount: "0.01" });
  });

  it("balances a refund-only day and a same-day mistaken sale + full refund", async () => {
    const ctx = makeStore({ province: "NS", now: "2026-12-20T18:00:00.000Z", books: true });
    const earlier = postSale(ctx, buildDoc(ctx, defaultCart(ctx), (c, total) => sale.addStandaloneCardTender(c, total, "PREV")));

    // Refund-only day on 2026-12-21.
    ctx.at(SALE_AT);
    postRefund(ctx, makeRefundRequest(earlier, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2100, "R-ONLY")]));
    ctx.at(NOW);
    const refundOnly = await buildJournal(ctx, DATE, true);
    expect([refundOnly.sale_count, refundOnly.refund_count]).toEqual([0, 1]);
    expect(refundOnly.batch.totals).toMatchObject({ balanced: true, debits: "22.80", credits: "22.80" });
    expect((await verifyPostingBatch(refundOnly.batch)).ok).toBe(true);
    expect(lineSummary(refundOnly.batch)).toEqual([
      "pos_rebate credit 1.80 book",
      "processor_clearing credit 21.00 -",
      "revenue debit 20.00 book",
      "tax_component debit 2.80 book",
    ]);

    // Same-day mistaken sale + full refund on 2026-12-22.
    const sameDay = "2026-12-22";
    const s = postSale(ctx, buildDoc(ctx, defaultCart(ctx), (c, total) => sale.addStandaloneCardTender(c, total, "MIST")));
    postRefund(ctx, makeRefundRequest(s, selectAllRemaining(foundLookup(ctx, s.receipt_number).refundable), [card(s.totals.total_cents, "VOID")]));
    ctx.at("2026-12-23T15:00:00.000Z");
    const mistaken = await buildJournal(ctx, sameDay, true);
    expect([mistaken.sale_count, mistaken.refund_count]).toEqual([1, 1]);
    expect(mistaken.batch.totals.balanced).toBe(true);
    expect((await verifyPostingBatch(mistaken.batch)).ok).toBe(true);

    // Quebec sale charged GST without QST (accepted as own_rates) reverses the exact same mixed / QC@5% tax category.
    const qcCtx = makeStore({ province: "QC", timezone: "America/Toronto", now: SALE_AT, books: true });
    const qcCart = sale.addItem(sale.emptyCart(), { sku: TOTE_SKU, isbn: null, barcode: null, title: "Canvas Tote", unit_cents: 1000, tax_class: "standard" });
    const qcBase = buildDoc(qcCtx, qcCart, (c, total) => sale.addStandaloneCardTender(c, total, "QC-NO-QST"));
    const qcNoQst: sale.SaleDocument = {
      ...qcBase,
      lines: [{ ...qcBase.lines[0]!, tax_cents: 50 }],
      totals: {
        ...qcBase.totals,
        tax_cents: 50,
        total_cents: 1050,
        tax_components: [{ kind: "GST", jurisdiction: "CA", rate_tenths_bp: 5000, base_cents: 1000, gross_cents: 50, rebate_cents: 0, collected_cents: 50 }],
      },
      tenders: [{ kind: "card", amount_cents: 1050, approval_ref: "QC-NO-QST", terminal: "standalone" }],
    };
    postSale(qcCtx, qcNoQst);
    postRefund(qcCtx, makeRefundRequest(qcNoQst, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(1050, "QC-REF")]));
    qcCtx.at(NOW);
    const qcJournal = await buildJournal(qcCtx, DATE, true);
    expect(qcJournal.batch.totals.balanced).toBe(true);
    const qcTaxLines = qcJournal.batch.lines.filter((l) => l.role === "tax_component");
    expect(qcTaxLines).toMatchObject([
      { side: "debit", amount: "0.50", category: "mixed", tax: { tax_kind: "GST", rule: "QC@5%", tax_class: "mixed", collected: "-0.50" } },
      { side: "credit", amount: "0.50", category: "mixed", tax: { tax_kind: "GST", rule: "QC@5%", tax_class: "mixed", collected: "0.50" } },
    ]);
  });

  it("journals a one-cent book refund as a tax reversal with its rebate, never the rebate alone", async () => {
    const ctx = makeStore({ province: "ON", timezone: "America/Toronto", now: SALE_AT, books: true });
    addItem(ctx, { sku: "NL-PIN", title: "Bookmark", price_cents: 1, tax_class: "book" });
    const cart = sale.addItem(sale.emptyCart(), { sku: "NL-PIN", isbn: null, barcode: null, title: "Bookmark", unit_cents: 1, tax_class: "book" }, 10);
    const doc = postSale(ctx, buildDoc(ctx, cart, (c, total) => sale.addStandaloneCardTender(c, total, "PINS")));
    ctx.at(NOW);
    const { refund } = postRefund(
      ctx,
      makeRefundRequest(doc, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2, "PIN-1")]),
    ).body;
    const journal = await buildJournal(ctx, refund.business_date, false);
    expect(journal.batch.totals.balanced).toBe(true);
    expect(lineSummary(journal.batch)).toEqual([
      "processor_clearing credit 0.02 -",
      "revenue debit 0.01 book",
      "tax_component debit 0.01 book",
    ]);
  });

  it("flags a filed day with books_changed when a refund arrives and clears it on revision 2", async () => {
    const ctx = makeStore({ province: "NS", now: SALE_AT, books: true });
    const doc = postSale(ctx, buildDoc(ctx, defaultCart(ctx), (c, total) => sale.addStandaloneCardTender(c, total, "FILED")));

    // File early on 2026-12-21, then receive a refund later the same store day.
    ctx.at("2026-12-21T23:00:00.000Z");
    const rev1 = await fileJournal(ctx, { date: DATE, reason: "End of day", command_id: "file-1", confirm_provisional: true });
    expect(rev1.status).toBe(201);
    expect(attention(ctx).items).toEqual([]);

    // Refund lands on the already-filed day.
    ctx.at("2026-12-21T23:30:00.000Z");
    postRefund(ctx, makeRefundRequest(doc, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2100, "LATE-R")]));

    // Next day, the late refund surfaces as a books_changed notice until revision 2 is filed.
    ctx.at(NOW);
    expect(attention(ctx).items).toMatchObject([{
      kind: "books_changed", ref_id: DATE, since: "2026-12-21T23:30:00.000Z",
      title: `Refunds were recorded for ${DATE} after it was filed`,
    }]);
    expect((await journalDay(ctx, DATE, { draft: false, revision: null })).changed_since_filed).toBe(true);

    // Filing revision 2 clears the notice.
    ctx.at("2026-12-22T17:00:00.000Z");
    const rev2 = await fileJournal(ctx, { date: DATE, reason: "Late refund", command_id: "file-2" });
    expect(rev2.filing.revision).toBe(2);
    expect(attention(ctx).items).toEqual([]);
  });

  it("names both kinds on a filed day, even when they carry the filing's own time", async () => {
    const ctx = makeStore({ province: "NS", now: SALE_AT, books: true });
    const paid = (ref: string) => postSale(ctx, buildDoc(ctx, defaultCart(ctx), (c, total) => sale.addStandaloneCardTender(c, total, ref)));
    const refundOne = (doc: sale.SaleDocument, ref: string) =>
      postRefund(ctx, makeRefundRequest(doc, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2100, ref)]));
    const doc = paid("SAME-MS");
    const file = (command_id: string) => fileJournal(ctx, { date: DATE, reason: "End of day", command_id, confirm_provisional: true });
    const notices = () => {
      ctx.at(NOW);
      const titles = attention(ctx).items.map((item) => item.title);
      ctx.at(SALE_AT);
      return titles;
    };

    await file("same-1");
    refundOne(doc, "SAME-R");
    expect(notices()).toEqual([`Refunds were recorded for ${DATE} after it was filed`]);
    paid("SAME-LATE");
    expect(notices()).toEqual([`More sales and refunds arrived for ${DATE} after it was filed`]);

    await file("same-2");
    expect(notices()).toEqual([]);
    paid("SAME-LATER");
    expect(notices()).toEqual([`More sales arrived for ${DATE} after it was filed`]);
  });

  it("reads a mark that names no kind as a late sale, and adds a later refund to it", async () => {
    const ctx = makeStore({ province: "NS", now: SALE_AT, books: true });
    const doc = postSale(ctx, buildDoc(ctx, defaultCart(ctx), (c, total) => sale.addStandaloneCardTender(c, total, "OLD-MARK")));
    await fileJournal(ctx, { date: DATE, reason: "End of day", command_id: "old-1", confirm_provisional: true });
    writeSetting(ctx, "books.late_sales", { [DATE]: { revision: 1, since: SALE_AT } });

    ctx.at(NOW);
    expect(attention(ctx).items).toMatchObject([{ title: `More sales arrived for ${DATE} after it was filed` }]);
    ctx.at(SALE_AT);
    postRefund(ctx, makeRefundRequest(doc, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2100, "OLD-R")]));
    ctx.at(NOW);
    expect(attention(ctx).items).toMatchObject([{ title: `More sales and refunds arrived for ${DATE} after it was filed`, since: SALE_AT }]);
  });

  it("fails with 409 sales_arrived when a refund arrives while fileJournal is in flight", async () => {
    const ctx = makeStore({ province: "NS", now: SALE_AT, books: true });
    const doc = postSale(ctx, buildDoc(ctx, defaultCart(ctx), (c, total) => sale.addStandaloneCardTender(c, total, "RACE")));
    ctx.at("2026-12-21T23:00:00.000Z");

    const filing = fileJournal(ctx, { date: DATE, reason: "End of day", command_id: "race-file", confirm_provisional: true });
    postRefund(ctx, makeRefundRequest(doc, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2100, "RACE-R")]));
    await expect(filing).rejects.toMatchObject({ status: 409, code: "sales_arrived" });
    expect(listRevisions(ctx, DATE)).toEqual([]);
  });
});

describe("backup and restore", () => {
  it("preserves refunds across stores and never repeats a refund number after restoring an older backup", async () => {
    const ctx = makeStore({ province: "NS", now: SALE_AT });
    const cart = sale.addItem(
      sale.emptyCart(),
      { sku: "ITEM.1", isbn: BOOK_ISBN, barcode: null, title: "A Quiet Harbour", unit_cents: 2000, tax_class: "book" },
      3,
    );
    const doc = postSale(ctx, buildDoc(ctx, cart, (c, total) => sale.addStandaloneCardTender(c, total, "BKP")));

    const r1 = postRefund(
      ctx,
      makeRefundRequest(doc, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2100, "R1")], {
        reason: "Damaged cover",
      }),
    ).body.refund;
    expect(r1.refund_number).toBe("R-1");

    const backup = await takeBackup(ctx);

    // Restore into a second store and verify refund details survive.
    const other = { ...testTenant({ now: NOW }), tenant_id: "tenant_other" };
    await restoreBackup(other, backup.chunks, { confirm: "Endpaper from another store" });
    expect(getRefund(other, "R-1")).toMatchObject({
      refund_id: r1.refund_id,
      refund_number: "R-1",
      sale_id: doc.sale_id,
      receipt_number: doc.receipt_number,
      actor_name: ctx.actor!.name,
      reason: "Damaged cover",
    });

    // Issue R-2 after the backup was taken, then restore the older backup into the same store.
    const r2 = postRefund(
      ctx,
      makeRefundRequest(doc, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2100, "R2")]),
    ).body.refund;
    expect(r2.refund_number).toBe("R-2");

    await restoreBackup(ctx, backup.chunks, { confirm: "Northern Leaf Books" });
    const r3 = postRefund(
      ctx,
      makeRefundRequest(doc, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [card(2100, "R3")]),
    ).body.refund;
    expect(r3.refund_number).toBe("R-3");
  });
});
