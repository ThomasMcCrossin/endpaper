// One day's till sales as a books.posting_batch/1 journal. The same sales give the same bytes.
import type { AccountingSettings, StoreProfile } from "@endpaper/admin";
import {
  buildPostingBatch, canadianTaxDrafts, IsoDate, type PostingBatch, type PostingDraft,
} from "@endpaper/contracts";
import { computeCartTax, type Province, type TaxClass, type TaxComponentAmount, taxRuleFor } from "@endpaper/domain";
import type { RefundDocument } from "@endpaper/pos/refund";
import type { SaleDocument } from "@endpaper/pos/sale";
import type { TenantContext } from "../context.ts";
import { type DrawerJournal, drawerDay } from "../pos/drawers.ts";
import { storedValueDay, type StoredValueJournalDay } from "../pos/stored-value.ts";
import { readSetting } from "../db/store.ts";
import { invalid } from "../edi/partners.ts";
import { conflict } from "../errors.ts";
import { localInstant, nextDate } from "../local-time.ts";
import { NOT_REGISTERED } from "../setup/steps.ts";
import { localDate } from "../setup/tax-preview.ts";

export interface Journal {
  batch: PostingBatch;
  sale_count: number;
  refund_count: number;
  drawer: DrawerJournal;
  stored_value: StoredValueJournalDay;
  collected_orders: { count: number; total_cents: number };
}

type JournalTaxClass = TaxClass | "mixed";
type Component = TaxComponentAmount & { tax_class: JournalTaxClass; rule: string };

const REVENUE_MEMOS: Record<TaxClass, string> = {
  book: "Sales of books", standard: "Sales of other goods", zero: "Zero-rated sales", exempt: "Tax-exempt sales",
};
const REFUND_REVENUE_MEMOS: Record<TaxClass, string> = {
  book: "Refunds of books", standard: "Refunds of other goods", zero: "Refunds of zero-rated sales", exempt: "Refunds of tax-exempt sales",
};

export function requireDate(date: string): void {
  if (!IsoDate.safeParse(date).success) throw invalid("date", "Enter the date as YYYY-MM-DD.");
}

const timezoneOf = (ctx: TenantContext): string | null => readSetting<StoreProfile>(ctx.sql, "setup.profile")?.timezone ?? null;

/** The day is the store's today, so more sales or refunds may come. */
export function isProvisional(ctx: TenantContext, date: string): boolean {
  const timezone = timezoneOf(ctx);
  return timezone !== null && date === localDate(ctx.now(), timezone);
}

function setup(ctx: TenantContext, date: string) {
  const accounting = readSetting<AccountingSettings>(ctx.sql, "setup.accounting");
  const timezone = timezoneOf(ctx);
  const { source_tenant, legal_entity_ref, start_date } = accounting ?? {};
  if (accounting?.export !== "borealbooks" || !source_tenant || !legal_entity_ref || !start_date || !timezone) {
    throw conflict("books_not_set_up", "Turn on the bookkeeping export in store setup to see daily journals.");
  }
  requireDate(date);
  if (date < start_date) throw conflict("before_start", `The bookkeeping export starts on ${start_date}. Choose that day or a later one.`);
  if (date > localDate(ctx.now(), timezone)) throw conflict("future_day", "That day has not happened yet. Choose today or an earlier day.");
  return { source_tenant, legal_entity_ref, timezone };
}

const sameAmounts = (a: TaxComponentAmount, b: TaxComponentAmount): boolean =>
  a.base_cents === b.base_cents && a.gross_cents === b.gross_cents && a.rebate_cents === b.rebate_cents && a.collected_cents === b.collected_cents;

/** Adds `part` into the entry under `key`, so totals do not depend on the order sales arrive in. */
function addInto<T extends TaxComponentAmount>(into: Map<string, T>, key: string, part: T): void {
  const total = into.get(key);
  if (!total) { into.set(key, { ...part }); return; }
  total.base_cents += part.base_cents;
  total.gross_cents += part.gross_cents;
  total.rebate_cents += part.rebate_cents;
  total.collected_cents += part.collected_cents;
}

const rateKey = (c: TaxComponentAmount): string => `${c.kind}|${c.jurisdiction}|${c.rate_tenths_bp}`;

/** The sale's tax split by tax class, which the stored totals do not keep. */
function saleTax(sale: SaleDocument): Component[] {
  const rule = taxRuleFor(sale.store.province as Province, sale.business_date);
  const id = `${sale.store.province}@${rule.effective_from}`;
  const again = computeCartTax({
    destination: { province: sale.store.province },
    date: sale.business_date,
    ...(sale.store.gst_hst_number === null && { not_collected: NOT_REGISTERED }),
    lines: sale.lines.map((line) => ({ id: line.line_id, amount_cents: line.net_cents, tax_class: line.tax_class })),
  });
  const split: Component[] = again.lines.flatMap((line) =>
    line.components.map((component) => ({ ...component, tax_class: line.tax_class, rule: id })));
  const summed = new Map<string, TaxComponentAmount>();
  for (const component of split) addInto(summed, rateKey(component), component);
  const stored = sale.totals.tax_components;
  const agrees = stored.length === summed.size && stored.every((component) => {
    const again = summed.get(rateKey(component));
    return again !== undefined && sameAmounts(component, again);
  });
  // Tax rules were corrected after this sale, so state what was really collected, without the split. Each rate
  // is named for itself: today's rule did not set it, and different rates must not be added into one line.
  return agrees ? split : stored.map((component) => (
    { ...component, tax_class: "mixed", rule: `${sale.store.province}@${component.rate_tenths_bp / 1000}%` }));
}

function drafts(
  sales: readonly SaleDocument[],
  refunds: readonly RefundDocument[],
  drawer: DrawerJournal,
  storedValue: StoredValueJournalDay,
): PostingDraft[] {
  let cash = 0, card = 0, svRedeemed = 0, svIssued = 0, rounding = 0;
  const revenue = new Map<TaxClass, number>();
  const taxes = new Map<string, Component>();
  for (const sale of sales) {
    cash -= sale.change_cents;
    for (const tender of sale.tenders) {
      if (tender.kind === "cash") cash += tender.tendered_cents;
      else if (tender.kind === "stored_value") svRedeemed += tender.amount_cents;
      else card += tender.amount_cents;
    }
    rounding += sale.totals.cash_rounding_cents;
    for (const line of sale.lines) {
      if (line.stored_value) svIssued += line.net_cents;
      else revenue.set(line.tax_class, (revenue.get(line.tax_class) ?? 0) + line.net_cents);
    }
    for (const c of saleTax(sale)) addInto(taxes, `${c.tax_class}|${c.kind}|${c.jurisdiction}|${c.rule}`, c);
  }
  let refundCash = 0, refundCard = 0, refundSvIssued = 0, refundSvClawback = 0, refundRounding = 0;
  const refundRevenue = new Map<TaxClass, number>();
  const refundTaxes = new Map<string, Component>();
  for (const refund of refunds) {
    for (const tender of refund.tenders) {
      if (tender.kind === "cash") refundCash += tender.amount_cents;
      else if (tender.kind === "stored_value") refundSvIssued += tender.amount_cents;
      else refundCard += tender.amount_cents;
    }
    refundRounding += refund.totals.cash_rounding_cents;
    for (const line of refund.lines) {
      if (line.stored_value) refundSvClawback += line.net_cents;
      else refundRevenue.set(line.tax_class, (refundRevenue.get(line.tax_class) ?? 0) + line.net_cents);
    }
    for (const c of refund.totals.tax_breakdown) addInto(refundTaxes, `${c.tax_class}|${c.kind}|${c.jurisdiction}|${c.rule}`, c);
  }
  const all: PostingDraft[] = [
    { id: "sales:cash", role: "till_cash", side: "debit", cents: cash, memo: "Cash taken at the till, after change" },
    { id: "sales:card", role: "processor_clearing", side: "debit", cents: card, memo: "Card payments taken at the till" },
    { id: "sales:stored_value_redeem", role: "stored_value_redeem", side: "debit", cents: svRedeemed, memo: "Gift cards and store credit redeemed at the till" },
    { id: "sales:stored_value_issue", role: "stored_value_issue", side: "credit", cents: svIssued, category: "gift_card", memo: "Gift cards sold and topped up" },
    { id: "sales:rounding", role: "rounding", side: "credit", cents: rounding, memo: "Cash rounding" },
    ...[...revenue].map(([tax_class, cents]): PostingDraft => (
      { id: `sales:revenue:${tax_class}`, role: "revenue", side: "credit", cents, category: tax_class, memo: REVENUE_MEMOS[tax_class] })),
    ...[...taxes.values()].flatMap((c) => canadianTaxDrafts({
      id_prefix: "sales", side: "credit", tax_class: c.tax_class,
      components: [{
        tax_kind: c.kind, jurisdiction: c.jurisdiction, rule: c.rule, base_cents: c.base_cents,
        gross_cents: c.gross_cents, rebate_cents: c.rebate_cents, collected_cents: c.collected_cents,
      }],
    })),
    // Change brought from the safe or bank, cash paid out, and what the counts found over (short is below zero).
    { id: "drawer:in:cash", role: "till_cash", side: "debit", cents: drawer.cash_in_cents, memo: "Cash added to the till" },
    { id: "drawer:in:source", role: "cash_drop", side: "credit", cents: drawer.cash_in_cents, memo: "Cash added to the till" },
    { id: "drawer:out:cash", role: "till_cash", side: "credit", cents: drawer.cash_out_cents, memo: "Cash taken out of the till" },
    { id: "drawer:out:use", role: "cash_paid_out", side: "debit", cents: drawer.cash_out_cents, memo: "Cash taken out of the till" },
    { id: "drawer:over:cash", role: "till_cash", side: "debit", cents: drawer.over_cents, memo: "Till cash over or short" },
    { id: "drawer:over:short", role: "cash_over_short", side: "credit", cents: drawer.over_cents, memo: "Till cash over or short" },
    { id: "refunds:cash", role: "till_cash", side: "credit", cents: refundCash, memo: "Cash refunded at the till" },
    { id: "refunds:card", role: "processor_clearing", side: "credit", cents: refundCard, memo: "Card refunds issued at the till" },
    { id: "refunds:stored_value_issue", role: "stored_value_issue", side: "credit", cents: refundSvIssued, memo: "Refunds issued to gift cards and store credit" },
    { id: "refunds:stored_value_clawback", role: "stored_value_issue", side: "debit", cents: refundSvClawback, category: "gift_card", memo: "Unused gift cards returned" },
    { id: "refunds:rounding", role: "rounding", side: "debit", cents: refundRounding, memo: "Cash rounding on refunds" },
    ...[...refundRevenue].map(([tax_class, cents]): PostingDraft => (
      { id: `refunds:revenue:${tax_class}`, role: "revenue", side: "debit", cents, category: tax_class, memo: REFUND_REVENUE_MEMOS[tax_class] })),
    ...[...refundTaxes.values()].flatMap((c) => canadianTaxDrafts({
      id_prefix: "refunds", side: "credit", tax_class: c.tax_class,
      components: [{
        tax_kind: c.kind, jurisdiction: c.jurisdiction, rule: c.rule, base_cents: -c.base_cents,
        gross_cents: -c.gross_cents, rebate_cents: -c.rebate_cents, collected_cents: -c.collected_cents,
      }],
    })),
    // Manual stored-value adjustments and provincial small-balance gift card cash payouts.
    { id: "stored_value:adjust:liability", role: "stored_value_issue", side: "credit", cents: storedValue.net_adjustment_cents, memo: "Manual stored-value adjustments" },
    { id: "stored_value:adjust:offset", role: "stored_value_adjustment", side: "debit", cents: storedValue.net_adjustment_cents, memo: "Manual stored-value adjustments" },
    { id: "stored_value:cash_out:redeem", role: "stored_value_redeem", side: "debit", cents: storedValue.cash_out_exact_cents, memo: "Small-balance gift card cash payouts" },
    { id: "stored_value:cash_out:cash", role: "till_cash", side: "credit", cents: storedValue.cash_out_cash_cents, memo: "Cash paid out for small gift card balances" },
    { id: "stored_value:cash_out:rounding", role: "rounding", side: "debit", cents: storedValue.cash_out_rounding_cents, memo: "Cash rounding on small-balance gift card payouts" },
  ];
  return all.sort((a, b) => (a.id < b.id ? -1 : 1));
}

export async function buildJournal(ctx: TenantContext, date: string, final: boolean): Promise<Journal> {
  const { source_tenant, legal_entity_ref, timezone } = setup(ctx, date);
  const sales = ctx.sql.all<{ body: string }>("SELECT body FROM sales WHERE business_date = ?", date)
    .map((row) => JSON.parse(row.body) as SaleDocument);
  const refunds = ctx.sql.all<{ body: string }>("SELECT body FROM refunds WHERE business_date = ?", date)
    .map((row) => JSON.parse(row.body) as RefundDocument);
  // Online orders take no payment and are rung up at the till when collected, so they are counted here
  // for the owner to see but left out of the journal, which would otherwise hold them twice.
  const collected = ctx.sql.get<{ count: number; total_cents: number }>(
    `SELECT COUNT(*) AS count, COALESCE(SUM(json_extract(body, '$.total_cents')), 0) AS total_cents
       FROM shop_orders INDEXED BY shop_orders_collected WHERE status = 'collected' AND closed_at >= ? AND closed_at < ?`,
    localInstant(date, 0, timezone).toISOString(), localInstant(nextDate(date), 0, timezone).toISOString(),
  )!;
  const drawer = drawerDay(ctx, date);
  const stored_value = storedValueDay(ctx, date);
  const batch = await buildPostingBatch(drafts(sales, refunds, drawer, stored_value), {
    system: "endpaper", kind: "daily_journal", tenant: source_tenant, legal_entity_ref, business_date: date, timezone, final,
  });
  if (!batch.totals.balanced) throw new Error(`The journal for ${date} does not balance: ${batch.totals.difference}.`);
  return { batch, sale_count: sales.length, refund_count: refunds.length, drawer, stored_value, collected_orders: collected };
}
