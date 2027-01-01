import { describe, expect, it } from "vitest";
import {
  PROVINCES,
  cashRound,
  computeCartTax,
  taxRuleFor,
  type Province,
  type TaxClass,
  type TaxComponentAmount,
} from "@endpaper/domain";
import * as refund from "../src/refund.ts";
import * as sale from "../src/sale.ts";
import { syntheticCatalogue } from "./support/catalogue.ts";
import { item } from "./support/till.ts";

const storeFor = (over: Partial<sale.StoreProfile> = {}): sale.StoreProfile => ({
  ...syntheticCatalogue().store,
  ...over,
});

function buildSaleDoc(
  cart: sale.Cart,
  over: Partial<sale.SaleContext> = {},
): sale.SaleDocument {
  const built = sale.buildSale(cart, {
    sale_id: "00000000-0000-4000-8000-000000000010",
    register_id: "NL-REG1",
    receipt_number: "NL-REG1-000042",
    sold_at: new Date("2026-01-15T17:00:00Z"),
    store: storeFor(),
    ...over,
  });
  if (!built.ok) throw new Error(`buildSale failed: ${JSON.stringify(built.error)}`);
  return built.sale;
}

function makeRefundDoc(
  saleDoc: sale.SaleDocument,
  computed: refund.ComputedRefund,
  settlement: refund.RefundSettlement,
  index: number,
  over: Partial<refund.RefundDocument> = {},
): refund.RefundDocument {
  return {
    schema: refund.REFUND_SCHEMA,
    refund_id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    refund_number: `RF-${String(index).padStart(6, "0")}`,
    sale_id: saleDoc.sale_id,
    receipt_number: saleDoc.receipt_number,
    sale_business_date: saleDoc.business_date,
    refunded_at: "2026-12-26T16:00:00.000Z",
    business_date: "2026-12-26",
    currency: "CAD",
    reason: "Customer changed mind",
    actor_id: "staff-1",
    actor_name: "Maren Quill",
    store: saleDoc.store,
    lines: computed.lines,
    totals: {
      subtotal_cents: computed.subtotal_cents,
      tax_cents: computed.tax_cents,
      total_cents: computed.total_cents,
      cash_rounding_cents: settlement.cash_rounding_cents,
      tax_components: computed.tax_components,
      tax_breakdown: computed.tax_breakdown,
    },
    tenders: settlement.tenders,
    ...(settlement.card_money_as_cash_cents !== undefined && { card_money_as_cash_cents: settlement.card_money_as_cash_cents }),
    ...over,
  };
}

function applyRefund(
  saleDoc: sale.SaleDocument,
  prior: refund.RefundDocument[],
  selections: refund.RefundLineSelection[],
  index: number,
  tendersForTotal?: (totalCents: number, state: refund.RefundableState) => refund.RefundTenderInput[],
): { doc: refund.RefundDocument; computed: refund.ComputedRefund; settlement: refund.RefundSettlement } {
  const calc = refund.computeRefund(saleDoc, prior, selections);
  if (!calc.ok) throw new Error(`computeRefund failed: ${JSON.stringify(calc.error)}`);
  const priorCash = refund.saleCash(calc.state);
  const tenders = tendersForTotal
    ? tendersForTotal(calc.computed.total_cents, calc.state)
    : calc.computed.total_cents === 0
      ? []
      : [{ kind: "cash" as const, amount_cents: refund.refundCashDue(calc.computed.total_cents, 0, priorCash).cash_due_cents }];
  const settled = refund.settleRefund(calc.computed.total_cents, tenders, calc.state.cards, priorCash);
  if (!settled.ok) throw new Error(`settleRefund failed: ${JSON.stringify(settled.error)}`);
  return {
    doc: makeRefundDoc(saleDoc, calc.computed, settled.settlement, index),
    computed: calc.computed,
    settlement: settled.settlement,
  };
}

// Deterministic xorshift32 PRNG for property tests.
function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

const componentKey = (c: TaxComponentAmount) => `${c.kind}|${c.jurisdiction}|${c.rate_tenths_bp}`;

// French amounts use non-breaking spaces.
const plainRows = (rows: { label: string; amount: string }[]) =>
  rows.map((row) => [row.label.replace(/\s/g, " "), row.amount.replace(/\s/g, " ")]);

// 1. Partial line refund with flat cent discount and percent discount
it("returns exact net_cents and tax_cents across partial refunds with flat cent and percent discounts", () => {
  let cart = sale.emptyCart();
  cart = sale.addItem(cart, { ...item(1000, "book"), sku: "NL-1001", title: "Winter at Cinder Point" }, 3);
  cart = sale.setDiscount(cart, "L1", { kind: "cents", cents: 100 }); // 3000 - 100 = 2900 (non-divisible by 3)
  cart = sale.addItem(cart, { ...item(999, "standard"), sku: "NL-2001", title: "Canvas tote bag" }, 3);
  cart = sale.setDiscount(cart, "L2", { kind: "percent", percent: 17 }); // 2997 - 509 = 2488 (non-divisible by 3)
  cart = sale.addCashTender(cart, 10000);
  const sold = buildSaleDoc(cart);

  // Return copies 1 at a time in separate refunds.
  const prior: refund.RefundDocument[] = [];
  for (let i = 1; i <= 3; i += 1) {
    const { doc } = applyRefund(
      sold,
      prior,
      [
        { line_id: "L1", quantity: 1, restock_quantity: 1 },
        { line_id: "L2", quantity: 1, restock_quantity: 1 },
      ],
      i,
    );
    prior.push(doc);
  }

  for (const soldLine of sold.lines) {
    const refundedLines = prior.flatMap((r) => r.lines.filter((l) => l.line_id === soldLine.line_id));
    expect(refundedLines.reduce((s, l) => s + l.quantity, 0)).toBe(soldLine.quantity);
    expect(refundedLines.reduce((s, l) => s + l.net_cents, 0)).toBe(soldLine.net_cents);
    expect(refundedLines.reduce((s, l) => s + l.tax_cents, 0)).toBe(soldLine.tax_cents);
  }

  const end = refund.refundableState(sold, prior);
  expect(end.remaining_total_cents).toBe(0);
  expect(end.total_refunded_cents).toBe(sold.totals.total_cents);
  expect(end.lines.every((l) => l.remaining_quantity === 0 && l.remaining_net_cents === 0 && l.remaining_tax_cents === 0)).toBe(true);
});

// 2. Historical tax rates
it("refunds a 2025-03-15 Nova Scotia sale at 15% HST and 10% book rebate on 2026-12-26", () => {
  const nsStore = storeFor({ province: "NS", time_zone: "America/Halifax" });
  let cart = sale.emptyCart();
  cart = sale.addItem(cart, { ...item(2000, "book"), title: "Tides of the Paper Sea" }, 1);
  cart = sale.addItem(cart, { ...item(1000, "standard"), title: "Ruled notebook" }, 1);
  cart = sale.addCashTender(cart, 5000);
  const sold = buildSaleDoc(cart, { store: nsStore, sold_at: new Date("2025-03-15T17:00:00Z") });
  expect(sold.business_date).toBe("2025-03-15");
  expect(sold.totals.tax_components).toEqual([
    {
      kind: "HST",
      jurisdiction: "NS",
      rate_tenths_bp: 15000,
      base_cents: 3000,
      gross_cents: 450,
      rebate_cents: 200,
      collected_cents: 250,
    },
  ]);

  const { doc } = applyRefund(
    sold,
    [],
    [
      { line_id: "L1", quantity: 1, restock_quantity: 1 },
      { line_id: "L2", quantity: 1, restock_quantity: 1 },
    ],
    1,
  );
  expect(doc.business_date).toBe("2026-12-26");
  expect(doc.totals.tax_cents).toBe(250);
  expect(doc.totals.tax_components).toEqual([
    {
      kind: "HST",
      jurisdiction: "NS",
      rate_tenths_bp: 15000,
      base_cents: 3000,
      gross_cents: 450,
      rebate_cents: 200,
      collected_cents: 250,
    },
  ]);
});

// 3. Own-rates / Quebec without QST / unregistered BC
describe("own-rates and partial-registration tax variations", () => {
  it("refunds an own_rates NS 15% sale dated 2026-12-21 at 15% with tax_class 'mixed' and rule 'NS@15%'", () => {
    const nsStore = storeFor({ province: "NS", time_zone: "America/Halifax" });
    const sold: sale.SaleDocument = {
      schema: sale.SALE_SCHEMA,
      sale_id: "own-rates-ns-1",
      register_id: "NS-1",
      receipt_number: "NS-1-000100",
      sold_at: "2026-12-21T16:00:00.000Z",
      business_date: "2026-12-21",
      currency: "CAD",
      store: nsStore,
      lines: [
        {
          line_id: "L1",
          sku: "NL-2001",
          isbn: null,
          barcode: null,
          title: "Canvas tote bag",
          unit_cents: 1000,
          tax_class: "standard",
          quantity: 1,
          discount: null,
          discount_cents: 0,
          net_cents: 1000,
          tax_cents: 150,
          note: "",
        },
        {
          line_id: "L2",
          sku: "NL-1001",
          isbn: null,
          barcode: null,
          title: "The Lantern Keeper's Almanac",
          unit_cents: 2000,
          tax_class: "book",
          quantity: 1,
          discount: null,
          discount_cents: 0,
          net_cents: 2000,
          tax_cents: 100,
          note: "",
        },
      ],
      totals: {
        subtotal_cents: 3000,
        discount_cents: 0,
        tax_cents: 250,
        total_cents: 3250,
        cash_rounding_cents: 0,
        tax_components: [
          {
            kind: "HST",
            jurisdiction: "NS",
            rate_tenths_bp: 15000,
            base_cents: 3000,
            gross_cents: 450,
            rebate_cents: 200,
            collected_cents: 250,
          },
        ],
      },
      tenders: [{ kind: "cash", tendered_cents: 3500 }],
      change_cents: 250,
      note: "",
    };

    const calc = refund.computeRefund(sold, [], [
      { line_id: "L1", quantity: 1, restock_quantity: 1 },
      { line_id: "L2", quantity: 1, restock_quantity: 1 },
    ]);
    expect(calc.ok).toBe(true);
    if (!calc.ok) return;
    expect(calc.computed.tax_cents).toBe(250);
    expect(calc.computed.tax_breakdown).toEqual([
      {
        kind: "HST",
        jurisdiction: "NS",
        rate_tenths_bp: 15000,
        base_cents: 3000,
        gross_cents: 450,
        rebate_cents: 200,
        collected_cents: 250,
        tax_class: "mixed",
        rule: "NS@15%",
      },
    ]);
  });

  it("refunds only GST for a Quebec sale charged without QST", () => {
    const qcStore = storeFor({ province: "QC", time_zone: "America/Toronto" });
    const tax = computeCartTax({
      destination: { province: "QC" },
      date: "2026-01-15",
      not_collected: ["QST"],
      lines: [
        { id: "L1", amount_cents: 2000, tax_class: "book" },
        { id: "L2", amount_cents: 1000, tax_class: "standard" },
      ],
    });
    const sold: sale.SaleDocument = {
      schema: sale.SALE_SCHEMA,
      sale_id: "qc-no-qst-1",
      register_id: "QC-1",
      receipt_number: "QC-1-000010",
      sold_at: "2026-01-15T17:00:00.000Z",
      business_date: "2026-01-15",
      currency: "CAD",
      store: qcStore,
      lines: [
        {
          line_id: "L1",
          sku: "NL-1005",
          isbn: null,
          barcode: null,
          title: "Les jardins du phare oublié",
          unit_cents: 2000,
          tax_class: "book",
          quantity: 1,
          discount: null,
          discount_cents: 0,
          net_cents: 2000,
          tax_cents: tax.lines[0]!.collected_cents,
          note: "",
        },
        {
          line_id: "L2",
          sku: "NL-2001",
          isbn: null,
          barcode: null,
          title: "Canvas tote bag",
          unit_cents: 1000,
          tax_class: "standard",
          quantity: 1,
          discount: null,
          discount_cents: 0,
          net_cents: 1000,
          tax_cents: tax.lines[1]!.collected_cents,
          note: "",
        },
      ],
      totals: {
        subtotal_cents: tax.goods_cents,
        discount_cents: 0,
        tax_cents: tax.tax_cents,
        total_cents: tax.total_cents,
        cash_rounding_cents: 0,
        tax_components: tax.components,
      },
      tenders: [{ kind: "cash", tendered_cents: 3500 }],
      change_cents: 350,
      note: "",
    };

    const calc = refund.computeRefund(sold, [], [
      { line_id: "L1", quantity: 1, restock_quantity: 1 },
      { line_id: "L2", quantity: 1, restock_quantity: 1 },
    ]);
    expect(calc.ok).toBe(true);
    if (!calc.ok) return;
    expect(calc.computed.tax_components.map((c) => [c.kind, c.collected_cents])).toEqual([["GST", 150]]);
    expect(calc.computed.tax_cents).toBe(150);
    // Matches books/journal.ts classification for sales that do not match the default province date rule.
    expect(calc.computed.tax_breakdown).toMatchObject([{ kind: "GST", tax_class: "mixed", rule: "QC@5%", collected_cents: 150 }]);
  });

  it("refunds no tax on a tote from a Quebec store registered for neither tax, and the QST an older till charged", () => {
    const neither = storeFor({ province: "QC", time_zone: "America/Toronto", gst_hst_number: null });
    delete neither.qst_number;
    const tote = () => sale.addCashTender(sale.addItem(sale.emptyCart(), item(1000, "standard"), 1), 2000);
    const now = buildSaleDoc(tote(), { store: neither });
    // As a till from before QST followed registration wrote it: the QST charged, with no number for it.
    const older = buildSaleDoc(tote(), { store: { ...neither, qst_number: "1000000000TQ0001" } });
    delete older.store.qst_number;

    const tax = (sold: sale.SaleDocument) => {
      const calc = refund.computeRefund(sold, [], [{ line_id: "L1", quantity: 1, restock_quantity: 1 }]);
      if (!calc.ok) throw new Error("refund refused");
      return [calc.computed.total_cents, calc.computed.tax_breakdown.map((c) => [c.kind, c.tax_class, c.collected_cents])];
    };
    expect(tax(now)).toEqual([1000, []]);
    expect(tax(older)).toEqual([1100, [["QST", "standard", 100]]]);
  });

  it("refunds only PST for an unregistered GST/HST store in BC", () => {
    const bcStore = storeFor({ province: "BC", time_zone: "America/Vancouver", gst_hst_number: null });
    let cart = sale.emptyCart();
    cart = sale.addItem(cart, { ...item(2000, "book"), title: "A Field Guide to Imaginary Mosses" }, 1);
    cart = sale.addItem(cart, { ...item(1000, "standard"), title: "Canvas tote bag" }, 1);
    cart = sale.addCashTender(cart, 3500);
    const sold = buildSaleDoc(cart, { store: bcStore });
    expect(sold.totals.tax_components.map((c) => [c.kind, c.collected_cents])).toEqual([["PST", 70]]);

    const calc = refund.computeRefund(sold, [], [
      { line_id: "L1", quantity: 1, restock_quantity: 1 },
      { line_id: "L2", quantity: 1, restock_quantity: 1 },
    ]);
    expect(calc.ok).toBe(true);
    if (!calc.ok) return;
    expect(calc.computed.tax_components.map((c) => [c.kind, c.collected_cents])).toEqual([["PST", 70]]);
    expect(calc.computed.tax_cents).toBe(70);
  });
});

// 4. Randomized property test across ALL 13 Canadian provinces
it("conserves quantities, net, tax, totals, and every tax component across 78 randomized multi-line partial refunds in all 13 provinces", () => {
  const rng = makeRng(0x5eed1234);
  const randInt = (min: number, max: number) => min + Math.floor(rng() * (max - min + 1));
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]!;
  const taxClasses: readonly TaxClass[] = ["book", "standard", "zero", "exempt"];
  const tenderModes = ["cash", "card", "split", "multi-card"] as const;

  let saleCount = 0;
  for (let round = 0; round < 6; round += 1) {
    for (const province of PROVINCES as readonly Province[]) {
      saleCount += 1;
      const unregistered = rng() < 0.25;
      const store = storeFor({
        province,
        time_zone: "America/Toronto",
        gst_hst_number: unregistered ? null : "000000000 RT0000",
        ...(province === "QC" && { qst_number: "0000000000 TQ0000" }),
      });
      const soldDate = province === "NS" && rng() < 0.5 ? "2025-03-15" : "2026-06-10";
      const soldAt = new Date(`${soldDate}T16:00:00Z`);

      // Build a random multi-line cart with small (1..20c) and typical (21..2000c) unit prices.
      let cart = sale.emptyCart();
      const lineCount = randInt(1, 5);
      for (let i = 0; i < lineCount; i += 1) {
        const unitCents = rng() < 0.5 ? randInt(1, 20) : randInt(21, 2000);
        const taxClass = pick(taxClasses);
        const qty = randInt(1, 7);
        cart = sale.addItem(
          cart,
          { ...item(unitCents, taxClass), sku: `NL-P${saleCount}-L${i + 1}`, title: `Synthetic Item ${i + 1}` },
          qty,
        );
        const lineId = `L${i + 1}`;
        const discRoll = rng();
        if (discRoll < 0.33) {
          cart = sale.setDiscount(cart, lineId, { kind: "percent", percent: randInt(0, 100) });
        } else if (discRoll < 0.66) {
          cart = sale.setDiscount(cart, lineId, { kind: "cents", cents: randInt(0, unitCents * qty + 50) });
        }
      }

      const totals = sale.cartTotals(cart, province, soldDate, store.gst_hst_number, store.qst_number);
      const total = totals.total_cents;
      const mode = pick(tenderModes);
      if (total === 0) {
        // $0 sale needs no tenders.
      } else if (mode === "cash") {
        cart = sale.addCashTender(cart, Math.max(cashRound(total), 0));
      } else if (mode === "card") {
        cart = sale.addStandaloneCardTender(cart, total, `AUTH-${saleCount}`);
      } else if (mode === "split" && total >= 2) {
        const cardPart = randInt(1, total - 1);
        cart = sale.addStandaloneCardTender(cart, cardPart, `SPLIT-${saleCount}`);
        cart = sale.addCashTender(cart, Math.max(cashRound(total - cardPart), 0));
      } else if (mode === "multi-card" && total >= 2) {
        const firstCard = randInt(1, total - 1);
        cart = sale.addStandaloneCardTender(cart, firstCard, `CARD1-${saleCount}`);
        cart = sale.addStandaloneCardTender(cart, total - firstCard, `CARD2-${saleCount}`);
      } else {
        cart = sale.addStandaloneCardTender(cart, total, `FALLBACK-${saleCount}`);
      }

      const sold = buildSaleDoc(cart, { sale_id: `prop-${saleCount}`, receipt_number: `P-${saleCount}`, sold_at: soldAt, store });
      // Sanity check that our tax rule lookup matches the chosen date.
      expect(taxRuleFor(province, sold.business_date)).toBeTruthy();

      const prior: refund.RefundDocument[] = [];
      let step = 0;
      let cashChosen = false;
      let cardMoneyAsCash = 0;
      while (true) {
        const state = refund.refundableState(sold, prior);
        const openLines = state.lines.filter((l) => l.remaining_quantity > 0);
        if (openLines.length === 0) break;

        step += 1;
        // Pick a random non-empty subset of remaining lines and random partial quantities.
        const shuffled = [...openLines].sort(() => rng() - 0.5);
        const take = randInt(1, shuffled.length);
        const selections: refund.RefundLineSelection[] = shuffled.slice(0, take).map((line) => {
          const quantity = randInt(1, line.remaining_quantity);
          return { line_id: line.line_id, quantity, restock_quantity: randInt(0, quantity) };
        });

        // Sometimes ask for the whole refund in cash, whatever paid for the sale.
        const wantsCash = rng() < 0.4;
        const { settlement, doc } = applyRefund(sold, prior, selections, step, (refundTotal, st) => {
          if (refundTotal === 0) return [];
          const tenders: refund.RefundTenderInput[] = [];
          let remainingToCover = refundTotal;
          if (wantsCash) {
            const cashOnly: refund.RefundTenderInput[] = [
              { kind: "cash", amount_cents: refund.refundCashDue(refundTotal, 0, refund.saleCash(st)).cash_due_cents },
            ];
            return cashOnly;
          }
          // After cash for card money, less than the card paid is left to put back on it.
          for (const card of st.cards) {
            if (remainingToCover <= 0) break;
            if (card.remaining_cents <= 0) continue;
            const takeCard = Math.min(card.remaining_cents, remainingToCover);
            tenders.push({
              kind: "card",
              amount_cents: takeCard,
              approval_ref: `REF-${saleCount}-${step}-${card.tender_index}`,
              terminal: "standalone",
              original_tender_index: card.tender_index,
            });
            remainingToCover -= takeCard;
          }
          if (remainingToCover > 0) {
            const due = refund.refundCashDue(remainingToCover, 0, refund.saleCash(st));
            tenders.push({ kind: "cash", amount_cents: due.cash_due_cents });
          }
          return tenders;
        });
        // No part of any one refund is negative, so no receipt or journal shows a reversed tax or rebate.
        for (const c of [...doc.totals.tax_components, ...doc.totals.tax_breakdown]) {
          expect(Math.min(c.base_cents, c.gross_cents, c.rebate_cents, c.collected_cents)).toBeGreaterThanOrEqual(0);
        }
        prior.push(doc);
        cashChosen ||= wantsCash;
        cardMoneyAsCash += settlement.card_money_as_cash_cents ?? 0;

        const after = refund.refundableState(sold, prior);
        expect(after.remaining_total_cents).toBeGreaterThanOrEqual(0);
        expect(after.remaining_card_cents).toBeGreaterThanOrEqual(0);
        for (const line of after.lines) {
          expect(line.remaining_quantity).toBeGreaterThanOrEqual(0);
          expect(line.remaining_net_cents).toBeGreaterThanOrEqual(0);
          expect(line.remaining_tax_cents).toBeGreaterThanOrEqual(0);
        }
        for (const card of after.cards) {
          expect(card.remaining_cents).toBeGreaterThanOrEqual(0);
        }
        // Putting money back on the card never takes out more cash than the sale's cash part.
        if (!cashChosen) expect(after.cash_refunded_exact_cents).toBeLessThanOrEqual(after.cash_part_cents);
        expect(cardMoneyAsCash).toBe(Math.max(after.cash_refunded_exact_cents - after.cash_part_cents, 0));
      }

      const finalState = refund.refundableState(sold, prior);
      expect(finalState.total_refunded_cents).toBe(sold.totals.total_cents);
      expect(finalState.remaining_total_cents).toBe(0);
      expect(finalState.cash_refunded_cents).toBe(cashRound(finalState.cash_refunded_exact_cents));
      for (const line of finalState.lines) {
        expect(line.remaining_quantity).toBe(0);
        expect(line.remaining_net_cents).toBe(0);
        expect(line.remaining_tax_cents).toBe(0);
      }

      // Every tax component (base, gross, rebate, collected) sums back to the original sale to the exact cent.
      const summed = new Map<string, TaxComponentAmount>();
      for (const r of prior) {
        for (const c of r.totals.tax_components) {
          const key = componentKey(c);
          const prev = summed.get(key);
          if (!prev) {
            summed.set(key, { ...c });
          } else {
            prev.base_cents += c.base_cents;
            prev.gross_cents += c.gross_cents;
            prev.rebate_cents += c.rebate_cents;
            prev.collected_cents += c.collected_cents;
          }
        }
      }
      const nonZeroOrig = sold.totals.tax_components.filter(
        (c) => c.base_cents !== 0 || c.gross_cents !== 0 || c.rebate_cents !== 0 || c.collected_cents !== 0,
      );
      expect(summed.size).toBe(nonZeroOrig.length);
      for (const orig of sold.totals.tax_components) {
        expect(
          summed.get(componentKey(orig)) ?? { ...orig, base_cents: 0, gross_cents: 0, rebate_cents: 0, collected_cents: 0 },
        ).toEqual(orig);
      }
    }
  }
  expect(saleCount).toBe(78);
});

it("refunds a rebated book one tiny copy at a time without ever showing a negative rebate", () => {
  for (const ownRates of [false, true]) {
    const store = storeFor({ province: "ON", time_zone: "America/Toronto" });
    const cart = sale.addCashTender(sale.addItem(sale.emptyCart(), item(1, "book"), 10), 10);
    const sold = buildSaleDoc(cart, { store });
    // An own-rates sale: 15% with a 10% book rebate, which no dated Ontario rule produces.
    if (ownRates) {
      sold.lines[0]!.tax_cents = 1;
      sold.totals.tax_components = [
        { kind: "HST", jurisdiction: "ON", rate_tenths_bp: 15000, base_cents: 10, gross_cents: 2, rebate_cents: 1, collected_cents: 1 },
      ];
    }
    const prior: refund.RefundDocument[] = [];
    for (let step = 1; step <= 10; step += 1) {
      prior.push(applyRefund(sold, prior, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], step).doc);
    }
    const rows = prior.flatMap((r) => refund.refundReceiptModel(r).taxes);
    expect(rows.filter((row) => row.label.startsWith("Book rebate") && row.amount.startsWith("-"))).toEqual([]);
    const sum = (field: "gross_cents" | "rebate_cents" | "collected_cents") =>
      prior.flatMap((r) => r.totals.tax_components).reduce((total, c) => total + c[field], 0);
    const [orig] = sold.totals.tax_components;
    expect([sum("gross_cents"), sum("rebate_cents"), sum("collected_cents")])
      .toEqual([orig!.gross_cents, orig!.rebate_cents, orig!.collected_cents]);
  }
});

// 5. Never more copies or more money than left
it("refuses empty, duplicate, unknown, bad restock, and exceeds_remaining line selections", () => {
  let cart = sale.emptyCart();
  cart = sale.addItem(cart, { ...item(1500, "book"), title: "The Clockmaker's Second Daughter" }, 2);
  cart = sale.addCashTender(cart, 5000);
  const sold = buildSaleDoc(cart);

  expect(refund.computeRefund(sold, [], [])).toEqual({ ok: false, error: { kind: "empty" } });
  expect(
    refund.computeRefund(sold, [], [
      { line_id: "L1", quantity: 1, restock_quantity: 1 },
      { line_id: "L1", quantity: 1, restock_quantity: 1 },
    ]),
  ).toEqual({ ok: false, error: { kind: "duplicate_line", line_id: "L1" } });
  expect(refund.computeRefund(sold, [], [{ line_id: "NOPE", quantity: 1, restock_quantity: 0 }])).toEqual({
    ok: false,
    error: { kind: "unknown_line", line_id: "NOPE" },
  });
  expect(refund.computeRefund(sold, [], [{ line_id: "L1", quantity: 1, restock_quantity: 2 }])).toEqual({
    ok: false,
    error: { kind: "bad_restock", line_id: "L1" },
  });
  expect(refund.computeRefund(sold, [], [{ line_id: "L1", quantity: 1, restock_quantity: -1 }])).toEqual({
    ok: false,
    error: { kind: "bad_restock", line_id: "L1" },
  });

  const first = applyRefund(sold, [], [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], 1);
  expect(refund.computeRefund(sold, [first.doc], [{ line_id: "L1", quantity: 2, restock_quantity: 1 }])).toEqual({
    ok: false,
    error: {
      kind: "exceeds_remaining",
      line_id: "L1",
      title: "The Clockmaker's Second Daughter",
      requested: 2,
      remaining: 1,
    },
  });
});

// 6. Cash 5-cent rounding on refunds
it("applies 5-cent cash rounding only to the non-card remainder and refuses bad cash amounts", () => {
  // Exact cash rounding down (-1c, -2c) and up (+1c, +2c)
  expect(refund.settleRefund(101, [{ kind: "cash", amount_cents: 100 }], [])).toMatchObject({
    ok: true,
    settlement: { cash_due_cents: 100, cash_cents: 100, cash_rounding_cents: -1 },
  });
  expect(refund.settleRefund(102, [{ kind: "cash", amount_cents: 100 }], [])).toMatchObject({
    ok: true,
    settlement: { cash_due_cents: 100, cash_cents: 100, cash_rounding_cents: -2 },
  });
  expect(refund.settleRefund(103, [{ kind: "cash", amount_cents: 105 }], [])).toMatchObject({
    ok: true,
    settlement: { cash_due_cents: 105, cash_cents: 105, cash_rounding_cents: 2 },
  });
  expect(refund.settleRefund(104, [{ kind: "cash", amount_cents: 105 }], [])).toMatchObject({
    ok: true,
    settlement: { cash_due_cents: 105, cash_cents: 105, cash_rounding_cents: 1 },
  });

  // 2-cent cash refund rounds to 0 cash with cash_rounding_cents = -2
  expect(refund.settleRefund(2, [{ kind: "cash", amount_cents: 0 }], [])).toMatchObject({
    ok: true,
    settlement: { cash_due_cents: 0, cash_cents: 0, cash_rounding_cents: -2 },
  });

  // Split card + cash rounds only the non-card remainder
  const oneCard: refund.RefundableCard[] = [
    { tender_index: 0, approval_ref: "CARD-A", terminal: "standalone", paid_cents: 1000, refunded_cents: 0, remaining_cents: 1000 },
  ];
  expect(
    refund.settleRefund(
      1131,
      [
        { kind: "card", amount_cents: 503, approval_ref: "R-1", terminal: "standalone", original_tender_index: 0 },
        { kind: "cash", amount_cents: 630 },
      ],
      oneCard,
      { exact_cents: 0, paid_cents: 0, part_cents: 628 },
    ),
  ).toMatchObject({
    ok: true,
    settlement: { card_cents: 503, cash_due_cents: 630, cash_cents: 630, cash_rounding_cents: 2 },
  });

  // Non-multiple-of-5 cash refused
  expect(refund.settleRefund(102, [{ kind: "cash", amount_cents: 102 }], [])).toMatchObject({
    ok: false,
    error: { kind: "bad_cash", index: 0 },
  });
  // Short cash refused
  expect(refund.settleRefund(103, [{ kind: "cash", amount_cents: 100 }], [])).toEqual({
    ok: false,
    error: { kind: "insufficient", remaining_cents: 5 },
  });
  // Over cash refused
  expect(refund.settleRefund(102, [{ kind: "cash", amount_cents: 105 }], [])).toEqual({
    ok: false,
    error: { kind: "cash_exceeds_due", excess_cents: 5 },
  });

  // Cumulative 5-cent rounding stops repeated small cash refunds from paying out more than paid:
  // 10 copies at $1.03 ($10.30 cash) refunded one at a time must pay out exactly $10.30, not $10.50.
  let tenCart = sale.addItem(sale.emptyCart(), { ...item(103, "zero"), title: "Postcard" }, 10);
  tenCart = sale.addCashTender(tenCart, 1030);
  const tenSold = buildSaleDoc(tenCart);
  const tenPrior: refund.RefundDocument[] = [];
  for (let i = 1; i <= 10; i += 1) {
    tenPrior.push(applyRefund(tenSold, tenPrior, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], i).doc);
  }
  const tenPaidOut = tenPrior.reduce((sum, r) => sum + r.tenders.reduce((s, t) => s + t.amount_cents, 0), 0);
  expect(tenPaidOut).toBe(1030);

  // 20 copies at 3 cents ($0.60 by card) refunded one at a time in cash must pay out exactly $0.60, not $1.00.
  let twentyCart = sale.addItem(sale.emptyCart(), { ...item(3, "zero"), title: "Stamp" }, 20);
  twentyCart = sale.addStandaloneCardTender(twentyCart, 60, "CARD-60");
  const twentySold = buildSaleDoc(twentyCart);
  const twentyPrior: refund.RefundDocument[] = [];
  for (let i = 1; i <= 20; i += 1) {
    twentyPrior.push(applyRefund(twentySold, twentyPrior, [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], i).doc);
  }
  const twentyPaidOut = twentyPrior.reduce((sum, r) => sum + r.tenders.reduce((s, t) => s + t.amount_cents, 0), 0);
  expect(twentyPaidOut).toBe(60);
});

// 7. Card refund caps
it("enforces card refund caps per original tender, refuses ambiguity, and rejects card numbers in approval_ref", () => {
  // Cash-only sale cannot refund to card
  expect(
    refund.settleRefund(
      500,
      [{ kind: "card", amount_cents: 500, approval_ref: "A1", terminal: "standalone" }],
      [],
    ),
  ).toEqual({ ok: false, error: { kind: "card_exceeds_paid", tender_index: null, excess_cents: 500 } });

  // Single-card sale cannot refund more than card paid across multiple refunds
  let cart1 = sale.emptyCart();
  cart1 = sale.addItem(cart1, item(1000, "zero"), 1);
  cart1 = sale.addStandaloneCardTender(cart1, 600, "ORIG-1");
  cart1 = sale.addCashTender(cart1, 400);
  const singleCardSale = buildSaleDoc(cart1);
  const firstRef = applyRefund(singleCardSale, [], [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], 1, (total, st) => [
    { kind: "card", amount_cents: 400, approval_ref: "R-1", terminal: "standalone", original_tender_index: st.cards[0]!.tender_index },
    { kind: "cash", amount_cents: total - 400 },
  ]);
  const afterFirst = refund.refundableState(singleCardSale, [firstRef.doc]);
  expect(afterFirst.cards[0]!.remaining_cents).toBe(200);
  expect(
    refund.settleRefund(
      250,
      [{ kind: "card", amount_cents: 250, approval_ref: "R-2", terminal: "standalone" }],
      afterFirst.cards,
    ),
  ).toEqual({ ok: false, error: { kind: "card_exceeds_paid", tender_index: 0, excess_cents: 50 } });

  // Two-card sale enforces per-card cap and refuses ambiguous card refund without original_tender_index
  const twoCards: refund.RefundableCard[] = [
    { tender_index: 0, approval_ref: "C1", terminal: "standalone", paid_cents: 400, refunded_cents: 0, remaining_cents: 400 },
    { tender_index: 1, approval_ref: "C2", terminal: "standalone", paid_cents: 600, refunded_cents: 0, remaining_cents: 600 },
  ];
  expect(
    refund.settleRefund(300, [{ kind: "card", amount_cents: 300, approval_ref: "R-AMB", terminal: "standalone" }], twoCards),
  ).toEqual({ ok: false, error: { kind: "card_ambiguous", index: 0 } });
  expect(
    refund.settleRefund(
      500,
      [{ kind: "card", amount_cents: 500, approval_ref: "R-OVER", terminal: "standalone", original_tender_index: 0 }],
      twoCards,
    ),
  ).toEqual({ ok: false, error: { kind: "card_exceeds_paid", tender_index: 0, excess_cents: 100 } });
  expect(
    refund.settleRefund(
      500,
      [{ kind: "card", amount_cents: 500, approval_ref: "R-OK", terminal: "standalone", original_tender_index: 1 }],
      twoCards,
    ),
  ).toMatchObject({ ok: true, settlement: { card_cents: 500 } });

  // Card number leaked in approval_ref refused for both standalone and integrated
  const oneCard = [twoCards[0]!];
  for (const terminal of ["standalone", "integrated"] as const) {
    expect(
      refund.settleRefund(
        200,
        [{ kind: "card", amount_cents: 200, approval_ref: "4111 1111 1111 1111", terminal, original_tender_index: 0 }],
        oneCard,
      ),
    ).toMatchObject({ ok: false, error: { kind: "bad_card", index: 0 } });
    expect(() => refund.assertRefundApprovalRef("4111111111111111", terminal)).toThrow(/card number/);
  }
});

// 8. Integrated card refund attempt state machine
describe("integrated card refund terminal state machine", () => {
  function setup(answers: Partial<Record<keyof refund.CardRefundTerminal, sale.CardResult | "throw">>) {
    let cart = sale.addItem(sale.emptyCart(), item(1000, "zero"), 1);
    cart = sale.addStandaloneCardTender(cart, 1000, "ORIG-9");
    const sold = buildSaleDoc(cart);

    let draft: refund.RefundDraft = {
      ...refund.emptyRefundDraft(sold),
      lines: [{ line_id: "L1", quantity: 1, restock_quantity: 1 }],
      reason: "Defective binding",
    };
    const calls: string[] = [];
    const reply = (name: keyof refund.CardRefundTerminal) => async () => {
      calls.push(name);
      const ans = answers[name] ?? { status: "unknown" };
      if (ans === "throw") throw new Error("connection lost");
      return ans;
    };
    const terminal: refund.CardRefundTerminal = {
      start: reply("start"),
      status: reply("status"),
      cancel: reply("cancel"),
    };
    const update: refund.UpdateRefundDraft = async (change) => ({ draft: (draft = change(draft)) });
    return { sold, calls, terminal, update, draft: () => draft };
  }

  it("blocks buildRefundRequest and a second attempt while unresolved, then settles on checkCardRefund", async () => {
    const t = setup({
      start: "throw",
      cancel: "throw",
      status: { status: "succeeded", provider_ref: "TERM-REF-1" },
    });
    await refund.startCardRefund(t.update, t.terminal, "att-1", 1000, 0, "ORIG-9", 1000);
    expect(t.draft().card).toMatchObject({ attempt_id: "att-1", status: "unknown" });

    expect(refund.buildRefundRequest(t.draft(), t.sold, [], "ref-1", "TILL-1")).toEqual({
      ok: false,
      error: { kind: "card_unresolved" },
    });
    await expect(refund.startCardRefund(t.update, t.terminal, "att-2", 1000, 0, "ORIG-9", 1000)).rejects.toThrow(/unresolved/);

    await refund.cancelCardRefund(t.update, t.terminal, "att-1");
    expect(t.draft().card).toMatchObject({ status: "unknown" });

    await refund.checkCardRefund(t.update, t.terminal, "att-1");
    expect(t.calls).toEqual(["start", "cancel", "status"]);
    expect(t.draft().card).toBeNull();
    expect(t.draft().tenders).toEqual([
      {
        kind: "card",
        amount_cents: 1000,
        approval_ref: "TERM-REF-1",
        terminal: "integrated",
        original_tender_index: 0,
      },
    ]);
    expect(refund.buildRefundRequest(t.draft(), t.sold, [], "ref-1", "TILL-1")).toMatchObject({ ok: true });
  });

  it("refuses to call the terminal when the requested card refund exceeds the card or refund limit", async () => {
    const t = setup({ start: { status: "succeeded", provider_ref: "SHOULD-NOT-RUN" } });
    const state = refund.refundableState(t.sold, []);
    const limit = refund.cardRefundLimit(state, t.draft(), 1000, 0);
    expect(limit).toBe(1000);
    await expect(refund.startCardRefund(t.update, t.terminal, "too-big", 1001, 0, "ORIG-9", limit)).rejects.toThrow(/limit/);
    expect(t.calls).toEqual([]);
    expect(t.draft()).toMatchObject({ card: null, tenders: [] });
  });

  it("handles failed start, succeeded cancel, requires_action, and manual resolution cleanly", async () => {
    const failed = setup({ start: { status: "failed" } });
    await refund.startCardRefund(failed.update, failed.terminal, "f-1", 1000, 0, "ORIG-9", 1000);
    expect(failed.draft()).toMatchObject({ card: null, tenders: [] });

    const cancelled = setup({
      start: { status: "requires_action" },
      cancel: { status: "succeeded" },
    });
    await refund.startCardRefund(cancelled.update, cancelled.terminal, "c-1", 1000, 0, "ORIG-9", 1000);
    expect(cancelled.draft().card).toMatchObject({ status: "requires_action" });
    await refund.cancelCardRefund(cancelled.update, cancelled.terminal, "c-1");
    expect(cancelled.draft()).toMatchObject({ card: null, tenders: [] });

    const manual = setup({ start: "throw" });
    await refund.startCardRefund(manual.update, manual.terminal, "m-1", 1000, 0, "ORIG-9", 1000);
    const approved = refund.resolveCardRefundByHand(manual.draft(), "m-1", { approved: true, approval_ref: "SLIP-7" });
    expect(approved.card).toBeNull();
    expect(approved.tenders).toEqual([
      { kind: "card", amount_cents: 1000, approval_ref: "SLIP-7", terminal: "integrated", original_tender_index: 0 },
    ]);
    const declined = refund.resolveCardRefundByHand(manual.draft(), "m-1", { approved: false });
    expect(declined).toMatchObject({ card: null, tenders: [] });
  });
});

// 9. Mistaken sale helper
it("selectAllRemaining selects every remaining copy with restock true or false", () => {
  let cart = sale.emptyCart();
  cart = sale.addItem(cart, { ...item(1000, "book"), title: "Book A" }, 3);
  cart = sale.addItem(cart, { ...item(500, "standard"), title: "Bookmark" }, 2);
  cart = sale.addCashTender(cart, 5000);
  const sold = buildSaleDoc(cart);

  const partial = applyRefund(sold, [], [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], 1);
  const state = refund.refundableState(sold, [partial.doc]);

  expect(refund.selectAllRemaining(state, true)).toEqual([
    { line_id: "L1", quantity: 2, restock_quantity: 2 },
    { line_id: "L2", quantity: 2, restock_quantity: 2 },
  ]);
  expect(refund.selectAllRemaining(state, false)).toEqual([
    { line_id: "L1", quantity: 2, restock_quantity: 0 },
    { line_id: "L2", quantity: 2, restock_quantity: 0 },
  ]);
});

// 10. Bilingual EN/FR refund receipt model and HTML
it("renders bilingual EN/FR refund receipts with registration numbers, damaged notes, rounding, negative amounts, and escaped HTML", () => {
  const qcStore = storeFor({
    name: 'Northern Leaf <Books & "Co">',
    province: "QC",
    time_zone: "America/Toronto",
    gst_hst_number: "123456789 RT0001",
    qst_number: "9876543210 TQ0001",
  });
  let cart = sale.emptyCart();
  cart = sale.addItem(cart, { ...item(1001, "standard"), title: "Maps <& Moons>" }, 1);
  cart = sale.addCashTender(cart, 2000);
  const sold = buildSaleDoc(cart, { store: qcStore, receipt_number: "QC-000077" });

  const { doc } = applyRefund(sold, [], [{ line_id: "L1", quantity: 1, restock_quantity: 0 }], 1);
  const refundDoc: refund.RefundDocument = {
    ...doc,
    refund_number: "RF-000012",
    actor_name: "Maren <Admin>",
    reason: 'Water damage & "bent spine"',
  };

  const en = refund.refundReceiptModel(refundDoc, "en-CA");
  expect(en.number).toBe("Refund RF-000012");
  expect(en.original).toBe("Original receipt QC-000077");
  expect(en.staff).toBe("Processed by: Maren <Admin>");
  expect(en.reason).toBe('Reason: Water damage & "bent spine"');
  expect(en.header).toContain("GST/HST No. 123456789 RT0001");
  expect(en.header).toContain("QST No. 9876543210 TQ0001");
  expect(en.lines[0]!.note).toBe("1 damaged, not restocked");
  expect(en.subtotal.amount).toBe("-$10.01");
  expect(en.total.amount).toBe("-$11.51");
  expect(en.rounding).toEqual({ label: "Cash rounding", amount: "$0.01" });
  expect(en.tenders).toEqual([{ label: "Cash refunded", amount: "-$11.50" }]);

  const fr = refund.refundReceiptModel(refundDoc, "fr-CA");
  expect(fr.number).toBe("Remboursement RF-000012");
  expect(fr.original).toBe("Reçu d’origine QC-000077");
  expect(fr.header).toContain("N° TPS/TVH 123456789 RT0001");
  expect(fr.header).toContain("N° TVQ 9876543210 TQ0001");
  expect(fr.lines[0]!.note).toBe("1 endommagé, non remis en stock");
  expect(plainRows([fr.subtotal, fr.total, fr.rounding!])).toEqual([
    ["Sous-total", "-10,01 $"],
    ["Total remboursé", "-11,51 $"],
    ["Arrondissement comptant", "0,01 $"],
  ]);

  expect(en.approver).toBeNull();
  const approved = { ...refundDoc, approved_by_id: "staff_2", approved_by_name: "Sam <Example>" };
  expect(refund.refundReceiptModel(approved, "fr-CA").approver).toBe("Approuvé par : Sam <Example>");
  expect(refund.refundReceiptHtml(refund.refundReceiptModel(approved))).toContain(
    "<div>Processed by: Maren &#60;Admin&#62;</div><div>Approved by: Sam &#60;Example&#62;</div>",
  );

  const html = refund.refundReceiptHtml(en);
  expect(html).not.toContain("<Books");
  expect(html).not.toContain("<Admin>");
  expect(html).not.toContain("<& Moons>");
  expect(html).toContain("Maps &#60;&#38; Moons&#62;");
  expect(html).toContain("Maren &#60;Admin&#62;");

  // Non-QC store omits QST number even if qst_number is present on profile.
  const onDoc: refund.RefundDocument = {
    ...refundDoc,
    store: { ...qcStore, province: "ON" },
  };
  expect(refund.refundReceiptModel(onDoc, "en-CA").header.join(" ")).not.toContain("QST");
});

// 11. Online-only refund client
describe("createRefundClient", () => {
  const sampleRequest: refund.RefundRequest = {
    schema: refund.REFUND_REQUEST_SCHEMA,
    refund_id: "00000000-0000-4000-8000-000000000099",
    register_id: "TILL-1",
    sale_id: "00000000-0000-4000-8000-000000000010",
    receipt_number: "NL-000042",
    lines: [{ line_id: "L1", quantity: 1, restock_quantity: 1 }],
    tenders: [{ kind: "cash", amount_cents: 1000 }],
    reason: "Wrong edition",
    expected_total_cents: 1000,
  };

  it("refuses lookup and submit immediately when offline without calling fetch", async () => {
    let called = false;
    const client = refund.createRefundClient({
      online: () => false,
      fetch: async () => {
        called = true;
        throw new Error("should not call fetch");
      },
    });
    expect(await client.lookup("NL-000042")).toMatchObject({ kind: "offline" });
    expect(await client.submit(sampleRequest)).toMatchObject({ kind: "offline", retry_same_id: true });
    expect(called).toBe(false);
  });

  it("handles network failures, auth/redirect, 404, 409, ambiguous lookup, and deceptive 200 replies", async () => {
    const jsonRes = (body: unknown, status: number) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

    // Network failure
    const failing = refund.createRefundClient({
      online: () => true,
      fetch: async () => {
        throw new TypeError("network down");
      },
    });
    expect(await failing.lookup("NL-000042")).toMatchObject({ kind: "offline" });
    expect(await failing.submit(sampleRequest)).toMatchObject({ kind: "offline", retry_same_id: true });

    // 401, 403, redirect -> sign_in
    for (const res of [
      () => jsonRes({}, 401),
      () => jsonRes({}, 403),
      () => new Response(null, { status: 302, headers: { location: "/login" } }),
      () => ({ type: "opaqueredirect", status: 0, json: async () => null } as Response),
    ]) {
      const client = refund.createRefundClient({ online: () => true, fetch: async () => res() });
      expect(await client.lookup("NL-000042")).toMatchObject({ kind: "sign_in" });
      expect(await client.submit(sampleRequest)).toMatchObject({ kind: "sign_in" });
    }

    // 404 -> not_found
    const notFound = refund.createRefundClient({
      online: () => true,
      fetch: async () => jsonRes({ message: "No such sale." }, 404),
    });
    expect(await notFound.lookup("NL-404")).toEqual({ kind: "not_found", message: "No such sale." });
    expect(await notFound.submit(sampleRequest)).toEqual({ kind: "not_found", message: "No such sale." });

    // 409 -> conflict on submit, ambiguous on lookup
    const ambiguous = refund.createRefundClient({
      online: () => true,
      fetch: async () =>
        jsonRes(
          {
            error: "ambiguous_receipt",
            message: "Multiple sales matched.",
            sales: [{ sale_id: "s1", register_id: "R1", receipt_number: "NL-42", sold_at: "2026-01-15T12:00:00Z", total_cents: 1000 }],
          },
          409,
        ),
    });
    expect(await ambiguous.lookup("NL-42")).toMatchObject({
      kind: "ambiguous",
      message: "Multiple sales matched.",
      sales: [{ sale_id: "s1" }],
    });
    expect(await ambiguous.submit(sampleRequest)).toEqual({
      kind: "conflict",
      code: "ambiguous_receipt",
      message: "Multiple sales matched.",
    });

    // 200/201 accepted & already_accepted, and matching Idempotency-Key header
    const seenHeaders: string[] = [];
    for (const [status, statusLabel] of [
      [201, "accepted"],
      [200, "already_accepted"],
    ] as const) {
      const fakeRefund = { refund_id: sampleRequest.refund_id } as refund.RefundDocument;
      const client = refund.createRefundClient({
        online: () => true,
        fetch: async (_url, init) => {
          seenHeaders.push(new Headers(init?.headers).get("Idempotency-Key") ?? "");
          return jsonRes({ status: statusLabel, refund_id: sampleRequest.refund_id, refund: fakeRefund }, status);
        },
      });
      expect(await client.submit(sampleRequest)).toEqual({ kind: statusLabel, refund: fakeRefund });
    }
    expect(seenHeaders).toEqual([sampleRequest.refund_id, sampleRequest.refund_id]);

    // 408, 425, 429 are retryable with the same refund_id
    for (const code of [408, 425, 429]) {
      const retryClient = refund.createRefundClient({
        online: () => true,
        fetch: async () => jsonRes({ message: `Try again (${code})` }, code),
      });
      expect(await retryClient.submit(sampleRequest), String(code)).toEqual({
        kind: "error",
        retry_same_id: true,
        message: `Try again (${code})`,
      });
    }

    // Deceptive 200 without matching refund_id is rejected
    const deceptive = refund.createRefundClient({
      online: () => true,
      fetch: async () =>
        jsonRes({ status: "accepted", refund_id: "wrong-id", refund: { refund_id: "wrong-id" } }, 200),
    });
    expect(await deceptive.submit(sampleRequest)).toMatchObject({ kind: "error", retry_same_id: true });
  });
});

it("sends only what the server accepts for a refund to a gift card", () => {
  const cart = sale.addStoredValueTender(sale.addItem(sale.emptyCart(), item(1000), 1), {
    account_id: "sv_1", account_number: "GC-1", stored_value_kind: "gift_card", code_last4: "1234", customer_name: null, amount_cents: 1130,
  });
  const saleDoc = buildSaleDoc(cart);
  const draft: refund.RefundDraft = {
    ...refund.emptyRefundDraft(saleDoc),
    reason: "Changed mind",
    lines: [{ line_id: "L1", quantity: 1, restock_quantity: 1 }],
    tenders: [{ kind: "stored_value", amount_cents: 1130, account_id: "sv_1", account_number: "GC-1", stored_value_kind: "gift_card", code_last4: "1234", customer_name: null, original_tender_index: 0 }],
  };
  const built = refund.buildRefundRequest(draft, saleDoc, [], "ref-1", "NL-REG1");
  if (!built.ok) throw new Error(built.error.kind);
  expect(built.request.tenders).toStrictEqual([{ kind: "stored_value", amount_cents: 1130, original_tender_index: 0 }]);
});

it("says nothing about damage or restocking for a returned gift card", () => {
  const cart = sale.addCashTender(sale.addGiftCardLine(sale.emptyCart(), 2500), 2500);
  const saleDoc = buildSaleDoc(cart);
  const { doc } = applyRefund(saleDoc, [], [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], 1);
  expect(refund.refundReceiptModel(doc).lines.map((line) => line.note)).toEqual([null]);
});

it("lets card money leave as cash, recording how much", () => {
  const sold = buildSaleDoc(sale.addStandaloneCardTender(sale.addItem(sale.emptyCart(), item(1000, "zero"), 1), 1000, "ORIG"));
  const draft = {
    ...refund.emptyRefundDraft(sold),
    lines: [{ line_id: "L1", quantity: 1, restock_quantity: 1 }],
    tenders: [{ kind: "cash" as const, amount_cents: 1000 }],
    reason: "Card was cancelled",
  };
  expect(refund.buildRefundRequest(draft, sold, [], "ref-1", "NL-REG1")).toMatchObject({
    ok: true,
    settlement: { card_money_as_cash_cents: 1000 },
  });
});
