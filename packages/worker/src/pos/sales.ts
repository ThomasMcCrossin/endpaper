// Takes in the till's finished sales. The till was possibly offline and the customer has gone home, so
// a sale is checked for adding up, never against today's prices or stock.
import type { Page, Stamp, StoreProfile, TaxSettings } from "@endpaper/admin";
import { applyRateTenthsBp, computeLineTax, type Province, PROVINCES, TAX_RULES, type TaxClass, taxRuleFor } from "@endpaper/domain";
import {
  assertApprovalRef, buildSale, lineAmounts, MAX_QUANTITY, MAX_UNIT_CENTS, notCollected, SALE_SCHEMA, settle, storeDate, type Cart, type SaleDocument, type StoredValueTender, type Tender,
} from "@endpaper/pos/sale";
import type { GiftCardSlipData } from "@endpaper/pos/stored-value";
import { z } from "zod";
import { noteLateSale } from "../books/late-sales.ts";
import { takeStock } from "../catalogue/items.ts";
import { nowIso, type TenantContext } from "../context.ts";
import { type PageRequest, pageLimit, readSetting } from "../db/store.ts";
import { AppError, conflict } from "../errors.ts";
import { gstRegistered, notCollected as storeNotCollected } from "../setup/steps.ts";
import { MAX_TITLE, resolveLine } from "./catalogue.ts";
import { noteDrawerSale } from "./drawers.ts";
import { applySaleStoredValue, issuedCardsForSale } from "./stored-value.ts";

const id = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
const text = (max: number) => z.string().max(max);
const cents = z.int();
const price = z.int().min(0).max(MAX_UNIT_CENTS);
const isTimeZone = (zone: string): boolean => {
  try { new Intl.DateTimeFormat("en-CA", { timeZone: zone }); return true; } catch { return false; }
};
const isPrintedInstant = (value: string): boolean => {
  const at = new Date(value);
  return !Number.isNaN(at.getTime()) && at.toISOString() === value;
};

const discount = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("percent"), percent: z.int().min(0).max(100) }),
  z.strictObject({ kind: z.literal("cents"), cents: price }),
]);
const svId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const storedValueLine = z.strictObject({
  action: z.enum(["issue", "top_up"]),
  account_id: svId.optional(),
  account_number: text(40).optional(),
  code_last4: z.string().regex(/^[0-9A-Z]{4}$/).optional(),
});
const tender = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("cash"), tendered_cents: cents }),
  z.strictObject({ kind: z.literal("card"), amount_cents: cents, approval_ref: text(200), terminal: z.enum(["standalone", "integrated"]) }),
  z.strictObject({
    kind: z.literal("stored_value"),
    account_id: svId,
    account_number: text(40),
    stored_value_kind: z.enum(["gift_card", "store_credit"]),
    code_last4: z.string().regex(/^[0-9A-Z]{4}$/).nullable(),
    customer_name: text(200).nullable(),
    amount_cents: cents,
    code_token: z.string().regex(/^svt_[0-9a-f]{32}$/).optional(),
  }),
]);
const saleSchema = z.strictObject({
  schema: z.literal(SALE_SCHEMA),
  sale_id: id,
  register_id: id,
  receipt_number: id,
  sold_at: z.string().refine(isPrintedInstant),
  business_date: text(10),
  currency: z.literal("CAD"),
  store: z.strictObject({
    name: text(200), address: z.array(text(400)).max(10), gst_hst_number: text(40).nullable(), qst_number: text(40).optional(),
    province: z.enum(PROVINCES as [string, ...string[]]), time_zone: text(64).refine(isTimeZone),
  }),
  lines: z.array(z.strictObject({
    line_id: id, sku: text(64).nullable(), isbn: text(32).nullable(), barcode: text(64).nullable(), title: text(MAX_TITLE),
    unit_cents: price, tax_class: z.enum(["book", "standard", "zero", "exempt"]), stored_value: storedValueLine.optional(),
    quantity: z.int().min(1).max(MAX_QUANTITY),
    discount: discount.nullable(), discount_cents: cents, net_cents: cents, tax_cents: cents, note: text(200),
  })).min(1).max(5_000),
  totals: z.strictObject({
    subtotal_cents: cents, discount_cents: cents, tax_cents: cents, total_cents: cents, cash_rounding_cents: cents,
    tax_components: z.array(z.strictObject({
      kind: text(8), jurisdiction: text(8), rate_tenths_bp: cents, base_cents: cents, gross_cents: cents, rebate_cents: cents, collected_cents: cents,
    })).max(20),
  }),
  tenders: z.array(tender).max(100),
  change_cents: cents,
  note: text(500),
});

const CARD_NUMBER = /^\s*\d(?:[ -]?\d){11,18}\s*$/;
const badSale = (path: string): AppError => new AppError(422, "bad_sale", `This sale could not be read. Check "${path}".`);

/** Equality of parsed JSON, ignoring the order of object keys. */
function same(a: unknown, b: unknown): boolean {
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return a === b;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((key) => key in b && same((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

function checkTenders(sale: SaleDocument): void {
  let hasStoredValueLine = false;
  sale.lines.forEach((line, i) => {
    if (!line.stored_value) return;
    hasStoredValueLine = true;
    if (line.tax_class !== "zero") throw badSale(`lines.${i}.tax_class`);
    if (line.quantity !== 1) throw badSale(`lines.${i}.quantity`);
    if (line.discount !== null || line.discount_cents !== 0) throw badSale(`lines.${i}.discount`);
    if (line.net_cents < 100 || line.tax_cents !== 0) throw badSale(`lines.${i}.unit_cents`);
    if (line.stored_value.action === "top_up" && !line.stored_value.account_id) throw badSale(`lines.${i}.stored_value.account_id`);
  });
  let hasStoredValueTender = false;
  sale.tenders.forEach((paid, i) => {
    if (paid.kind === "cash") {
      if (paid.tendered_cents < 0 || paid.tendered_cents % 5 !== 0) throw badSale(`tenders.${i}.tendered_cents`);
      return;
    }
    if (paid.kind === "stored_value") {
      hasStoredValueTender = true;
      if (paid.amount_cents <= 0) throw badSale(`tenders.${i}.amount_cents`);
      return;
    }
    if (paid.amount_cents <= 0) throw badSale(`tenders.${i}.amount_cents`);
    // A cashier types the standalone kind. An integrated terminal's reference may be a long id of any shape.
    if (paid.terminal === "integrated" && !CARD_NUMBER.test(paid.approval_ref)) return;
    try { assertApprovalRef(paid.approval_ref); } catch { throw badSale(`tenders.${i}.approval_ref`); }
  });
  if (hasStoredValueLine && hasStoredValueTender) {
    throw conflict("stored_value_cannot_buy_gift_card", "Gift cards cannot be purchased or topped up using a gift card or store credit.");
  }
}

/** Ring the sale up again with the till's own code. Anything that comes out differently is refused. */
function addsUp(sale: SaleDocument): boolean {
  const plainTenders: Tender[] = [];
  const storedValueTenders: StoredValueTender[] = [];
  for (const t of sale.tenders) {
    if (t.kind === "stored_value") storedValueTenders.push(t);
    else plainTenders.push(t);
  }
  const cart: Cart = {
    lines: sale.lines.map(({ line_id, discount_cents: _discount, net_cents: _net, tax_cents: _tax, ...line }) => ({ id: line_id, ...line })),
    note: sale.note,
    tenders: plainTenders,
    ...(storedValueTenders.length > 0 ? { stored_value_tenders: storedValueTenders } : {}),
    card: null,
    next_line: sale.lines.length + 1,
  };
  try {
    const built = buildSale(cart, {
      sale_id: sale.sale_id, register_id: sale.register_id, receipt_number: sale.receipt_number,
      sold_at: new Date(sale.sold_at), store: sale.store,
    });
    if (!built.ok) return false;
    // Tender order in the sale document may interleave cash/card/stored_value; compare totals and multiset of tenders.
    const sameOrder = same(built.sale, sale);
    if (sameOrder) return true;
    const { tenders: _bt, ...builtHead } = built.sale;
    const { tenders: _st, ...saleHead } = sale;
    const sorted = (ts: readonly SaleDocument["tenders"][number][]) =>
      [...ts].map((t) => JSON.stringify(t)).sort();
    return same(builtHead, saleHead) && same(sorted(built.sale.tenders), sorted(sale.tenders));
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

/** How far ahead of the server's clock a sale may be dated before it is flagged. */
const HOUR_MS = 60 * 60 * 1000;
/** Above any Canadian sales tax: 20%, in tenths of a basis point. */
const MAX_RATE = 20_000;
const total = <T>(list: readonly T[], of: (entry: T) => number): number => list.reduce((sum, entry) => sum + of(entry), 0);

const isFederal = (c: { kind: string }): boolean => c.kind === "GST" || c.kind === "HST";

/** The least GST or HST a class has borne under any rule, or null where some rule charges it none, as on zero-rated goods. */
function federalFloor(tax_class: TaxClass): { rate: number; collected: number } | null {
  // On $1,000.00 the cents collected are the rate after any rebate, in tenths of a basis point.
  const federal = Object.values(TAX_RULES).flat()
    .map((rule) => computeLineTax({ amount_cents: 100_000, tax_class, rule }).components.find(isFederal));
  return federal.every((c) => c !== undefined)
    ? { rate: Math.min(...federal.map((c) => c.rate_tenths_bp)), collected: Math.min(...federal.map((c) => c.collected_cents)) }
    : null;
}

/**
 * Whether the sale adds up at the rates it states itself, for a till still on the rates from before a
 * correction. Every amount is worked out again except what only those old rules could say, which is
 * deliberately not checked: that the rates were ever the law, how much of a book's HST was rebated (and so
 * how a book line's tax splits), and whether a provincial tax charged today is missing. Hence such a sale is
 * flagged. GST or HST is different: every rule puts it on some classes, so a sale carrying a number must still
 * bear at least the lowest of it on each such line.
 */
function addsUpAtOwnRates(sale: SaleDocument): boolean {
  const { lines, totals, store } = sale;
  try {
    // Throws for a day before there were any rules, as ringing it up would.
    taxRuleFor(store.province, sale.business_date);
    if (sale.business_date !== storeDate(new Date(sale.sold_at), store.time_zone)) return false;
    const amounts = lines.map((line) => lineAmounts({ ...line, id: line.line_id }));
    if (lines.some((line, i) => line.discount_cents !== amounts[i]!.discount_cents || line.net_cents !== amounts[i]!.net_cents)) return false;

    const known = TAX_RULES[store.province as Province].flatMap((rule) => rule.components)
      .filter((c) => store.gst_hst_number !== null || !isFederal(c));
    const floors = lines.map((line) => (store.gst_hst_number !== null && line.net_cents > 0 ? federalFloor(line.tax_class) : null));
    const federal = new Set<number>();
    const seen = new Set<string>();
    /** The most tax each line can carry: the sum of its components before any rebate. */
    const most = lines.map(() => 0);
    for (const c of totals.tax_components) {
      if (seen.has(c.kind) || !known.some((k) => k.kind === c.kind && k.jurisdiction === c.jurisdiction)) return false;
      seen.add(c.kind);
      if (c.rate_tenths_bp < 0 || c.rate_tenths_bp > MAX_RATE) return false;
      const gross = lines.map((line) => applyRateTenthsBp(line.net_cents, c.rate_tenths_bp));
      // A tax applies to other goods, and to books unless it leaves them out. Each line is rounded on its own.
      const covered = [["standard", "book"], ["standard"]].map((classes) => lines.flatMap((line, i) => (classes.includes(line.tax_class) ? [i] : [])))
        .find((set) => set.length > 0 && total(set, (i) => lines[i]!.net_cents) === c.base_cents && total(set, (i) => gross[i]!) === c.gross_cents);
      if (!covered) return false;
      const bookGross = total(covered, (i) => (lines[i]!.tax_class === "book" ? gross[i]! : 0));
      if (c.rebate_cents < 0 || c.rebate_cents > (c.kind === "HST" ? bookGross : 0) || c.collected_cents !== c.gross_cents - c.rebate_cents) return false;
      for (const i of covered) {
        most[i]! += gross[i]!;
        if (isFederal(c) && c.rate_tenths_bp >= (floors[i]?.rate ?? 0)) federal.add(i);
      }
    }
    // Nor may a rebate take a line below the floor.
    if (floors.some((floor, i) => floor && (!federal.has(i) || lines[i]!.tax_cents < applyRateTenthsBp(lines[i]!.net_cents, floor.collected)))) return false;
    // Only books are ever rebated, so every other line's tax is exact.
    if (lines.some((line, i) => line.tax_cents < 0 || line.tax_cents > most[i]! || (line.tax_class !== "book" && line.tax_cents !== most[i]))) return false;
    const tax = total(totals.tax_components, (c) => c.collected_cents);
    const subtotal = total(amounts, (a) => a.net_cents);
    if (total(lines, (line) => line.tax_cents) !== tax || totals.tax_cents !== tax || totals.subtotal_cents !== subtotal
      || totals.discount_cents !== total(amounts, (a) => a.discount_cents) || totals.total_cents !== subtotal + tax) return false;
    const paid = settle(totals.total_cents, sale.tenders);
    return paid.card_cents + paid.stored_value_cents <= totals.total_cents && paid.remaining_cents === 0
      && totals.cash_rounding_cents === paid.cash_rounding_cents && sale.change_cents === paid.change_cents;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

/** Whether the till went by settings the store does not have now, as when it has not refreshed its catalogue. */
function offSettings(ctx: TenantContext, { store }: SaleDocument): boolean {
  const profile = readSetting<StoreProfile>(ctx.sql, "setup.profile");
  const tax = readSetting<TaxSettings>(ctx.sql, "setup.tax");
  const registered = gstRegistered(tax);
  return (!!profile && store.province !== profile.province)
    // A changed number alone charges the same tax, so only whether there is one is compared.
    || (store.gst_hst_number === null ? registered !== false : registered === false)
    // Without a GST/HST number, whether there is one for QST decides that tax too.
    || (store.gst_hst_number === null && notCollected(store).includes("QST") !== storeNotCollected(store.province, tax).includes("QST"));
}

export function recordSale(
  ctx: TenantContext, key: string | null, bytes: Uint8Array,
): { status: 200 | 201; body: { sale_id: string; status: "accepted" | "already_accepted"; issued_cards?: GiftCardSlipData[] } } {
  let body: string, json: unknown;
  try {
    // A byte order mark is kept, so what is stored is exactly what was sent.
    body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    json = JSON.parse(body);
  } catch {
    throw new AppError(400, "bad_json", "The sale is not valid JSON.");
  }
  const named = (typeof json === "object" && json !== null ? json : {}) as Record<string, unknown>;
  if (named.schema !== SALE_SCHEMA) throw badSale("schema");
  if (!key || named.sale_id !== key) throw badSale("sale_id");

  /** The answer for a key already on file, or null for a new one. */
  const replay = () => {
    const stored = ctx.sql.get<{ body: string }>("SELECT body FROM sales WHERE command_id = ?", key);
    if (!stored) return null;
    if (stored.body !== body) throw conflict("idempotency_conflict", "A different sale is already stored under this sale number.");
    const cards = issuedCardsForSale(ctx.sql, key);
    return {
      status: 200 as const,
      body: { sale_id: key, status: "already_accepted" as const, ...(cards.length > 0 ? { issued_cards: cards } : {}) },
    };
  };
  // A stored sale is answered before it is checked, so a replay still succeeds after the checks or tax rules change.
  const answered = replay();
  if (answered) return answered;

  const parsed = saleSchema.safeParse(json);
  if (!parsed.success) throw badSale(parsed.error.issues[0]!.path.join(".") || "the document");
  const sale = parsed.data as SaleDocument;
  checkTenders(sale);
  let flag: SaleSummary["flag"] = null;
  if (!addsUp(sale)) {
    if (!addsUpAtOwnRates(sale)) throw new AppError(422, "totals_mismatch", "The amounts on this sale do not add up, so it was not recorded.");
    flag = "own_rates";
  }

  return ctx.sql.tx(() => {
    const raced = replay();
    if (raced) return raced;
    // The customer has paid, so the sale is kept and marked. `store_settings` outranks `own_rates`.
    if (offSettings(ctx, sale)) flag = "store_settings";
    // `future_dated` outranks both: the date decides the day the sale is booked to and which tax rules it was checked against.
    if (Date.parse(sale.sold_at) - ctx.now().getTime() > HOUR_MS) flag = "future_dated";
    const issuedCards = applySaleStoredValue(ctx, sale);
    ctx.sql.run(
      "INSERT INTO sales (command_id, register_id, receipt_number, sold_at, business_date, tax_cents, total_cents, body, received_at, actor_id, actor_name, flag, without_pin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      sale.sale_id, sale.register_id, sale.receipt_number, sale.sold_at, sale.business_date, sale.totals.tax_cents, sale.totals.total_cents, body, nowIso(ctx), ctx.actor?.id ?? null, ctx.actor?.name ?? null, flag, Number(ctx.withoutPin === true),
    );
    // A sale of nothing leaves the day's journal as it was.
    if (sale.totals.total_cents !== 0) noteLateSale(ctx, sale.business_date);
    noteDrawerSale(ctx, sale);
    const saleNow = nowIso(ctx);
    for (const line of sale.lines) {
      if (line.stored_value) continue;
      const item = resolveLine(ctx.sql, line);
      if (item !== null) takeStock(ctx.sql, item, line.quantity, saleNow);
    }
    return {
      status: 201 as const,
      body: {
        sale_id: sale.sale_id,
        status: "accepted" as const,
        ...(issuedCards.length > 0 ? { issued_cards: issuedCards } : {}),
      },
    };
  });
}

export interface SaleSummary extends Stamp {
  id: string; register_id: string; receipt_number: string; sold_at: string; total_cents: number; received_at: string;
  /**
   * `own_rates`: it adds up only at rates the till had before a correction. `store_settings`: another province or registration.
   * `future_dated`: it says it was sold more than an hour after it arrived, so the till's clock is ahead.
   */
  flag: "own_rates" | "store_settings" | "future_dated" | null;
  /** The till was offline when this name was picked, so no PIN was checked. */
  without_pin: boolean;
}

/** Newest received first. The cursor is the last rowid of the page before. */
export function listSales(ctx: TenantContext, page: PageRequest = {}): Page<SaleSummary> {
  const limit = pageLimit(page);
  if (page.cursor && !/^\d{1,15}$/.test(page.cursor)) throw new AppError(400, "bad_cursor", "This page of sales could not be found. Start again from the first page.");
  const rows = ctx.sql.all<SaleSummary & { seq: number }>(
    `SELECT rowid AS seq, command_id AS id, register_id, receipt_number, sold_at, total_cents, received_at, actor_id, actor_name, flag, without_pin
     FROM sales WHERE rowid < ? ORDER BY rowid DESC LIMIT ?`,
    page.cursor ? Number(page.cursor) : Number.MAX_SAFE_INTEGER, limit + 1,
  );
  const items = rows.slice(0, limit);
  return { items: items.map(({ seq: _seq, without_pin, ...sale }) => ({ ...sale, without_pin: Number(without_pin) === 1 })), next_cursor: rows.length > limit ? String(items[items.length - 1]!.seq) : null };
}
