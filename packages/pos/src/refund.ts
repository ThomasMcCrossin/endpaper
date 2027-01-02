import {
  applyRateTenthsBp,
  assertCents,
  cashRound,
  computeLineTax,
  computeReturnTax,
  fmtCad,
  TAX_RULES,
  taxRuleFor,
  type MoneyLocale,
  type Province,
  type TaxClass,
  type TaxComponentAmount,
  type TaxRule,
} from "@endpaper/domain";
import { parseTillError, parseTillHeaders, type TillHeaders } from "./pin-pad.ts";
import {
  assertApprovalRef,
  MAX_QUANTITY,
  MAX_UNIT_CENTS,
  notCollectedOn,
  type CardResult,
  type SaleDocument,
  type SaleLine,
  type StoreProfile,
  type StoredValueSaleLine,
} from "./sale.ts";
import type { ReceiptRow } from "./receipt.ts";

export const REFUND_SCHEMA = "endpaper.pos_refund/1";
export const REFUND_REQUEST_SCHEMA = "endpaper.pos_refund_request/1";
export const MAX_REFUND_REASON = 500;
const CARD_NUMBER = /^\s*\d(?:[ -]?\d){11,18}\s*$/;

export interface RefundLineSelection {
  line_id: string;
  quantity: number;
  /** Copies to return to the shelf (0..quantity). The rest are damaged and not restocked. */
  restock_quantity: number;
}

export type RefundTenderInput =
  | { kind: "cash"; amount_cents: number }
  | {
      kind: "card";
      amount_cents: number;
      approval_ref: string;
      terminal: "standalone" | "integrated";
      /** Which card tender on the original sale is refunded. Optional only when the sale has one card tender. */
      original_tender_index?: number;
    }
  | {
      kind: "stored_value";
      amount_cents: number;
      /** Return to a stored-value tender on the original sale (follows replacements on the server). */
      original_tender_index?: number;
      /** Direct target account (gift card or customer store credit). */
      account_id?: string;
      /** Named customer choosing store credit in place of cash or card. */
      customer_id?: string;
      /** Resolved metadata populated by the server or till before settlement. */
      account_number?: string;
      stored_value_kind?: "gift_card" | "store_credit";
      code_last4?: string | null;
      customer_name?: string | null;
    };

export type RefundTender =
  | { kind: "cash"; amount_cents: number }
  | {
      kind: "card";
      amount_cents: number;
      approval_ref: string;
      terminal: "standalone" | "integrated";
      original_tender_index: number;
    }
  | {
      kind: "stored_value";
      amount_cents: number;
      account_id: string;
      account_number: string;
      stored_value_kind: "gift_card" | "store_credit";
      code_last4: string | null;
      customer_name: string | null;
      original_tender_index?: number;
    };

export interface RefundLine {
  line_id: string;
  sku: string | null;
  isbn: string | null;
  barcode: string | null;
  title: string;
  unit_cents: number;
  tax_class: TaxClass;
  /** Present when returning a gift card sale or top-up line. */
  stored_value?: StoredValueSaleLine;
  quantity: number;
  restock_quantity: number;
  net_cents: number;
  tax_cents: number;
}

export interface RefundTaxComponent extends TaxComponentAmount {
  tax_class: TaxClass | "mixed";
  rule: string;
}

export interface RefundTotals {
  subtotal_cents: number;
  tax_cents: number;
  total_cents: number;
  /** `cashRound(rest) - rest` when cash is refunded; 0 when no cash is refunded. */
  cash_rounding_cents: number;
  tax_components: TaxComponentAmount[];
  /** Tax split by class and rule for the daily journal. */
  tax_breakdown: RefundTaxComponent[];
}

export interface RefundDocument {
  schema: typeof REFUND_SCHEMA;
  refund_id: string;
  refund_number: string;
  sale_id: string;
  receipt_number: string;
  /** The till the refund was made on. Missing on refunds recorded before tills were named. */
  register_id?: string;
  sale_business_date: string;
  refunded_at: string;
  business_date: string;
  currency: "CAD";
  reason: string;
  actor_id: string | null;
  actor_name: string | null;
  store: StoreProfile;
  lines: RefundLine[];
  totals: RefundTotals;
  tenders: RefundTender[];
  /** Present when card money was given back as cash: how much, in exact cents. */
  card_money_as_cash_cents?: number;
  /** Present when stored value was given back as cash: how much, in exact cents. */
  stored_value_as_cash_cents?: number;
  /** Who approved, when approval was needed. The refund is still the actor's. */
  approved_by_id?: string;
  approved_by_name?: string;
}

export interface RefundRequest {
  schema: typeof REFUND_REQUEST_SCHEMA;
  refund_id: string;
  /** The till doing the refund, so its cash comes out of that till's drawer. */
  register_id: string;
  sale_id: string;
  receipt_number: string;
  lines: RefundLineSelection[];
  tenders: RefundTenderInput[];
  reason: string;
  /** When set, the server refuses the refund if the computed total differs (e.g. a concurrent refund changed it). */
  expected_total_cents?: number;
}

export interface RefundSummary {
  id: string;
  refund_number: string;
  sale_id: string;
  receipt_number: string;
  refunded_at: string;
  business_date: string;
  total_cents: number;
  reason: string;
  received_at: string;
  actor_id: string | null;
  actor_name: string | null;
  /** In the managers' list only. */
  approved_by_name?: string | null;
}

export interface RefundableLine {
  line_id: string;
  sku: string | null;
  isbn: string | null;
  barcode: string | null;
  title: string;
  unit_cents: number;
  tax_class: TaxClass;
  sold_quantity: number;
  refunded_quantity: number;
  remaining_quantity: number;
  sold_net_cents: number;
  refunded_net_cents: number;
  remaining_net_cents: number;
  sold_tax_cents: number;
  refunded_tax_cents: number;
  remaining_tax_cents: number;
}

export interface RefundableCard {
  tender_index: number;
  approval_ref: string;
  terminal: "standalone" | "integrated";
  paid_cents: number;
  refunded_cents: number;
  remaining_cents: number;
}

export interface RefundableStoredValue {
  tender_index: number;
  account_id: string;
  account_number: string;
  stored_value_kind: "gift_card" | "store_credit";
  code_last4: string | null;
  customer_name: string | null;
  paid_cents: number;
  refunded_cents: number;
  remaining_cents: number;
}

export interface RefundableState {
  sale_id: string;
  receipt_number: string;
  lines: RefundableLine[];
  cards: RefundableCard[];
  stored_values: RefundableStoredValue[];
  total_paid_cents: number;
  total_refunded_cents: number;
  remaining_total_cents: number;
  remaining_card_cents: number;
  /** Stored value from the original sale that still must be returned to stored value first. */
  remaining_stored_value_cents: number;
  /** Exact (unrounded) non-card, non-stored-value cents settled in cash across prior refunds on this sale. */
  cash_refunded_exact_cents: number;
  /** Actual 5-cent-rounded cash paid out across prior refunds on this sale. */
  cash_refunded_cents: number;
  /** The part of the sale not paid by card or stored value. */
  cash_part_cents: number;
}

export interface SaleLookupResult {
  sale: SaleDocument;
  sale_meta: {
    received_at: string;
    actor_id: string | null;
    actor_name: string | null;
    flag: "own_rates" | "store_settings" | "future_dated" | null;
  };
  refundable: RefundableState;
  refunds: RefundSummary[];
}

export interface AmbiguousSaleCandidate {
  sale_id: string;
  register_id: string;
  receipt_number: string;
  sold_at: string;
  total_cents: number;
}

// --- Money & tax rules -------------------------------------------------------------------------

function roundDivHalfAwayFromZero(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n;
  const magnitude = negative ? -numerator : numerator;
  const quotient = magnitude / denominator;
  const remainder = magnitude % denominator;
  const rounded = remainder * 2n >= denominator ? quotient + 1n : quotient;
  return negative ? -rounded : rounded;
}

/**
 * Exact net cents for `keptQuantity` copies remaining out of `line.quantity` copies that netted `line.net_cents`.
 * Because `f(0) = 0`, `f(Q) = net_cents`, and `f` is monotonic, returning copies in any sequence of pieces
 * telescopes (`f(held) - f(kept)`) to `line.net_cents` with zero rounding drift.
 */
function heldNetForQuantity(line: SaleLine, keptQuantity: number): number {
  if (keptQuantity <= 0) return 0;
  if (keptQuantity >= line.quantity) return line.net_cents;
  return Number(roundDivHalfAwayFromZero(BigInt(line.net_cents) * BigInt(keptQuantity), BigInt(line.quantity)));
}

const rateKey = (c: TaxComponentAmount): string => `${c.kind}|${c.jurisdiction}|${c.rate_tenths_bp}`;

const sameComponent = (a: TaxComponentAmount, b: TaxComponentAmount): boolean =>
  a.base_cents === b.base_cents &&
  a.gross_cents === b.gross_cents &&
  a.rebate_cents === b.rebate_cents &&
  a.collected_cents === b.collected_cents;

function addComponent<T extends TaxComponentAmount>(into: Map<string, T>, key: string, part: T): void {
  const existing = into.get(key);
  if (!existing) {
    into.set(key, { ...part });
    return;
  }
  existing.base_cents = assertCents(existing.base_cents + part.base_cents, "base_cents");
  existing.gross_cents = assertCents(existing.gross_cents + part.gross_cents, "gross_cents");
  existing.rebate_cents = assertCents(existing.rebate_cents + part.rebate_cents, "rebate_cents");
  existing.collected_cents = assertCents(existing.collected_cents + part.collected_cents, "collected_cents");
}

type SaleTaxPlan =
  | { kind: "rule"; rule: TaxRule; label: string | null; splitByClass: boolean }
  | { kind: "custom"; components: { component: TaxComponentAmount; books_exempt: boolean }[] };

function matchesSaleRule(sale: SaleDocument, rule: TaxRule): boolean {
  const summed = new Map<string, TaxComponentAmount>();
  for (const line of sale.lines) {
    const computed = computeLineTax({ amount_cents: line.net_cents, tax_class: line.tax_class, rule });
    if (computed.collected_cents !== line.tax_cents) return false;
    for (const c of computed.components) addComponent(summed, rateKey(c), c);
  }
  const stored = sale.totals.tax_components;
  if (stored.length !== summed.size) return false;
  return stored.every((c) => {
    const match = summed.get(rateKey(c));
    return match !== undefined && sameComponent(c, match);
  });
}

/**
 * Reconstructs the tax rule that produced `sale`, so refunds always reverse the tax that was
 * actually charged on that day (including historical rates, unregistered stores, Quebec with or
 * without QST, and `own_rates` sales).
 */
function resolveSaleTaxPlan(sale: SaleDocument): SaleTaxPlan {
  const chargedKinds = new Set(sale.totals.tax_components.map((c) => c.kind));
  const filterRule = (rule: TaxRule): TaxRule => ({
    ...rule,
    components: rule.components.filter((c) => chargedKinds.has(c.kind)),
  });

  try {
    const dateRule = taxRuleFor(sale.store.province, sale.business_date);
    // Match `books/journal.ts`: a sale counts as standard only when it agrees with the date's rule,
    // leaving out what its store did not collect. Any other subset (e.g. a registered QC store without
    // QST) is treated as `mixed` in the journal so sale and refund reverse the exact same tax category.
    const skipped = notCollectedOn(sale);
    const standardDateRule: TaxRule = { ...dateRule, components: dateRule.components.filter((c) => !skipped.includes(c.kind)) };
    if (matchesSaleRule(sale, standardDateRule)) {
      return {
        kind: "rule",
        rule: standardDateRule,
        label: `${sale.store.province}@${dateRule.effective_from}`,
        splitByClass: true,
      };
    }
    const filtered = filterRule(dateRule);
    if (matchesSaleRule(sale, filtered)) {
      return { kind: "rule", rule: filtered, label: null, splitByClass: false };
    }
  } catch {
    // Fall through to other rules / custom rates.
  }

  for (const candidate of TAX_RULES[sale.store.province as Province] ?? []) {
    const filtered = filterRule(candidate);
    if (matchesSaleRule(sale, filtered)) {
      return { kind: "rule", rule: filtered, label: null, splitByClass: false };
    }
  }

  const components = sale.totals.tax_components.map((component) => {
    const covers = (classes: readonly TaxClass[]) => {
      const covered = sale.lines.filter((line) => classes.includes(line.tax_class));
      if (covered.length === 0) return false;
      const base = covered.reduce((sum, l) => sum + l.net_cents, 0);
      const gross = covered.reduce((sum, l) => sum + applyRateTenthsBp(l.net_cents, component.rate_tenths_bp), 0);
      return base === component.base_cents && gross === component.gross_cents;
    };
    const books_exempt = !covers(["standard", "book"]) && covers(["standard"]);
    return { component, books_exempt };
  });
  return { kind: "custom", components };
}

interface LineReturnTax {
  collected_cents: number;
  components: RefundTaxComponent[];
}

const neg = (cents: number): number => (cents === 0 ? 0 : -cents);

function computeLineReturnTax(
  sale: SaleDocument,
  plan: SaleTaxPlan,
  line: SaleLine,
  returnedBeforeNet: number,
  returnNet: number,
): LineReturnTax {
  if (line.tax_class === "zero" || line.tax_class === "exempt" || returnNet === 0) {
    return { collected_cents: 0, components: [] };
  }

  if (plan.kind === "rule") {
    const ret = computeReturnTax({
      amount_cents: line.net_cents,
      returned_before_cents: returnedBeforeNet,
      return_cents: returnNet,
      tax_class: line.tax_class,
      rule: plan.rule,
    });
    const components: RefundTaxComponent[] = ret.components.map((c) => ({
      kind: c.kind,
      jurisdiction: c.jurisdiction,
      rate_tenths_bp: c.rate_tenths_bp,
      base_cents: neg(c.base_cents),
      gross_cents: neg(c.gross_cents),
      rebate_cents: neg(c.rebate_cents),
      collected_cents: neg(c.collected_cents),
      tax_class: plan.splitByClass ? line.tax_class : "mixed",
      rule: plan.label ?? `${sale.store.province}@${c.rate_tenths_bp / 1000}%`,
    }));
    return { collected_cents: neg(ret.collected_cents), components };
  }

  // Custom `own_rates` fallback: telescope gross per component, or for a rebated book its collected tax
  // and rebate, so partial returns sum to the exact original line tax and sale tax components.
  const heldNet = line.net_cents - returnedBeforeNet;
  const keptNet = heldNet - returnNet;
  const nonRebatedOrigGross = plan.components.reduce((sum, entry) => {
    if (line.tax_class === "book" && entry.books_exempt) return sum;
    if (entry.component.rebate_cents > 0 && line.tax_class === "book" && entry.component.kind === "HST") return sum;
    return sum + applyRateTenthsBp(line.net_cents, entry.component.rate_tenths_bp);
  }, 0);

  const components: RefundTaxComponent[] = [];
  let totalCollected = 0;
  for (const { component: c, books_exempt } of plan.components) {
    if (line.tax_class === "book" && books_exempt) continue;
    let gross = applyRateTenthsBp(heldNet, c.rate_tenths_bp) - applyRateTenthsBp(keptNet, c.rate_tenths_bp);
    let collected = gross;
    let rebate = 0;
    if (c.rebate_cents > 0 && line.tax_class === "book" && c.kind === "HST") {
      const origHstCollected = line.tax_cents - nonRebatedOrigGross;
      // Share both parts of the line in proportion: a rebate taken as gross less collected can go negative.
      const returned = (cents: number) => {
        const stillOn = (net: number) =>
          line.net_cents === 0 ? 0 : Number(roundDivHalfAwayFromZero(BigInt(cents) * BigInt(net), BigInt(line.net_cents)));
        return stillOn(heldNet) - stillOn(keptNet);
      };
      collected = returned(origHstCollected);
      rebate = returned(applyRateTenthsBp(line.net_cents, c.rate_tenths_bp) - origHstCollected);
      gross = collected + rebate;
    }
    components.push({
      kind: c.kind,
      jurisdiction: c.jurisdiction,
      rate_tenths_bp: c.rate_tenths_bp,
      base_cents: returnNet,
      gross_cents: gross,
      rebate_cents: rebate,
      collected_cents: collected,
      tax_class: "mixed",
      rule: `${sale.store.province}@${c.rate_tenths_bp / 1000}%`,
    });
    totalCollected += collected;
  }
  return { collected_cents: totalCollected, components };
}

/** Computes what copies, amounts, card limits and stored-value obligations remain refundable on `sale` after `priorRefunds`. */
export function refundableState(sale: SaleDocument, priorRefunds: readonly RefundDocument[]): RefundableState {
  const lineRefunded = new Map<string, { qty: number; net: number; tax: number }>();
  const cardRefunded = new Map<number, number>();
  const svRefundedByIndex = new Map<number, number>();
  let totalRefunded = 0;
  let cashRefundedCents = 0;
  let cashRefundedExactCents = 0;
  let svCoveredTotal = 0;

  for (const refund of priorRefunds) {
    totalRefunded = assertCents(totalRefunded + refund.totals.total_cents, "total_refunded");
    for (const line of refund.lines) {
      const prev = lineRefunded.get(line.line_id) ?? { qty: 0, net: 0, tax: 0 };
      lineRefunded.set(line.line_id, {
        qty: prev.qty + line.quantity,
        net: assertCents(prev.net + line.net_cents, "refunded_net"),
        tax: assertCents(prev.tax + line.tax_cents, "refunded_tax"),
      });
    }
    let refundCashPaid = 0;
    let hasCashTender = false;
    let refundSvTotal = 0;
    for (const tender of refund.tenders) {
      if (tender.kind === "card") {
        cardRefunded.set(
          tender.original_tender_index,
          assertCents((cardRefunded.get(tender.original_tender_index) ?? 0) + tender.amount_cents, "card_refunded"),
        );
      } else if (tender.kind === "stored_value") {
        refundSvTotal = assertCents(refundSvTotal + tender.amount_cents, "sv_refunded");
        if (tender.original_tender_index !== undefined) {
          svRefundedByIndex.set(
            tender.original_tender_index,
            assertCents((svRefundedByIndex.get(tender.original_tender_index) ?? 0) + tender.amount_cents, "sv_refunded"),
          );
        }
      } else {
        hasCashTender = true;
        refundCashPaid = assertCents(refundCashPaid + tender.amount_cents, "cash_refunded");
      }
    }
    svCoveredTotal = assertCents(svCoveredTotal + refundSvTotal + (refund.stored_value_as_cash_cents ?? 0), "sv_covered");
    if (hasCashTender || refund.totals.cash_rounding_cents !== 0) {
      cashRefundedCents = assertCents(cashRefundedCents + refundCashPaid, "cash_refunded");
      cashRefundedExactCents = assertCents(
        cashRefundedExactCents + (refundCashPaid - refund.totals.cash_rounding_cents),
        "cash_refunded_exact",
      );
    }
  }

  const lines: RefundableLine[] = sale.lines.map((line) => {
    const used = lineRefunded.get(line.line_id) ?? { qty: 0, net: 0, tax: 0 };
    return {
      line_id: line.line_id,
      sku: line.sku,
      isbn: line.isbn,
      barcode: line.barcode,
      title: line.title,
      unit_cents: line.unit_cents,
      tax_class: line.tax_class,
      sold_quantity: line.quantity,
      refunded_quantity: used.qty,
      remaining_quantity: line.quantity - used.qty,
      sold_net_cents: line.net_cents,
      refunded_net_cents: used.net,
      remaining_net_cents: line.net_cents - used.net,
      sold_tax_cents: line.tax_cents,
      refunded_tax_cents: used.tax,
      remaining_tax_cents: line.tax_cents - used.tax,
    };
  });

  const cards: RefundableCard[] = [];
  const stored_values: RefundableStoredValue[] = [];
  sale.tenders.forEach((tender, index) => {
    if (tender.kind === "card") {
      const refunded = cardRefunded.get(index) ?? 0;
      cards.push({
        tender_index: index,
        approval_ref: tender.approval_ref,
        terminal: tender.terminal,
        paid_cents: tender.amount_cents,
        refunded_cents: refunded,
        remaining_cents: Math.max(tender.amount_cents - refunded, 0),
      });
    } else if (tender.kind === "stored_value") {
      const refunded = svRefundedByIndex.get(index) ?? 0;
      stored_values.push({
        tender_index: index,
        account_id: tender.account_id,
        account_number: tender.account_number,
        stored_value_kind: tender.stored_value_kind,
        code_last4: tender.code_last4,
        customer_name: tender.customer_name,
        paid_cents: tender.amount_cents,
        refunded_cents: refunded,
        remaining_cents: Math.max(tender.amount_cents - refunded, 0),
      });
    }
  });

  const totalCardPaid = cards.reduce((sum, c) => sum + c.paid_cents, 0);
  const totalSvPaid = stored_values.reduce((sum, sv) => sum + sv.paid_cents, 0);

  return {
    sale_id: sale.sale_id,
    receipt_number: sale.receipt_number,
    lines,
    cards,
    stored_values,
    total_paid_cents: sale.totals.total_cents,
    total_refunded_cents: totalRefunded,
    remaining_total_cents: sale.totals.total_cents - totalRefunded,
    remaining_card_cents: cards.reduce((sum, c) => sum + c.remaining_cents, 0),
    remaining_stored_value_cents: Math.max(totalSvPaid - svCoveredTotal, 0),
    cash_refunded_exact_cents: cashRefundedExactCents,
    cash_refunded_cents: cashRefundedCents,
    cash_part_cents: Math.max(sale.totals.total_cents - totalCardPaid - totalSvPaid, 0),
  };
}

/** Selects every copy still left on the sale — how a mistaken sale is undone. */
export function selectAllRemaining(state: RefundableState, restock = true): RefundLineSelection[] {
  return state.lines
    .filter((line) => line.remaining_quantity > 0)
    .map((line) => ({
      line_id: line.line_id,
      quantity: line.remaining_quantity,
      restock_quantity: restock ? line.remaining_quantity : 0,
    }));
}

export type RefundCalculationError =
  | { kind: "empty" }
  | { kind: "duplicate_line"; line_id: string }
  | { kind: "unknown_line"; line_id: string }
  | { kind: "bad_quantity"; line_id: string }
  | { kind: "bad_restock"; line_id: string }
  | { kind: "exceeds_remaining"; line_id: string; title: string; requested: number; remaining: number };

export interface ComputedRefund {
  lines: RefundLine[];
  subtotal_cents: number;
  tax_cents: number;
  total_cents: number;
  tax_components: TaxComponentAmount[];
  tax_breakdown: RefundTaxComponent[];
}

export function computeRefund(
  sale: SaleDocument,
  priorRefunds: readonly RefundDocument[],
  selections: readonly RefundLineSelection[],
): { ok: true; computed: ComputedRefund; state: RefundableState } | { ok: false; error: RefundCalculationError } {
  if (selections.length === 0) return { ok: false, error: { kind: "empty" } };
  const state = refundableState(sale, priorRefunds);
  const saleLines = new Map(sale.lines.map((line) => [line.line_id, line]));
  const remainingLines = new Map(state.lines.map((line) => [line.line_id, line]));
  const seen = new Set<string>();
  const plan = resolveSaleTaxPlan(sale);

  const lines: RefundLine[] = [];
  const aggComponents = new Map<string, TaxComponentAmount>();
  const breakdownMap = new Map<string, RefundTaxComponent>();
  let subtotal_cents = 0;
  let tax_cents = 0;

  for (const sel of selections) {
    if (seen.has(sel.line_id)) return { ok: false, error: { kind: "duplicate_line", line_id: sel.line_id } };
    seen.add(sel.line_id);
    const saleLine = saleLines.get(sel.line_id);
    const rem = remainingLines.get(sel.line_id);
    if (!saleLine || !rem) return { ok: false, error: { kind: "unknown_line", line_id: sel.line_id } };
    if (!Number.isInteger(sel.quantity) || sel.quantity < 1 || sel.quantity > MAX_QUANTITY) {
      return { ok: false, error: { kind: "bad_quantity", line_id: sel.line_id } };
    }
    if (!Number.isInteger(sel.restock_quantity) || sel.restock_quantity < 0 || sel.restock_quantity > sel.quantity) {
      return { ok: false, error: { kind: "bad_restock", line_id: sel.line_id } };
    }
    if (sel.quantity > rem.remaining_quantity) {
      return {
        ok: false,
        error: {
          kind: "exceeds_remaining",
          line_id: sel.line_id,
          title: saleLine.title,
          requested: sel.quantity,
          remaining: rem.remaining_quantity,
        },
      };
    }

    const keptQty = rem.remaining_quantity - sel.quantity;
    const heldNet = rem.remaining_net_cents;
    const keptNet = heldNetForQuantity(saleLine, keptQty);
    const returnNet = assertCents(heldNet - keptNet, "return_net");
    const lineTax = computeLineReturnTax(sale, plan, saleLine, rem.refunded_net_cents, returnNet);

    lines.push({
      line_id: saleLine.line_id,
      sku: saleLine.sku,
      isbn: saleLine.isbn,
      barcode: saleLine.barcode,
      title: saleLine.title,
      unit_cents: saleLine.unit_cents,
      tax_class: saleLine.tax_class,
      ...(saleLine.stored_value ? { stored_value: { ...saleLine.stored_value } } : {}),
      quantity: sel.quantity,
      restock_quantity: saleLine.stored_value ? 0 : sel.restock_quantity,
      net_cents: returnNet,
      tax_cents: lineTax.collected_cents,
    });
    subtotal_cents = assertCents(subtotal_cents + returnNet, "subtotal_cents");
    tax_cents = assertCents(tax_cents + lineTax.collected_cents, "tax_cents");

    for (const c of lineTax.components) {
      addComponent(aggComponents, rateKey(c), {
        kind: c.kind,
        jurisdiction: c.jurisdiction,
        rate_tenths_bp: c.rate_tenths_bp,
        base_cents: c.base_cents,
        gross_cents: c.gross_cents,
        rebate_cents: c.rebate_cents,
        collected_cents: c.collected_cents,
      });
      addComponent(breakdownMap, `${c.tax_class}|${c.kind}|${c.jurisdiction}|${c.rule}`, c);
    }
  }

  const total_cents = assertCents(subtotal_cents + tax_cents, "total_cents");
  // Keep original sale's component order where possible.
  const order = new Map(sale.totals.tax_components.map((c, i) => [rateKey(c), i]));
  const tax_components = [...aggComponents.values()].sort(
    (a, b) => (order.get(rateKey(a)) ?? 999) - (order.get(rateKey(b)) ?? 999),
  );
  const tax_breakdown = [...breakdownMap.values()].sort((a, b) => {
    const ka = `${a.tax_class}|${a.kind}|${a.jurisdiction}|${a.rule}`;
    const kb = `${b.tax_class}|${b.kind}|${b.jurisdiction}|${b.rule}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  return {
    ok: true,
    state,
    computed: { lines, subtotal_cents, tax_cents, total_cents, tax_components, tax_breakdown },
  };
}

// --- Refund tenders & settlement ---------------------------------------------------------------

export interface RefundSettlement {
  card_cents: number;
  stored_value_cents: number;
  cash_due_cents: number;
  cash_cents: number;
  cash_rounding_cents: number;
  remaining_cents: number;
  tenders: RefundTender[];
  /** Present when card money was given back as cash: how much, in exact cents. */
  card_money_as_cash_cents?: number;
  /** Present when stored value was given back as cash: how much, in exact cents. */
  stored_value_as_cash_cents?: number;
}

export type RefundTenderError =
  | { kind: "bad_cash"; index: number; message: string }
  | { kind: "bad_card"; index: number; message: string }
  | { kind: "bad_stored_value"; index: number; message: string }
  | { kind: "card_ambiguous"; index: number }
  | { kind: "card_exceeds_paid"; tender_index: number | null; excess_cents: number }
  | { kind: "card_exceeds_total"; excess_cents: number }
  | { kind: "stored_value_exceeds_total"; excess_cents: number }
  | { kind: "stored_value_first"; message: string }
  | { kind: "insufficient"; remaining_cents: number }
  | { kind: "cash_exceeds_due"; excess_cents: number }
  | { kind: "tenders_mismatch"; message: string };

/** Checks an approval reference for standalone or integrated card refunds, refusing card numbers. */
export function assertRefundApprovalRef(ref: string, terminal: "standalone" | "integrated"): string {
  if (terminal === "standalone") return assertApprovalRef(ref);
  const value = ref.trim();
  if (value.length === 0 || value.length > 200) {
    throw new RangeError("Enter the approval reference from the terminal.");
  }
  if (CARD_NUMBER.test(value)) {
    throw new RangeError("That looks like a card number. Enter only the approval code.");
  }
  return value;
}

export interface PriorCashRefunds {
  exact_cents: number;
  paid_cents: number;
}

/** What `settleRefund` needs to know about cash and non-cash obligations on the sale. */
export interface SaleCash extends PriorCashRefunds {
  /** The part of the sale not paid by card or stored value. */
  part_cents: number;
  /** Stored value from the original sale that must be returned to stored value first. */
  stored_value_remaining_cents?: number;
  /** Card money still remaining on the original sale. */
  card_remaining_cents?: number;
}

const NO_PRIOR_CASH: PriorCashRefunds = { exact_cents: 0, paid_cents: 0 };

export function saleCash(state: RefundableState): SaleCash {
  return {
    exact_cents: state.cash_refunded_exact_cents,
    paid_cents: state.cash_refunded_cents,
    part_cents: state.cash_part_cents,
    stored_value_remaining_cents: state.remaining_stored_value_cents,
    card_remaining_cents: state.remaining_card_cents,
  };
}

/**
 * How many cents of card or stored-value money would leave as cash if `rest_cents` (exact, before 5-cent
 * rounding) were refunded in cash. Above zero, a till should guide the money back to the card.
 */
export function cardMoneyAsCash(cash: SaleCash, rest_cents: number): number {
  const over = (cents: number) => Math.max(cents - cash.part_cents, 0);
  return over(assertCents(cash.exact_cents + rest_cents, "cumulative_cash")) - over(cash.exact_cents);
}

/**
 * Validates and settles refund tenders against `total_cents`, each original card's remaining
 * refundable balance, and the stored-value-first rule:
 * - Card refunds may never displace stored value from the original sale.
 * - Card or stored-value money given as cash is allowed, and the settlement records how much.
 * - Any customer may choose store credit in place of cash or card.
 * - 5-cent cash rounding applies cumulatively only to the cash remainder.
 */
export function settleRefund(
  total_cents: number,
  tenders: readonly RefundTenderInput[],
  refundableCards: readonly RefundableCard[],
  sale_cash?: SaleCash,
): { ok: true; settlement: RefundSettlement } | { ok: false; error: RefundTenderError } {
  assertCents(total_cents, "total_cents");
  const priorCash = sale_cash ?? { ...NO_PRIOR_CASH, part_cents: refundableCards.length > 0 ? 0 : Number.MAX_SAFE_INTEGER };
  const cardsByIndex = new Map(refundableCards.map((c) => [c.tender_index, c]));
  const cardUsed = new Map<number, number>();
  const resolved: RefundTender[] = [];
  let card_cents = 0;
  let stored_value_cents = 0;
  let cash_cents = 0;
  let cashCount = 0;
  let hasZeroCash = false;

  for (let i = 0; i < tenders.length; i += 1) {
    const t = tenders[i]!;
    if (t.kind === "cash") {
      if (!Number.isSafeInteger(t.amount_cents) || t.amount_cents < 0 || t.amount_cents > MAX_UNIT_CENTS * MAX_QUANTITY) {
        return { ok: false, error: { kind: "bad_cash", index: i, message: "Cash refund amount is out of range." } };
      }
      if (t.amount_cents % 5 !== 0) {
        return { ok: false, error: { kind: "bad_cash", index: i, message: "Cash must be a multiple of 5 cents." } };
      }
      if (t.amount_cents === 0) hasZeroCash = true;
      cashCount += 1;
      cash_cents = assertCents(cash_cents + t.amount_cents, "cash_cents");
      resolved.push({ kind: "cash", amount_cents: t.amount_cents });
      continue;
    }

    if (t.kind === "stored_value") {
      if (!Number.isSafeInteger(t.amount_cents) || t.amount_cents <= 0 || t.amount_cents > MAX_UNIT_CENTS * MAX_QUANTITY) {
        return { ok: false, error: { kind: "bad_stored_value", index: i, message: "Stored value refund amount must be more than zero." } };
      }
      if (!t.account_id && !t.customer_id && t.original_tender_index === undefined) {
        return { ok: false, error: { kind: "bad_stored_value", index: i, message: "Choose a gift card or named customer for the stored value refund." } };
      }
      stored_value_cents = assertCents(stored_value_cents + t.amount_cents, "stored_value_cents");
      resolved.push({
        kind: "stored_value",
        amount_cents: t.amount_cents,
        account_id: t.account_id ?? (t.customer_id ? `customer:${t.customer_id}` : `tender:${t.original_tender_index}`),
        account_number: t.account_number ?? "",
        stored_value_kind: t.stored_value_kind ?? (t.customer_id ? "store_credit" : "gift_card"),
        code_last4: t.code_last4 ?? null,
        customer_name: t.customer_name ?? null,
        ...(t.original_tender_index !== undefined ? { original_tender_index: t.original_tender_index } : {}),
      });
      continue;
    }

    if (!Number.isSafeInteger(t.amount_cents) || t.amount_cents <= 0 || t.amount_cents > MAX_UNIT_CENTS * MAX_QUANTITY) {
      return { ok: false, error: { kind: "bad_card", index: i, message: "Card refund amount must be more than zero." } };
    }
    let approval_ref: string;
    try {
      approval_ref = assertRefundApprovalRef(t.approval_ref, t.terminal);
    } catch (error) {
      return { ok: false, error: { kind: "bad_card", index: i, message: (error as Error).message } };
    }

    let tenderIndex = t.original_tender_index;
    if (tenderIndex === undefined) {
      if (refundableCards.length === 0) {
        return { ok: false, error: { kind: "card_exceeds_paid", tender_index: null, excess_cents: t.amount_cents } };
      }
      if (refundableCards.length > 1) {
        return { ok: false, error: { kind: "card_ambiguous", index: i } };
      }
      tenderIndex = refundableCards[0]!.tender_index;
    } else if (!Number.isInteger(tenderIndex) || !cardsByIndex.has(tenderIndex)) {
      return { ok: false, error: { kind: "bad_card", index: i, message: "That card payment was not found on the original sale." } };
    }

    const card = cardsByIndex.get(tenderIndex)!;
    const nextUsed = assertCents((cardUsed.get(tenderIndex) ?? 0) + t.amount_cents, "card_used");
    if (nextUsed > card.remaining_cents) {
      return {
        ok: false,
        error: { kind: "card_exceeds_paid", tender_index: tenderIndex, excess_cents: nextUsed - card.remaining_cents },
      };
    }
    cardUsed.set(tenderIndex, nextUsed);
    card_cents = assertCents(card_cents + t.amount_cents, "card_cents");
    resolved.push({
      kind: "card",
      amount_cents: t.amount_cents,
      approval_ref,
      terminal: t.terminal,
      original_tender_index: tenderIndex,
    });
  }

  if (card_cents > total_cents) {
    return { ok: false, error: { kind: "card_exceeds_total", excess_cents: card_cents - total_cents } };
  }
  const nonCash = assertCents(card_cents + stored_value_cents, "non_cash");
  if (nonCash > total_cents) {
    return { ok: false, error: { kind: "stored_value_exceeds_total", excess_cents: nonCash - total_cents } };
  }

  if (total_cents === 0) {
    if (resolved.length > 0) {
      return { ok: false, error: { kind: "tenders_mismatch", message: "A $0.00 refund takes no payments." } };
    }
    return {
      ok: true,
      settlement: {
        card_cents: 0,
        stored_value_cents: 0,
        cash_due_cents: 0,
        cash_cents: 0,
        cash_rounding_cents: 0,
        remaining_cents: 0,
        tenders: [],
      },
    };
  }

  // Stored value paid on the original sale must return to stored value first: a card refund can never
  // displace stored value into credit card money.
  const svRequired = Math.min(total_cents, priorCash.stored_value_remaining_cents ?? 0);
  if (card_cents > Math.max(total_cents - svRequired, 0)) {
    return {
      ok: false,
      error: {
        kind: "stored_value_first",
        message: "This sale was paid with stored value. Refund stored value first before refunding to a card.",
      },
    };
  }

  const rest = assertCents(total_cents - nonCash, "rest");
  if (rest === 0) {
    if (cashCount > 0) {
      return { ok: false, error: { kind: "tenders_mismatch", message: "Non-cash refunds already cover the whole refund." } };
    }
    return {
      ok: true,
      settlement: {
        card_cents,
        stored_value_cents,
        cash_due_cents: 0,
        cash_cents: 0,
        cash_rounding_cents: 0,
        remaining_cents: 0,
        tenders: resolved,
      },
    };
  }

  const cumulativeRounded = cashRound(assertCents(priorCash.exact_cents + rest, "cumulative_cash"));
  const cash_due_cents = assertCents(cumulativeRounded - priorCash.paid_cents, "cash_due");
  const cash_rounding_cents = assertCents(cash_due_cents - rest, "cash_rounding");
  if (cashCount === 0) {
    return { ok: false, error: { kind: "insufficient", remaining_cents: cash_due_cents } };
  }
  const svShortfall = Math.max(svRequired - stored_value_cents, 0);
  const excessCash = cardMoneyAsCash(priorCash, rest);
  if (cash_due_cents > 0 && hasZeroCash) {
    return { ok: false, error: { kind: "bad_cash", index: resolved.findIndex((t) => t.kind === "cash" && t.amount_cents === 0), message: "Cash refund amount must be more than zero." } };
  }
  if (cash_cents < cash_due_cents) {
    return { ok: false, error: { kind: "insufficient", remaining_cents: cash_due_cents - cash_cents } };
  }
  if (cash_cents > cash_due_cents) {
    return { ok: false, error: { kind: "cash_exceeds_due", excess_cents: cash_cents - cash_due_cents } };
  }

  const cardCap = priorCash.card_remaining_cents ?? refundableCards.reduce((sum, c) => sum + c.remaining_cents, 0);
  const card_money_cents = Math.min(Math.max(excessCash - svShortfall, 0), cardCap);
  const stored_value_as_cash_cents = Math.max(svShortfall, Math.max(excessCash - card_money_cents, 0));

  return {
    ok: true,
    settlement: {
      card_cents,
      stored_value_cents,
      cash_due_cents,
      cash_cents,
      cash_rounding_cents,
      remaining_cents: 0,
      tenders: resolved,
      ...(card_money_cents > 0 && { card_money_as_cash_cents: card_money_cents }),
      ...(stored_value_as_cash_cents > 0 && { stored_value_as_cash_cents }),
    },
  };
}

/** How much cash (after cumulative 5-cent rounding) is left to hand back given the refund total and card refunds so far. */
export function refundCashDue(
  total_cents: number,
  card_cents = 0,
  priorCash: PriorCashRefunds = NO_PRIOR_CASH,
): { exact_cents: number; cash_due_cents: number; cash_rounding_cents: number } {
  const rest = Math.max(assertCents(total_cents - card_cents, "rest"), 0);
  if (rest === 0) return { exact_cents: 0, cash_due_cents: 0, cash_rounding_cents: 0 };
  const cash_due_cents = assertCents(cashRound(assertCents(priorCash.exact_cents + rest, "cumulative_cash")) - priorCash.paid_cents, "cash_due");
  return { exact_cents: rest, cash_due_cents, cash_rounding_cents: assertCents(cash_due_cents - rest, "cash_rounding") };
}

/** Maximum cents that can still be refunded to `original_tender_index` given the sale's state, draft tenders, and refund total. */
export function cardRefundLimit(
  state: RefundableState,
  draft: RefundDraft,
  refund_total_cents: number,
  original_tender_index: number,
): number {
  const card = state.cards.find((c) => c.tender_index === original_tender_index);
  if (!card) return 0;
  let draftCardTotal = 0;
  let draftForThisCard = 0;
  for (const t of draft.tenders) {
    if (t.kind !== "card") continue;
    draftCardTotal += t.amount_cents;
    if (t.original_tender_index === original_tender_index) draftForThisCard += t.amount_cents;
  }
  return Math.max(Math.min(card.remaining_cents - draftForThisCard, refund_total_cents - draftCardTotal), 0);
}

// --- Refund draft & integrated card terminal state machine -------------------------------------

export interface CardRefundAttempt {
  attempt_id: string;
  amount_cents: number;
  original_tender_index: number;
  status: "pending" | "requires_action" | "unknown";
}

export interface RefundDraft {
  sale_id: string;
  receipt_number: string;
  lines: RefundLineSelection[];
  tenders: RefundTender[];
  card: CardRefundAttempt | null;
  reason: string;
}

export function emptyRefundDraft(sale: Pick<SaleDocument, "sale_id" | "receipt_number">): RefundDraft {
  return {
    sale_id: sale.sale_id,
    receipt_number: sale.receipt_number,
    lines: [],
    tenders: [],
    card: null,
    reason: "",
  };
}

export function addCashRefundTender(draft: RefundDraft, amount_cents: number): RefundDraft {
  assertCents(amount_cents, "cash");
  if (amount_cents < 0 || amount_cents % 5 !== 0) throw new RangeError("Cash must be a non-negative multiple of 5 cents.");
  return { ...draft, tenders: [...draft.tenders, { kind: "cash", amount_cents }] };
}

export function addStandaloneCardRefundTender(
  draft: RefundDraft,
  amount_cents: number,
  approval_ref: string,
  original_tender_index: number,
): RefundDraft {
  assertCents(amount_cents, "card amount");
  if (amount_cents <= 0) throw new RangeError("card amount must be more than zero");
  const tender: RefundTender = {
    kind: "card",
    amount_cents,
    approval_ref: assertApprovalRef(approval_ref),
    terminal: "standalone",
    original_tender_index,
  };
  return { ...draft, tenders: [...draft.tenders, tender] };
}

export function removeRefundTender(draft: RefundDraft, index: number): RefundDraft {
  return { ...draft, tenders: draft.tenders.filter((_, i) => i !== index) };
}

export function beginCardRefundAttempt(
  draft: RefundDraft,
  attempt_id: string,
  amount_cents: number,
  original_tender_index: number,
  max_allowed_cents: number,
): RefundDraft {
  if (draft.card !== null) {
    throw new Error("A card refund is still unresolved. Check it before starting another.");
  }
  assertCents(amount_cents, "card amount");
  assertCents(max_allowed_cents, "max allowed card refund");
  if (amount_cents <= 0) throw new RangeError("card amount must be more than zero");
  if (amount_cents > max_allowed_cents) {
    throw new RangeError("Card refund exceeds the remaining limit for this card or refund.");
  }
  return {
    ...draft,
    card: { attempt_id, amount_cents, original_tender_index, status: "pending" },
  };
}

function approveCardRefund(draft: RefundDraft, attempt: CardRefundAttempt, approval_ref: string): RefundDraft {
  const tender: RefundTender = {
    kind: "card",
    amount_cents: attempt.amount_cents,
    approval_ref,
    terminal: "integrated",
    original_tender_index: attempt.original_tender_index,
  };
  return { ...draft, card: null, tenders: [...draft.tenders, tender] };
}

export function applyCardRefundResult(draft: RefundDraft, attempt_id: string, result: CardResult): RefundDraft {
  const attempt = draft.card;
  if (attempt === null || attempt.attempt_id !== attempt_id) return draft;
  if (result.status === "succeeded") return approveCardRefund(draft, attempt, result.provider_ref ?? attempt_id);
  if (result.status === "failed") return { ...draft, card: null };
  return { ...draft, card: { ...attempt, status: result.status } };
}

export function applyCardRefundCancelResult(draft: RefundDraft, attempt_id: string, result: CardResult): RefundDraft {
  const attempt = draft.card;
  if (attempt === null || attempt.attempt_id !== attempt_id) return draft;
  if (result.status === "succeeded") return { ...draft, card: null };
  return { ...draft, card: { ...attempt, status: "unknown" } };
}

export function resolveCardRefundByHand(
  draft: RefundDraft,
  attempt_id: string,
  seen: { approved: true; approval_ref: string } | { approved: false },
): RefundDraft {
  const attempt = draft.card;
  if (attempt === null || attempt.attempt_id !== attempt_id) return draft;
  if (!seen.approved) return { ...draft, card: null };
  return approveCardRefund(draft, attempt, assertApprovalRef(seen.approval_ref));
}

export interface CardRefundTerminal {
  start(request: { attempt_id: string; amount_cents: number; original_approval_ref: string }): Promise<CardResult>;
  status(attempt_id: string): Promise<CardResult>;
  cancel(attempt_id: string): Promise<CardResult>;
}

export type UpdateRefundDraft = (change: (draft: RefundDraft) => RefundDraft) => Promise<{ draft: RefundDraft }>;

async function askTerminal(call: () => Promise<CardResult>): Promise<CardResult> {
  try {
    return await call();
  } catch {
    return { status: "unknown" };
  }
}

export async function startCardRefund(
  update: UpdateRefundDraft,
  terminal: CardRefundTerminal,
  attempt_id: string,
  amount_cents: number,
  original_tender_index: number,
  original_approval_ref: string,
  max_allowed_cents: number,
): Promise<RefundDraft> {
  await update((draft) => beginCardRefundAttempt(draft, attempt_id, amount_cents, original_tender_index, max_allowed_cents));
  const result = await askTerminal(() => terminal.start({ attempt_id, amount_cents, original_approval_ref }));
  return (await update((draft) => applyCardRefundResult(draft, attempt_id, result))).draft;
}

export async function checkCardRefund(
  update: UpdateRefundDraft,
  terminal: CardRefundTerminal,
  attempt_id: string,
): Promise<RefundDraft> {
  const result = await askTerminal(() => terminal.status(attempt_id));
  return (await update((draft) => applyCardRefundResult(draft, attempt_id, result))).draft;
}

export async function cancelCardRefund(
  update: UpdateRefundDraft,
  terminal: CardRefundTerminal,
  attempt_id: string,
): Promise<RefundDraft> {
  const result = await askTerminal(() => terminal.cancel(attempt_id));
  return (await update((draft) => applyCardRefundCancelResult(draft, attempt_id, result))).draft;
}

export type BuildRefundRequestError =
  | RefundCalculationError
  | RefundTenderError
  | { kind: "card_unresolved" }
  | { kind: "missing_reason" };

/**
 * The server refuses an account's number, kind and holder in a request: it looks them up itself. A stored-value
 * tender goes out as its amount and the one thing that says where it goes back. `settled` keeps `asked`'s order.
 */
function wireTenders(asked: readonly RefundTenderInput[], settled: readonly RefundTender[]): RefundTenderInput[] {
  const stored = asked.filter((t) => t.kind === "stored_value");
  let next = 0;
  return settled.map((tender) => {
    if (tender.kind !== "stored_value") return tender;
    const { kind, amount_cents, original_tender_index, customer_id, account_id } = stored[next++]!;
    if (original_tender_index !== undefined) return { kind, amount_cents, original_tender_index };
    return customer_id ? { kind, amount_cents, customer_id } : { kind, amount_cents, account_id: account_id! };
  });
}

/** Validates a completed refund draft against the sale and prior refunds and builds the wire request. */
export function buildRefundRequest(
  draft: RefundDraft,
  sale: SaleDocument,
  priorRefunds: readonly RefundDocument[],
  refund_id: string,
  /** The till doing the refund. */
  register_id: string,
): { ok: true; request: RefundRequest; computed: ComputedRefund; settlement: RefundSettlement } | { ok: false; error: BuildRefundRequestError } {
  if (draft.card !== null) return { ok: false, error: { kind: "card_unresolved" } };
  const reason = draft.reason.trim();
  if (!reason || reason.length > MAX_REFUND_REASON) return { ok: false, error: { kind: "missing_reason" } };
  const calc = computeRefund(sale, priorRefunds, draft.lines);
  if (!calc.ok) return calc;
  const settled = settleRefund(calc.computed.total_cents, draft.tenders, calc.state.cards, saleCash(calc.state));
  if (!settled.ok) return settled;
  return {
    ok: true,
    computed: calc.computed,
    settlement: settled.settlement,
    request: {
      schema: REFUND_REQUEST_SCHEMA,
      refund_id,
      register_id,
      sale_id: sale.sale_id,
      receipt_number: sale.receipt_number,
      lines: draft.lines.map((l) => ({ ...l })),
      tenders: wireTenders(draft.tenders, settled.settlement.tenders),
      reason,
      expected_total_cents: calc.computed.total_cents,
    },
  };
}

// --- Refund receipt (bilingual EN/FR, 80 mm) ---------------------------------------------------

const REFUND_WORDS = {
  "en-CA": {
    title: "Refund",
    original: "Original receipt",
    staff: "Processed by",
    approver: "Approved by: ",
    reason: "Reason",
    registration: "GST/HST No.",
    qstRegistration: "QST No.",
    subtotal: "Subtotal",
    rebate: "Book rebate",
    total: "Total refunded",
    rounding: "Cash rounding",
    cash: "Cash refunded",
    card: "Card refunded",
    giftCard: "Gift card",
    storeCredit: "Store credit",
    approval: "approval",
    damaged: "damaged, not restocked",
    tax: { GST: "GST", HST: "HST", PST: "PST", RST: "RST", QST: "QST" },
  },
  "fr-CA": {
    title: "Remboursement",
    original: "Reçu d’origine",
    staff: "Traité par",
    approver: "Approuvé par : ",
    reason: "Motif",
    registration: "N° TPS/TVH",
    qstRegistration: "N° TVQ",
    subtotal: "Sous-total",
    rebate: "Remboursement sur les livres",
    total: "Total remboursé",
    rounding: "Arrondissement comptant",
    cash: "Comptant remboursé",
    card: "Carte remboursée",
    giftCard: "Carte-cadeau",
    storeCredit: "Crédit magasin",
    approval: "autorisation",
    damaged: "endommagé, non remis en stock",
    tax: { GST: "TPS", HST: "TVH", PST: "TVP", RST: "TVD", QST: "TVQ" },
  },
} as const;

export interface RefundReceipt {
  locale: MoneyLocale;
  header: string[];
  number: string;
  original: string;
  date: string;
  staff: string | null;
  approver: string | null;
  reason: string;
  lines: { title: string; detail: string; amount: string; note: string | null }[];
  subtotal: ReceiptRow;
  taxes: ReceiptRow[];
  total: ReceiptRow;
  rounding: ReceiptRow | null;
  tenders: ReceiptRow[];
}

function percent(component: TaxComponentAmount, locale: MoneyLocale): string {
  return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 3 }).format(
    component.rate_tenths_bp / 100_000,
  );
}

export function refundReceiptModel(refund: RefundDocument, locale: MoneyLocale = "en-CA"): RefundReceipt {
  const words = REFUND_WORDS[locale];
  const money = (cents: number) => fmtCad(cents, locale);
  const row = (label: string, cents: number): ReceiptRow => ({ label, amount: money(cents) });

  const header = [refund.store.name, ...refund.store.address];
  if (refund.store.gst_hst_number !== null) header.push(`${words.registration} ${refund.store.gst_hst_number}`);
  if (refund.store.province === "QC" && refund.store.qst_number) {
    header.push(`${words.qstRegistration} ${refund.store.qst_number}`);
  }

  const taxes: ReceiptRow[] = [];
  for (const component of refund.totals.tax_components) {
    const name = `${words.tax[component.kind]} ${percent(component, locale)}`;
    taxes.push(row(name, neg(component.gross_cents)));
    if (component.rebate_cents !== 0) {
      taxes.push(row(`${words.rebate} (${words.tax[component.kind]})`, component.rebate_cents));
    }
  }

  const rounding = refund.totals.cash_rounding_cents;
  return {
    locale,
    header,
    number: `${words.title} ${refund.refund_number}`,
    original: `${words.original} ${refund.receipt_number}`,
    date: new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: refund.store.time_zone,
    }).format(new Date(refund.refunded_at)),
    staff: refund.actor_name ? `${words.staff}: ${refund.actor_name}` : null,
    approver: refund.approved_by_name ? `${words.approver}${refund.approved_by_name}` : null,
    reason: `${words.reason}: ${refund.reason}`,
    lines: refund.lines.map((line) => {
      const damaged = line.quantity - line.restock_quantity;
      return {
        title: line.title,
        detail: `${line.quantity} × ${money(line.unit_cents)}`,
        amount: money(neg(line.net_cents)),
        // A gift card is never stock, so its line says nothing about damage or restocking.
        note: !line.stored_value && damaged > 0 ? `${damaged} ${words.damaged}` : null,
      };
    }),
    subtotal: row(words.subtotal, neg(refund.totals.subtotal_cents)),
    taxes,
    total: row(words.total, neg(refund.totals.total_cents)),
    rounding: rounding === 0 ? null : row(words.rounding, neg(rounding)),
    tenders: refund.tenders.map((t) => {
      if (t.kind === "cash") return row(words.cash, neg(t.amount_cents));
      if (t.kind === "stored_value") {
        const label =
          t.stored_value_kind === "gift_card"
            ? `${words.giftCard}${t.code_last4 ? ` (••••-${t.code_last4})` : ""}`
            : `${words.storeCredit}${t.customer_name ? ` (${t.customer_name})` : ""}`;
        return row(label, neg(t.amount_cents));
      }
      return row(`${words.card}, ${words.approval} ${t.approval_ref}`, neg(t.amount_cents));
    }),
  };
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function refundReceiptHtml(receipt: RefundReceipt): string {
  const row = (r: ReceiptRow, cls = "") =>
    `<div class="r-row ${cls}"><span>${escapeHtml(r.label)}</span><span>${escapeHtml(r.amount)}</span></div>`;
  return [
    `<div class="receipt receipt-refund" lang="${escapeHtml(receipt.locale)}">`,
    `<header>${receipt.header.map((l) => `<div>${escapeHtml(l)}</div>`).join("")}</header>`,
    `<div>${escapeHtml(receipt.number)}</div>`,
    `<div>${escapeHtml(receipt.original)}</div>`,
    `<div>${escapeHtml(receipt.date)}</div>`,
    receipt.staff ? `<div>${escapeHtml(receipt.staff)}</div>` : "",
    receipt.approver ? `<div>${escapeHtml(receipt.approver)}</div>` : "",
    `<div>${escapeHtml(receipt.reason)}</div><hr>`,
    ...receipt.lines.map(
      (line) =>
        `<div>${escapeHtml(line.title)}</div>${row({ label: line.detail, amount: line.amount })}` +
        (line.note ? `<div>${escapeHtml(line.note)}</div>` : ""),
    ),
    "<hr>",
    row(receipt.subtotal),
    ...receipt.taxes.map((t) => row(t)),
    row(receipt.total, "r-total"),
    receipt.rounding ? row(receipt.rounding) : "",
    ...receipt.tenders.map((t) => row(t)),
    "</div>",
  ].join("");
}

// --- Online-only client transport --------------------------------------------------------------

export const OFFLINE_REFUND_MESSAGE = "Refunds need a connection to the server. Reconnect and try again.";

export type LookupOutcome =
  | { kind: "found"; lookup: SaleLookupResult }
  | { kind: "not_found"; message: string }
  | { kind: "ambiguous"; message: string; sales: AmbiguousSaleCandidate[] }
  | { kind: "offline"; message: string }
  | { kind: "sign_in"; message: string }
  | { kind: "locked"; message: string }
  | { kind: "error"; message: string };

export type RefundSubmitOutcome =
  | { kind: "accepted"; refund: RefundDocument }
  | { kind: "already_accepted"; refund: RefundDocument }
  | { kind: "offline"; retry_same_id: boolean; message: string }
  | { kind: "sign_in"; message: string }
  | { kind: "pin_error"; code: string; message: string; waitSeconds?: number }
  | { kind: "not_found"; message: string }
  | { kind: "conflict"; code: string; message: string }
  | { kind: "rejected"; code: string; message: string }
  | { kind: "error"; retry_same_id: boolean; message: string };

export interface RefundClientOptions {
  fetch?: typeof fetch;
  online?: () => boolean;
  lookupUrl?: string;
  refundUrl?: string;
  timeoutMs?: number;
  /** Sends `X-Till-Staff` of the person currently shown on a trusted till. */
  staffId?: () => string | null;
  /** Called on 401 so a trusted till confirms with `/api/till/state` before clearing saved state. */
  onUnauthorized?: () => void;
  /** Called on `409 locked` with the response headers and the request's `X-Till-Staff`. */
  onLocked?: (message: string, info?: { headers: TillHeaders; requestStaffId: string | null }) => void;
  /** Called with `x-till-id` and `x-till-seq` on every response. */
  onTillHeaders?: (headers: TillHeaders) => void;
}

export interface RefundClient {
  lookup(receiptNumber: string, saleId?: string): Promise<LookupOutcome>;
  submit(request: RefundRequest, submitOptions?: { approverPin?: string }): Promise<RefundSubmitOutcome>;
}

const defaultOnline = (): boolean =>
  typeof navigator === "undefined" ? true : (navigator as { onLine?: boolean }).onLine !== false;

/**
 * Online-only refund client. Refunds are never queued offline because the server must check
 * what was already refunded on the sale.
 */
export function createRefundClient(options: RefundClientOptions = {}): RefundClient {
  const send = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const isOnline = options.online ?? defaultOnline;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const lookupBase = options.lookupUrl ?? "/api/pos/sales/lookup";
  const refundUrl = options.refundUrl ?? "/api/pos/refunds";

  return {
    async lookup(receiptNumber, saleId) {
      if (!isOnline()) return { kind: "offline", message: OFFLINE_REFUND_MESSAGE };
      const params = new URLSearchParams({ receipt_number: receiptNumber.trim() });
      if (saleId) params.set("sale_id", saleId);
      let response: Response;
      let reply: Record<string, unknown> = {};
      let staff: string | null = null;
      try {
        staff = options.staffId?.() ?? null;
        response = await send(`${lookupBase}?${params.toString()}`, {
          method: "GET",
          ...(staff ? { headers: { "X-Till-Staff": staff } } : {}),
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
        const parsed: unknown = await response.json().catch(() => null);
        if (typeof parsed === "object" && parsed !== null) reply = parsed as Record<string, unknown>;
      } catch {
        return { kind: "offline", message: "The server could not be reached. Refunds need a connection to the server." };
      }
      const { status } = response;
      const tillHeaders = parseTillHeaders(response.headers);
      if (status === 401) {
        options.onUnauthorized?.();
        return { kind: "sign_in", message: "Sign in to look up sales and process refunds." };
      }
      if ((response.type as string) === "opaqueredirect" || (status >= 300 && status < 400) || status === 403) {
        return { kind: "sign_in", message: "Sign in to look up sales and process refunds." };
      }
      const said = typeof reply.message === "string" ? reply.message : `The server answered ${status}.`;
      if (status === 409 && reply.error === "locked") {
        options.onLocked?.(said, { headers: tillHeaders, requestStaffId: staff });
        return { kind: "locked", message: said };
      }
      options.onTillHeaders?.(tillHeaders);
      if (status === 200 && typeof reply.sale === "object" && reply.sale !== null && typeof reply.refundable === "object" && reply.refundable !== null) {
        return { kind: "found", lookup: reply as unknown as SaleLookupResult };
      }
      if (status === 404) return { kind: "not_found", message: said };
      if (status === 409 && reply.error === "ambiguous_receipt" && Array.isArray(reply.sales)) {
        return { kind: "ambiguous", message: said, sales: reply.sales as AmbiguousSaleCandidate[] };
      }
      return { kind: "error", message: said };
    },

    async submit(request, submitOptions) {
      if (!isOnline()) {
        // Always advise keeping the same refund_id in case an earlier attempt timed out after committing.
        return { kind: "offline", retry_same_id: true, message: OFFLINE_REFUND_MESSAGE };
      }
      let response: Response;
      let reply: Record<string, unknown> = {};
      let staff: string | null = null;
      try {
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          "Idempotency-Key": request.refund_id,
        };
        staff = options.staffId?.() ?? null;
        if (staff) headers["X-Till-Staff"] = staff;
        // Sent on this request only; never stored on `request` or persisted anywhere.
        if (submitOptions?.approverPin) headers["X-Approver-PIN"] = submitOptions.approverPin;
        response = await send(refundUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(request),
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
        const parsed: unknown = await response.json().catch(() => null);
        if (typeof parsed === "object" && parsed !== null) reply = parsed as Record<string, unknown>;
      } catch {
        return {
          kind: "offline",
          retry_same_id: true,
          message:
            "The server could not be reached. Refunds need a connection to the server. Retry with the same refund ID once connected so it is not recorded twice.",
        };
      }
      const { status } = response;
      const tillHeaders = parseTillHeaders(response.headers);
      if (status === 401) {
        options.onUnauthorized?.();
        return { kind: "sign_in", message: "Sign in to record refunds." };
      }
      if ((response.type as string) === "opaqueredirect" || (status >= 300 && status < 400) || status === 403) {
        return { kind: "sign_in", message: "Sign in to record refunds." };
      }
      const parsedError = parseTillError(status, reply, response.headers.get("Retry-After"));
      const said = parsedError.message;
      const code = parsedError.code;
      if (status >= 200 && status < 300) {
        options.onTillHeaders?.(tillHeaders);
        const refund = reply.refund as RefundDocument | undefined;
        if (
          reply.refund_id === request.refund_id &&
          (reply.status === "accepted" || reply.status === "already_accepted") &&
          refund?.refund_id === request.refund_id
        ) {
          return { kind: reply.status, refund };
        }
        return { kind: "error", retry_same_id: true, message: "The reply did not confirm the refund." };
      }
      if ((status === 409 && code === "pin_wrong") || (status === 429 && code === "pin_wait")) {
        options.onTillHeaders?.(tillHeaders);
        return {
          kind: "pin_error",
          code,
          message: said,
          ...(parsedError.waitSeconds !== undefined ? { waitSeconds: parsedError.waitSeconds } : {}),
        };
      }
      if (status === 409 && code === "locked") {
        options.onLocked?.(said, { headers: tillHeaders, requestStaffId: staff });
        return { kind: "conflict", code, message: said };
      }
      options.onTillHeaders?.(tillHeaders);
      if (status === 404) return { kind: "not_found", message: said };
      if (status === 409) return { kind: "conflict", code, message: said };
      if (status === 408 || status === 425 || status === 429) {
        return { kind: "error", retry_same_id: true, message: said };
      }
      if (status >= 400 && status < 500) return { kind: "rejected", code, message: said };
      return { kind: "error", retry_same_id: true, message: said };
    },
  };
}
