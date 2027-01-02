import { computeCartTax } from "@endpaper/domain";
import type { CatalogueRecord } from "@endpaper/migration";
import { REFUND_REQUEST_SCHEMA } from "@endpaper/pos/refund";
import * as sale from "@endpaper/pos/sale";
import { describe, expect, it } from "vitest";
import { hashKey, setOwnerKeyHash } from "../src/auth.ts";
import { restoreBackup } from "../src/backup.ts";
import { putItem, putStock } from "../src/catalogue/items.ts";
import { writeSetting } from "../src/db/store.ts";
import { createOrder, deleteOrder, listOrders } from "../src/edi/orders.ts";
import { freezeOrders, listOutbound, markDelivered, releaseOutbound } from "../src/edi/outbound.ts";
import { activatePartner, confirmSan, createPartner, updatePartner } from "../src/edi/partners.ts";
import { recomputeOrder } from "../src/edi/reconcile.ts";
import {
  computeReorderSuggestion, createReorderDrafts, getReorderRun, getReorderSettings, getReorderView,
  listReorderRules, setReorderRule, startReorderRun, updateReorderRunLines,
} from "../src/edi/reorder.ts";
import { posCatalogue } from "../src/pos/catalogue.ts";
import { recordRefund } from "../src/pos/refunds.ts";
import { recordSale } from "../src/pos/sales.ts";
import { receiveCount } from "../src/receiving.ts";
import { closeShopOrder, listShopOrders, orderPort } from "../src/shop/orders.ts";
import { createStaff } from "../src/staff.ts";
import { handleTenant } from "../src/tenant/router.ts";
import { takeBackup } from "./support/backup.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const ISBN_A = "9780000000019";
const ISBN_B = "9780000000026";
const ISBN_C = "9780000000033";
const ISBN_D = "9780000000040";
const ISBN_E = "9780000000057";
const OWNER_KEY = `epk_${"a".repeat(43)}`;

const PROFILE = {
  store_name: "Northern Leaf Books",
  legal_name: "Northern Leaf Books Ltd.",
  san: "1000012",
  mailbox_id: "S1000012",
  province: "NS",
  timezone: "America/Halifax",
  contact_email: "orders@example.com",
  street: null,
  city: null,
  postal_code: null,
  phone: null,
};

async function makeStore(now = "2026-12-27T15:00:00.000Z") {
  const ctx = testTenant({ now });
  writeSetting(ctx, "setup.profile", PROFILE);
  writeSetting(ctx, "setup.tax", {
    gst_hst_registered: true,
    gst_hst_number: "123456782RT0001",
    provincial_tax_number: null,
    confirmed_at: "2026-01-01T00:00:00.000Z",
  });
  setOwnerKeyHash(ctx, await hashKey(OWNER_KEY));
  const made = await createPartner(ctx, {
    name: "Maple Book Distribution",
    san: "2000024",
    mailbox_id: "S2000024",
    qualifier: "ZZ",
    environment: "production",
    transport: { kind: "manual" },
    supports_multi_st: true,
    documents: ["850", "855", "856", "810", "997"],
    max_po_length: 22,
    auto_997: true,
    poll_minutes: null,
    min_order_cents: 15000,
  });
  confirmSan(ctx, made.id);
  const maple = activatePartner(ctx, made.id);

  const madeTwo = await createPartner(ctx, {
    name: "Harbour Press Direct",
    san: "3000036",
    mailbox_id: "S3000036",
    qualifier: "ZZ",
    environment: "production",
    transport: { kind: "manual" },
    supports_multi_st: true,
    documents: ["850", "855", "856", "810", "997"],
    max_po_length: 22,
    auto_997: true,
    poll_minutes: null,
  });
  confirmSan(ctx, madeTwo.id);
  const harbour = activatePartner(ctx, madeTwo.id);
  return { ctx, maple, harbour };
}

function addBook(
  ctx: TestTenant,
  isbn13: string,
  opts: Partial<CatalogueRecord> & { on_hand?: number | null; unit_cost_cents?: number | null; created_at?: string | null } = {},
) {
  const { on_hand, unit_cost_cents = null, created_at = null, ...over } = opts;
  const record: CatalogueRecord = {
    isbn13,
    sku: null,
    title: `Book ${isbn13.slice(-4)}`,
    contributors: null,
    publisher: "Example Press",
    format: null,
    product_type: null,
    price_cents: 2495,
    tax_class: "book",
    publication_date: null,
    ...over,
  };
  ctx.sql.tx(() => {
    putItem(ctx.sql, isbn13, record, created_at);
    if (on_hand !== undefined && on_hand !== null) {
      putStock(ctx.sql, { item: isbn13, location: "floor", on_hand, unit_cost_cents });
    }
  });
}

let saleSeq = 0;
function sell(ctx: TestTenant, atIso: string, lines: { isbn13?: string; sku?: string; qty: number }[]): sale.SaleDocument {
  const prev = ctx.now().toISOString();
  ctx.at(atIso);
  const snap = posCatalogue(ctx);
  let cart = sale.emptyCart();
  for (const req of lines) {
    const item = snap.items.find((i) => (req.isbn13 ? i.isbn === req.isbn13 : i.sku === req.sku));
    if (!item) throw new Error(`Missing catalogue item ${req.isbn13 ?? req.sku}`);
    for (let k = 0; k < req.qty; k += 1) {
      cart = sale.addItem(cart, {
        sku: item.sku,
        isbn: item.isbn ?? null,
        barcode: item.barcode ?? null,
        title: item.title,
        unit_cents: item.price_cents,
        tax_class: item.tax_class,
      });
    }
  }
  const { total_cents } = sale.cartTotals(cart, snap.store.province, sale.storeDate(ctx.now(), snap.store.time_zone));
  saleSeq += 1;
  const roundedCash = Math.ceil((total_cents + 500) / 5) * 5;
  const built = sale.buildSale(sale.addCashTender(cart, roundedCash), {
    sale_id: `sale-${saleSeq}`,
    register_id: "TILL-1",
    receipt_number: `T1-${saleSeq}`,
    sold_at: ctx.now(),
    store: snap.store,
  });
  if (!built.ok) throw new Error(built.error.kind);
  const body = JSON.stringify(built.sale);
  const res = recordSale(ctx, built.sale.sale_id, new TextEncoder().encode(body));
  expect(res.status).toBe(201);
  ctx.at(prev);
  return built.sale;
}

function refundLine(ctx: TestTenant, atIso: string, doc: sale.SaleDocument, lineIndex: number, quantity: number, restock_quantity = quantity) {
  const prev = ctx.now().toISOString();
  ctx.at(atIso);
  const line = doc.lines[lineIndex]!;
  // Refunding exact proportional cash amount via card/cash lookup: use whole-sale or exact unit refund.
  const unitTotal = Math.round((line.net_cents + line.tax_cents) / line.quantity) * quantity;
  const roundedCash = Math.round(unitTotal / 5) * 5;
  saleSeq += 1;
  const req = {
    schema: REFUND_REQUEST_SCHEMA,
    refund_id: `ref-${saleSeq}`,
    register_id: "TILL-1",
    sale_id: doc.sale_id,
    receipt_number: doc.receipt_number,
    lines: [{ line_id: line.line_id, quantity, restock_quantity }],
    tenders: [{ kind: "cash", amount_cents: roundedCash }],
    reason: "Customer return",
  };
  const res = recordRefund(ctx, req.refund_id, new TextEncoder().encode(JSON.stringify(req)));
  expect(res.status).toBe(201);
  ctx.at(prev);
}

describe("Friday Reorder formula", () => {
  it("computes exact integer suggestions and plain-words reasons without floating-point drift", () => {
    // Brief example: Sold 6 in 8 weeks, 1 on shelf, 2 on the way -> 6*4/8 - 1 - 2 = 0.
    const exactZero = computeReorderSuggestion({
      lookback_weeks: 8, cover_weeks: 4, gross_sold: 6, returned: 0,
      on_hand: 1, held: 0, on_order: 2, never_suggest: false, min_stock: null, min_stock_by: null,
    });
    expect(exactZero).toEqual({
      net_sold: 6,
      free_to_sell: 1,
      suggested_qty: 0,
      reason: "Sold 6 in 8 weeks. 1 on the shelf, 2 on the way.",
    });

    // Sold 5 in 8 weeks, 1 on shelf, 0 on way -> ceil(2.5 - 1) = 2.
    const ceilUp = computeReorderSuggestion({
      lookback_weeks: 8, cover_weeks: 4, gross_sold: 5, returned: 0,
      on_hand: 1, held: 0, on_order: 0, never_suggest: false, min_stock: null, min_stock_by: null,
    });
    expect(ceilUp.suggested_qty).toBe(2);

    // Returns reduce net sales and show in reason.
    const withReturns = computeReorderSuggestion({
      lookback_weeks: 8, cover_weeks: 4, gross_sold: 7, returned: 1,
      on_hand: 0, held: 0, on_order: 1, never_suggest: false, min_stock: null, min_stock_by: null,
    });
    expect(withReturns).toMatchObject({
      net_sold: 6,
      suggested_qty: 2,
      reason: "Sold 7, 1 returned (net 6) in 8 weeks. 0 on the shelf, 1 on the way.",
    });

    // Returns exceeding gross sales never go below zero.
    const overReturned = computeReorderSuggestion({
      lookback_weeks: 8, cover_weeks: 4, gross_sold: 1, returned: 3,
      on_hand: 0, held: 0, on_order: 0, never_suggest: false, min_stock: null, min_stock_by: null,
    });
    expect(overReturned.net_sold).toBe(0);
    expect(overReturned.suggested_qty).toBe(0);

    // Exact integer rounding avoids float drift (3 * 7 / 7 - 1 = 2, not 3).
    const noFloatDrift = computeReorderSuggestion({
      lookback_weeks: 7, cover_weeks: 7, gross_sold: 3, returned: 0,
      on_hand: 1, held: 0, on_order: 0, never_suggest: false, min_stock: null, min_stock_by: null,
    });
    expect(noFloatDrift.suggested_qty).toBe(2);

    // Sold in window and down to none (0 free, 0 on way) suggests at least 1.
    const downToNone = computeReorderSuggestion({
      lookback_weeks: 12, cover_weeks: 1, gross_sold: 1, returned: 0,
      on_hand: 0, held: 0, on_order: 0, never_suggest: false, min_stock: null, min_stock_by: null,
    });
    expect(downToNone.suggested_qty).toBe(1);

    // Held copies are not free to sell.
    const withHeld = computeReorderSuggestion({
      lookback_weeks: 8, cover_weeks: 4, gross_sold: 4, returned: 0,
      on_hand: 2, held: 1, on_order: 0, never_suggest: false, min_stock: null, min_stock_by: null,
    });
    expect(withHeld).toMatchObject({
      free_to_sell: 1,
      suggested_qty: 1,
      reason: "Sold 4 in 8 weeks. 2 on the shelf (1 held, 1 free to sell), 0 on the way.",
    });

    // Always keep at least N works even with 0 sales and names who set it.
    const keepMin = computeReorderSuggestion({
      lookback_weeks: 8, cover_weeks: 4, gross_sold: 0, returned: 0,
      on_hand: 1, held: 0, on_order: 0, never_suggest: false, min_stock: 3, min_stock_by: "Alex",
    });
    expect(keepMin).toMatchObject({
      suggested_qty: 2,
      reason: "Sold 0 in 8 weeks. 1 on the shelf, 0 on the way. Always keep at least 3 (set by Alex).",
    });

    // Never suggest overrides both sales rate and min stock.
    const suppressed = computeReorderSuggestion({
      lookback_weeks: 8, cover_weeks: 4, gross_sold: 20, returned: 0,
      on_hand: 0, held: 0, on_order: 0, never_suggest: true, min_stock: null, min_stock_by: null,
    });
    expect(suppressed.suggested_qty).toBe(0);
  });
});

describe("Friday Reorder service", () => {
  it("groups by last live supplier or title rule, separates unassigned books, remembers weeks, and reports costs honestly", async () => {
    const { ctx, maple, harbour } = await makeStore();
    addBook(ctx, ISBN_A, { title: "Small Harbours", on_hand: 7, unit_cost_cents: 1450, price_cents: 2495 });
    addBook(ctx, ISBN_B, { title: "Winter Birds", on_hand: 4, unit_cost_cents: null, price_cents: 2200 });
    addBook(ctx, ISBN_C, { title: "Unassigned Atlas", on_hand: 2, unit_cost_cents: null, price_cents: 3000 });
    // Non-ISBN item sold: left out of EDI suggestions and counted honestly.
    ctx.sql.tx(() => putItem(ctx.sql, "sku:TOTE-1", {
      isbn13: null, sku: "TOTE-1", title: "Bookshop Tote", contributors: null, publisher: null,
      format: null, product_type: null, price_cents: 1500, tax_class: "standard", publication_date: null,
    }));

    // Older sale (> 8 weeks ago) gives full store history without counting in the 8-week window.
    sell(ctx, "2026-09-10T14:00:00.000Z", [{ isbn13: ISBN_A, qty: 1 }]);

    // Past live sent order from Maple for ISBN_A (with NT net cost) and ISBN_B (list price SR only).
    const pastOrder = createOrder(ctx, {
      partner_id: maple.id,
      po_number: "NL-1001",
      lines: [
        { isbn13: ISBN_A, qty: 4, price_basis: "NT", unit_price_cents: 1400, description: "Small Harbours" },
        { isbn13: ISBN_B, qty: 4, price_basis: "SR", unit_price_cents: 2200, description: "Winter Birds" },
      ],
    });
    ctx.sql.run("UPDATE orders SET status = 'complete', counted = 1 WHERE id = ?", pastOrder.id);

    // Set a standing supplier override on ISBN_B to Harbour Press Direct.
    Object.assign(ctx, { actor: { id: "st_1", name: "Alex", role: "associate" } });
    setReorderRule(ctx, { isbn13: ISBN_B, partner_id: harbour.id });

    // Sales within last 8 weeks (Nov 2 .. Dec 27).
    sell(ctx, "2026-11-20T15:00:00.000Z", [{ isbn13: ISBN_A, qty: 3 }, { sku: "TOTE-1", qty: 2 }]);
    sell(ctx, "2026-12-10T15:00:00.000Z", [{ isbn13: ISBN_A, qty: 3 }]);
    sell(ctx, "2026-12-15T15:00:00.000Z", [{ isbn13: ISBN_B, qty: 4 }]);
    sell(ctx, "2026-12-20T15:00:00.000Z", [{ isbn13: ISBN_C, qty: 2 }]);

    const view = getReorderView(ctx);
    expect(view.run.status).toBe("preview");
    expect(view.run.lookback_weeks).toBe(8);
    expect(view.run.cover_weeks).toBe(4);
    expect(view.run.non_isbn_sold_count).toBe(1);

    // Maple gets ISBN_A: sold 6 in 8w, on_hand was 7 - 1 (Sept) - 6 (Nov/Dec) = 0 -> suggest 3, known NT cost $14.00.
    const mapleGroup = view.run.suppliers.find((s) => s.partner.id === maple.id)!;
    expect(mapleGroup.partner.min_order_cents).toBe(15000);
    expect(mapleGroup.lines).toHaveLength(1);
    expect(mapleGroup.lines[0]).toMatchObject({
      isbn13: ISBN_A,
      net_sold: 6,
      free_to_sell: 0,
      on_order: 0,
      suggested_qty: 3,
      unit_cost_cents: 1400,
      draft_price_basis: "NT",
      partner_source: "last_ordered",
      reason: "Sold 6 in 8 weeks. 0 on the shelf, 0 on the way.",
    });
    expect(mapleGroup.known_cost_cents).toBe(4200);
    expect(mapleGroup.unknown_cost_count).toBe(0);

    // Harbour gets ISBN_B via title rule: sold 4 in 8w, on_hand 0 -> suggest 2, cost NOT known (never invents from list $22).
    const harbourGroup = view.run.suppliers.find((s) => s.partner.id === harbour.id)!;
    expect(harbourGroup.lines[0]).toMatchObject({
      isbn13: ISBN_B,
      suggested_qty: 2,
      unit_cost_cents: null,
      list_price_cents: 2200,
      draft_price_basis: "SR",
      draft_price_cents: 2200,
      partner_source: "title_rule",
    });
    expect(harbourGroup.known_cost_cents).toBe(0);
    expect(harbourGroup.unknown_cost_count).toBe(1);

    // ISBN_C has no supplier and is listed apart.
    expect(view.run.unassigned.map((l) => l.isbn13)).toEqual([ISBN_C]);

    // Changing lookback/cover weeks on a run remembers them for later views.
    const started = startReorderRun(ctx, { lookback_weeks: 6, cover_weeks: 3 });
    expect(started.run.lookback_weeks).toBe(6);
    expect(started.run.cover_weeks).toBe(3);
    expect(getReorderSettings(ctx)).toEqual({ lookback_weeks: 6, cover_weeks: 3 });
  });

  it("reports honesty flags: uncounted stock, bulk sale (not refunded bulk), partial stock, recent title, and existing draft", async () => {
    const { ctx, maple } = await makeStore();
    // Establish > 8 weeks of store history.
    addBook(ctx, ISBN_E, { title: "Backlist Anchor", on_hand: 20 });
    sell(ctx, "2026-09-01T15:00:00.000Z", [{ isbn13: ISBN_E, qty: 1 }]);

    // ISBN_A: stock never counted (on_hand null), bulk sale of 5 copies in one receipt.
    addBook(ctx, ISBN_A, { title: "Book Club Pick", on_hand: null, price_cents: 2000 });
    setReorderRule(ctx, { isbn13: ISBN_A, partner_id: maple.id });
    sell(ctx, "2026-12-22T15:00:00.000Z", [{ isbn13: ISBN_A, qty: 5 }]);

    // ISBN_B: out of stock since Dec 1 (> 7 days before Dec 27) -> partial_stock.
    addBook(ctx, ISBN_B, { title: "Ran Out Early", on_hand: 2, price_cents: 1800 });
    setReorderRule(ctx, { isbn13: ISBN_B, partner_id: maple.id });
    sell(ctx, "2026-12-01T15:00:00.000Z", [{ isbn13: ISBN_B, qty: 2 }]);

    // ISBN_C: added recently (published Dec 15) + already on an unsent draft order.
    addBook(ctx, ISBN_C, { title: "Fresh Release", on_hand: 2, price_cents: 2500, publication_date: "2026-12-15" });
    setReorderRule(ctx, { isbn13: ISBN_C, partner_id: maple.id });
    sell(ctx, "2026-12-20T15:00:00.000Z", [{ isbn13: ISBN_C, qty: 2 }]);
    createOrder(ctx, {
      partner_id: maple.id,
      po_number: "NL-DRAFT-1",
      lines: [{ isbn13: ISBN_C, qty: 2, price_basis: "SR", unit_price_cents: 2500, description: "Fresh Release" }],
    });

    // ISBN_D: sold 5 in one receipt, then 4 refunded (net 1) -> NOT a bulk sale!
    addBook(ctx, ISBN_D, { title: "Returned Mistake", on_hand: 5, price_cents: 2000 });
    setReorderRule(ctx, { isbn13: ISBN_D, partner_id: maple.id });
    const bulkMistake = sell(ctx, "2026-12-20T15:00:00.000Z", [{ isbn13: ISBN_D, qty: 5 }]);
    refundLine(ctx, "2026-12-21T15:00:00.000Z", bulkMistake, 0, 4, 0);

    const view = getReorderView(ctx);
    const lines = view.run.suppliers[0]!.lines;
    const byId = new Map(lines.map((l) => [l.isbn13, l]));

    expect(byId.get(ISBN_A)!.flags.map((f) => f.kind)).toEqual(expect.arrayContaining(["stock_never_counted", "bulk_sale"]));
    expect(byId.get(ISBN_B)!.flags.map((f) => f.kind)).toContain("partial_stock");
    expect(byId.get(ISBN_C)!.flags.map((f) => f.kind)).toEqual(expect.arrayContaining(["added_recently", "in_draft_order"]));
    expect(byId.get(ISBN_D)!.flags.map((f) => f.kind)).not.toContain("bulk_sale");
    expect(byId.get(ISBN_D)!.net_sold).toBe(1);
  });

  it("handles never-suggest, always-keep-at-least with actor, and one-run skip-this-week", async () => {
    const { ctx, maple } = await makeStore();
    addBook(ctx, ISBN_A, { title: "Skip Me Once", on_hand: 2, unit_cost_cents: 1200 });
    addBook(ctx, ISBN_B, { title: "Never Again", on_hand: 2, unit_cost_cents: 1200 });
    addBook(ctx, ISBN_C, { title: "Local Staple", on_hand: 1, unit_cost_cents: 1000 });

    Object.assign(ctx, { actor: { id: "st_2", name: "Jordan", role: "associate" } });
    setReorderRule(ctx, { isbn13: ISBN_A, partner_id: maple.id });
    setReorderRule(ctx, { isbn13: ISBN_B, partner_id: maple.id, never_suggest: true });
    setReorderRule(ctx, { isbn13: ISBN_C, partner_id: maple.id, min_stock: 4 });

    // Cannot combine never_suggest and min_stock.
    expect(() => setReorderRule(ctx, { isbn13: ISBN_D, never_suggest: true, min_stock: 2 })).toThrow(/never-suggested/i);

    sell(ctx, "2026-12-20T15:00:00.000Z", [{ isbn13: ISBN_A, qty: 2 }, { isbn13: ISBN_B, qty: 2 }]);

    const rules = listReorderRules(ctx);
    expect(rules.find((r) => r.isbn13 === ISBN_B)).toMatchObject({ never_suggest: true, updated_by_name: "Jordan" });
    expect(rules.find((r) => r.isbn13 === ISBN_C)).toMatchObject({ min_stock: 4, updated_by_name: "Jordan" });

    // Run 1: ISBN_B is suppressed, ISBN_C is suggested at 3 (4 - 1 on shelf) despite 0 sales.
    const run1 = startReorderRun(ctx, {});
    const isbns1 = run1.run.suppliers[0]!.lines.map((l) => l.isbn13);
    expect(isbns1).toContain(ISBN_A);
    expect(isbns1).not.toContain(ISBN_B);
    expect(isbns1).toContain(ISBN_C);
    expect(run1.run.suppliers[0]!.lines.find((l) => l.isbn13 === ISBN_C)).toMatchObject({
      suggested_qty: 3,
      min_stock: 4,
      min_stock_by: "Jordan",
    });

    // Skip ISBN_A for Run 1 only, draft Run 1 -> draft has ONLY ISBN_C.
    updateReorderRunLines(ctx, run1.run.id!, { skip: [ISBN_A] });
    const drafted1 = createReorderDrafts(ctx, run1.run.id!, { partner_id: maple.id });
    expect(drafted1.created).toHaveLength(1);
    expect(drafted1.created[0]!.lines.map((l) => l.isbn13)).toEqual([ISBN_C]);

    // Run 2 (next week): ISBN_A is back because "Skip this week" lasted only one run!
    const run2 = startReorderRun(ctx, {});
    expect(run2.run.suppliers[0]!.lines.map((l) => l.isbn13)).toContain(ISBN_A);
  });

  it("shows supplier warnings for bill problems, late deliveries, and unclosed cancelled copies", async () => {
    const { ctx, maple } = await makeStore("2026-12-27T15:00:00.000Z");
    addBook(ctx, ISBN_A, { title: "Warned Title", on_hand: 2, unit_cost_cents: 1200 });
    setReorderRule(ctx, { isbn13: ISBN_A, partner_id: maple.id });
    sell(ctx, "2026-12-20T15:00:00.000Z", [{ isbn13: ISBN_A, qty: 2 }]);

    // 1. Late delivery (> 14 days old, acknowledged, uncounted).
    const latePo = createOrder(ctx, {
      partner_id: maple.id,
      po_number: "NL-LATE-1",
      lines: [{ isbn13: ISBN_D, qty: 3, price_basis: "SR", unit_price_cents: 2000, description: "Late Book" }],
    });
    ctx.sql.run("UPDATE orders SET status = 'acknowledged', updated_at = '2026-12-01T12:00:00.000Z' WHERE id = ?", latePo.id);
    ctx.sql.run(
      "INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipping) VALUES (?, 'tx_late', 1, '855', ?, 3)",
      latePo.id, ISBN_D,
    );

    // 2. Unclosed supplier-cancelled copies + bill problem on another open order.
    const probPo = createOrder(ctx, {
      partner_id: maple.id,
      po_number: "NL-PROB-1",
      lines: [{ isbn13: ISBN_E, qty: 5, price_basis: "SR", unit_price_cents: 2000, description: "Problem Book" }],
    });
    ctx.sql.run("UPDATE orders SET status = 'sent' WHERE id = ?", probPo.id);
    ctx.sql.run(
      "INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipping, cancelled) VALUES (?, 'tx_855', 1, '855', ?, 3, 2)",
      probPo.id, ISBN_E,
    );
    ctx.sql.run(
      "INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, invoiced) VALUES (?, 'tx_810', 1, '810', ?, 5)",
      probPo.id, ISBN_E,
    );
    recomputeOrder(ctx, probPo.id);

    const view = getReorderView(ctx);
    const warnings = view.run.suppliers[0]!.warnings;
    expect(warnings.map((w) => w.kind)).toEqual(expect.arrayContaining(["bill_problem", "late_delivery", "cancelled_copies"]));
    expect(warnings.find((w) => w.kind === "late_delivery")!.href).toBe(`/admin/edi/orders/${latePo.id}`);
    expect(warnings.find((w) => w.kind === "cancelled_copies")!.href).toBe(`/admin/edi/orders/${probPo.id}#close-short`);
    expect(warnings.find((w) => w.kind === "bill_problem")!.href).toBe(`/admin/edi/orders/${probPo.id}`);
  });

  it("makes drafts only, never orders twice from the same run, refuses inventing a price, and refuses re-ordering deleted drafts", async () => {
    const { ctx, maple, harbour } = await makeStore();
    addBook(ctx, ISBN_A, { title: "Priced Book", on_hand: 2, unit_cost_cents: 1500, price_cents: 2500 });
    addBook(ctx, ISBN_B, { title: "Zero Price Book", on_hand: 2, unit_cost_cents: null, price_cents: 0 });
    setReorderRule(ctx, { isbn13: ISBN_A, partner_id: maple.id });
    setReorderRule(ctx, { isbn13: ISBN_B, partner_id: harbour.id });
    sell(ctx, "2026-12-20T15:00:00.000Z", [{ isbn13: ISBN_A, qty: 2 }, { isbn13: ISBN_B, qty: 2 }]);

    const { run } = startReorderRun(ctx, { command_id: "run-once-1" });
    // Replaying startReorderRun with same command_id does not create a second run.
    const replayedRun = startReorderRun(ctx, { command_id: "run-once-1" });
    expect(replayedRun.replayed).toBe(true);
    expect(replayedRun.run.id).toBe(run.id);

    // Harbour has a book with no net cost and $0 list price -> refuses to invent a price.
    expect(() => createReorderDrafts(ctx, run.id!, { partner_id: harbour.id })).toThrow(/will not invent a price/i);

    // Maple drafts cleanly as a draft only (0 outbound files).
    const first = createReorderDrafts(ctx, run.id!, { partner_id: maple.id, quantities: { [ISBN_A]: 5 } });
    expect(first.created).toHaveLength(1);
    expect(first.existing).toHaveLength(0);
    expect(first.created[0]!.status).toBe("draft");
    expect(first.created[0]!.lines[0]).toMatchObject({ isbn13: ISBN_A, ordered: 5, price_basis: "NT", unit_price_cents: 1500 });
    expect(listOutbound(ctx, {}).items).toHaveLength(0);

    // Calling createReorderDrafts a second time for the same run/supplier returns existing draft and makes NO second order.
    const second = createReorderDrafts(ctx, run.id!, { partner_id: maple.id });
    expect(second.created).toHaveLength(0);
    expect(second.existing).toHaveLength(1);
    expect(second.existing[0]!.id).toBe(first.created[0]!.id);
    expect(listOrders(ctx, { partner_id: maple.id }).items).toHaveLength(1);

    // Editing quantities for an already-drafted supplier in the same run is refused.
    expect(() => updateReorderRunLines(ctx, run.id!, { quantities: { [ISBN_A]: 9 } })).toThrow(/already been made/i);

    // Deleting the draft and trying to draft the same run again refuses instead of silently re-ordering.
    deleteOrder(ctx, first.created[0]!.id);
    expect(() => createReorderDrafts(ctx, run.id!, { partner_id: maple.id })).toThrow(/was deleted/i);
  });

  it("works for a new shop with no sales history and supports associate staff end-to-end over HTTP", async () => {
    const { ctx, maple } = await makeStore();
    const { sign_in_key: associateKey } = await createStaff(ctx, {
      name: "Sam Associate",
      email: "sam@example.com",
      role: "associate",
    });
    const auth = { authorization: `Bearer ${associateKey}` };

    // New shop with 0 sales: clean view with no history.
    const initialRes = await handleTenant(ctx, new Request("https://books.example.com/api/edi/reorder", { headers: auth }));
    expect(initialRes.status).toBe(200);
    const initialData = await initialRes.json() as { run: { history_start_date: string | null; suppliers: unknown[]; unassigned: unknown[] } };
    expect(initialData.run.history_start_date).toBeNull();
    expect(initialData.run.suppliers).toEqual([]);
    expect(initialData.run.unassigned).toEqual([]);

    // Admin HTML page renders for associate.
    const htmlRes = await handleTenant(ctx, new Request("https://books.example.com/admin/edi/reorder", { headers: auth }));
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain("Friday Reorder");
    expect(html).toContain("Not enough sales history yet.");

    // Add a book, set a minimum via API as associate, start run, and make draft.
    addBook(ctx, ISBN_A, { title: "Opening Day Book", on_hand: 0, unit_cost_cents: 1100 });
    const ruleRes = await handleTenant(ctx, new Request("https://books.example.com/api/edi/reorder/rules", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ isbn13: ISBN_A, min_stock: 3, partner_id: maple.id }),
    }));
    expect(ruleRes.status).toBe(200);

    const runRes = await handleTenant(ctx, new Request("https://books.example.com/api/edi/reorder/runs", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ command_id: "assoc-run-1" }),
    }));
    expect(runRes.status).toBe(201);
    const { run } = await runRes.json() as { run: { id: string } };

    const draftRes = await handleTenant(ctx, new Request(`https://books.example.com/api/edi/reorder/runs/${run.id}/drafts`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ partner_id: maple.id }),
    }));
    expect(draftRes.status).toBe(201);

    // Repeating the same draft call returns 200 and does not order twice.
    const draftRepeat = await handleTenant(ctx, new Request(`https://books.example.com/api/edi/reorder/runs/${run.id}/drafts`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ partner_id: maple.id }),
    }));
    expect(draftRepeat.status).toBe(200);
    expect(listOrders(ctx, { partner_id: maple.id }).items).toHaveLength(1);
  });

  it("round-trips reorder rules, runs, drafts, and supplier minimum orders through backup export and restore", async () => {
    const { ctx, maple } = await makeStore();
    addBook(ctx, ISBN_A, { title: "Backed Up Book", on_hand: 0, unit_cost_cents: 1300 });
    setReorderRule(ctx, { isbn13: ISBN_A, min_stock: 2, partner_id: maple.id });
    const { run } = startReorderRun(ctx, { lookback_weeks: 10, cover_weeks: 5 });
    createReorderDrafts(ctx, run.id!, { partner_id: maple.id });

    // Also update supplier minimum via updatePartner to confirm persistence.
    await updatePartner(ctx, maple.id, { min_order_cents: 25000 });
    const backup = await takeBackup(ctx);

    const other = testTenant({ now: "2026-12-27T16:00:00.000Z" });
    writeSetting(other, "setup.profile", PROFILE);
    await restoreBackup(other, backup.chunks, { confirm: "Northern Leaf Books" });

    expect(getReorderSettings(other)).toEqual({ lookback_weeks: 10, cover_weeks: 5 });
    expect(listReorderRules(other)).toHaveLength(1);
    const restoredRun = getReorderRun(other, run.id!);
    expect(restoredRun.suppliers[0]!.partner.min_order_cents).toBe(25000);
    expect(restoredRun.suppliers[0]!.draft).not.toBeNull();
  });

  it("flags restocked-from-zero delivery receipts as partial_stock", async () => {
    const { ctx, maple } = await makeStore("2026-12-27T15:00:00.000Z");
    addBook(ctx, ISBN_E, { title: "History Book", on_hand: 10 });
    sell(ctx, "2026-09-01T15:00:00.000Z", [{ isbn13: ISBN_E, qty: 1 }]);

    addBook(ctx, ISBN_A, { title: "Restocked Mid Window", on_hand: 0, unit_cost_cents: 1200 });
    setReorderRule(ctx, { isbn13: ISBN_A, partner_id: maple.id });

    // Restocked on Dec 15 from 0 to 5, then sold 4 by Dec 26 (still 1 on shelf, not out of stock today).
    ctx.at("2026-12-15T14:00:00.000Z");
    receiveCount(ctx, { command_id: "rc-restock-1", lines: [{ isbn13: ISBN_A, quantity: 5 }] });
    ctx.at("2026-12-27T15:00:00.000Z");
    sell(ctx, "2026-12-26T14:00:00.000Z", [{ isbn13: ISBN_A, qty: 4 }]);

    const view = getReorderView(ctx);
    const line = view.run.suppliers[0]!.lines.find((l) => l.isbn13 === ISBN_A)!;
    expect(line.flags.map((f) => f.kind)).toContain("partial_stock");
  });

  it("handles admin HTML form posts for editing quantities, skipping, assigning suppliers, and making drafts once", async () => {
    const { ctx, maple, harbour } = await makeStore("2026-12-27T15:00:00.000Z");
    const { sign_in_key: staffKey } = await createStaff(ctx, {
      name: "Pat Bookseller",
      email: "pat@example.com",
      role: "associate",
    });
    const auth = { authorization: `Bearer ${staffKey}`, origin: "https://books.example.com" };

    addBook(ctx, ISBN_A, { title: "First Pick", on_hand: 2, unit_cost_cents: 1200, price_cents: 2200 });
    addBook(ctx, ISBN_B, { title: "Second Pick", on_hand: 2, unit_cost_cents: 1300, price_cents: 2400 });
    addBook(ctx, ISBN_C, { title: "Unassigned Book", on_hand: 2, unit_cost_cents: 1000, price_cents: 1995 });
    setReorderRule(ctx, { isbn13: ISBN_A, partner_id: maple.id });
    setReorderRule(ctx, { isbn13: ISBN_B, partner_id: maple.id });
    sell(ctx, "2026-12-20T15:00:00.000Z", [
      { isbn13: ISBN_A, qty: 2 },
      { isbn13: ISBN_B, qty: 2 },
      { isbn13: ISBN_C, qty: 2 },
    ]);

    const formPost = (path: string, fields: Record<string, string>) =>
      handleTenant(ctx, new Request(`https://books.example.com${path}`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
      }));

    // 1. Start run from form with custom 6/3 weeks.
    const startRes = await formPost("/admin/edi/reorder/runs", { lookback_weeks: "6", cover_weeks: "3" });
    expect(startRes.status).toBe(303);
    const runUrl = new URL(startRes.headers.get("location")!, "https://books.example.com");
    const runId = runUrl.searchParams.get("run")!;
    expect(runId).toMatch(/^rr_/);

    // 2. Skip ISBN_B for this week via form.
    const skipRes = await formPost(`/admin/edi/reorder/runs/${runId}/lines`, { skip_isbn: ISBN_B, partner_id: maple.id });
    expect(skipRes.status).toBe(303);

    // 3. Assign ISBN_C to Harbour via form.
    const assignRes = await formPost(`/admin/edi/reorder/runs/${runId}/lines`, { assign_isbn: ISBN_C, assign_partner_id: harbour.id });
    expect(assignRes.status).toBe(303);

    // 4. Make draft for Maple with edited qty = 7 directly from form.
    const draftRes = await formPost(`/admin/edi/reorder/runs/${runId}/drafts`, {
      partner_id: maple.id,
      [`qty.${ISBN_A}`]: "7",
    });
    expect(draftRes.status).toBe(303);

    // 5. Repeat exact form submit -> still only ONE draft order for Maple!
    const repeatRes = await formPost(`/admin/edi/reorder/runs/${runId}/drafts`, {
      partner_id: maple.id,
      [`qty.${ISBN_A}`]: "7",
    });
    expect(repeatRes.status).toBe(303);
    const mapleOrders = listOrders(ctx, { partner_id: maple.id }).items;
    expect(mapleOrders).toHaveLength(1);
    expect(mapleOrders[0]).toMatchObject({ status: "draft", line_count: 1, unit_count: 7 });

    // 6. Verify Harbour got ISBN_C in the run.
    const updatedRun = getReorderRun(ctx, runId);
    expect(updatedRun.suppliers.find((s) => s.partner.id === harbour.id)!.lines.map((l) => l.isbn13)).toEqual([ISBN_C]);
  });

  it("covers all adversarial review regressions: no double-ordering across runs/back-button, blank qty = 0, ISBN-10 SKU stock, supplier repricing, old-sale returns, live price recheck, and invalid min_order", async () => {
    const { ctx, maple, harbour } = await makeStore("2026-12-27T15:00:00.000Z");
    const auth = { authorization: `Bearer ${OWNER_KEY}`, origin: "https://books.example.com" };
    const formPost = (path: string, fields: Record<string, string>) =>
      handleTenant(ctx, new Request(`https://books.example.com${path}`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
      }));

    // Fault #14 (smaller): unreadable supplier min_order must return 422 instead of clearing existing minimum.
    const badMin = await formPost(`/admin/edi/partners/${maple.id}`, {
      name: maple.name, san: maple.san, environment: "production", "transport.kind": "manual",
      documents: "850", max_po_length: "22", min_order: "150 dollars",
    });
    expect(badMin.status).toBe(422);

    // Fault #6: Book stored under ISBN-10 SKU (0000000019 -> 9780000000019) must read its real shelf stock & price.
    ctx.sql.tx(() => {
      putItem(ctx.sql, "sku:0000000019", {
        isbn13: null, sku: "0000000019", title: "ISBN-10 Stored Book", contributors: null, publisher: "Press",
        format: null, product_type: null, price_cents: 2100, tax_class: "book", publication_date: null,
      });
      putStock(ctx.sql, { item: "sku:0000000019", location: "floor", on_hand: 48, unit_cost_cents: 1200 });
    });
    sell(ctx, "2026-12-20T15:00:00.000Z", [{ isbn13: ISBN_A, qty: 2 }]);
    // 46 copies still on shelf -> must NOT be suggested!
    expect(getReorderView(ctx).run.unassigned.find((l) => l.isbn13 === ISBN_A)).toBeUndefined();

    // Fault #8: Return of a September sale (before 8-week window) must NOT cancel out current-window sales.
    addBook(ctx, ISBN_B, { title: "Returned Old Sale", on_hand: 10, unit_cost_cents: 1100, price_cents: 2000 });
    setReorderRule(ctx, { isbn13: ISBN_B, partner_id: maple.id });
    const septSale = sell(ctx, "2026-09-10T15:00:00.000Z", [{ isbn13: ISBN_B, qty: 4 }]);
    sell(ctx, "2026-12-20T15:00:00.000Z", [{ isbn13: ISBN_B, qty: 6 }]); // on_hand now 0
    refundLine(ctx, "2026-12-22T15:00:00.000Z", septSale, 0, 4, 0); // damaged return of September sale
    const lineB = getReorderView(ctx).run.suppliers.find((s) => s.partner.id === maple.id)!.lines.find((l) => l.isbn13 === ISBN_B)!;
    expect(lineB.net_sold).toBe(6);
    expect(lineB.suggested_qty).toBe(3);

    // Fault #7: Changing supplier via setReorderRule recalculates supplier-specific cost.
    const poMaple = createOrder(ctx, {
      partner_id: maple.id, po_number: "NL-COST-M",
      lines: [{ isbn13: ISBN_C, qty: 2, price_basis: "NT", unit_price_cents: 1000, description: "Dual Cost Book" }],
    });
    ctx.sql.run("UPDATE orders SET status = 'complete', counted = 1 WHERE id = ?", poMaple.id);
    const poHarbour = createOrder(ctx, {
      partner_id: harbour.id, po_number: "NL-COST-H",
      lines: [{ isbn13: ISBN_C, qty: 2, price_basis: "NT", unit_price_cents: 1500, description: "Dual Cost Book" }],
    });
    ctx.sql.run("UPDATE orders SET status = 'complete', counted = 1 WHERE id = ?", poHarbour.id);
    addBook(ctx, ISBN_C, { title: "Dual Cost Book", on_hand: 4, unit_cost_cents: null, price_cents: 2500 });
    sell(ctx, "2026-12-20T15:00:00.000Z", [{ isbn13: ISBN_C, qty: 4 }]);
    setReorderRule(ctx, { isbn13: ISBN_C, partner_id: maple.id });

    // Fault #1: Starting a second run closes an earlier open run so it can never resurface.
    const rEarlierOpen = startReorderRun(ctx, { command_id: "cmd-open-earlier" });
    expect(rEarlierOpen.run.status).toBe("open");

    // Fault #2 & #11: Preview Save -> Back -> Make draft Maple -> Back -> Make all drafts Harbour ONLY (Maple NOT doubled!).
    const rSave = startReorderRun(ctx, { command_id: "cmd-preview-1", quantities: { [ISBN_B]: 4 } });
    expect(getReorderRun(ctx, rEarlierOpen.run.id!).status).toBe("closed");
    const rDraftMaple = startReorderRun(ctx, { command_id: "cmd-preview-1", quantities: { [ISBN_B]: 5 }, draft_partner_id: maple.id });
    expect(rDraftMaple.run.id).toBe(rSave.run.id);
    expect(rDraftMaple.created).toHaveLength(1);
    expect(rDraftMaple.created[0]!.lines.find((l) => l.isbn13 === ISBN_B)!.ordered).toBe(5);
    // Start a fresh run while Maple's draft still exists -> drafting Maple again without confirm fails with already_in_draft!
    const freshRun = startReorderRun(ctx, { command_id: "cmd-fresh-2" });
    expect(getReorderRun(ctx, rSave.run.id!).status).toBe("drafted");
    expect(() => createReorderDrafts(ctx, freshRun.run.id!, { partner_id: maple.id })).toThrow(/already on an unsent/i);

    // Move ISBN_C to Harbour in freshRun -> cost updates from $10.00 to $15.00!
    setReorderRule(ctx, { isbn13: ISBN_C, partner_id: harbour.id, run_id: freshRun.run.id! });
    const movedC = getReorderRun(ctx, freshRun.run.id!).suppliers.find((s) => s.partner.id === harbour.id)!.lines.find((l) => l.isbn13 === ISBN_C)!;
    expect(movedC.unit_cost_cents).toBe(1500);

    // Fault #10: Never-suggest then clear in an open run restores true sales figures (not 0).
    setReorderRule(ctx, { isbn13: ISBN_C, never_suggest: true, min_stock: null, run_id: freshRun.run.id! });
    expect(getReorderRun(ctx, freshRun.run.id!).suppliers.find((s) => s.partner.id === harbour.id)).toBeUndefined();
    setReorderRule(ctx, { isbn13: ISBN_C, never_suggest: false, partner_id: harbour.id, run_id: freshRun.run.id! });
    const restoredC = getReorderRun(ctx, freshRun.run.id!).suppliers.find((s) => s.partner.id === harbour.id)!.lines.find((l) => l.isbn13 === ISBN_C)!;
    expect(restoredC.net_sold).toBe(4);
    expect(restoredC.suggested_qty).toBe(2);

    // Fault #5: Clearing quantity box to blank in HTML form sets qty to 0 (not old suggestion).
    const blankRes = await formPost(`/admin/edi/reorder/runs/${freshRun.run.id!}/lines`, {
      [`present.${ISBN_C}`]: "1",
      [`qty.${ISBN_C}`]: "",
    });
    expect(blankRes.status).toBe(303);
    expect(getReorderRun(ctx, freshRun.run.id!).suppliers.find((s) => s.partner.id === harbour.id)!.lines.find((l) => l.isbn13 === ISBN_C)!.order_qty).toBe(0);

    // Fault #13: Fixing a missing catalogue price unblocks drafting an existing open run without starting a new run.
    addBook(ctx, ISBN_D, { title: "Initially Unpriced", on_hand: 2, unit_cost_cents: null, price_cents: 0 });
    setReorderRule(ctx, { isbn13: ISBN_D, partner_id: harbour.id });
    sell(ctx, "2026-12-20T15:00:00.000Z", [{ isbn13: ISBN_D, qty: 2 }]);
    const priceRun = startReorderRun(ctx, { command_id: "cmd-price-1" });
    expect(() => createReorderDrafts(ctx, priceRun.run.id!, { partner_id: harbour.id, confirm_unsent_overlap: true })).toThrow(/will not invent a price/i);
    // Now set the catalogue price -> drafting the SAME run succeeds!
    addBook(ctx, ISBN_D, { title: "Initially Unpriced", on_hand: 0, unit_cost_cents: null, price_cents: 1995 });
    const unblocked = createReorderDrafts(ctx, priceRun.run.id!, { partner_id: harbour.id, confirm_unsent_overlap: true });
    expect(unblocked.created).toHaveLength(1);
    expect(unblocked.created[0]!.lines.find((l) => l.isbn13 === ISBN_D)!.unit_price_cents).toBe(1995);

    // Fault #12: Deleting one supplier's draft does not block Make all for another supplier in the same run.
    deleteOrder(ctx, unblocked.created[0]!.id);
    const allAfterDelete = createReorderDrafts(ctx, priceRun.run.id!, { confirm_unsent_overlap: true });
    expect(allAfterDelete.created.map((o) => o.partner_id)).toEqual([maple.id]);
    expect(allAfterDelete.skipped_deleted).toEqual([harbour.name]);

    // Fault #9: Clearing a title's supplier rule does not strand it into an already-drafted fallback supplier.
    // On priceRun, Maple is now drafted. Clearing ISBN_C's Harbour override (where last live order was Harbour/Maple) keeps it out of Maple's locked section.
    const poE = createOrder(ctx, {
      partner_id: maple.id, po_number: "NL-FALLBACK-E",
      lines: [{ isbn13: ISBN_E, qty: 2, price_basis: "NT", unit_price_cents: 1200, description: "Fallback Book" }],
    });
    ctx.sql.run("UPDATE orders SET status = 'complete', counted = 1 WHERE id = ?", poE.id);
    addBook(ctx, ISBN_E, { title: "Fallback Book", on_hand: 2, unit_cost_cents: 1200, price_cents: 2200 });
    sell(ctx, "2026-12-20T15:00:00.000Z", [{ isbn13: ISBN_E, qty: 2 }]);
    setReorderRule(ctx, { isbn13: ISBN_E, partner_id: harbour.id });
    const strandRun = startReorderRun(ctx, { command_id: "cmd-strand-1" });
    createReorderDrafts(ctx, strandRun.run.id!, { partner_id: maple.id, confirm_unsent_overlap: true });
    // Now clear ISBN_E's Harbour override while Maple (its last live order) is ALREADY drafted in strandRun!
    setReorderRule(ctx, { isbn13: ISBN_E, partner_id: null, run_id: strandRun.run.id! });
    const afterClear = getReorderRun(ctx, strandRun.run.id!);
    // Must stay with Harbour in strandRun rather than stranding inside Maple's locked section!
    expect(afterClear.suppliers.find((s) => s.partner.id === harbour.id)!.lines.map((l) => l.isbn13)).toContain(ISBN_E);
    expect(afterClear.suppliers.find((s) => s.partner.id === maple.id)!.lines.map((l) => l.isbn13)).not.toContain(ISBN_E);

    // Fault #3: After all remaining suppliers in strandRun are drafted today, getReorderView shows strandRun rather than a fresh full preview.
    createReorderDrafts(ctx, strandRun.run.id!, { partner_id: harbour.id, confirm_unsent_overlap: true });
    expect(getReorderView(ctx).run.id).toBe(strandRun.run.id);
    expect(getReorderView(ctx).run.status).toBe("drafted");
  });

  it("counts held copies from open online orders as not free to sell and says so in the reason line", async () => {
    const { ctx, maple } = await makeStore("2026-12-27T15:00:00.000Z");
    // 6 on shelf; sell 4 -> 2 left on shelf.
    // Rate for 4w cover = 4 * 4 / 8 = 2. With 2 free on shelf, 0 would be suggested.
    addBook(ctx, ISBN_A, { title: "Online Held Book", on_hand: 6, unit_cost_cents: 1200, price_cents: 2000 });
    setReorderRule(ctx, { isbn13: ISBN_A, partner_id: maple.id });
    sell(ctx, "2026-12-20T15:00:00.000Z", [{ isbn13: ISBN_A, qty: 4 }]);

    // Before online order: 2 on shelf, 0 held -> 2 free to sell -> 0 suggested.
    expect(getReorderView(ctx).run.suppliers).toEqual([]);

    // Place a pickup online order holding 2 copies -> 2 on shelf, 2 held, 0 free to sell -> suggests 2!
    const tax = computeCartTax({
      destination: { country: "CA", province: "NS" },
      date: "2026-12-27",
      lines: [{ id: ISBN_A, amount_cents: 4000, tax_class: "book" }],
    });
    const placed = await orderPort(ctx).submit({
      idempotency_key: "so-hold-1",
      locale: "en-CA",
      customer: { name: "Alex Shopper", email: "alex@example.com" },
      fulfilment: { method: "pickup" },
      lines: [{ kind: "book", isbn13: ISBN_A, title: "Online Held Book", quantity: 2, unit_price_cents: 2000, amount_cents: 4000, tax_class: "book" }],
      tax,
      total_cents: tax.total_cents,
    });
    expect(placed.status).toBe("accepted");

    const withHold = getReorderView(ctx);
    const line = withHold.run.suppliers[0]!.lines.find((l) => l.isbn13 === ISBN_A)!;
    expect(line).toMatchObject({
      on_hand: 2,
      held: 2,
      free_to_sell: 0,
      suggested_qty: 2,
      reason: "Sold 4 in 8 weeks. 2 on the shelf (2 held, 0 free to sell), 0 on the way.",
    });

    // Cancel the online order -> holds release -> 2 free to sell again -> 0 suggested.
    const shopOrderId = listShopOrders(ctx, { status: "open" }).items[0]!.id;
    closeShopOrder(ctx, shopOrderId, "cancelled");
    expect(getReorderView(ctx).run.suppliers).toEqual([]);
  });
});

describe("Friday Reorder never orders twice or at another supplier's price", () => {
  const sendByHand = (ctx: TestTenant, id: string) => ctx.sql.run("UPDATE orders SET status = 'sent' WHERE id = ?", id);
  const order = (ctx: TestTenant, partner_id: string, po_number: string) => createOrder(ctx, {
    partner_id, po_number, lines: [{ isbn13: ISBN_A, qty: 4, price_basis: "NT", unit_price_cents: 900, description: "Sold Out" }],
  });

  async function soldOut(on_hand = 8, unit_cost_cents: number | null = null) {
    const store = await makeStore();
    addBook(store.ctx, ISBN_A, { title: "Sold Out", on_hand, unit_cost_cents, price_cents: 3000 });
    setReorderRule(store.ctx, { isbn13: ISBN_A, partner_id: store.maple.id });
    sell(store.ctx, "2026-12-20T15:00:00.000Z", [{ isbn13: ISBN_A, qty: 8 }]);
    return store;
  }

  async function twoSuppliers() {
    const store = await soldOut();
    addBook(store.ctx, ISBN_B, { title: "Second Book", on_hand: 8, price_cents: 2000 });
    setReorderRule(store.ctx, { isbn13: ISBN_B, partner_id: store.harbour.id });
    sell(store.ctx, "2026-12-20T15:00:00.000Z", [{ isbn13: ISBN_B, qty: 8 }]);
    return store;
  }

  it("refuses a draft from a run that a newer run replaced", async () => {
    const { ctx, maple } = await soldOut();
    const older = startReorderRun(ctx, {}).run.id!;
    const newer = startReorderRun(ctx, {}).run.id!;
    sendByHand(ctx, createReorderDrafts(ctx, newer, { partner_id: maple.id }).created[0]!.id);

    expect(() => createReorderDrafts(ctx, older, { partner_id: maple.id })).toThrow(/newer reorder run/i);
    expect(listOrders(ctx, {}).items).toHaveLength(1);
  });

  it.each([
    ["made after the run started", false],
    ["drafted before the run and sent after it started", true],
  ])("refuses a draft once an order %s has been received", async (_name, draftedFirst) => {
    const { ctx, maple } = await soldOut();
    const early = draftedFirst ? order(ctx, maple.id, "NL-HAND") : null;
    const run = startReorderRun(ctx, {}).run.id!;
    ctx.at("2026-12-27T16:00:00.000Z");
    const hand = early ?? order(ctx, maple.id, "NL-HAND");
    const [out] = await freezeOrders(ctx, { partner_id: maple.id, order_ids: [hand.id] });
    releaseOutbound(ctx, out!.id);
    markDelivered(ctx, out!.id);
    receiveCount(ctx, { command_id: "rc-hand", order_id: hand.id, lines: [{ isbn13: ISBN_A, quantity: 4 }] });

    expect(listOrders(ctx, {}).items[0]!.status).toBe("complete");
    expect(() => createReorderDrafts(ctx, run, { partner_id: maple.id, confirm_unsent_overlap: true })).toThrow(/start a new run/i);
    expect(listOrders(ctx, {}).items).toHaveLength(1);
  });

  it("flags an unsent draft that appeared after the run started, so the page offers its tick", async () => {
    const { ctx, maple } = await soldOut();
    const reopened = order(ctx, maple.id, "NL-BACK");
    ctx.sql.run("UPDATE orders SET status = 'rejected' WHERE id = ?", reopened.id);
    const run = startReorderRun(ctx, {}).run.id!;
    ctx.sql.run("UPDATE orders SET status = 'draft' WHERE id = ?", reopened.id);

    expect(getReorderRun(ctx, run).suppliers[0]!.lines[0]!.flags.map((f) => f.kind)).toContain("in_draft_order");
  });

  it("does not count supplier-cancelled copies as on the way", async () => {
    const { ctx, maple } = await soldOut();
    const po = order(ctx, maple.id, "NL-CANCEL");
    sendByHand(ctx, po.id);
    ctx.sql.run(
      "INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, cancelled) VALUES (?, 'tx_855', 1, '855', ?, 4)",
      po.id, ISBN_A,
    );

    expect(getReorderView(ctx).run.suppliers[0]?.lines[0]).toMatchObject({ on_order: 0, suggested_qty: 4 });
  });

  it("adds held copies the shelf cannot cover, and does not call a stocked shelf out of stock", async () => {
    const { ctx } = await soldOut(9);
    ctx.sql.run("UPDATE catalogue_items SET held = 4 WHERE key = ?", ISBN_A);

    const line = getReorderView(ctx).run.suppliers[0]!.lines[0]!;
    expect(line).toMatchObject({ suggested_qty: 7, reason: expect.stringContaining("3 short for held orders") });
    ctx.at("2027-01-05T15:00:00.000Z");
    expect(getReorderView(ctx).run.suppliers[0]!.lines[0]!.flags.map((f) => f.kind)).not.toContain("partial_stock");
  });

  it("never prices one supplier's order with another supplier's net cost", async () => {
    const { ctx, maple, harbour } = await soldOut(8, 900);
    const past = order(ctx, maple.id, "NL-PAST");
    ctx.sql.run("UPDATE orders SET status = 'complete', counted = 1 WHERE id = ?", past.id);
    setReorderRule(ctx, { isbn13: ISBN_A, partner_id: harbour.id });

    expect(getReorderView(ctx).run.suppliers[0]!.lines[0]).toMatchObject({
      unit_cost_cents: null, draft_price_basis: "SR", draft_price_cents: 3000,
    });
  });

  it("does not take one supplier's order-again tick as another's", async () => {
    const { ctx, maple, harbour } = await twoSuppliers();
    order(ctx, maple.id, "NL-DRAFT-M");
    createOrder(ctx, {
      partner_id: harbour.id, po_number: "NL-DRAFT-H",
      lines: [{ isbn13: ISBN_B, qty: 4, price_basis: "SR", unit_price_cents: 2000, description: "Second Book" }],
    });
    const run = startReorderRun(ctx, {}).run.id!;
    const headers = { authorization: `Bearer ${OWNER_KEY}`, origin: "https://books.example.com" };
    const screen = await (await handleTenant(ctx, new Request(`https://books.example.com/admin/edi/reorder?run=${run}`, { headers }))).text();
    const section = screen.slice(screen.indexOf(`id="supplier-${maple.id}"`));
    const tick = /name="(confirm_unsent_overlap[^"]*)" value="([^"]*)"/.exec(section)!;

    // A refused form goes back to the page, so what counts is whether an order was made.
    const draft = (partnerId: string, value: string) => handleTenant(ctx, new Request(`https://books.example.com/admin/edi/reorder/runs/${run}/drafts`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ partner_id: partnerId, [tick[1]!]: value }).toString(),
    }));
    await draft(harbour.id, tick[2]!);
    expect(listOrders(ctx, {}).items).toHaveLength(2);
    await draft(maple.id, tick[2]!);
    expect(listOrders(ctx, {}).items).toHaveLength(3);
  });

  it("keeps a replaced run closed when its quantities are saved", async () => {
    const { ctx, maple } = await twoSuppliers();
    const older = startReorderRun(ctx, {}).run.id!;
    createReorderDrafts(ctx, older, { partner_id: maple.id });
    startReorderRun(ctx, {});

    expect(updateReorderRunLines(ctx, older, { quantities: { [ISBN_B]: 2 } }).status).toBe("closed");
  });

  it("still warns about an unsent draft older than thirty later orders", async () => {
    const { ctx, maple } = await soldOut();
    order(ctx, maple.id, "NL-OLD-DRAFT");
    for (let i = 0; i < 30; i += 1) {
      const done = order(ctx, maple.id, `NL-DONE-${i}`);
      ctx.sql.run("UPDATE orders SET status = 'complete', counted = 1 WHERE id = ?", done.id);
    }

    expect(getReorderView(ctx).run.suppliers[0]!.lines[0]!.flags.map((f) => f.kind)).toContain("in_draft_order");
  });

  it("rounds an 810 invoice net cost half up to the cent", async () => {
    const { ctx, maple } = await soldOut();
    const billed = order(ctx, maple.id, "NL-HALF-CENT");
    ctx.sql.run("UPDATE orders SET status = 'complete', counted = 1 WHERE id = ?", billed.id);
    ctx.sql.run(
      `INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, invoiced, net_numerator, net_denominator, currency)
       VALUES (?, 'tx_half', 0, '810', ?, 1, '201', '200', 'CAD')`,
      billed.id, ISBN_A,
    );

    expect(getReorderView(ctx).run.suppliers[0]!.lines[0]!.unit_cost_cents).toBe(101);
  });

  it("avoids per-line catalogue lookups, per-title created_at queries, and per-title unsent draft queries", async () => {
    const { ctx, maple } = await soldOut();
    // Sell the same title four more times (5 sales total) so repeated lines hit the cache.
    sell(ctx, "2026-12-20T16:00:00.000Z", [{ isbn13: ISBN_A, qty: 1 }]);
    sell(ctx, "2026-12-21T16:00:00.000Z", [{ isbn13: ISBN_A, qty: 1 }]);
    sell(ctx, "2026-12-22T16:00:00.000Z", [{ isbn13: ISBN_A, qty: 1 }]);
    sell(ctx, "2026-12-23T16:00:00.000Z", [{ isbn13: ISBN_A, qty: 1 }]);
    order(ctx, maple.id, "NL-OPEN-DRAFT");
    const sent = order(ctx, maple.id, "NL-OPEN-SENT");
    ctx.sql.run("UPDATE orders SET status = 'sent' WHERE id = ?", sent.id);

    const queries: string[] = [];
    const origAll = ctx.sql.all.bind(ctx.sql);
    ctx.sql.all = ((query: string, ...bindings: unknown[]) => {
      queries.push(query);
      return origAll(query, ...(bindings as never[]));
    }) as typeof ctx.sql.all;

    const view = getReorderView(ctx);
    const line = view.run.suppliers[0]!.lines[0]!;
    expect(line.gross_sold).toBe(12);
    expect(line.on_order).toBeGreaterThan(0);
    expect(line.flags.map((f) => f.kind)).toContain("in_draft_order");

    expect(queries.filter((q) => q.includes("SELECT created_at FROM catalogue_items WHERE key = ?"))).toEqual([]);
    expect(queries.filter((q) => q.includes("WHERE l.isbn13 = ? AND o.status IN ('draft', 'frozen')"))).toEqual([]);
    expect(queries.filter((q) => q.includes("SELECT id, partner_id FROM orders INDEXED BY orders_receivable"))).toHaveLength(1);
    // 1 lookup for listReorderRules + 1 cached lookup shared across all 5 sales in computeRunData.
    const itemLookups = queries.filter((q) => q.includes("FROM catalogue_items WHERE key = ?"));
    expect(itemLookups).toHaveLength(2);
  });
});
