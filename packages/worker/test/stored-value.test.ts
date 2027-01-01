// Stored value (gift cards and store credit): one clear test per rule (1–10), two till-level
// attacks, and a seeded random invariant run across sales, top-ups, part payments, returns and corrections.
import { type PostingBatch, verifyPostingBatch } from "@endpaper/contracts";
import { cashRound, type Province } from "@endpaper/domain";
import { REFUND_REQUEST_SCHEMA, type RefundRequest, type RefundTenderInput } from "@endpaper/pos/refund";
import * as sale from "@endpaper/pos/sale";
import { makeStoredValueTender, type StoredValueAccount } from "@endpaper/pos/stored-value";
import { describe, expect, it } from "vitest";
import { exportBackup, restoreBackup } from "../src/backup.ts";
import { fileJournal, journalDay } from "../src/books/filing.ts";
import { buildJournal } from "../src/books/journal.ts";
import { lateDays } from "../src/books/late-sales.ts";
import { applyImport, importSink, previewImport } from "../src/catalogue/import.ts";
import { getItem, putItem, putStock } from "../src/catalogue/items.ts";
import type { Actor } from "../src/context.ts";
import { migrate, MIGRATIONS } from "../src/db/migrations.ts";
import { Sql } from "../src/db/sql.ts";
import { sha256, writeSetting } from "../src/db/store.ts";
import { attention } from "../src/edi/attention.ts";
import { createCustomer, getCustomer, listCustomers } from "../src/pos/customers.ts";
import { closeDrawer, getDrawer, openDrawer, uncountedCash } from "../src/pos/drawers.ts";
import { lookupSaleForRefund, recordRefund } from "../src/pos/refunds.ts";
import { recordSale } from "../src/pos/sales.ts";
import {
  acknowledgeRestoreWarning,
  adjustStoredValue,
  cashOutSmallBalance,
  getAccount,
  issueManualStoredValue,
  ledgerBalance,
  listAccounts,
  listFlaggedEntries,
  lookupStoredValue,
  replaceGiftCard,
  resolveRestoreFlag,
  sha256Sync,
  storedValueSummary,
} from "../src/pos/stored-value.ts";
import { NodeSqlDriver, testTenant, type TestTenant } from "./support/tenant.ts";

const START = "2026-12-21T15:00:00.000Z";
const DAY = "2026-12-21";
const BOOK_ISBN = "9780000000019";
const ROBIN: Actor = { id: "staff_robin", name: "Robin Example", role: "associate" };
const SAM: Actor = { id: "staff_sam", name: "Sam Example", role: "manager" };

const profileFor = (province: Province): sale.StoreProfile => ({
  name: "Northern Leaf Books",
  address: ["12 Example Lane"],
  gst_hst_number: "123456782RT0001",
  ...(province === "QC" ? { qst_number: "1234567890TQ0001" } : {}),
  province,
  time_zone: province === "NS" ? "America/Halifax" : "America/Toronto",
});

function makeStore(province: Province = "NS", now = START): TestTenant {
  const ctx = testTenant({ now });
  const profile = profileFor(province);
  writeSetting(ctx, "setup.profile", { store_name: profile.name, province, timezone: profile.time_zone });
  writeSetting(ctx, "setup.tax", {
    gst_hst_registered: true,
    gst_hst_number: profile.gst_hst_number,
    provincial_tax_number: province === "QC" ? profile.qst_number : null,
  });
  writeSetting(ctx, "setup.accounting", {
    export: "borealbooks",
    source_tenant: "northern-leaf",
    legal_entity_ref: "northern-leaf-books",
    start_date: "2026-12-01",
  });
  ctx.sql.tx(() => {
    putItem(ctx.sql, BOOK_ISBN, {
      isbn13: BOOK_ISBN,
      sku: null,
      title: "A Quiet Harbour",
      contributors: null,
      publisher: "Maple Book Distribution",
      format: null,
      product_type: null,
      price_cents: 2000,
      tax_class: "book",
      publication_date: null,
    });
    putStock(ctx.sql, { item: BOOK_ISBN, location: "floor", on_hand: 10, unit_cost_cents: null });
  });
  return ctx;
}

const as = (ctx: TestTenant, actor: Actor): TestTenant => ({ ...ctx, actor });

/** Looks up a gift card by code as `ctx`'s actor and returns a spendable tender with its single-use verification token. */
function cardTender(ctx: TestTenant, code: string, amount_cents: number) {
  const { account, code_token } = lookupStoredValue(ctx, { code });
  return makeStoredValueTender(account, amount_cents, code_token);
}

let seq = 0;
const next = (prefix: string) => `${prefix}-${++seq}`;

function finishSale(
  ctx: TestTenant,
  cart: sale.Cart,
  options: { province?: Province; register_id?: string; sale_id?: string } = {},
) {
  const province = options.province ?? "NS";
  const id = options.sale_id ?? next("sale");
  const built = sale.buildSale(cart, {
    sale_id: id,
    register_id: options.register_id ?? "T1",
    receipt_number: id,
    sold_at: ctx.now(),
    store: profileFor(province),
  });
  if (!built.ok) throw new Error(`buildSale failed: ${JSON.stringify(built.error)}`);
  const res = recordSale(ctx, built.sale.sale_id, new TextEncoder().encode(JSON.stringify(built.sale)));
  return { doc: built.sale, res };
}

function sellGiftCard(
  ctx: TestTenant,
  amount_cents: number,
  pay: "cash" | "card" = "card",
  province: Province = "NS",
) {
  let cart = sale.addGiftCardLine(sale.emptyCart(), amount_cents);
  cart = pay === "card"
    ? sale.addStandaloneCardTender(cart, amount_cents, "GC-BUY")
    : sale.addCashTender(cart, cashRound(amount_cents));
  const { doc, res } = finishSale(ctx, cart, { province });
  expect(res.status).toBe(201);
  const slip = res.body.issued_cards![0]!;
  return { doc, slip };
}

function postRefund(
  ctx: TestTenant,
  doc: sale.SaleDocument,
  lines: { line_id: string; quantity: number; restock_quantity: number }[],
  tenders: RefundTenderInput[],
  reason = "Customer return",
  refund_id = next("ref"),
) {
  const req: RefundRequest = {
    schema: REFUND_REQUEST_SCHEMA,
    refund_id,
    register_id: doc.register_id,
    sale_id: doc.sale_id,
    receipt_number: doc.receipt_number,
    lines,
    tenders,
    reason,
  };
  return recordRefund(ctx, req.refund_id, new TextEncoder().encode(JSON.stringify(req)));
}

const batchLines = (batch: PostingBatch) =>
  batch.lines.map((l) => `${l.role} ${l.side} ${l.amount}`).sort();

describe("cryptographic hashing compatibility", () => {
  it("matches Web Crypto SHA-256 bit-for-bit across empty, ASCII and UTF-8 inputs", async () => {
    for (const sample of ["", "abc", "endpaper:gc:v1:7K4M9P2XR8TV3W6N", "Librairie été 📚 1234567890".repeat(5)]) {
      expect(sha256Sync(sample)).toBe(await sha256(new TextEncoder().encode(sample)));
    }
  });
});

describe("stored-value rules (one test per rule)", () => {
  it("Rule 1: uses one append-only ledger for gift cards and store credit where balance equals the sum and never goes below zero", () => {
    const ctx = makeStore();
    const robin = as(ctx, ROBIN);
    const { slip } = sellGiftCard(robin, 3000, "cash");
    const customer = createCustomer(robin, { name: "Pat Example" }).body.customer;

    // Book bought with gift card ($21.00), then returned to customer store credit ($21.00).
    let bookCart = sale.addItem(sale.emptyCart(), {
      sku: "ITEM.1", isbn: BOOK_ISBN, barcode: null, title: "A Quiet Harbour", unit_cents: 2000, tax_class: "book",
    });
    bookCart = sale.addStoredValueTender(bookCart, cardTender(robin, slip.code!, 2100));
    const { doc: bookSale } = finishSale(robin, bookCart);
    const refund = postRefund(
      robin,
      bookSale,
      [{ line_id: "L1", quantity: 1, restock_quantity: 1 }],
      [{ kind: "stored_value", amount_cents: 2100, customer_id: customer.source_id }],
      "Wanted store credit",
    ).body.refund;

    // Both gift card and store credit live in the same ledger table with who, when, why, and sale/refund links.
    const gc = getAccount(ctx, slip.account_id);
    const scId = getCustomer(ctx, customer.source_id).store_credit_account_id!;
    const sc = getAccount(ctx, scId);
    expect(gc.balance_cents).toBe(900);
    expect(ledgerBalance(ctx.sql, gc.id)).toBe(900);
    expect(sc.balance_cents).toBe(2100);
    expect(ledgerBalance(ctx.sql, sc.id)).toBe(2100);
    expect(gc.entries.map((e) => [e.entry_type, e.delta_cents, e.actor_name, e.sale_id])).toEqual([
      ["redeem", -2100, ROBIN.name, bookSale.sale_id],
      ["issue", 3000, ROBIN.name, expect.any(String)],
    ]);
    expect(sc.entries[0]).toMatchObject({
      entry_type: "refund_credit",
      delta_cents: 2100,
      actor_name: ROBIN.name,
      sale_id: bookSale.sale_id,
      refund_id: refund.refund_id,
    });

    // Ledger entries are immutable (UPDATE aborted by SQLite trigger).
    expect(() => ctx.sql.run("UPDATE stored_value_entries SET delta_cents = 99999 WHERE id = ?", gc.entries[0]!.id))
      .toThrow(/never change/);

    // Cannot drive balance below zero via spend or manual adjustment.
    const { code_token: overToken } = lookupStoredValue(robin, { code: slip.code! });
    let overspend = sale.addItem(sale.emptyCart(), {
      sku: "ITEM.1", isbn: BOOK_ISBN, barcode: null, title: "A Quiet Harbour", unit_cents: 1000, tax_class: "zero",
    });
    overspend = sale.addStoredValueTender(overspend, {
      account_id: gc.id,
      account_number: gc.account_number,
      stored_value_kind: "gift_card",
      code_last4: gc.code_last4,
      customer_name: null,
      amount_cents: 1000,
      code_token: overToken!,
    });
    expect(() => finishSale(robin, overspend)).toThrow(expect.objectContaining({ status: 409, code: "insufficient_balance" }));
    expect(() => adjustStoredValue(as(ctx, SAM), gc.id, { command_id: "adj-neg", delta_cents: -901, reason: "Too far" }))
      .toThrow(expect.objectContaining({ status: 409, code: "insufficient_balance" }));
    expect(getAccount(ctx, gc.id).balance_cents).toBe(900);
  });

  it("Rule 2: sells and tops up gift cards as liability with zero tax, no expiry and no fees, and taxes goods when spent", async () => {
    const ctx = makeStore();
    // Sell a $50 gift card alongside a $20 book (5% NS book tax = $1.00).
    let cart = sale.addGiftCardLine(sale.emptyCart(), 5000);
    cart = sale.addItem(cart, {
      sku: "ITEM.1", isbn: BOOK_ISBN, barcode: null, title: "A Quiet Harbour", unit_cents: 2000, tax_class: "book",
    });
    cart = sale.addStandaloneCardTender(cart, 7100, "BUY-BOTH");
    const { doc: firstSale, res } = finishSale(ctx, cart);
    expect(firstSale.lines[0]!.tax_cents).toBe(0);
    expect(firstSale.lines[1]!.tax_cents).toBe(100);
    const gcSlip = res.body.issued_cards![0]!;
    const gcId = gcSlip.account_id;

    // Top up the same gift card by $25.00 with zero tax -> $75.00 balance.
    const gcBefore = getAccount(ctx, gcId);
    let topUp = sale.addGiftCardLine(sale.emptyCart(), 2500, {
      account_id: gcBefore.id,
      account_number: gcBefore.account_number,
      code_last4: gcBefore.code_last4!,
    });
    topUp = sale.addCashTender(topUp, 2500);
    const { doc: topUpSale } = finishSale(ctx, topUp);
    expect(topUpSale.totals.tax_cents).toBe(0);
    expect(getAccount(ctx, gcId).balance_cents).toBe(7500);

    // Spend the gift card on a $20.00 book: tax ($1.00) IS charged on the goods when spent.
    let spendCart = sale.addItem(sale.emptyCart(), {
      sku: "ITEM.1", isbn: BOOK_ISBN, barcode: null, title: "A Quiet Harbour", unit_cents: 2000, tax_class: "book",
    });
    spendCart = sale.addStoredValueTender(spendCart, cardTender(ctx, gcSlip.code!, 2100));
    const { doc: spendSale } = finishSale(ctx, spendCart);
    expect(spendSale.totals.tax_cents).toBe(100);
    expect(getAccount(ctx, gcId).balance_cents).toBe(5400);

    // Books record the $75.00 gift card sales/top-ups as stored_value_issue (NOT revenue).
    const journal = (await buildJournal(ctx, DAY, false)).batch;
    expect(journal.totals.balanced).toBe(true);
    expect(batchLines(journal)).toContain("stored_value_issue credit 75.00");
    expect(batchLines(journal)).toContain("stored_value_redeem debit 21.00");
    expect(batchLines(journal)).toContain("revenue credit 40.00"); // only the two $20 books, not the gift cards!
  });

  it("Rule 3: spends stored value for part of a sale alongside card and cash in exact cents, rounding only cash", () => {
    const ctx = makeStore();
    const { slip } = sellGiftCard(ctx, 2000, "card");

    // $10.03 standard item in NS (14% HST = $1.40) => $11.43 total.
    // Pay $4.00 gift card + $5.00 card = $9.00; $2.43 cash remainder rounds to $2.45 (+2 cents).
    let cart = sale.addItem(sale.emptyCart(), {
      sku: null, isbn: null, barcode: null, title: "Canvas Tote", unit_cents: 1003, tax_class: "standard",
    });
    cart = sale.addStoredValueTender(cart, cardTender(ctx, slip.code!, 400));
    cart = sale.addStandaloneCardTender(cart, 500, "CARD-1");
    cart = sale.addCashTender(cart, 500);
    const { doc, res } = finishSale(ctx, cart);
    expect(res.status).toBe(201);
    expect(doc.totals.total_cents).toBe(1143);
    expect(doc.totals.cash_rounding_cents).toBe(2);
    expect(doc.change_cents).toBe(255);
    expect(getAccount(ctx, slip.account_id).balance_cents).toBe(1600);

    // Pure stored value pays exact $11.43 with 0 cash rounding.
    let exactCart = sale.addItem(sale.emptyCart(), {
      sku: null, isbn: null, barcode: null, title: "Canvas Tote", unit_cents: 1003, tax_class: "standard",
    });
    exactCart = sale.addStoredValueTender(exactCart, cardTender(ctx, slip.code!, 1143));
    const { doc: exactDoc } = finishSale(ctx, exactCart);
    expect(exactDoc.totals.cash_rounding_cents).toBe(0);
    expect(getAccount(ctx, slip.account_id).balance_cents).toBe(457);
  });

  it("Rule 4: allows any staff to sell/take/look up, and flags manual adds and corrections", () => {
    const ctx = makeStore();
    const robin = as(ctx, ROBIN);
    const sam = as(ctx, SAM);

    // Associate can sell, look up, and create a customer.
    const { slip } = sellGiftCard(robin, 2000, "cash");
    expect(lookupStoredValue(robin, { code: slip.code! }).account.balance_cents).toBe(2000);
    const pat = createCustomer(robin, { name: "Pat Example" }).body.customer;

    // Associate cannot replace a card or read admin lists.
    expect(() => replaceGiftCard(robin, slip.account_id, { command_id: "r1", reason: "Lost" }))
      .toThrow(expect.objectContaining({ status: 409, code: "manager_required" }));
    expect(() => listAccounts(robin)).toThrow(expect.objectContaining({ status: 403 }));
    expect(() => listFlaggedEntries(robin)).toThrow(expect.objectContaining({ status: 403 }));

    // Unbacked value and balance corrections need a reason; both are flagged and visible.
    const promo = issueManualStoredValue(sam, {
      command_id: "m1", kind: "store_credit", customer_id: pat.source_id, amount_cents: 1500, reason: "Reading club prize",
    });
    expect(promo.status).toBe(201);
    expect(promo.body.entry.flagged).toBe(true);

    const adj = adjustStoredValue(sam, slip.account_id, {
      command_id: "a1", delta_cents: -500, reason: "Duplicate load correction",
    });
    expect(adj.status).toBe(201);
    expect(adj.body.entry.flagged).toBe(true);
    expect(adj.body.account.balance_cents).toBe(1500);

    // Blank reason refused.
    expect(() => adjustStoredValue(sam, slip.account_id, { command_id: "a2", delta_cents: 100, reason: "   " }))
      .toThrow(expect.objectContaining({ status: 422 }));

    const summary = storedValueSummary(sam);
    expect(summary.flagged_count).toBe(2);
    expect(summary.total_owed_cents).toBe(3000);
    expect(listFlaggedEntries(sam).items.map((e) => [e.delta_cents, e.reason, e.actor_name])).toEqual([
      [-500, "Duplicate load correction", SAM.name],
      [1500, "Reading club prize", SAM.name],
    ]);
  });

  it("Rule 5: returns stored value first, returns unused gift cards as paid, never over balance, and allows store credit choice", () => {
    const ctx = makeStore();
    const robin = as(ctx, ROBIN);
    const sam = as(ctx, SAM);
    const pat = createCustomer(robin, { name: "Pat Example" }).body.customer;

    // 1. Mixed sale: $20 book ($21.00) paid $15.00 gift card + $6.00 cash.
    const { slip: gc1 } = sellGiftCard(robin, 3000, "cash");
    let mixed = sale.addItem(sale.emptyCart(), {
      sku: "ITEM.1", isbn: BOOK_ISBN, barcode: null, title: "A Quiet Harbour", unit_cents: 2000, tax_class: "book",
    });
    mixed = sale.addStoredValueTender(mixed, cardTender(robin, gc1.code!, 1500));
    mixed = sale.addCashTender(mixed, 600);
    const { doc: mixedSale } = finishSale(robin, mixed);

    // With refund approval on, an associate may not give $21.00 all in cash unapproved.
    writeSetting(ctx, "approvals.refunds", true);
    expect(() =>
      postRefund(robin, mixedSale, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [{ kind: "cash", amount_cents: 2100 }]),
    ).toThrow(expect.objectContaining({ status: 409, code: "approval_needed" }));
    writeSetting(ctx, "approvals.refunds", false);

    // Associate returning $15.00 to GC + $6.00 cash succeeds.
    const mixedRefund = postRefund(
      robin,
      mixedSale,
      [{ line_id: "L1", quantity: 1, restock_quantity: 1 }],
      [
        { kind: "stored_value", amount_cents: 1500, original_tender_index: 1 },
        { kind: "cash", amount_cents: 600 },
      ],
    );
    expect(mixedRefund.status).toBe(201);
    expect(getAccount(ctx, gc1.account_id).balance_cents).toBe(3000);

    // 2. Unused gift card bought by cash returns to cash; balance drops to 0.
    const { doc: gcCashSale, slip: gcCash } = sellGiftCard(robin, 2500, "cash");
    const gcCashReturn = postRefund(
      robin,
      gcCashSale,
      [{ line_id: "L1", quantity: 1, restock_quantity: 0 }],
      [{ kind: "cash", amount_cents: 2500 }],
      "Customer changed mind on gift card",
    );
    expect(gcCashReturn.status).toBe(201);
    expect(getAccount(ctx, gcCash.account_id).balance_cents).toBe(0);

    // 3. Unused gift card bought by card returns to card (cash needs approval while the setting is on).
    const { doc: gcCardSale, slip: gcCard } = sellGiftCard(robin, 4000, "card");
    writeSetting(ctx, "approvals.refunds", true);
    expect(() =>
      postRefund(robin, gcCardSale, [{ line_id: "L1", quantity: 1, restock_quantity: 0 }], [{ kind: "cash", amount_cents: 4000 }]),
    ).toThrow(expect.objectContaining({ status: 409, code: "approval_needed" }));
    writeSetting(ctx, "approvals.refunds", false);
    expect(
      postRefund(
        robin,
        gcCardSale,
        [{ line_id: "L1", quantity: 1, restock_quantity: 0 }],
        [{ kind: "card", amount_cents: 4000, approval_ref: "GC-REF", terminal: "standalone" }],
      ).status,
    ).toBe(201);
    expect(getAccount(ctx, gcCard.account_id).balance_cents).toBe(0);

    // 4. Partially used gift card cannot be returned for more than is left (or after spend).
    const { doc: gcUsedSale, slip: gcUsed } = sellGiftCard(robin, 5000, "card");
    let spend = sale.addItem(sale.emptyCart(), {
      sku: "ITEM.1", isbn: BOOK_ISBN, barcode: null, title: "A Quiet Harbour", unit_cents: 2000, tax_class: "book",
    });
    spend = sale.addStoredValueTender(spend, cardTender(robin, gcUsed.code!, 2100));
    finishSale(robin, spend);
    expect(() =>
      postRefund(
        sam,
        gcUsedSale,
        [{ line_id: "L1", quantity: 1, restock_quantity: 0 }],
        [{ kind: "card", amount_cents: 5000, approval_ref: "OVER", terminal: "standalone" }],
      ),
    ).toThrow(expect.objectContaining({ status: 409, code: "gift_card_used" }));

    // 5. Any customer may choose store credit on a cash or card purchase return.
    let cardBook = sale.addItem(sale.emptyCart(), {
      sku: "ITEM.1", isbn: BOOK_ISBN, barcode: null, title: "A Quiet Harbour", unit_cents: 2000, tax_class: "book",
    });
    cardBook = sale.addStandaloneCardTender(cardBook, 2100, "BOOK-CARD");
    const { doc: cardBookSale } = finishSale(robin, cardBook);
    expect(
      postRefund(
        robin,
        cardBookSale,
        [{ line_id: "L1", quantity: 1, restock_quantity: 1 }],
        [{ kind: "stored_value", amount_cents: 2100, customer_id: pat.source_id }],
      ).status,
    ).toBe(201);
    expect(getCustomer(ctx, pat.source_id).store_credit_cents).toBe(2100);
  });

  it("Rule 6: rate-limits wrong code guesses, never leaks full codes, and replaces lost cards cleanly", async () => {
    const ctx = makeStore();
    const robin = as(ctx, ROBIN);
    const sam = as(ctx, SAM);
    const { doc: saleDoc, slip } = sellGiftCard(robin, 4500, "card");
    const fullCode = slip.code!;
    expect(fullCode).toMatch(/^[0-9A-HJ-NP-TV-Z]{4}(?:-[0-9A-HJ-NP-TV-Z]{4}){3}$/);

    // Full code never appears in account list, detail, sales lookup, error messages, or backup export.
    const serialized = JSON.stringify([
      listAccounts(sam),
      getAccount(sam, slip.account_id),
      lookupSaleForRefund(robin, { receipt_number: saleDoc.receipt_number }),
      Buffer.concat((await exportBackup(ctx)).chunks).toString("utf8"),
    ]);
    expect(serialized).not.toContain(fullCode);
    expect(serialized).not.toContain(fullCode.replaceAll("-", ""));

    // Rate-limit wrong guesses: 5 wrong tries -> 404 (never echoing guessed code), 6th -> 429 with Retry-After.
    const badGuess = "AAAA-BBBB-CCCC-DDDD";
    for (let i = 0; i < 5; i += 1) {
      let caught: unknown;
      try { lookupStoredValue(robin, { code: badGuess }); } catch (err) { caught = err; }
      expect(caught).toMatchObject({ status: 404 });
      expect((caught as Error).message).not.toContain(badGuess);
    }
    expect(() => lookupStoredValue(robin, { code: fullCode })).toThrow(
      expect.objectContaining({ status: 429, code: "too_many_attempts", retryAfterSeconds: expect.any(Number) }),
    );

    // After the 15-minute window passes, lookup works again.
    ctx.at("2026-12-21T15:16:00.000Z");
    expect(lookupStoredValue(robin, { code: fullCode }).account.balance_cents).toBe(4500);

    // Spend $21.00 on a book using the card, then lose & replace the card.
    let bookCart = sale.addItem(sale.emptyCart(), {
      sku: "ITEM.1", isbn: BOOK_ISBN, barcode: null, title: "A Quiet Harbour", unit_cents: 2000, tax_class: "book",
    });
    bookCart = sale.addStoredValueTender(bookCart, cardTender(robin, fullCode, 2100));
    const { doc: bookSale } = finishSale(robin, bookCart);
    expect(getAccount(ctx, slip.account_id).balance_cents).toBe(2400);

    const replaced = replaceGiftCard(sam, slip.account_id, { command_id: "rep-1", reason: "Lost wallet" });
    expect(replaced.status).toBe(201);
    const newCode = replaced.body.slip.code!;
    expect(newCode).not.toBe(fullCode);
    expect(replaced.body.old_account).toMatchObject({ status: "replaced", balance_cents: 0, replaced_by: replaced.body.new_account.id });
    expect(replaced.body.new_account).toMatchObject({ status: "active", balance_cents: 2400, replaces_id: slip.account_id });

    // Old code stops working immediately; new code works.
    expect(() => lookupStoredValue(robin, { code: fullCode })).toThrow(expect.objectContaining({ status: 409, code: "card_replaced" }));
    expect(lookupStoredValue(robin, { code: newCode }).account.balance_cents).toBe(2400);

    // Returning the book bought with the lost card follows the replacement chain onto the new active card!
    expect(
      postRefund(
        robin,
        bookSale,
        [{ line_id: "L1", quantity: 1, restock_quantity: 1 }],
        [{ kind: "stored_value", amount_cents: 2100, original_tender_index: 0 }],
      ).status,
    ).toBe(201);
    expect(getAccount(ctx, replaced.body.new_account.id).balance_cents).toBe(4500);
    expect(getAccount(ctx, slip.account_id).balance_cents).toBe(0);
  });

  it("Rule 7: ties store credit to named customers, integrates migration store_credit imports, and blocks unnamed customers", async () => {
    const ctx = makeStore();
    // Unnamed customer in `customers` table cannot receive store credit.
    ctx.sql.run("INSERT INTO customers (source_id, name) VALUES ('C-BLANK', NULL)");
    expect(() =>
      issueManualStoredValue(as(ctx, SAM), {
        command_id: "no-name", kind: "store_credit", customer_id: "C-BLANK", amount_cents: 500, reason: "Test",
      }),
    ).toThrow(expect.objectContaining({ status: 422, code: "customer_name_required" }));

    // Create & search customers via indexed lookups (NodeSqlDriver fails any full scan!).
    const c1 = createCustomer(ctx, { command_id: "cust-1", name: "Jordan Example", email: "jordan@example.com" });
    expect(c1.status).toBe(201);
    expect(createCustomer(ctx, { command_id: "cust-1", name: "Jordan Example", email: "jordan@example.com" }).status).toBe(200);
    expect(listCustomers(ctx, { query: "Jor" }).items.map((c) => c.source_id)).toEqual([c1.body.customer.source_id]);
    expect(listCustomers(ctx, { query: "jor" }).items.map((c) => c.source_id)).toEqual([c1.body.customer.source_id]);
    expect(listCustomers(ctx, { query: "JORDAN@EXAMPLE.COM" }).items.map((c) => c.source_id)).toEqual([c1.body.customer.source_id]);

    // Importing store_credit via @endpaper/migration lands in the unified ledger and respects live spends.
    const form = new FormData();
    form.set("customers", new File(["Customer ID,Name,Email\nMIG-1,Morgan Example,morgan@example.com\n"], "customers.csv"));
    form.set("store_credit", new File(["Customer ID,Balance\nMIG-1,17.50\n"], "credit.csv"));
    const preview = await previewImport(ctx, form);
    await applyImport(ctx, { plan_id: preview.plan_id });

    expect(getCustomer(ctx, "MIG-1").store_credit_cents).toBe(1750);
    expect(storedValueSummary(ctx).store_credit.balance_cents).toBe(1750);
    expect((await importSink(ctx).readSnapshot()).store_credit).toEqual([{ customer: "MIG-1", balance_cents: 1750 }]);

    // Preview a second import overwriting MIG-1's balance, then spend $5.00 at the till before apply -> refused!
    const form2 = new FormData();
    form2.set("store_credit", new File(["Customer ID,Balance\nMIG-1,25.00\n"], "credit.csv"));
    form2.set("allow_existing_balances", "on");
    const preview2 = await previewImport(ctx, form2);
    const scAcc = lookupStoredValue(ctx, { customer_id: "MIG-1" }).account;
    let spend = sale.addItem(sale.emptyCart(), {
      sku: null, isbn: null, barcode: null, title: "Bookmark", unit_cents: 500, tax_class: "zero",
    });
    spend = sale.addStoredValueTender(spend, makeStoredValueTender(scAcc, 500));
    finishSale(ctx, spend);
    await expect(applyImport(ctx, { plan_id: preview2.plan_id })).rejects.toMatchObject({ status: 409, code: "snapshot_changed" });
    expect(getCustomer(ctx, "MIG-1").store_credit_cents).toBe(1250);
  });

  it("Rule 8: balances stored value in books, flags filed days on late changes, and counts only cash in the drawer", async () => {
    const ctx = makeStore("QC");
    const drawer = openDrawer(ctx, { command_id: "d-open", register_id: "T1", at: START, opening_cents: 10_000 }).body.drawer;
    const pat = createCustomer(ctx, { name: "Pat Example" }).body.customer;

    // 1. Sell $25.00 gift card ($10.00 card + $15.00 cash). Drawer gets ONLY $15.00 cash.
    let buyGc = sale.addGiftCardLine(sale.emptyCart(), 2500);
    buyGc = sale.addStandaloneCardTender(buyGc, 1000, "GC-C");
    buyGc = sale.addCashTender(buyGc, 1500);
    const { res: gcRes } = finishSale(ctx, buyGc, { province: "QC" });
    const gcSlip = gcRes.body.issued_cards![0]!;
    const gcId = gcSlip.account_id;

    // 2. Spend $21.52 of gift card + $10.00 cash on $30.02 books ($31.52 with 5% QC GST).
    // Wait: $30.02 * 5% = $1.50 => total $31.52. Pay $21.52 GC + $10.00 cash (exact, $0 rounding).
    let bookCart = sale.addItem(sale.emptyCart(), {
      sku: null, isbn: null, barcode: null, title: "Roman", unit_cents: 3002, tax_class: "book",
    });
    bookCart = sale.addStoredValueTender(bookCart, cardTender(ctx, gcSlip.code!, 2152));
    bookCart = sale.addCashTender(bookCart, 1000);
    const { doc: bookSale } = finishSale(ctx, bookCart, { province: "QC" });
    expect(getAccount(ctx, gcId).balance_cents).toBe(348); // $3.48 left!

    // 3. Refund book to store credit ($31.52 -> Pat's store credit; $0 cash out of drawer).
    postRefund(
      ctx,
      bookSale,
      [{ line_id: "L1", quantity: 1, restock_quantity: 0 }],
      [{ kind: "stored_value", amount_cents: 3152, customer_id: pat.source_id }],
    );

    // Drawer expected cash: $100 opening + $15 (GC sale cash part) + $10 (book sale cash part) = $125.00.
    expect(getDrawer(ctx, drawer.id).expected_cents).toBe(12_500);

    // File the day's journal.
    const firstBatch = (await buildJournal(ctx, DAY, false)).batch;
    expect(firstBatch.totals.balanced).toBe(true);
    expect((await verifyPostingBatch(firstBatch)).ok).toBe(true);
    await fileJournal(ctx, { date: DAY, reason: "End of day", command_id: "file-1", confirm_provisional: true });

    // 4. Late manual adjustment (+$5.00) and Quebec small-balance cash-out ($3.48 -> $3.50 cash) on the filed day!
    adjustStoredValue(as(ctx, SAM), getCustomer(ctx, pat.source_id).store_credit_account_id!, {
      command_id: "late-adj", delta_cents: 500, reason: "Late correction",
    });
    cashOutSmallBalance(ctx, gcId, { command_id: "qc-out", register_id: "T1", code: gcSlip.code! });

    // Cash drawer now reflects the $3.50 cash paid out ($125.00 - $3.50 = $121.50).
    expect(getDrawer(ctx, drawer.id).expected_cents).toBe(12_150);
    expect(closeDrawer(ctx, drawer.id, { command_id: "d-close", at: START, counted_cents: 12_150, left_cents: 10_000 }).body.drawer.difference_cents).toBe(0);

    // Next day: filed day is listed under "file again" (lateDays), and new revision balances!
    ctx.at("2026-12-22T15:00:00.000Z");
    expect(lateDays(ctx).map((d) => d.date)).toEqual([DAY]);
    const revised = (await buildJournal(ctx, DAY, false)).batch;
    expect(revised.totals.balanced).toBe(true);
    expect((await verifyPostingBatch(revised)).ok).toBe(true);
    expect(batchLines(revised)).toContain("stored_value_adjustment debit 5.00");
    expect(batchLines(revised)).toContain("rounding debit 0.02");

    // Filing aborts if stored value changes concurrently while the journal is being built.
    const filing = fileJournal(ctx, { date: DAY, reason: "Revision 2", command_id: "file-race" });
    ctx.at(START);
    adjustStoredValue(as(ctx, SAM), getCustomer(ctx, pat.source_id).store_credit_account_id!, {
      command_id: "race-adj", delta_cents: 100, reason: "Concurrent",
    });
    await expect(filing).rejects.toMatchObject({ code: "stored_value_changed" });
  });

  it("lists a filed day to be filed again for each correction or cash-out, even in the filing's own millisecond", async () => {
    const ctx = makeStore("QC");
    const sam = as(ctx, SAM);
    const { slip } = sellGiftCard(ctx, 400, "cash", "QC");
    const nextDay = "2026-12-22T15:00:00.000Z";
    const changes = [
      () => issueManualStoredValue(sam, { command_id: "late-issue", kind: "gift_card", amount_cents: 100, reason: "r" }),
      () => adjustStoredValue(sam, slip.account_id, { command_id: "late-adj", delta_cents: 100, reason: "r" }),
      () => cashOutSmallBalance(sam, slip.account_id, { command_id: "late-out", register_id: "T1", code: slip.code! }),
    ];
    for (const [i, change] of changes.entries()) {
      ctx.at(START);
      await fileJournal(ctx, { date: DAY, reason: "End of day", command_id: `file-${i}`, confirm_provisional: true });
      ctx.at(nextDay);
      expect(lateDays(ctx)).toEqual([]);
      // The same millisecond as the filing.
      ctx.at(START);
      change();
      ctx.at(nextDay);
      expect(lateDays(ctx)).toEqual([{ date: DAY, since: START, sales: false, refunds: false, drawer: false, stored_value: true }]);
      expect(attention(ctx).items.filter((item) => item.kind === "books_changed").map((item) => item.title))
        .toEqual([`Gift card or store credit balances changed for ${DAY} after it was filed`]);
    }
  });

  it("takes a filed day off the list when filing finds that late stored-value corrections cancelled out", async () => {
    const ctx = makeStore();
    const sam = as(ctx, SAM);
    const { slip } = sellGiftCard(ctx, 1000, "cash");
    const file = (command_id: string) => fileJournal(ctx, { date: DAY, reason: "End of day", command_id, confirm_provisional: true });
    await file("first");
    adjustStoredValue(sam, slip.account_id, { command_id: "up", delta_cents: 500, reason: "r" });
    adjustStoredValue(sam, slip.account_id, { command_id: "down", delta_cents: -500, reason: "r" });
    ctx.at("2026-12-22T15:00:00.000Z");
    expect(lateDays(ctx).map((d) => d.date)).toEqual([DAY]);
    expect(await journalDay(ctx, DAY, { draft: true, revision: null })).toMatchObject({ changed_since_filed: false, listed_to_file_again: true });
    await expect(file("again")).rejects.toMatchObject({ code: "nothing_changed" });
    expect(lateDays(ctx)).toEqual([]);
  });

  it("Rule 9: is safe to repeat and never silently brings spent stored value back on backup restore", async () => {
    const ctx = makeStore();
    const sam = as(ctx, SAM);
    const { doc: gcSale, slip } = sellGiftCard(ctx, 5000, "card");

    // Repeating the same sale returns 200 already_accepted without re-issuing or leaking full code.
    const replaySale = recordSale(ctx, gcSale.sale_id, new TextEncoder().encode(JSON.stringify(gcSale)));
    expect(replaySale.status).toBe(200);
    expect(replaySale.body.status).toBe("already_accepted");
    expect(replaySale.body.issued_cards![0]!.code).toBeUndefined();
    expect(replaySale.body.issued_cards![0]!.code_last4).toBe(slip.code_last4);
    expect(getAccount(ctx, slip.account_id).balance_cents).toBe(5000);

    // Take backup while GC-1 has $50.00.
    const backupBeforeSpend = await exportBackup(ctx);

    // Spend $50.00 on GC-1 (balance -> $0) AND issue a second gift card GC-2 ($20.00).
    let spend = sale.addItem(sale.emptyCart(), {
      sku: null, isbn: null, barcode: null, title: "Boxed Set", unit_cents: 5000, tax_class: "zero",
    });
    spend = sale.addStoredValueTender(spend, cardTender(ctx, slip.code!, 5000));
    finishSale(ctx, spend);
    const { slip: gc2 } = sellGiftCard(ctx, 2000, "cash");
    expect(getAccount(ctx, slip.account_id).balance_cents).toBe(0);
    expect(gc2.account_number).toBe("GC-2");

    // Restore the older backup onto the same store: must NOT silently bring spent $50.00 back!
    const restored = await restoreBackup(ctx, backupBeforeSpend.chunks, { confirm: "Northern Leaf Books" });
    expect(restored.stored_value_warning).toBeDefined();
    expect(restored.stored_value_warning!.total_revived_cents).toBe(5000);
    expect(restored.stored_value_warning!.revived_accounts).toMatchObject([
      {
        account_id: slip.account_id,
        account_number: "GC-1",
        balance_before_restore_cents: 0,
        balance_after_restore_cents: 5000,
        revived_cents: 5000,
      },
    ]);
    expect(restored.stored_value_warning!.missing_accounts).toMatchObject([
      { account_number: "GC-2", balance_before_restore_cents: 2000 },
    ]);

    // GC-1 is flagged and BLOCKED from being spent until a manager checks and resolves it.
    expect(getAccount(ctx, slip.account_id).restore_flagged).toBe(true);
    let spendAgain = sale.addItem(sale.emptyCart(), {
      sku: null, isbn: null, barcode: null, title: "Retry", unit_cents: 1000, tax_class: "zero",
    });
    spendAgain = sale.addStoredValueTender(spendAgain, {
      account_id: slip.account_id,
      account_number: "GC-1",
      stored_value_kind: "gift_card",
      code_last4: slip.code_last4,
      customer_name: null,
      amount_cents: 1000,
    });
    expect(() => finishSale(ctx, spendAgain)).toThrow(expect.objectContaining({ status: 409, code: "restore_review_required" }));

    // Restoring the same old backup a second time must NOT clear the restore flag.
    await restoreBackup(ctx, backupBeforeSpend.chunks, { confirm: "Northern Leaf Books" });
    expect(getAccount(ctx, slip.account_id).restore_flagged).toBe(true);

    // Owner cannot clear the warning while accounts are still restore-flagged.
    expect(() => acknowledgeRestoreWarning(ctx)).toThrow(expect.objectContaining({ status: 409, code: "restore_accounts_flagged" }));

    // Manager resolves the revived card (zeroing the already-spent $50.00), then owner acknowledges the warning.
    resolveRestoreFlag(sam, slip.account_id, {
      command_id: "res-1", delta_cents: -5000, reason: "Confirmed spent before restore",
    });
    expect(getAccount(ctx, slip.account_id)).toMatchObject({ balance_cents: 0, restore_flagged: false });
    expect(acknowledgeRestoreWarning(ctx)).toEqual({ ok: true });
    expect(storedValueSummary(ctx).restore_warning).toBeNull();

    // Counters never move back: next gift card is GC-3, never GC-2.
    expect(sellGiftCard(ctx, 1000, "cash").slip.account_number).toBe("GC-3");

    // Restoring onto a fresh/empty store with open balances still emits a plain warning.
    const fresh = { ...makeStore(), tenant_id: "tenant_other" };
    const freshRestore = await restoreBackup(fresh, backupBeforeSpend.chunks, { confirm: "Northern Leaf Books from another store" });
    expect(freshRestore.stored_value_warning?.message).toMatch(/spent after this backup/i);
  });

  it("Rule 10: allows small-balance cash payout (<= $5.00) in Quebec only and refuses above $5.00 or in other provinces", () => {
    // Non-Quebec store (NS): always refused.
    const ns = makeStore("NS");
    const { slip: nsGc } = sellGiftCard(ns, 400, "cash", "NS");
    expect(() => cashOutSmallBalance(ns, nsGc.account_id, { command_id: "ns-1", register_id: "T1", code: nsGc.code! }))
      .toThrow(expect.objectContaining({ status: 409, code: "cash_out_not_allowed" }));

    // Quebec store: $5.01 refused; any staff may pay out $5.00 or less (5-cent rounded), however the card was paid for.
    const qc = makeStore("QC");
    const qcRobin = as(qc, ROBIN);
    const { slip: over } = sellGiftCard(qcRobin, 501, "card", "QC");
    expect(() => cashOutSmallBalance(qcRobin, over.account_id, { command_id: "qc-over", register_id: "T1", code: over.code! }))
      .toThrow(expect.objectContaining({ status: 409, code: "balance_above_limit" }));

    const { slip: unusedCard } = sellGiftCard(qcRobin, 500, "card", "QC");
    expect(cashOutSmallBalance(qcRobin, unusedCard.account_id, { command_id: "qc-unused", register_id: "T1", code: unusedCard.code! }).body.cash_paid_cents)
      .toBe(500);

    // Buy a $25.00 card with cash, spend $21.53 on a book (leaving $3.47), then cash out $3.47 -> $3.45.
    const { slip: small } = sellGiftCard(qcRobin, 2500, "cash", "QC");
    let spendQc = sale.addItem(sale.emptyCart(), {
      sku: null, isbn: null, barcode: null, title: "Roman", unit_cents: 2050, tax_class: "book",
    });
    // $20.50 + 5% QC GST ($1.03) = $21.53 -> leaves $3.47 -> rounds to $3.45 (-2 cents)
    spendQc = sale.addStoredValueTender(spendQc, cardTender(qcRobin, small.code!, 2153));
    finishSale(qcRobin, spendQc, { province: "QC" });
    expect(getAccount(qc, small.account_id).balance_cents).toBe(347);
    const paid = cashOutSmallBalance(qcRobin, small.account_id, { command_id: "qc-ok", register_id: "T1", code: small.code! });
    expect(paid.status).toBe(201);
    expect(paid.body).toMatchObject({ exact_cents: 347, cash_paid_cents: 345, cash_rounding_cents: -2 });
    expect(getAccount(qc, small.account_id).balance_cents).toBe(0);
    // Replaying the same command_id is idempotent.
    expect(cashOutSmallBalance(qcRobin, small.account_id, { command_id: "qc-ok", register_id: "T1", code: small.code! }).status).toBe(200);
    // Cash paid with no open drawer is visible in uncounted cash.
    expect(uncountedCash(qc, DAY).items).toContainEqual(expect.objectContaining({ cash_cents: -345, receipt_number: small.account_number }));
  });
});

describe("stored value approval", () => {
  const needed = expect.objectContaining({ status: 409, code: "approval_needed" });
  const grant = (ctx: TestTenant, allowed: 0 | 1) => ctx.sql.run(
    "INSERT INTO staff_permissions (staff_id, permission, allowed) VALUES (?, 'may_approve', ?) ON CONFLICT (staff_id, permission) DO UPDATE SET allowed = excluded.allowed",
    ROBIN.id, allowed,
  );
  const add = (ctx: TestTenant, id: string) =>
    issueManualStoredValue(ctx, { command_id: id, kind: "gift_card", amount_cents: 1000, reason: "Promo" }).body;
  const fix = (ctx: TestTenant, account: string, id: string) =>
    adjustStoredValue(ctx, account, { command_id: id, delta_cents: -100, reason: "Fix" }).body;
  const by = ({ id, name }: Actor) => ({ id, name });
  const store = (on: boolean) => {
    const ctx = makeStore();
    if (on) writeSetting(ctx, "approvals.stored_value", true);
    return { ctx, robin: as(ctx, ROBIN), sam: as(ctx, SAM) };
  };

  it("lets any cashier add and correct value while the setting is off, and records no approver", () => {
    const { ctx, robin } = store(false);
    const added = add(robin, "i1");
    expect(added.entry).toMatchObject({ actor_id: ROBIN.id, flagged: true });
    expect(added.entry).not.toHaveProperty("approved_by");
    const fixed = fix({ ...robin, approver: () => SAM }, added.account.id, "a1");
    expect(fixed.account.balance_cents).toBe(900);
    expect(fixed.entry).not.toHaveProperty("approved_by");
    expect(getAccount(ctx, added.account.id).entries.map((e) => e.approved_by)).toEqual([undefined, undefined]);
  });

  it("asks for approval once the setting is on, and records who gave it", () => {
    const { ctx, robin, sam } = store(true);
    expect(() => add(robin, "i1")).toThrow(needed);
    expect(storedValueSummary(ctx).total_owed_cents).toBe(0);
    const own = add(sam, "i2");
    expect(own.entry.approved_by).toEqual(by(SAM));
    expect(() => fix(robin, own.account.id, "a1")).toThrow(needed);
    expect(fix(sam, own.account.id, "a2").entry.approved_by).toEqual(by(SAM));

    const held = { ...robin, approver: () => SAM };
    expect(add(held, "i3").entry).toMatchObject({ actor_id: ROBIN.id, approved_by: by(SAM) });
    const fixed = fix(held, own.account.id, "a3");
    expect(fixed.entry).toMatchObject({ actor_id: ROBIN.id, approved_by: by(SAM) });
    // A repeat answers from the record, with the approver it was stored with.
    expect(fix(robin, own.account.id, "a3").entry.approved_by).toEqual(by(SAM));
  });

  it("reads a cashier's permission when it writes", () => {
    const { ctx, robin } = store(true);
    grant(ctx, 1);
    const added = add(robin, "i1");
    expect(added.entry.approved_by).toEqual(by(ROBIN));
    expect(fix(robin, added.account.id, "a1").entry.approved_by).toEqual(by(ROBIN));
    grant(ctx, 0);
    expect(() => add(robin, "i2")).toThrow(needed);
    expect(() => fix(robin, added.account.id, "a2")).toThrow(needed);
    expect(getAccount(ctx, added.account.id).balance_cents).toBe(900);
  });
});

describe("till-level attacks", () => {
  it("Quebec cash-out owes the balance to any cashier, card money included and with drawer approval on", () => {
    const qc = makeStore("QC");
    writeSetting(qc, "approvals.stored_value", true);
    writeSetting(qc, "approvals.drawer", true);
    const robin = as(qc, ROBIN);
    const cashOut = (card: { account_id: string; code?: string }) =>
      cashOutSmallBalance(robin, card.account_id, { command_id: next("co"), register_id: "T1", code: card.code! });

    const { slip: used } = sellGiftCard(robin, 500, "card", "QC");
    expect(cashOut(used).body).toMatchObject({ status: "accepted", exact_cents: 500 });

    // A replacement of a card-bought card is paid out too, but only against its own code.
    const { slip: lost } = sellGiftCard(robin, 500, "card", "QC");
    const fresh = replaceGiftCard(as(qc, SAM), lost.account_id, { command_id: next("rep"), reason: "Lost card" }).body;
    expect(() => cashOut({ account_id: fresh.slip.account_id, code: lost.code! })).toThrow(expect.objectContaining({ code: "card_code_required" }));
    expect(cashOut(fresh.slip).status).toBe(201);
  });

  it("counts wrong card codes on the cash-out route towards the rate limit", () => {
    const qc = makeStore("QC");
    const robin = as(qc, ROBIN);
    const { slip } = sellGiftCard(robin, 500, "cash", "QC");
    const guess = (code: string) =>
      cashOutSmallBalance(robin, slip.account_id, { command_id: next("guess"), register_id: "T1", code });
    for (let i = 0; i < 5; i += 1) {
      expect(() => guess("AAAA-BBBB-CCCC-DDDD")).toThrow(expect.objectContaining({ status: 409, code: "card_code_required" }));
    }
    expect(() => guess(slip.code!)).toThrow(expect.objectContaining({ status: 429, code: "too_many_attempts" }));
  });

  it("flags spent store credit revived by restoring a pre-upgrade backup after the customer set changed", async () => {
    const sql = new Sql(new NodeSqlDriver());
    sql.run("CREATE TABLE schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)");
    for (const statements of MIGRATIONS.slice(0, 9)) for (const statement of statements) sql.run(statement);
    sql.run("INSERT INTO schema_version (id, version) VALUES (1, 9)");
    const ctx = { ...testTenant({ now: START }), sql };
    writeSetting(ctx, "setup.profile", { store_name: "Northern Leaf Books", province: "NS", timezone: "America/Halifax" });
    const addCredit = (id: string, name: string) => {
      sql.run("INSERT INTO customers (source_id, name) VALUES (?, ?)", id, name);
      sql.run("INSERT INTO store_credit (customer, balance_cents) VALUES (?, 5000)", id);
    };
    addCredit("C-2", "Morgan Example");
    // Export stamps the current schema version, so re-stamp and re-sign the file as the V9 backup it stands for.
    const body = Buffer.concat((await exportBackup(ctx)).chunks).toString("utf8")
      .replace(/"schema_version":\d+/, "\"schema_version\":9")
      .replace(/\],"sha256":"[0-9a-f]{64}"\}\n$/, "");
    const preUpgrade = [new TextEncoder().encode(`${body}],"sha256":"${sha256Sync(body)}"}\n`)];
    addCredit("C-1", "Alex Example"); // Sorts first, so the upgrade numbers Morgan second.
    migrate(sql);
    const account = (id: string) => getCustomer(ctx, id).store_credit_account_id!;
    const alexBefore = account("C-1");
    adjustStoredValue(ctx, account("C-2"), { command_id: "spent", delta_cents: -5000, reason: "Spent at the till" });

    const { stored_value_warning: warning } = await restoreBackup(ctx, preUpgrade, { confirm: "Northern Leaf Books" });
    expect(getAccount(ctx, account("C-2"))).toMatchObject({ balance_cents: 5000, restore_flagged: true });
    expect(warning).toMatchObject({
      total_revived_cents: 5000,
      revived_accounts: [{ account_id: account("C-2") }],
      total_missing_cents: 5000,
      missing_accounts: [{ account_id: alexBefore }],
    });
  });

  it("Attack 1: spending the same balance twice at once from two tills lets only one succeed and never goes below zero", () => {
    const ctx = makeStore();
    const { slip } = sellGiftCard(ctx, 2100, "card");

    const buildAttempt = (register_id: string, sale_id: string) => {
      let cart = sale.addItem(sale.emptyCart(), {
        sku: "ITEM.1", isbn: BOOK_ISBN, barcode: null, title: "A Quiet Harbour", unit_cents: 2000, tax_class: "book",
      });
      cart = sale.addStoredValueTender(cart, cardTender(ctx, slip.code!, 2100));
      const built = sale.buildSale(cart, {
        sale_id, register_id, receipt_number: sale_id, sold_at: ctx.now(), store: profileFor("NS"),
      });
      if (!built.ok) throw new Error(built.error.kind);
      return built.sale;
    };

    const s1 = buildAttempt("T1", "race-1");
    const s2 = buildAttempt("T2", "race-2");

    expect(recordSale(ctx, s1.sale_id, new TextEncoder().encode(JSON.stringify(s1))).status).toBe(201);
    expect(() => recordSale(ctx, s2.sale_id, new TextEncoder().encode(JSON.stringify(s2))))
      .toThrow(expect.objectContaining({ status: 409, code: "insufficient_balance" }));
    expect(getAccount(ctx, slip.account_id).balance_cents).toBe(0);
    expect(ledgerBalance(ctx.sql, slip.account_id)).toBe(0);
    // Only 1 copy left the shelf (10 -> 9), not 2.
    expect(getItem(ctx.sql, BOOK_ISBN)!.on_hand).toBe(9);
  });

  it("Attack 2: trying every till path to get cash from a gift card bought by credit card fails (NS and QC)", () => {
    const ctx = makeStore("NS");
    const robin = as(ctx, ROBIN);

    // Buy a $50.00 gift card by credit card.
    const { doc: buySale, slip: gc1 } = sellGiftCard(robin, 5000, "card", "NS");

    // Path A: directly return the unused gift card for cash -> blocked while refund approval is on.
    writeSetting(ctx, "approvals.refunds", true);
    expect(() =>
      postRefund(robin, buySale, [{ line_id: "L1", quantity: 1, restock_quantity: 0 }], [{ kind: "cash", amount_cents: 5000 }]),
    ).toThrow(expect.objectContaining({ status: 409, code: "approval_needed" }));
    writeSetting(ctx, "approvals.refunds", false);

    // Path B: try small-balance cash-out -> blocked.
    expect(() => cashOutSmallBalance(robin, gc1.account_id, { command_id: "att-co", register_id: "T1", code: gc1.code! }))
      .toThrow(expect.objectContaining({ status: 409, code: "cash_out_not_allowed" }));

    // Path C: trying to buy another gift card using GC-1 is blocked at purchase time!
    let buyGc2 = sale.addGiftCardLine(sale.emptyCart(), 2500);
    buyGc2 = sale.addStoredValueTender(buyGc2, cardTender(robin, gc1.code!, 2500));
    expect(
      sale.buildSale(buyGc2, { sale_id: "att-gc2", register_id: "T1", receipt_number: "att-gc2", sold_at: ctx.now(), store: profileFor("NS") }),
    ).toEqual({ ok: false, error: { kind: "stored_value_cannot_buy_gift_card" } });

    // Path D: buy a $20 book ($21.00) with GC-1, then try to return the book for cash -> blocked while refund approval is on.
    let bookCart = sale.addItem(sale.emptyCart(), {
      sku: "ITEM.1", isbn: BOOK_ISBN, barcode: null, title: "A Quiet Harbour", unit_cents: 2000, tax_class: "book",
    });
    bookCart = sale.addStoredValueTender(bookCart, cardTender(robin, gc1.code!, 2100));
    const { doc: bookSale } = finishSale(robin, bookCart);
    writeSetting(ctx, "approvals.refunds", true);
    expect(() =>
      postRefund(robin, bookSale, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], [{ kind: "cash", amount_cents: 2100 }]),
    ).toThrow(expect.objectContaining({ status: 409, code: "approval_needed" }));
    writeSetting(ctx, "approvals.refunds", false);

    // Path E: try to return GC-1 itself now that it has been spent -> blocked.
    expect(() =>
      postRefund(
        robin,
        buySale,
        [{ line_id: "L1", quantity: 1, restock_quantity: 0 }],
        [{ kind: "card", amount_cents: 5000, approval_ref: "CLAW", terminal: "standalone" }],
      ),
    ).toThrow(expect.objectContaining({ status: 409, code: "gift_card_used" }));

    // Zero cash ever left the store!
    expect(uncountedCash(ctx, DAY).total_cents).toBe(0);

    // Quebec variant: buying a $100 card by credit card cannot be split into $5 cards. A $5 card bought by
    // credit card is still owed in cash on request, so an associate may pay it out.
    const qc = makeStore("QC");
    const qcRobin = as(qc, ROBIN);
    const { slip: qcBig } = sellGiftCard(qcRobin, 10_000, "card", "QC");
    const splitCart = sale.addStoredValueTender(sale.addGiftCardLine(sale.emptyCart(), 500), cardTender(qcRobin, qcBig.code!, 500));
    expect(
      sale.buildSale(splitCart, { sale_id: "qc-split", register_id: "T1", receipt_number: "qc-split", sold_at: qc.now(), store: profileFor("QC") }),
    ).toEqual({ ok: false, error: { kind: "stored_value_cannot_buy_gift_card" } });
    const { slip: qcSmall } = sellGiftCard(qcRobin, 500, "card", "QC");
    expect(cashOutSmallBalance(qcRobin, qcSmall.account_id, { command_id: "qc-att", register_id: "T1", code: qcSmall.code! }).status).toBe(201);
  });

  it("blocks adversarial review edge cases: code-less spend, multi-restore revival, zero-balance re-import, dead-card resolve, and indexed plans", async () => {
    const ctx = makeStore();
    const robin = as(ctx, ROBIN);
    const sam = as(ctx, SAM);

    // 1. Associate cannot enumerate gift cards by GC-N or spend a gift card without its lookup token.
    const { slip } = sellGiftCard(sam, 5000, "card");
    expect(() => getAccount(robin, slip.account_number)).toThrow(expect.objectContaining({ status: 403 }));
    const stolenCart = sale.addStoredValueTender(
      sale.addItem(sale.emptyCart(), { sku: null, isbn: null, barcode: null, title: "Book", unit_cents: 1000, tax_class: "zero" }),
      { account_id: slip.account_id, account_number: slip.account_number, stored_value_kind: "gift_card", code_last4: slip.code_last4, customer_name: null, amount_cents: 1000 },
    );
    expect(() => finishSale(robin, stolenCart)).toThrow(expect.objectContaining({ status: 409, code: "card_code_required" }));

    // A lookup token minted for Sam cannot be used by Robin, and cannot be reused after spending.
    const samLookup = lookupStoredValue(sam, { code: slip.code! });
    const crossActor = sale.addStoredValueTender(
      sale.addItem(sale.emptyCart(), { sku: null, isbn: null, barcode: null, title: "Book", unit_cents: 1000, tax_class: "zero" }),
      makeStoredValueTender(samLookup.account, 1000, samLookup.code_token),
    );
    expect(() => finishSale(robin, crossActor)).toThrow(expect.objectContaining({ status: 409, code: "card_code_required" }));
    expect(finishSale(sam, crossActor).res.status).toBe(201);
    expect(() => finishSale(sam, crossActor)).toThrow(expect.objectContaining({ status: 409, code: "card_code_required" }));

    // 2. Multi-restore Repro A (B0 -> issue -> B1 -> spend -> restore B0 -> restore B1) & Repro B (B0 $40 -> B1 $50 -> spend -> restore B1 -> restore B0).
    const rCtx = makeStore();
    const b0 = await exportBackup(rCtx);
    const { slip: gA } = sellGiftCard(rCtx, 4000, "card");
    const b40 = await exportBackup(rCtx);
    let tu = sale.addGiftCardLine(sale.emptyCart(), 1000, { account_id: gA.account_id, account_number: gA.account_number, code_last4: gA.code_last4 });
    tu = sale.addCashTender(tu, 1000);
    finishSale(rCtx, tu);
    const b50 = await exportBackup(rCtx);
    const spendAll = sale.addStoredValueTender(
      sale.addItem(sale.emptyCart(), { sku: null, isbn: null, barcode: null, title: "Box", unit_cents: 5000, tax_class: "zero" }),
      cardTender(rCtx, gA.code!, 5000),
    );
    finishSale(rCtx, spendAll);
    // Repro A: restore B0 (missing), then B50 -> MUST still be flagged!
    await restoreBackup(rCtx, b0.chunks, { confirm: "Northern Leaf Books" });
    const afterB50 = await restoreBackup(rCtx, b50.chunks, { confirm: "Northern Leaf Books" });
    expect(afterB50.stored_value_warning?.total_revived_cents).toBe(5000);
    expect(getAccount(rCtx, gA.account_id).restore_flagged).toBe(true);
    // Repro B: now restore B40 ($40 < $50) -> MUST stay flagged at $40!
    const afterB40 = await restoreBackup(rCtx, b40.chunks, { confirm: "Northern Leaf Books" });
    expect(afterB40.stored_value_warning?.total_revived_cents).toBe(4000);
    expect(getAccount(rCtx, gA.account_id)).toMatchObject({ balance_cents: 4000, restore_flagged: true });

    // 3. Re-importing the same store_credit CSV after spending the balance to $0 is blocked without allow_existing_balances.
    const iCtx = makeStore();
    const makeForm = () => {
      const f = new FormData();
      f.set("customers", new File(["Customer ID,Name,Email\nZ-1,Zoe Example,zoe@example.com\n"], "customers.csv"));
      f.set("store_credit", new File(["Customer ID,Balance\nZ-1,10.00\n"], "credit.csv"));
      return f;
    };
    const p1 = await previewImport(iCtx, makeForm());
    await applyImport(iCtx, { plan_id: p1.plan_id });
    const sc = lookupStoredValue(iCtx, { customer_id: "Z-1" }).account;
    finishSale(
      iCtx,
      sale.addStoredValueTender(
        sale.addItem(sale.emptyCart(), { sku: null, isbn: null, barcode: null, title: "Zero", unit_cents: 1000, tax_class: "zero" }),
        makeStoredValueTender(sc, 1000),
      ),
    );
    expect(getCustomer(iCtx, "Z-1").store_credit_cents).toBe(0);
    const p2 = await previewImport(iCtx, makeForm());
    expect(p2.findings.some((f) => f.code === "existing_balance")).toBe(true);
    expect(p2.counts.store_credit.create + p2.counts.store_credit.update).toBe(0);

    // 4. resolveRestoreFlag refuses replaced cards and unflagged active cards.
    const rep = replaceGiftCard(sam, slip.account_id, { command_id: "rep-dead", reason: "Lost" });
    expect(() => resolveRestoreFlag(sam, slip.account_id, { command_id: "bad-res-1", delta_cents: 500, reason: "Hack" }))
      .toThrow(expect.objectContaining({ status: 409, code: "card_replaced" }));
    expect(() => resolveRestoreFlag(sam, rep.body.new_account.id, { command_id: "bad-res-2", delta_cents: 500, reason: "Not flagged" }))
      .toThrow(expect.objectContaining({ status: 409, code: "not_restore_flagged" }));

    // 5. Filtered account lists & customer prefix search use indexes with no TEMP B-TREE.
    for (const filter of [
      {},
      { kind: "gift_card" as const },
      { open_only: true },
      { kind: "gift_card" as const, open_only: true },
      { restore_flagged: true },
      { kind: "gift_card" as const, restore_flagged: true },
    ]) {
      expect(Array.isArray(listAccounts(sam, filter).items)).toBe(true);
    }
    const planQueries = [
      "SELECT * FROM stored_value_accounts WHERE kind = 'gift_card' AND id < '~' ORDER BY id DESC LIMIT 50",
      "SELECT * FROM stored_value_accounts WHERE balance_cents > 0 AND id < '~' ORDER BY id DESC LIMIT 50",
      "SELECT * FROM stored_value_accounts WHERE restore_flagged = 1 AND id < '~' ORDER BY id DESC LIMIT 50",
      "SELECT source_id FROM customers WHERE name >= 'jor' COLLATE NOCASE AND name < 'jor\uffff' COLLATE NOCASE ORDER BY name COLLATE NOCASE, source_id LIMIT 50",
    ];
    for (const q of planQueries) {
      const details = ctx.sql.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${q}`).map((r) => r.detail).join(" | ");
      expect(details, q).not.toMatch(/TEMP B-TREE|SCAN /);
    }
  });
});

/** Repeatable PRNG for property testing. */
function prng(seed: number): (below: number) => number {
  let s = seed >>> 0;
  return (below) => {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((s / 2 ** 32) * below);
  };
}

describe("random invariant check across sales, top-ups, part payments, returns and corrections", () => {
  it.each([
    { seed: 1, province: "NS" as Province },
    { seed: 2, province: "ON" as Province },
    { seed: 3, province: "QC" as Province },
  ])("never lets any balance go below zero and keeps total owed = sold + given - spent (seed $seed, $province)", async ({ seed, province }) => {
    const pick = prng(seed);
    const ctx = makeStore(province);
    const sam = as(ctx, SAM);
    const drawer = openDrawer(ctx, { command_id: next("open"), register_id: "T1", at: START, opening_cents: 50_000 }).body.drawer;

    const customers = [
      createCustomer(ctx, { name: "Ada Example" }).body.customer.source_id,
      createCustomer(ctx, { name: "Ben Example" }).body.customer.source_id,
      createCustomer(ctx, { name: "Cam Example" }).body.customer.source_id,
    ];
    const activeCards = new Map<string, string>(); // account_id -> secret code
    const unusedCardSales: { doc: sale.SaleDocument; accountId: string; amount: number }[] = [];
    const refundableBookSales: sale.SaleDocument[] = [];

    // Ground-truth running counters!
    let sold = 0; // gift cards issued + topped up
    let given = 0; // refund credits + positive manual adjustments
    let spent = 0; // redemptions + unused card clawbacks + cash-outs + negative manual adjustments
    let drawerCashDelta = 0;
    let opsDone = { issue: 0, topUp: 0, partPay: 0, refund: 0, adjust: 0, replace: 0, cashOut: 0 };

    const activeAccounts = (): StoredValueAccount[] => {
      const ids: string[] = [...activeCards.keys()];
      for (const cid of customers) {
        const scId = getCustomer(ctx, cid).store_credit_account_id;
        if (scId) ids.push(scId);
      }
      return ids.map((id) => getAccount(ctx, id)).filter((a) => a.status === "active" && a.balance_cents > 0);
    };

    for (let step = 0; step < 120; step += 1) {
      const action = pick(100);
      if (action < 18) {
        // Sell a new gift card (cash or card).
        const amount = 500 + pick(4500);
        const payCash = pick(2) === 0;
        const { doc, slip } = sellGiftCard(ctx, amount, payCash ? "cash" : "card", province);
        activeCards.set(slip.account_id, slip.code!);
        unusedCardSales.push({ doc, accountId: slip.account_id, amount });
        sold += amount;
        if (payCash) drawerCashDelta += cashRound(amount);
        opsDone.issue += 1;
      } else if (action < 30 && activeCards.size > 0) {
        // Top up an existing active gift card.
        const cardId = [...activeCards.keys()][pick(activeCards.size)]!;
        const acc = getAccount(ctx, cardId);
        const amount = 200 + pick(2500);
        let cart = sale.addGiftCardLine(sale.emptyCart(), amount, {
          account_id: acc.id, account_number: acc.account_number, code_last4: acc.code_last4!,
        });
        const payCash = pick(2) === 0;
        cart = payCash ? sale.addCashTender(cart, cashRound(amount)) : sale.addStandaloneCardTender(cart, amount, "TU");
        finishSale(ctx, cart, { province });
        // Remove from unusedCardSales since another top-up happened? No, unused check allows top-ups, just remove if spent later.
        sold += amount;
        if (payCash) drawerCashDelta += cashRound(amount);
        opsDone.topUp += 1;
      } else if (action < 58) {
        // Buy books with partial or full stored value + optional card + optional cash!
        const unit = 400 + pick(2500);
        const qty = 1 + pick(2);
        let cart = sale.addItem(sale.emptyCart(), {
          sku: null, isbn: null, barcode: null, title: "Random Book", unit_cents: unit, tax_class: "book",
        }, qty);
        const total = sale.cartTotals(cart, province, DAY, "123456782RT0001").total_cents;
        let remaining = total;
        const candidates = activeAccounts();
        let svUsed = 0;
        if (candidates.length > 0 && pick(10) < 8) {
          const acc = candidates[pick(candidates.length)]!;
          const maxSpend = Math.min(acc.balance_cents, remaining);
          const spendAmt = pick(2) === 0 ? maxSpend : 1 + pick(maxSpend);
          const tender = acc.kind === "gift_card"
            ? cardTender(ctx, activeCards.get(acc.id)!, spendAmt)
            : makeStoredValueTender(acc, spendAmt);
          cart = sale.addStoredValueTender(cart, tender);
          remaining -= spendAmt;
          svUsed += spendAmt;
          // Mark any unused sale on that card as used.
          for (let i = unusedCardSales.length - 1; i >= 0; i -= 1) {
            if (unusedCardSales[i]!.accountId === acc.id) unusedCardSales.splice(i, 1);
          }
        }
        if (remaining > 0 && pick(2) === 0) {
          const cardAmt = pick(2) === 0 ? remaining : 1 + pick(remaining);
          cart = sale.addStandaloneCardTender(cart, cardAmt, "MIX-C");
          remaining -= cardAmt;
        }
        if (remaining > 0) {
          const cashDue = cashRound(remaining);
          cart = sale.addCashTender(cart, cashDue);
          drawerCashDelta += cashDue;
        }
        const { doc } = finishSale(ctx, cart, { province });
        refundableBookSales.push(doc);
        spent += svUsed;
        if (svUsed > 0 && svUsed < total) opsDone.partPay += 1;
      } else if (action < 78 && refundableBookSales.length > 0) {
        // Return a copy from a previous book sale (to original SV first, store credit, card, or cash).
        const idx = pick(refundableBookSales.length);
        const doc = refundableBookSales[idx]!;
        const state = lookupSaleForRefund(ctx, { receipt_number: doc.receipt_number });
        if (state.kind !== "found") continue;
        const line = state.lookup.refundable.lines[0]!;
        if (line.remaining_quantity === 0) {
          refundableBookSales.splice(idx, 1);
          continue;
        }
        const retQty = 1;
        // Pick refund total by checking single-copy refund amount:
        const retTotal = line.remaining_quantity === 1
          ? line.remaining_net_cents + line.remaining_tax_cents
          : Math.round((line.sold_net_cents * retQty) / line.sold_quantity) + Math.round((line.sold_tax_cents * retQty) / line.sold_quantity);
        // Use exact `computeRefund` via lookup: choose store credit OR original stored value first!
        const r = state.lookup.refundable;
        const tenders: RefundTenderInput[] = [];
        let left = 0;
        // Let's compute exact refund total cleanly using `computeRefund` from pos/refund:
        const prior = ctx.sql.all<{ body: string }>("SELECT body FROM refunds WHERE sale_id = ?", doc.sale_id)
          .map((row) => JSON.parse(row.body));
        const { computeRefund } = await import("@endpaper/pos/refund");
        const calc = computeRefund(doc, prior, [{ line_id: "L1", quantity: retQty, restock_quantity: 0 }]);
        if (!calc.ok) continue;
        left = calc.computed.total_cents;
        void retTotal;

        if (pick(2) === 0) {
          // Customer chooses store credit for the whole refund.
          const cid = customers[pick(customers.length)]!;
          tenders.push({ kind: "stored_value", amount_cents: left, customer_id: cid });
          given += left;
        } else {
          // Return stored value first, then card, then cash (within cash_part).
          const svNeed = Math.min(left, r.remaining_stored_value_cents);
          if (svNeed > 0 && r.stored_values.length > 0) {
            tenders.push({ kind: "stored_value", amount_cents: svNeed, original_tender_index: r.stored_values[0]!.tender_index });
            given += svNeed;
            left -= svNeed;
          }
          if (left > 0 && r.cards.length > 0 && r.cards[0]!.remaining_cents > 0) {
            const cardBack = Math.min(left, r.cards[0]!.remaining_cents);
            tenders.push({ kind: "card", amount_cents: cardBack, approval_ref: "R-CRD", terminal: "standalone", original_tender_index: r.cards[0]!.tender_index });
            left -= cardBack;
          }
          if (left > 0) {
            const cashAvail = Math.max(r.cash_part_cents - r.cash_refunded_exact_cents, 0);
            if (left <= cashAvail) {
              const cashOut = cashRound(r.cash_refunded_exact_cents + left) - r.cash_refunded_cents;
              tenders.push({ kind: "cash", amount_cents: cashOut });
              drawerCashDelta -= cashOut;
              left = 0;
            } else {
              // Remainder to customer store credit so associate stays within rules.
              const cid = customers[pick(customers.length)]!;
              tenders.push({ kind: "stored_value", amount_cents: left, customer_id: cid });
              given += left;
              left = 0;
            }
          }
        }
        expect(postRefund(ctx, doc, [{ line_id: "L1", quantity: retQty, restock_quantity: 0 }], tenders).status).toBe(201);
        opsDone.refund += 1;
      } else if (action < 84 && unusedCardSales.length > 0) {
        // Return an unused gift card back the way it was paid.
        const entry = unusedCardSales.splice(pick(unusedCardSales.length), 1)[0]!;
        const acc = getAccount(ctx, entry.accountId);
        if (acc.status !== "active" || acc.balance_cents < entry.amount) continue;
        const paidCard = entry.doc.tenders.find((t) => t.kind === "card");
        const tenders: RefundTenderInput[] = paidCard
          ? [{ kind: "card", amount_cents: entry.amount, approval_ref: "GC-R", terminal: "standalone" }]
          : [{ kind: "cash", amount_cents: cashRound(entry.amount) }];
        expect(postRefund(ctx, entry.doc, [{ line_id: "L1", quantity: 1, restock_quantity: 0 }], tenders).status).toBe(201);
        spent += entry.amount;
        if (!paidCard) drawerCashDelta -= cashRound(entry.amount);
        opsDone.refund += 1;
      } else if (action < 92) {
        // Manager manual adjustment (positive on new/existing, or negative within balance).
        const candidates = activeAccounts();
        if (candidates.length > 0 && pick(2) === 0) {
          const acc = candidates[pick(candidates.length)]!;
          const delta = pick(2) === 0 ? 1 + pick(1000) : -(1 + pick(acc.balance_cents));
          adjustStoredValue(sam, acc.id, { command_id: next("adj"), delta_cents: delta, reason: "Audit fix" });
          if (delta > 0) given += delta;
          else spent += -delta;
        } else {
          const cid = customers[pick(customers.length)]!;
          const amt = 100 + pick(1000);
          issueManualStoredValue(sam, { command_id: next("man"), kind: "store_credit", customer_id: cid, amount_cents: amt, reason: "Goodwill" });
          given += amt;
        }
        opsDone.adjust += 1;
      } else if (action < 96 && activeCards.size > 0) {
        // Lost card replacement (zero net change in liability!).
        const cardId = [...activeCards.keys()][pick(activeCards.size)]!;
        const res = replaceGiftCard(sam, cardId, { command_id: next("rep"), reason: "Lost card" });
        activeCards.delete(cardId);
        activeCards.set(res.body.new_account.id, res.body.slip.code!);
        for (let i = unusedCardSales.length - 1; i >= 0; i -= 1) {
          if (unusedCardSales[i]!.accountId === cardId) unusedCardSales.splice(i, 1);
        }
        opsDone.replace += 1;
      } else if (province === "QC" && activeCards.size > 0) {
        // Quebec small-balance cash-out if any active card has 0 < balance <= 500.
        const small = [...activeCards.keys()].map((id) => getAccount(ctx, id)).find((a) => a.balance_cents > 0 && a.balance_cents <= 500);
        if (small) {
          const out = cashOutSmallBalance(sam, small.id, { command_id: next("qco"), register_id: "T1", code: activeCards.get(small.id)! });
          spent += out.body.exact_cents;
          drawerCashDelta -= out.body.cash_paid_cents;
          for (let i = unusedCardSales.length - 1; i >= 0; i -= 1) {
            if (unusedCardSales[i]!.accountId === small.id) unusedCardSales.splice(i, 1);
          }
          opsDone.cashOut += 1;
        }
      }

      // Check invariants after EVERY step!
      const summary = storedValueSummary(ctx);
      expect(summary.total_owed_cents).toBe(sold + given - spent);
      expect(summary.total_owed_cents).toBeGreaterThanOrEqual(0);
    }

    // Final deep verification of every single account, ledger sum, books batch, and cash drawer!
    const allRows = ctx.sql.all<{ id: string; balance_cents: number }>(
      "SELECT id, balance_cents FROM stored_value_accounts /* every row */",
    );
    let sumAccounts = 0;
    for (const row of allRows) {
      expect(row.balance_cents).toBeGreaterThanOrEqual(0);
      expect(row.balance_cents).toBe(ledgerBalance(ctx.sql, row.id));
      sumAccounts += row.balance_cents;
    }
    expect(sumAccounts).toBe(sold + given - spent);
    expect(storedValueSummary(ctx).total_owed_cents).toBe(sumAccounts);

    // Daily journal balances cleanly.
    const batch = (await buildJournal(ctx, DAY, false)).batch;
    expect(batch.totals.balanced).toBe(true);
    expect((await verifyPostingBatch(batch)).ok).toBe(true);

    // Cash drawer tracks ONLY the cash portion.
    expect(getDrawer(ctx, drawer.id).expected_cents).toBe(50_000 + drawerCashDelta);

    // Verify the random run actually exercised all operations.
    expect(opsDone.issue).toBeGreaterThan(5);
    expect(opsDone.topUp).toBeGreaterThan(2);
    expect(opsDone.refund).toBeGreaterThan(3);
    expect(opsDone.adjust).toBeGreaterThan(2);
  });
});
