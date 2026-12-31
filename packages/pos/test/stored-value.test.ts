import { PROVINCES } from "@endpaper/domain";
import { describe, expect, it } from "vitest";
import { receiptHtml, receiptModel } from "../src/receipt.ts";
import {
  buildRefundRequest,
  emptyRefundDraft,
  refundableState,
  refundReceiptHtml,
  refundReceiptModel,
  saleCash,
  settleRefund,
  type RefundDocument,
} from "../src/refund.ts";
import {
  addCashTender,
  addGiftCardLine,
  addItem,
  addStandaloneCardTender,
  addStoredValueTender,
  buildSale,
  emptyCart,
  setDiscount,
  setQuantity,
  settle,
  type SaleDocument,
  type StoreProfile,
} from "../src/sale.ts";
import {
  cartRequiresOnline,
  codeLast4,
  createStoredValueClient,
  generateCardCode,
  giftCardSlipHtml,
  giftCardSlipModel,
  isValidCardCode,
  makeStoredValueTender,
  maskCardCode,
  normalizeCardCode,
  smallBalanceCashOutLimitCents,
  type StoredValueAccount,
} from "../src/stored-value.ts";

const STORE: StoreProfile = {
  name: "Northern Leaf Books",
  address: ["12 Example Lane", "Halifax, NS  B3H 1A1"],
  gst_hst_number: "123456782RT0001",
  province: "NS",
  time_zone: "America/Halifax",
};

const QC_STORE: StoreProfile = {
  name: "Librairie Feuille du Nord",
  address: ["12 rue Exemple", "Montréal, QC  H2X 1A1"],
  gst_hst_number: "123456782RT0001",
  qst_number: "1234567890TQ0001",
  province: "QC",
  time_zone: "America/Toronto",
};

const ACCOUNT: StoredValueAccount = {
  id: "sv_1",
  account_number: "GC-1",
  kind: "gift_card",
  status: "active",
  customer_id: null,
  customer_name: null,
  code_last4: "3W6N",
  balance_cents: 5000,
  replaced_by: null,
  replaces_id: null,
  restore_flagged: false,
  created_at: "2026-12-21T15:00:00.000Z",
  updated_at: "2026-12-21T15:00:00.000Z",
};

const BOOK = {
  sku: "NL-BOOK",
  isbn: "9780000000019",
  barcode: null,
  title: "A Quiet Harbour",
  unit_cents: 2003,
  tax_class: "book" as const,
};

describe("card codes and slips (Rule 6)", () => {
  it("generates 80-bit Crockford Base32 codes, normalizes look-alikes, and masks them safely", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      const code = generateCardCode();
      expect(code).toMatch(/^[0-9A-HJ-NP-TV-Z]{4}(?:-[0-9A-HJ-NP-TV-Z]{4}){3}$/);
      expect(isValidCardCode(code)).toBe(true);
      seen.add(code);
    }
    expect(seen.size).toBe(20);
    // Crockford tolerance for lowercase, spaces, hyphens, I/L -> 1, O -> 0.
    expect(normalizeCardCode("  7k4m 9p2x ilov 3w6n ")).toBe("7K4M9P2X110V3W6N");
    expect(codeLast4("7k4m-9p2x-ilov-3w6n")).toBe("3W6N");
    expect(maskCardCode("3W6N")).toBe("••••-3W6N");
    expect(normalizeCardCode("too-short")).toBeNull();
    expect(normalizeCardCode("7K4M-9P2X-R8TV-3W6U")).toBeNull(); // U is excluded from Crockford Base32
  });

  it("shows the full code only on the gift card slip, never on sale or refund receipts", () => {
    const secret = generateCardCode();
    const last4 = codeLast4(secret);
    const slip = giftCardSlipModel(
      { account_number: "GC-1", code: secret, balance_cents: 5000 },
      QC_STORE,
      "2026-12-21T15:00:00.000Z",
      "fr-CA",
    );
    const slipHtml = giftCardSlipHtml(slip);
    expect(slipHtml).toContain(secret);
    expect(slipHtml).toContain("Aucune date d’expiration");
    expect(slipHtml).toContain("5,00");

    // Non-QC slip omits the Quebec $5 cash-out notice.
    const nsSlip = giftCardSlipModel(
      { account_number: "GC-1", code: secret, balance_cents: 5000 },
      STORE,
      "2026-12-21T15:00:00.000Z",
      "en-CA",
    );
    expect(nsSlip.cash_out_notice).toBeNull();

    // Sale receipt shows only masked last 4, never the full code.
    let cart = addItem(emptyCart(), BOOK);
    cart = addStoredValueTender(cart, makeStoredValueTender({ ...ACCOUNT, code_last4: last4 }, 1000));
    cart = addStandaloneCardTender(cart, 1103, "AUTH1");
    const built = buildSale(cart, {
      sale_id: "s1",
      register_id: "T1",
      receipt_number: "T1-1",
      sold_at: new Date("2026-12-21T15:00:00.000Z"),
      store: STORE,
    });
    if (!built.ok) throw new Error(built.error.kind);
    const html = receiptHtml(receiptModel(built.sale, true, "en-CA"));
    expect(html).toContain(`••••-${last4}`);
    expect(html).not.toContain(secret);

    // Refund receipt also shows only masked last 4.
    const refundDoc: RefundDocument = {
      schema: "endpaper.pos_refund/1",
      refund_id: "r1",
      refund_number: "R-1",
      sale_id: built.sale.sale_id,
      receipt_number: built.sale.receipt_number,
      sale_business_date: built.sale.business_date,
      register_id: "T1",
      refunded_at: "2026-12-21T16:00:00.000Z",
      business_date: "2026-12-21",
      currency: "CAD",
      reason: "Returned",
      actor_id: "staff_1",
      actor_name: "Robin Example",
      store: STORE,
      lines: [
        {
          line_id: "L1",
          sku: BOOK.sku,
          isbn: BOOK.isbn,
          barcode: null,
          title: BOOK.title,
          unit_cents: BOOK.unit_cents,
          tax_class: "book",
          quantity: 1,
          restock_quantity: 1,
          net_cents: 2003,
          tax_cents: 100,
        },
      ],
      totals: {
        subtotal_cents: 2003,
        tax_cents: 100,
        total_cents: 2103,
        cash_rounding_cents: 0,
        tax_components: built.sale.totals.tax_components,
        tax_breakdown: [],
      },
      tenders: [
        {
          kind: "stored_value",
          amount_cents: 1000,
          account_id: ACCOUNT.id,
          account_number: ACCOUNT.account_number,
          stored_value_kind: "gift_card",
          code_last4: last4,
          customer_name: null,
          original_tender_index: 1,
        },
        {
          kind: "card",
          amount_cents: 1103,
          approval_ref: "REF1",
          terminal: "standalone",
          original_tender_index: 0,
        },
      ],
    };
    const rHtml = refundReceiptHtml(refundReceiptModel(refundDoc, "en-CA"));
    expect(rHtml).toContain(`••••-${last4}`);
    expect(rHtml).not.toContain(secret);
  });
});

describe("gift card sales, partial payments and exact cents (Rules 2 & 3)", () => {
  it("charges zero tax on gift card lines, forbids discounts/qty>1, and marks cart online-only", () => {
    let cart = addGiftCardLine(emptyCart(), 5000);
    expect(cartRequiresOnline(cart)).toBe(true);
    expect(() => setQuantity(cart, "L1", 2)).toThrow();
    expect(() => setDiscount(cart, "L1", { kind: "cents", cents: 500 })).toThrow();
    cart = addItem(cart, BOOK);
    cart = addStandaloneCardTender(cart, 7103, "AUTH1");
    const built = buildSale(cart, {
      sale_id: "s-gc",
      register_id: "T1",
      receipt_number: "T1-2",
      sold_at: new Date("2026-12-21T15:00:00.000Z"),
      store: STORE,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    // $50.00 gift card ($0 tax) + $20.03 book ($1.00 NS 5% book tax) = $71.03 total.
    expect(built.sale.lines[0]!.tax_cents).toBe(0);
    expect(built.sale.lines[1]!.tax_cents).toBe(100);
    expect(built.sale.totals.total_cents).toBe(7103);
  });

  it("takes exact cents on stored value alongside card and cash, rounding only the cash remainder", () => {
    // $20.03 book + $1.00 tax = $21.03 total.
    // Pay $10.00 gift card + $5.00 card = $15.00 non-cash; $6.03 cash remainder rounds to $6.05 (+2 cents).
    const s = settle(2103, [
      makeStoredValueTender(ACCOUNT, 1000),
      { kind: "card", amount_cents: 500, approval_ref: "A1", terminal: "standalone" },
      { kind: "cash", tendered_cents: 1000 },
    ]);
    expect(s).toEqual({
      card_cents: 500,
      stored_value_cents: 1000,
      cash_due_cents: 605,
      cash_tendered_cents: 1000,
      cash_rounding_cents: 2,
      change_cents: 395,
      remaining_cents: 0,
    });

    // Pure stored value + card pays exact cents ($21.03) with zero rounding.
    const exact = settle(2103, [
      makeStoredValueTender(ACCOUNT, 1003),
      { kind: "card", amount_cents: 1100, approval_ref: "A2", terminal: "standalone" },
    ]);
    expect(exact.cash_rounding_cents).toBe(0);
    expect(exact.remaining_cents).toBe(0);

    // Gift cards cannot be purchased with stored value, and minimum gift card load is $1.00.
    expect(() => addGiftCardLine(emptyCart(), 2)).toThrow();
    const buyWithSv = addStoredValueTender(addGiftCardLine(emptyCart(), 500), makeStoredValueTender(ACCOUNT, 500));
    expect(
      buildSale(buyWithSv, {
        sale_id: "s-sv-gc",
        register_id: "T1",
        receipt_number: "T1-3a",
        sold_at: new Date("2026-12-21T15:00:00.000Z"),
        store: STORE,
      }),
    ).toEqual({ ok: false, error: { kind: "stored_value_cannot_buy_gift_card" } });

    // Non-cash tenders cannot exceed total (no turning stored value into cash change).
    let over = addItem(emptyCart(), BOOK);
    over = addStoredValueTender(over, makeStoredValueTender(ACCOUNT, 2500));
    const built = buildSale(over, {
      sale_id: "s-over",
      register_id: "T1",
      receipt_number: "T1-3",
      sold_at: new Date("2026-12-21T15:00:00.000Z"),
      store: STORE,
    });
    expect(built).toEqual({ ok: false, error: { kind: "stored_value_exceeds_total", excess_cents: 397 } });
  });
});

describe("refund settlement rules with stored value (Rule 5)", () => {
  const makeMixedSale = (): SaleDocument => {
    // Total $31.50: $15.00 gift card + $10.00 credit card + $6.50 cash.
    let cart = addItem(emptyCart(), {
      sku: "NL-B",
      isbn: null,
      barcode: null,
      title: "Book",
      unit_cents: 1000,
      tax_class: "book",
    }, 3);
    cart = addStoredValueTender(cart, makeStoredValueTender(ACCOUNT, 1500));
    cart = addStandaloneCardTender(cart, 1000, "AUTH1");
    cart = addCashTender(cart, 650);
    const built = buildSale(cart, {
      sale_id: "s-mix",
      register_id: "T1",
      receipt_number: "T1-4",
      sold_at: new Date("2026-12-21T15:00:00.000Z"),
      store: STORE,
    });
    if (!built.ok) throw new Error(built.error.kind);
    return built.sale;
  };

  it("returns stored value first, blocks card or associate cash from displacing it, and allows customer-chosen store credit", () => {
    const sale = makeMixedSale();
    const state = refundableState(sale, []);
    expect(state.cash_part_cents).toBe(650);
    expect(state.remaining_stored_value_cents).toBe(1500);

    // Returning 1 book ($10.50): must return stored value first!
    // Trying to put $10.00 on credit card is refused (stored_value_first).
    expect(
      settleRefund(
        1050,
        [
          { kind: "card", amount_cents: 1000, approval_ref: "R1", terminal: "standalone", original_tender_index: 0 },
          { kind: "cash", amount_cents: 50 },
        ],
        state.cards,
        saleCash(state),
        true, // even a manager cannot turn stored value into card money
      ),
    ).toMatchObject({ ok: false, error: { kind: "stored_value_first" } });

    // Associate trying cash for the $10.50 return is refused (cash_needs_manager).
    expect(
      settleRefund(1050, [{ kind: "cash", amount_cents: 1050 }], state.cards, saleCash(state), false),
    ).toMatchObject({ ok: false, error: { kind: "cash_needs_manager" } });

    // Manager override records stored_value_as_cash_cents.
    expect(
      settleRefund(1050, [{ kind: "cash", amount_cents: 1050 }], state.cards, saleCash(state), true),
    ).toMatchObject({ ok: true, settlement: { stored_value_as_cash_cents: 1050 } });

    // Returning to stored value first succeeds for an associate.
    expect(
      settleRefund(
        1050,
        [{ kind: "stored_value", amount_cents: 1050, original_tender_index: 2 }],
        state.cards,
        saleCash(state),
        false,
      ),
    ).toMatchObject({ ok: true, settlement: { stored_value_cents: 1050, cash_cents: 0 } });

    // Returning all 3 books ($31.50): associate can return $15.00 SV + $10.00 card + $6.50 cash.
    expect(
      settleRefund(
        3150,
        [
          { kind: "stored_value", amount_cents: 1500, original_tender_index: 2 },
          { kind: "card", amount_cents: 1000, approval_ref: "R2", terminal: "standalone", original_tender_index: 0 },
          { kind: "cash", amount_cents: 650 },
        ],
        state.cards,
        saleCash(state),
        false,
      ),
    ).toMatchObject({ ok: true, settlement: { stored_value_cents: 1500, card_cents: 1000, cash_cents: 650 } });

    // Any customer may choose store credit for the entire $31.50 in place of cash and card.
    const draft = {
      ...emptyRefundDraft(sale),
      lines: [{ line_id: "L1", quantity: 3, restock_quantity: 3 }],
      tenders: [
        {
          kind: "stored_value" as const,
          amount_cents: 3150,
          account_id: "sv_cust",
          account_number: "SC-1",
          stored_value_kind: "store_credit" as const,
          code_last4: null,
          customer_name: "Pat Example",
        },
      ],
      reason: "Customer preferred store credit",
    };
    const req = buildRefundRequest(draft, sale, [], "ref-sc", "T1", false);
    expect(req.ok).toBe(true);
  });
});

describe("online-only client and provincial small-balance cash-out rules (Rules 3 & 10)", () => {
  it("refuses lookups and stored-value sales while offline and surfaces 429 Retry-After", async () => {
    const offline = createStoredValueClient({ online: () => false });
    expect(await offline.lookupCard("7K4M-9P2X-R8TV-3W6N")).toMatchObject({ kind: "offline" });

    const limited = createStoredValueClient({
      online: () => true,
      fetch: async () =>
        new Response(JSON.stringify({ error: "too_many_attempts", message: "Too many wrong card codes." }), {
          status: 429,
          headers: { "retry-after": "120" },
        }),
    });
    expect(await limited.lookupCard("7K4M-9P2X-R8TV-3W6N")).toEqual({
      kind: "rate_limited",
      retry_after_seconds: 120,
      message: "Too many wrong card codes.",
    });
  });

  it("applies the $5.00 small-balance cash-out mandate only in Quebec", () => {
    expect(smallBalanceCashOutLimitCents("QC")).toBe(500);
    for (const province of PROVINCES) {
      if (province === "QC") continue;
      expect(smallBalanceCashOutLimitCents(province), province).toBe(0);
    }
  });
});
