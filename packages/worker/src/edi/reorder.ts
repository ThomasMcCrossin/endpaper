// Friday Reorder: weekly reorder suggestions by supplier, standing title rules, and idempotent draft orders.
// Formula (no hidden adjustments):
//   net_sold = max(0, gross_sold - returned)
//   free_to_sell = on_hand === null ? 0 : max(0, on_hand - held)
//   short = max(0, held - max(0, on_hand)) when the shelf was counted, else 0 (owed to held orders)
//   rate_suggested = ceil(net_sold * cover_weeks / lookback_weeks - free_to_sell - on_order + short), floored at 0
//   If net_sold > 0 and free_to_sell === 0 and on_order <= short, rate_suggested is at least 1.
//   min_suggested = min_stock ? max(0, min_stock - free_to_sell - on_order + short) : 0
//   suggested_qty = never_suggest ? 0 : max(rate_suggested, min_suggested)
import type {
  ExceptionCode, OrderDetail, OrderException, OrderStatus, Partner, Receipt, ReorderDraftLink, ReorderFlag,
  ReorderLine, ReorderRun, ReorderRunSummary, ReorderSettings, ReorderSupplierGroup, ReorderSupplierWarning,
  ReorderTitleRule, ReorderView, StoreProfile,
} from "@endpaper/admin";
import { MAX_850_LINES, normalizeIsbn } from "@endpaper/edi";
import type { RefundDocument } from "@endpaper/pos/refund";
import type { SaleDocument } from "@endpaper/pos/sale";
import { z } from "zod";
import { bareSkuItems, type CatalogueItem, getItem } from "../catalogue/items.ts";
import { nowIso, type TenantContext } from "../context.ts";
import { cursorId, readSetting, writeSetting } from "../db/store.ts";
import { AppError, conflict, notFound } from "../errors.ts";
import { localInstant } from "../local-time.ts";
import { resolveLine } from "../pos/catalogue.ts";
import { localDate } from "../setup/tax-preview.ts";
import { undeliveredOrders } from "./attention.ts";
import { createOrderOnce, getOrder, orderLines } from "./orders.ts";
import { getPartner, invalid, listPartners, parseInput } from "./partners.ts";
import { closedCopies, lineProgress, openLineCopies, receivedCopies, supplierCancelledOpen, type LineProgress } from "./reconcile.ts";

export const REORDER_SETTINGS_KEY = "reorder.settings";
export const DEFAULT_LOOKBACK_WEEKS = 8;
export const DEFAULT_COVER_WEEKS = 4;

const MAX_WEEKS = 52;
const MAX_COPIES = 999_999;
const BULK_MIN_COPIES = 4;
const PARTIAL_STOCK_GAP_DAYS = 7;

const BILL_EXCEPTION_CODES: ReadonlySet<ExceptionCode> = new Set([
  "INVOICED_NOT_SHIPPED",
  "INVOICED_OVER_SHIPPED",
  "INVOICED_CLOSED",
  "PRICE_ABOVE_ORDER",
  "INVOICE_ARITHMETIC",
  "CURRENCY_MISMATCH",
]);

const weeksField = (label: string) =>
  z.number({ error: `Enter whole weeks from 1 to ${MAX_WEEKS} for ${label}.` })
    .int(`Enter whole weeks from 1 to ${MAX_WEEKS} for ${label}.`)
    .min(1, `Use at least 1 week for ${label}.`)
    .max(MAX_WEEKS, `Use at most ${MAX_WEEKS} weeks for ${label}.`);

const isbnField = z.string({ error: "Enter an ISBN." }).transform((value, check) => {
  const isbn = normalizeIsbn(value);
  if (isbn) return isbn;
  check.addIssue({ code: "custom", message: "This is not a valid ISBN." });
  return z.NEVER;
});

const commandIdField = z.string({ error: "This form has no usable id." })
  .regex(/^[A-Za-z0-9_-]{1,64}$/, "This form has no usable id.");

const qtyField = z.number({ error: "Enter a whole number of copies, 0 or more." })
  .int("Enter a whole number of copies, 0 or more.")
  .min(0, "Copies cannot be below zero.")
  .max(MAX_COPIES, `Use at most ${MAX_COPIES} copies.`);

/** True from an API caller, or the suppliers whose boxes were ticked on the page. */
const confirmField = z.union([z.boolean(), z.array(z.string().min(1).max(80)).max(500)]).optional();

const startRunSchema = z.strictObject({
  command_id: commandIdField.optional(),
  lookback_weeks: weeksField("sales weeks").optional(),
  cover_weeks: weeksField("cover weeks").optional(),
  quantities: z.record(z.string(), qtyField).optional(),
  skip_isbn: isbnField.optional(),
  draft_partner_id: z.string().min(1).max(80).optional(),
  draft_all: z.boolean().optional(),
  confirm_unsent_overlap: confirmField,
});

const updateLinesSchema = z.strictObject({
  quantities: z.record(z.string(), qtyField).optional(),
  skip: z.array(isbnField).max(MAX_850_LINES).optional(),
  unskip: z.array(isbnField).max(MAX_850_LINES).optional(),
  assign: z.strictObject({
    isbn13: isbnField,
    partner_id: z.string().min(1, "Choose a supplier.").max(80),
    remember: z.boolean().default(true),
  }).optional(),
});

const createDraftsSchema = z.strictObject({
  partner_id: z.string().min(1).max(80).optional(),
  quantities: z.record(z.string(), qtyField).optional(),
  confirm_unsent_overlap: confirmField,
});

const setRuleSchema = z.strictObject({
  isbn13: isbnField,
  never_suggest: z.boolean().optional(),
  min_stock: z.number({ error: "Enter a whole number of copies, 1 or more." })
    .int("Enter a whole number of copies, 1 or more.")
    .min(1, "Minimum shelf copies must be at least 1, or leave blank to clear.")
    .max(MAX_COPIES, `Use at most ${MAX_COPIES} copies.`)
    .nullable()
    .optional(),
  partner_id: z.string().min(1).max(80).nullable().optional(),
  run_id: z.string().min(1).max(80).optional(),
});

// --- Pure date & formula helpers ---------------------------------------------------------------

/** Shift a YYYY-MM-DD calendar date by `deltaDays` using pure UTC arithmetic (DST-safe). */
export function shiftDate(date: string, deltaDays: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
}

/** Inclusive calendar days between two YYYY-MM-DD dates (0 when start > end). */
export function calendarDaysInclusive(start: string, end: string): number {
  const [sy, sm, sd] = start.split("-").map(Number) as [number, number, number];
  const [ey, em, ed] = end.split("-").map(Number) as [number, number, number];
  const diff = Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86_400_000);
  return diff < 0 ? 0 : diff + 1;
}

export interface SuggestionInput {
  lookback_weeks: number;
  cover_weeks: number;
  gross_sold: number;
  returned: number;
  on_hand: number | null;
  held: number;
  on_order: number;
  never_suggest: boolean;
  min_stock: number | null;
  min_stock_by: string | null;
}

export interface SuggestionOutput {
  net_sold: number;
  free_to_sell: number;
  suggested_qty: number;
  reason: string;
}

const weekWord = (n: number): string => (n === 1 ? "week" : "weeks");

/** Held copies the counted shelf cannot cover; incoming copies are owed to those orders first. */
const heldShortage = (on_hand: number | null, held: number): number =>
  on_hand === null ? 0 : Math.max(0, held - Math.max(0, on_hand));

/**
 * Plain-words explanation of every number in the sum, so anyone can redo it by hand.
 * Example: "Sold 6 in 8 weeks. 1 on the shelf, 2 on the way."
 */
export function buildReorderReason(input: {
  lookback_weeks: number;
  gross_sold: number;
  returned: number;
  net_sold: number;
  on_hand: number | null;
  held: number;
  free_to_sell: number;
  on_order: number;
  min_stock: number | null;
  min_stock_by: string | null;
}): string {
  const w = weekWord(input.lookback_weeks);
  const soldSentence = input.returned > 0
    ? `Sold ${input.gross_sold}, ${input.returned} returned (net ${input.net_sold}) in ${input.lookback_weeks} ${w}.`
    : `Sold ${input.gross_sold} in ${input.lookback_weeks} ${w}.`;
  const shelfPart = input.on_hand === null
    ? (input.held > 0 ? `Stock never counted (${input.held} held)` : "Stock never counted")
    : input.held > 0
      ? `${input.on_hand} on the shelf (${input.held} held, ${input.free_to_sell} free to sell)`
      : input.on_hand < 0
        ? `${input.on_hand} on the shelf (0 free to sell)`
        : `${input.on_hand} on the shelf`;
  const short = heldShortage(input.on_hand, input.held);
  const shortPart = short > 0 ? `, ${short} short for held orders` : "";
  const stockSentence = `${shelfPart}, ${input.on_order} on the way${shortPart}.`;
  const minSentence = input.min_stock !== null && input.min_stock > 0
    ? ` Always keep at least ${input.min_stock}${input.min_stock_by ? ` (set by ${input.min_stock_by})` : ""}.`
    : "";
  return `${soldSentence} ${stockSentence}${minSentence}`;
}

/**
 * Pure, exact integer calculation of suggested reorder copies.
 * Never uses floating-point division for rounding up.
 */
export function computeReorderSuggestion(input: SuggestionInput): SuggestionOutput {
  const net_sold = Math.max(0, input.gross_sold - input.returned);
  const free_to_sell = input.on_hand === null ? 0 : Math.max(0, input.on_hand - input.held);
  let suggested_qty = 0;
  // Negative while incoming copies do not yet cover what held orders are owed.
  const incoming = input.on_order - heldShortage(input.on_hand, input.held);

  if (!input.never_suggest) {
    // Exact ceil((net_sold * cover_weeks) / lookback_weeks - free_to_sell - incoming)
    const numerator = net_sold * input.cover_weeks - (free_to_sell + incoming) * input.lookback_weeks;
    let rateSuggested = numerator > 0 ? Math.floor((numerator + input.lookback_weeks - 1) / input.lookback_weeks) : 0;
    // A book that sold in the lookback window and is down to none is suggested at 1 or more.
    if (net_sold > 0 && free_to_sell === 0 && incoming <= 0 && rateSuggested < 1) {
      rateSuggested = 1;
    }
    const minSuggested = input.min_stock !== null && input.min_stock > 0
      ? Math.max(0, input.min_stock - free_to_sell - incoming)
      : 0;
    suggested_qty = Math.max(rateSuggested, minSuggested);
  }

  return {
    net_sold,
    free_to_sell,
    suggested_qty,
    reason: buildReorderReason({
      lookback_weeks: input.lookback_weeks,
      gross_sold: input.gross_sold,
      returned: input.returned,
      net_sold,
      on_hand: input.on_hand,
      held: input.held,
      free_to_sell,
      on_order: input.on_order,
      min_stock: input.min_stock,
      min_stock_by: input.min_stock_by,
    }),
  };
}

/** Exact half-up dollar fraction -> whole cents, avoiding floating-point drift. */
function fractionToCents(numStr: string | null, denStr: string | null): number | null {
  if (numStr === null || denStr === null) return null;
  try {
    const num = BigInt(numStr);
    const den = BigInt(denStr);
    if (num <= 0n || den <= 0n) return null;
    const cents = (num * 200n + den) / (den * 2n);
    if (cents <= 0n || cents > 100_000_000n) return null;
    return Number(cents);
  } catch {
    return null;
  }
}

// --- Settings and standing title rules ---------------------------------------------------------

export function getReorderSettings(ctx: TenantContext): ReorderSettings {
  const stored = readSetting<Partial<ReorderSettings>>(ctx.sql, REORDER_SETTINGS_KEY);
  const lookback = typeof stored?.lookback_weeks === "number" && Number.isInteger(stored.lookback_weeks)
    && stored.lookback_weeks >= 1 && stored.lookback_weeks <= MAX_WEEKS
    ? stored.lookback_weeks
    : DEFAULT_LOOKBACK_WEEKS;
  const cover = typeof stored?.cover_weeks === "number" && Number.isInteger(stored.cover_weeks)
    && stored.cover_weeks >= 1 && stored.cover_weeks <= MAX_WEEKS
    ? stored.cover_weeks
    : DEFAULT_COVER_WEEKS;
  return { lookback_weeks: lookback, cover_weeks: cover };
}

function saveReorderSettings(ctx: TenantContext, settings: ReorderSettings): void {
  writeSetting(ctx, REORDER_SETTINGS_KEY, settings);
}

interface RuleRow {
  isbn13: string;
  never_suggest: number;
  min_stock: number | null;
  partner_id: string | null;
  updated_at: string;
  updated_by_id: string | null;
  updated_by_name: string | null;
}

/** Look up a catalogue item by ISBN-13, falling back to a unique bare-SKU (e.g. ISBN-10) item. */
function findCatalogueItemByIsbn(ctx: TenantContext, isbn13: string): CatalogueItem | null {
  const direct = getItem(ctx.sql, isbn13);
  if (direct) return direct;
  const bySku = bareSkuItems(ctx.sql, isbn13);
  return bySku.length === 1 ? bySku[0]! : null;
}

const mapRule = (ctx: TenantContext, row: RuleRow, partnerNames: ReadonlyMap<string, string>): ReorderTitleRule => ({
  isbn13: row.isbn13,
  title: findCatalogueItemByIsbn(ctx, row.isbn13)?.title ?? null,
  never_suggest: row.never_suggest === 1,
  min_stock: row.min_stock,
  partner_id: row.partner_id,
  partner_name: row.partner_id ? (partnerNames.get(row.partner_id) ?? null) : null,
  updated_at: row.updated_at,
  updated_by_id: row.updated_by_id,
  updated_by_name: row.updated_by_name,
});

export function listReorderRules(ctx: TenantContext, limit = 500): ReorderTitleRule[] {
  const partnerNames = new Map(listPartners(ctx).map((p) => [p.id, p.name]));
  return ctx.sql.all<RuleRow>("SELECT * FROM reorder_rules WHERE isbn13 >= '' ORDER BY isbn13 ASC LIMIT ?", limit)
    .map((row) => mapRule(ctx, row, partnerNames));
}

function getRuleRow(ctx: TenantContext, isbn13: string): RuleRow | null {
  return ctx.sql.get<RuleRow>("SELECT * FROM reorder_rules WHERE isbn13 = ?", isbn13);
}

// --- Supplier warnings (bill problems, late deliveries, unclosed cancelled copies) -------------

export function supplierWarnings(ctx: TenantContext): Map<string, ReorderSupplierWarning[]> {
  const out = new Map<string, ReorderSupplierWarning[]>();
  const add = (partnerId: string, warning: ReorderSupplierWarning) => {
    const list = out.get(partnerId) ?? [];
    list.push(warning);
    out.set(partnerId, list);
  };

  // 1. Open orders with unanswered bill problems.
  const openExceptions = ctx.sql.all<{ id: string; partner_id: string; po_number: string; exceptions: string }>(
    `SELECT id, partner_id, po_number, exceptions FROM orders INDEXED BY orders_to_check
     WHERE exception_count > 0 AND status NOT IN ('complete', 'closed', 'rejected')
     ORDER BY id DESC LIMIT 100`,
  );
  for (const row of openExceptions) {
    const exceptions = JSON.parse(row.exceptions) as OrderException[];
    const billProblems = exceptions.filter((e) => BILL_EXCEPTION_CODES.has(e.code));
    if (!billProblems.length) continue;
    add(row.partner_id, {
      kind: "bill_problem",
      label: "Bill problem",
      detail: `${row.po_number}: ${billProblems.length === 1 ? billProblems[0]!.message : `${billProblems.length} billing differences to check`}`,
      href: `/admin/edi/orders/${row.id}`,
    });
  }

  // 2. Held inbound invoices (810) waiting for review.
  const heldTx = ctx.sql.all<{ id: string; file_id: string; partner_id: string | null; st01: string; reference: string; hold_reason: string | null }>(
    "SELECT id, file_id, partner_id, st01, reference, hold_reason FROM transactions INDEXED BY transactions_held WHERE status = 'held' ORDER BY id DESC LIMIT 100",
  );
  for (const tx of heldTx) {
    if (tx.st01 !== "810" || !tx.partner_id) continue;
    add(tx.partner_id, {
      kind: "bill_problem",
      label: "Held invoice",
      detail: `Invoice ${tx.reference || tx.id} is held${tx.hold_reason ? `: ${tx.hold_reason}` : ""}`,
      href: `/admin/edi/files/${tx.file_id}`,
    });
  }

  // 3. Late deliveries already found (> 14 days without count).
  for (const row of undeliveredOrders(ctx)) {
    add(row.partner_id, {
      kind: "late_delivery",
      label: "Late copies",
      detail: `${row.po_number}: copies not counted for over two weeks`,
      href: `/admin/edi/orders/${row.id}`,
    });
  }

  // 4. Supplier-cancelled copies on open live orders not yet closed short by staff.
  const receivable = ctx.sql.all<{ id: string; partner_id: string; po_number: string }>(
    `SELECT id, partner_id, po_number FROM orders INDEXED BY orders_receivable
     WHERE counted = 0 AND status IN ('sent', 'acknowledged', 'shipping', 'invoiced')
       AND partner_id NOT IN (SELECT id FROM partners WHERE environment = 'sandbox')
     ORDER BY id DESC LIMIT 200`,
  );
  for (const row of receivable) {
    const progress = lineProgress(ctx, row.id);
    if (![...progress.values()].some((p) => p.cancelled > 0)) continue;
    const received = receivedCopies(ctx, row.id);
    const closed = closedCopies(ctx, row.id);
    const ordered = new Map<string, number>();
    for (const line of orderLines(ctx, row.id)) {
      ordered.set(line.isbn13, (ordered.get(line.isbn13) ?? 0) + line.qty);
    }
    let cancelledOpen = 0;
    for (const [isbn13, qty] of ordered) {
      const p = progress.get(isbn13);
      cancelledOpen += supplierCancelledOpen(qty, p?.substituted ?? 0, received.get(isbn13) ?? 0, closed.get(isbn13) ?? 0, p?.cancelled ?? 0);
    }
    if (cancelledOpen > 0) {
      add(row.partner_id, {
        kind: "cancelled_copies",
        label: "Cancelled copies",
        detail: `${row.po_number}: ${cancelledOpen} supplier-cancelled ${cancelledOpen === 1 ? "copy" : "copies"} not yet closed`,
        href: `/admin/edi/orders/${row.id}#close-short`,
      });
    }
  }

  return out;
}

// --- Computing suggestions ---------------------------------------------------------------------

interface SalesAgg {
  gross_sold: number;
  returned: number;
  last_sale_date: string | null;
  sale_qty_by_sale: Map<string, number>;
  fallback_title: string | null;
}

interface ReceiptSignal {
  first_added_date: string | null;
  restocked_from_zero_date: string | null;
}

function storeTimeZone(ctx: TenantContext): string {
  return readSetting<StoreProfile>(ctx.sql, "setup.profile")?.timezone ?? "UTC";
}

function resolveLineIsbn(ctx: TenantContext, line: { sku: string | null; isbn: string | null; barcode: string | null }): string | null {
  const key = resolveLine(ctx.sql, line);
  if (key) {
    const fromKey = normalizeIsbn(key);
    if (fromKey) return fromKey;
    const item = getItem(ctx.sql, key);
    if (item?.isbn13) return normalizeIsbn(item.isbn13);
  }
  if (line.isbn) return normalizeIsbn(line.isbn);
  return null;
}

interface OrderHistoryInfo {
  last_live_partner_id: string | null;
  net_cost_for_partner: Map<string, number>;
  unsent_drafts: { po_number: string; qty: number }[];
}

/** Read apart from the order history: an old unsent draft must not age out behind newer orders. */
function unsentDrafts(ctx: TenantContext, isbn13: string): { po_number: string; qty: number }[] {
  return ctx.sql.all<{ po_number: string; qty: number }>(
    `SELECT o.po_number, sum(l.qty) AS qty
     FROM order_lines l INDEXED BY order_lines_isbn
     JOIN orders o ON o.id = l.order_id
     WHERE l.isbn13 = ? AND o.status IN ('draft', 'frozen')
     GROUP BY o.id
     ORDER BY o.id DESC`,
    isbn13,
  );
}

/** All unsent draft/frozen order quantities by ISBN, loaded once via `orders_status` in bounded pages. */
function allUnsentDrafts(ctx: TenantContext): Map<string, { po_number: string; qty: number }[]> {
  const byIsbn = new Map<string, { po_number: string; qty: number }[]>();
  const collected: { id: string; po_number: string }[] = [];
  for (const status of ["draft", "frozen"] as const) {
    for (let cursor = cursorId({}); ;) {
      const page = ctx.sql.all<{ id: string; po_number: string }>(
        `SELECT id, po_number FROM orders INDEXED BY orders_status
         WHERE status = ? AND id < ? ORDER BY id DESC LIMIT 500`,
        status, cursor,
      );
      collected.push(...page);
      if (page.length < 500) break;
      cursor = page[page.length - 1]!.id;
    }
  }
  collected.sort((a, b) => (a.id > b.id ? -1 : a.id < b.id ? 1 : 0));
  for (const ord of collected) {
    const sums = new Map<string, number>();
    for (const line of ctx.sql.all<{ isbn13: string; qty: number }>(
      "SELECT isbn13, qty FROM order_lines WHERE order_id = ?",
      ord.id,
    )) {
      sums.set(line.isbn13, (sums.get(line.isbn13) ?? 0) + line.qty);
    }
    for (const [isbn13, qty] of sums) {
      const list = byIsbn.get(isbn13) ?? [];
      list.push({ po_number: ord.po_number, qty });
      byIsbn.set(isbn13, list);
    }
  }
  return byIsbn;
}

const draftFlag = (drafts: readonly { po_number: string; qty: number }[]): ReorderFlag => ({
  kind: "in_draft_order",
  message: `Already on unsent order ${drafts.map((d) => `${d.po_number} (${d.qty})`).join(", ")}`,
});

/**
 * True when an order for this title, not made by this run, was created or sent after the run started. Its copies
 * may be on the way or already on the shelf, so the run's figures no longer hold.
 */
function orderedSince(ctx: TenantContext, run: RunRow, isbn13: string): boolean {
  return ctx.sql.get(
    `SELECT 1 FROM order_lines l INDEXED BY order_lines_isbn
     JOIN orders o ON o.id = l.order_id
     JOIN partners p ON p.id = o.partner_id
     LEFT JOIN outbound b ON b.id = o.outbound_id
     WHERE l.isbn13 = ? AND o.status <> 'rejected' AND p.environment <> 'sandbox'
       AND (o.created_at > ? OR b.sent_at > ?)
       AND o.id NOT IN (SELECT order_id FROM reorder_run_drafts WHERE run_id = ?)
     LIMIT 1`,
    isbn13, run.created_at, run.created_at, run.id,
  ) !== null;
}

function orderHistoryForIsbn(
  ctx: TenantContext,
  isbn13: string,
  preloadedUnsent?: readonly { po_number: string; qty: number }[],
): OrderHistoryInfo {
  const rows = ctx.sql.all<{
    order_id: string;
    partner_id: string;
    po_number: string;
    status: OrderStatus;
    currency: string;
    price_basis: "SR" | "NT";
    unit_price_cents: number;
    qty: number;
    environment: string;
  }>(
    `SELECT o.id AS order_id, o.partner_id, o.po_number, o.status, o.currency, l.price_basis, l.unit_price_cents, l.qty, p.environment
     FROM order_lines l INDEXED BY order_lines_isbn
     JOIN orders o ON o.id = l.order_id
     JOIN partners p ON p.id = o.partner_id
     WHERE l.isbn13 = ? AND o.status NOT IN ('draft', 'frozen')
     ORDER BY o.id DESC
     LIMIT 30`,
    isbn13,
  );

  const unsent_drafts = preloadedUnsent ? [...preloadedUnsent] : unsentDrafts(ctx, isbn13);

  let last_live_partner_id: string | null = null;
  const net_cost_for_partner = new Map<string, number>();
  const checkedInvoiceOrders = new Set<string>();

  for (const row of rows) {
    if (row.status === "rejected" || row.environment === "sandbox") continue;

    if (last_live_partner_id === null) last_live_partner_id = row.partner_id;

    // 1. Check applied 810 invoice net cost on invoiced/complete/closed live orders.
    if (!checkedInvoiceOrders.has(row.order_id) && (row.status === "invoiced" || row.status === "complete" || row.status === "closed")) {
      checkedInvoiceOrders.add(row.order_id);
      const fact = ctx.sql.get<{ net_numerator: string | null; net_denominator: string | null; currency: string | null }>(
        `SELECT net_numerator, net_denominator, currency FROM order_facts
         WHERE order_id = ? AND st01 = '810' AND isbn13 = ? AND net_numerator IS NOT NULL
         ORDER BY transaction_id DESC, ordinal DESC LIMIT 1`,
        row.order_id, isbn13,
      );
      if (fact && (!fact.currency || fact.currency === "CAD") && row.currency === "CAD") {
        const billed = fractionToCents(fact.net_numerator, fact.net_denominator);
        if (billed !== null) {
          if (!net_cost_for_partner.has(row.partner_id)) net_cost_for_partner.set(row.partner_id, billed);
        }
      }
    }

    // 2. Check explicit NT (net cost) order line in CAD.
    if (row.currency === "CAD" && row.price_basis === "NT" && row.unit_price_cents > 0) {
      if (!net_cost_for_partner.has(row.partner_id)) net_cost_for_partner.set(row.partner_id, row.unit_price_cents);
    }
  }

  return {
    last_live_partner_id,
    net_cost_for_partner,
    unsent_drafts,
  };
}

function inventoryUnitCost(ctx: TenantContext, itemKey: string): number | null {
  const row = ctx.sql.get<{ unit_cost_cents: number }>(
    `SELECT unit_cost_cents FROM inventory
     WHERE item = ? AND unit_cost_cents IS NOT NULL AND unit_cost_cents > 0
     ORDER BY on_hand DESC, location ASC LIMIT 1`,
    itemKey,
  );
  return row ? row.unit_cost_cents : null;
}

function resolveLinePricing(
  ctx: TenantContext,
  isbn13: string,
  partnerId: string | null,
  history = orderHistoryForIsbn(ctx, isbn13),
  item = findCatalogueItemByIsbn(ctx, isbn13),
): {
  unit_cost_cents: number | null;
  list_price_cents: number | null;
  draft_price_basis: "NT" | "SR" | null;
  draft_price_cents: number | null;
} {
  const invCost = inventoryUnitCost(ctx, item?.key ?? isbn13);
  const ownCost = partnerId ? history.net_cost_for_partner.get(partnerId) ?? null : null;
  // The shelf cost may be another supplier's price, so it is not offered once one of theirs is on file.
  const unit_cost_cents = ownCost ?? (history.net_cost_for_partner.size > 0 ? null : invCost);
  const list_price_cents = item && item.price_cents > 0 ? item.price_cents : null;
  const draft_price_basis: "NT" | "SR" | null = unit_cost_cents !== null ? "NT" : list_price_cents !== null ? "SR" : null;
  const draft_price_cents = unit_cost_cents ?? list_price_cents ?? null;
  return { unit_cost_cents, list_price_cents, draft_price_basis, draft_price_cents };
}

function itemCreatedAt(ctx: TenantContext, key: string): string | null {
  return ctx.sql.get<{ created_at: string | null }>("SELECT created_at FROM catalogue_items WHERE key = ?", key)?.created_at ?? null;
}

/** Cached open-order progress for computing `on_order` across hundreds of ISBNs without duplicate reads. */
function makeOnOrderReader(ctx: TenantContext, preloadAll = false): (isbn13: string) => number {
  const cache = new Map<string, { progress: Map<string, LineProgress>; received: Map<string, number>; closed: Map<string, number> }>();
  const getOrderState = (orderId: string) => {
    let state = cache.get(orderId);
    if (!state) {
      state = { progress: lineProgress(ctx, orderId), received: receivedCopies(ctx, orderId), closed: closedCopies(ctx, orderId) };
      cache.set(orderId, state);
    }
    return state;
  };
  let preloaded: Map<string, { id: string; ordered: number }[]> | null = null;
  if (preloadAll) {
    preloaded = new Map();
    const livePartners = new Set(listPartners(ctx).filter((p) => p.environment !== "sandbox").map((p) => p.id));
    for (let cursor = cursorId({}); ;) {
      const page = ctx.sql.all<{ id: string; partner_id: string }>(
        `SELECT id, partner_id FROM orders INDEXED BY orders_receivable
         WHERE counted = 0 AND status IN ('sent', 'acknowledged', 'shipping', 'invoiced') AND id < ?
         ORDER BY id DESC LIMIT 500`,
        cursor,
      );
      for (const ord of page) {
        if (!livePartners.has(ord.partner_id)) continue;
        const sums = new Map<string, number>();
        for (const line of ctx.sql.all<{ isbn13: string; qty: number }>(
          "SELECT isbn13, qty FROM order_lines WHERE order_id = ?",
          ord.id,
        )) {
          sums.set(line.isbn13, (sums.get(line.isbn13) ?? 0) + line.qty);
        }
        for (const [isbn13, ordered] of sums) {
          const list = preloaded.get(isbn13) ?? [];
          list.push({ id: ord.id, ordered });
          preloaded.set(isbn13, list);
        }
      }
      if (page.length < 500) break;
      cursor = page[page.length - 1]!.id;
    }
  }
  return (isbn13: string): number => {
    const rows = preloaded !== null
      ? (preloaded.get(isbn13) ?? [])
      : ctx.sql.all<{ id: string; ordered: number }>(
          `SELECT o.id, sum(l.qty) AS ordered
           FROM order_lines l INDEXED BY order_lines_isbn
           JOIN orders o ON o.id = l.order_id
           JOIN partners p ON p.id = o.partner_id
           WHERE l.isbn13 = ? AND o.counted = 0 AND o.status IN ('sent', 'acknowledged', 'shipping', 'invoiced') AND p.environment <> 'sandbox'
           GROUP BY o.id`,
          isbn13,
        );
    let total = 0;
    for (const row of rows) {
      const { progress, received, closed } = getOrderState(row.id);
      const p = progress.get(isbn13);
      const substituted = p?.substituted ?? 0;
      const counted = received.get(isbn13) ?? 0;
      const short = closed.get(isbn13) ?? 0;
      total += openLineCopies(row.ordered, substituted, counted, short)
        - supplierCancelledOpen(row.ordered, substituted, counted, short, p?.cancelled ?? 0);
    }
    return total;
  };
}

interface ComputedRunData {
  lookback_weeks: number;
  cover_weeks: number;
  as_of_date: string;
  window_start_date: string;
  history_start_date: string | null;
  sales_count: number;
  non_isbn_sold_count: number;
  lines: ReorderLine[];
}

function computeRunData(
  ctx: TenantContext,
  lookback_weeks: number,
  cover_weeks: number,
  asOfDateOverride?: string,
  onlyIsbn?: string,
): ComputedRunData {
  const tz = storeTimeZone(ctx);
  const today = asOfDateOverride ?? localDate(ctx.now(), tz);
  const windowStartDate = shiftDate(today, -(lookback_weeks * 7 - 1));
  const history_start_date = ctx.sql.get<{ business_date: string }>(
    "SELECT business_date FROM sales ORDER BY business_date ASC LIMIT 1",
  )?.business_date ?? null;

  const salesRows = ctx.sql.all<{ command_id: string; sold_at: string; business_date: string; body: string }>(
    "SELECT command_id, sold_at, business_date, body FROM sales WHERE business_date >= ? AND business_date <= ? ORDER BY business_date ASC, command_id ASC",
    windowStartDate, today,
  );
  const refundRows = ctx.sql.all<{ command_id: string; sale_id: string; refunded_at: string; business_date: string; body: string }>(
    "SELECT command_id, sale_id, refunded_at, business_date, body FROM refunds WHERE business_date >= ? AND business_date <= ? ORDER BY business_date ASC, command_id ASC",
    windowStartDate, today,
  );

  const byIsbn = new Map<string, SalesAgg>();
  const nonIsbnKeys = new Set<string>();
  const aggFor = (isbn13: string): SalesAgg => {
    let entry = byIsbn.get(isbn13);
    if (!entry) {
      entry = { gross_sold: 0, returned: 0, last_sale_date: null, sale_qty_by_sale: new Map(), fallback_title: null };
      byIsbn.set(isbn13, entry);
    }
    return entry;
  };

  const itemsByKey = new Map<string, CatalogueItem>();
  const createdByKey = new Map<string, string | null>();
  const loadItemWithCreated = (key: string): CatalogueItem | null => {
    if (itemsByKey.has(key)) return itemsByKey.get(key)!;
    const row = ctx.sql.get<
      Omit<CatalogueItem, "contributors" | "free"> & { contributors: string | null; created_at: string | null }
    >(
      `SELECT id, key, isbn13, sku, title, contributors, publisher, format, product_type, price_cents, tax_class, publication_date, on_hand, held, created_at
       FROM catalogue_items WHERE key = ?`,
      key,
    );
    if (!row) return null;
    const { created_at, contributors, ...rest } = row;
    const item: CatalogueItem = {
      ...rest,
      contributors: contributors === null ? null : JSON.parse(contributors) as string[],
      free: rest.on_hand === null ? null : Math.max(0, rest.on_hand - rest.held),
    };
    itemsByKey.set(key, item);
    createdByKey.set(key, created_at);
    return item;
  };
  const lineIsbnCache = new Map<string, string | null>();
  const resolveCached = (line: { sku: string | null; isbn: string | null; barcode: string | null }): string | null => {
    const cacheKey = `${line.sku ?? ""}\0${line.isbn ?? ""}\0${line.barcode ?? ""}`;
    if (lineIsbnCache.has(cacheKey)) return lineIsbnCache.get(cacheKey)!;
    let resolved: string | null = null;
    if (line.isbn !== null && (line.sku === null || !/^ITEM\.\d+$/i.test(line.sku))) {
      const cached = itemsByKey.get(line.isbn) ?? loadItemWithCreated(line.isbn);
      if (cached) resolved = normalizeIsbn(cached.key);
    }
    if (resolved === null) resolved = resolveLineIsbn(ctx, line);
    lineIsbnCache.set(cacheKey, resolved);
    return resolved;
  };

  for (const row of salesRows) {
    const sale = JSON.parse(row.body) as SaleDocument;
    for (const line of sale.lines) {
      if (line.stored_value) continue;
      const isbn13 = resolveCached(line);
      if (!isbn13) {
        nonIsbnKeys.add(line.sku ?? line.barcode ?? line.title);
        continue;
      }
      const entry = aggFor(isbn13);
      entry.gross_sold += line.quantity;
      if (entry.last_sale_date === null || row.business_date > entry.last_sale_date) {
        entry.last_sale_date = row.business_date;
      }
      entry.sale_qty_by_sale.set(sale.sale_id, (entry.sale_qty_by_sale.get(sale.sale_id) ?? 0) + line.quantity);
      if (line.title) entry.fallback_title = line.title;
    }
  }

  for (const row of refundRows) {
    const refund = JSON.parse(row.body) as RefundDocument;
    // Only returns of sales within this lookback window offset this window's sales rate.
    const saleDate = refund.sale_business_date
      ?? ctx.sql.get<{ business_date: string }>("SELECT business_date FROM sales WHERE command_id = ?", refund.sale_id)?.business_date
      ?? null;
    if (saleDate !== null && (saleDate < windowStartDate || saleDate > today)) continue;
    for (const line of refund.lines) {
      if (line.stored_value) continue;
      const isbn13 = resolveCached(line);
      if (!isbn13) continue;
      const entry = aggFor(isbn13);
      entry.returned += line.quantity;
      const prevOnSale = entry.sale_qty_by_sale.get(refund.sale_id);
      if (prevOnSale !== undefined) {
        entry.sale_qty_by_sale.set(refund.sale_id, Math.max(0, prevOnSale - line.quantity));
      }
    }
  }

  // Include every title with a standing `min_stock` rule, even if it sold 0 copies in the window.
  const minRules = ctx.sql.all<RuleRow>(
    "SELECT * FROM reorder_rules INDEXED BY reorder_rules_min_stock WHERE min_stock IS NOT NULL ORDER BY isbn13 ASC LIMIT 2000",
  );
  for (const rule of minRules) aggFor(rule.isbn13);

  // Scan non-voided delivery receipts during the window to spot restocks from zero and recently added titles.
  const windowStartIso = localInstant(windowStartDate, 0, tz).toISOString();
  const receiptRows = ctx.sql.all<{ id: string; received_at: string; result: string }>(
    `SELECT id, received_at, result FROM receipts INDEXED BY receipts_received
     WHERE voided_at IS NULL AND received_at >= ? AND received_at <= ?`,
    windowStartIso, nowIso(ctx),
  );
  const receiptSignals = new Map<string, ReceiptSignal>();
  const restockCutoff = shiftDate(windowStartDate, PARTIAL_STOCK_GAP_DAYS);
  for (const row of receiptRows) {
    const receipt = JSON.parse(row.result) as Receipt;
    const recDate = localDate(new Date(row.received_at), tz);
    for (const line of receipt.lines) {
      let sig = receiptSignals.get(line.isbn13);
      if (!sig) { sig = { first_added_date: null, restocked_from_zero_date: null }; receiptSignals.set(line.isbn13, sig); }
      if (line.added && (sig.first_added_date === null || recDate < sig.first_added_date)) {
        sig.first_added_date = recDate;
      }
      const before = line.on_hand - line.quantity;
      if (before <= 0 && recDate >= restockCutoff) {
        if (sig.restocked_from_zero_date === null || recDate > sig.restocked_from_zero_date) {
          sig.restocked_from_zero_date = recDate;
        }
      }
    }
  }

  const candidateIsbns = onlyIsbn ? [onlyIsbn] : [...byIsbn.keys()].sort();
  if (onlyIsbn) aggFor(onlyIsbn);
  const partners = new Map(listPartners(ctx).map((p) => [p.id, p]));
  const readOnOrder = makeOnOrderReader(ctx, !onlyIsbn);
  // One title is cheaper to look up by itself than to pick out of every unsent order.
  const unsentByIsbn = onlyIsbn ? null : allUnsentDrafts(ctx);
  const minRulesByIsbn = new Map<string, RuleRow>();
  for (const r of minRules) minRulesByIsbn.set(r.isbn13, r);
  const lines: ReorderLine[] = [];

  for (const isbn13 of candidateIsbns) {
    const rule = minRulesByIsbn.get(isbn13) ?? getRuleRow(ctx, isbn13);
    if (rule?.never_suggest === 1) continue;

    const sales = byIsbn.get(isbn13)!;
    const item = itemsByKey.get(isbn13) ?? loadItemWithCreated(isbn13) ?? findCatalogueItemByIsbn(ctx, isbn13);
    const on_hand = item?.on_hand ?? null;
    const held = item?.held ?? 0;
    const on_order = readOnOrder(isbn13);
    const min_stock = rule?.min_stock ?? null;
    const min_stock_by = min_stock !== null ? (rule?.updated_by_name ?? null) : null;

    const calc = computeReorderSuggestion({
      lookback_weeks,
      cover_weeks,
      gross_sold: sales.gross_sold,
      returned: sales.returned,
      on_hand,
      held,
      on_order,
      never_suggest: false,
      min_stock,
      min_stock_by,
    });
    if (calc.suggested_qty <= 0) continue;

    const history = orderHistoryForIsbn(ctx, isbn13, unsentByIsbn ? unsentByIsbn.get(isbn13) ?? [] : undefined);
    let partner_id: string | null = null;
    let partner_source: ReorderLine["partner_source"] = "none";
    if (rule?.partner_id && partners.has(rule.partner_id)) {
      partner_id = rule.partner_id;
      partner_source = "title_rule";
    } else if (history.last_live_partner_id && partners.has(history.last_live_partner_id)) {
      partner_id = history.last_live_partner_id;
      partner_source = "last_ordered";
    }

    const { unit_cost_cents, list_price_cents, draft_price_basis, draft_price_cents } =
      resolveLinePricing(ctx, isbn13, partner_id, history, item);

    // Honesty flags: state weaknesses beside the number instead of guessing.
    const flags: ReorderFlag[] = [];
    if (on_hand === null) {
      flags.push({ kind: "stock_never_counted", message: "Stock never counted" });
    } else if (on_hand < 0) {
      flags.push({ kind: "negative_stock", message: `Shelf count is below zero (${on_hand})` });
    }

    const positiveSales = [...sales.sale_qty_by_sale.values()].filter((q) => q > 0);
    const maxSingle = positiveSales.length ? Math.max(...positiveSales) : 0;
    if (calc.net_sold > 0 && maxSingle >= BULK_MIN_COPIES && maxSingle * 2 >= calc.net_sold) {
      flags.push({
        kind: "bulk_sale",
        message: positiveSales.length === 1
          ? `All ${calc.net_sold} copies were in one sale`
          : `One sale was ${maxSingle} of ${calc.net_sold} copies`,
      });
    }

    const sig = receiptSignals.get(isbn13);
    if (on_hand !== null && on_hand <= 0 && sales.last_sale_date && calendarDaysInclusive(sales.last_sale_date, today) > PARTIAL_STOCK_GAP_DAYS) {
      flags.push({ kind: "partial_stock", message: `Out of stock since ${sales.last_sale_date} (in stock part of the time)` });
    } else if (sig?.restocked_from_zero_date) {
      flags.push({ kind: "partial_stock", message: `Restocked on ${sig.restocked_from_zero_date} after being out of stock` });
    }

    const pubDate = item?.publication_date ?? null;
    if (pubDate && pubDate > windowStartDate) {
      flags.push({ kind: "added_recently", message: `Published ${pubDate} (part of this period)` });
    } else {
      const createdAt = item ? (createdByKey.has(item.key) ? createdByKey.get(item.key)! : itemCreatedAt(ctx, item.key)) : null;
      const createdDate = createdAt ? localDate(new Date(createdAt), tz) : null;
      const addedDate = createdDate && sig?.first_added_date
        ? (createdDate < sig.first_added_date ? createdDate : sig.first_added_date)
        : (createdDate ?? sig?.first_added_date ?? null);
      if (addedDate && addedDate > windowStartDate && (!history_start_date || addedDate > history_start_date)) {
        flags.push({ kind: "added_recently", message: `Added ${addedDate} (part of this period)` });
      }
    }

    if (history.unsent_drafts.length > 0) {
      flags.push(draftFlag(history.unsent_drafts));
    }

    if (draft_price_cents === null) {
      flags.push({ kind: "no_price", message: "No cost or list price on file — skip or set a price before making a draft" });
    }

    lines.push({
      isbn13,
      title: item?.title || sales.fallback_title || isbn13,
      publisher: item?.publisher ?? null,
      partner_id,
      partner_source,
      gross_sold: sales.gross_sold,
      returned: sales.returned,
      net_sold: calc.net_sold,
      on_hand,
      held,
      free_to_sell: calc.free_to_sell,
      on_order,
      min_stock,
      min_stock_by,
      suggested_qty: calc.suggested_qty,
      order_qty: calc.suggested_qty,
      skipped: false,
      unit_cost_cents,
      list_price_cents,
      draft_price_basis,
      draft_price_cents,
      reason: calc.reason,
      flags,
      draft_order_id: null,
    });
  }

  return {
    lookback_weeks,
    cover_weeks,
    as_of_date: today,
    window_start_date: windowStartDate,
    history_start_date,
    sales_count: salesRows.length,
    non_isbn_sold_count: nonIsbnKeys.size,
    lines,
  };
}

// --- Assembling a ReorderRun view --------------------------------------------------------------

interface RunRow {
  id: string;
  command_id: string | null;
  lookback_weeks: number;
  cover_weeks: number;
  as_of_date: string;
  window_start_date: string;
  history_start_date: string | null;
  sales_count: number;
  non_isbn_sold_count: number;
  status: "open" | "drafted" | "closed";
  created_at: string;
  updated_at: string;
  actor_id: string | null;
  actor_name: string | null;
}

interface RunLineRow {
  run_id: string;
  isbn13: string;
  title: string;
  publisher: string | null;
  partner_id: string | null;
  partner_source: "title_rule" | "last_ordered" | "none";
  gross_sold: number;
  returned: number;
  net_sold: number;
  on_hand: number | null;
  held: number;
  free_to_sell: number;
  on_order: number;
  min_stock: number | null;
  min_stock_by: string | null;
  suggested_qty: number;
  order_qty: number;
  skipped: number;
  unit_cost_cents: number | null;
  list_price_cents: number | null;
  draft_price_basis: "NT" | "SR" | null;
  draft_price_cents: number | null;
  flags: string;
  draft_order_id: string | null;
}

interface RunDraftRow {
  run_id: string;
  partner_id: string;
  order_id: string;
  created_at: string;
}

function assembleRun(
  ctx: TenantContext,
  meta: {
    id: string | null;
    lookback_weeks: number;
    cover_weeks: number;
    as_of_date: string;
    window_start_date: string;
    history_start_date: string | null;
    sales_count: number;
    non_isbn_sold_count: number;
    status: "preview" | "open" | "drafted" | "closed";
    created_at: string;
    updated_at: string;
    actor_id: string | null;
    actor_name: string | null;
  },
  lines: ReorderLine[],
  drafts: readonly RunDraftRow[],
): ReorderRun {
  const allPartners = listPartners(ctx);
  const partnerById = new Map(allPartners.map((p) => [p.id, p]));
  const warningsByPartner = supplierWarnings(ctx);
  const draftByPartner = new Map<string, ReorderDraftLink>();

  for (const d of drafts) {
    const order = ctx.sql.get<{ po_number: string; status: OrderStatus }>(
      "SELECT po_number, status FROM orders WHERE id = ?",
      d.order_id,
    );
    draftByPartner.set(d.partner_id, {
      partner_id: d.partner_id,
      order_id: d.order_id,
      po_number: order?.po_number ?? null,
      status: order?.status ?? "deleted",
      created_at: d.created_at,
    });
  }

  const grouped = new Map<string, ReorderLine[]>();
  const unassigned: ReorderLine[] = [];

  for (const line of lines) {
    if (line.partner_id && partnerById.has(line.partner_id)) {
      const list = grouped.get(line.partner_id) ?? [];
      list.push(line);
      grouped.set(line.partner_id, list);
    } else {
      unassigned.push(line);
    }
  }

  // Sort titles cleanly inside each group: active first (alphabetically by title, then ISBN), skipped after.
  const sortLines = (list: ReorderLine[]): ReorderLine[] =>
    [...list].sort((a, b) =>
      Number(a.skipped) - Number(b.skipped)
      || a.title.localeCompare(b.title, "en-CA")
      || (a.isbn13 < b.isbn13 ? -1 : a.isbn13 > b.isbn13 ? 1 : 0));

  const pickPartner = (p: Partner): ReorderSupplierGroup["partner"] => ({
    id: p.id,
    name: p.name,
    environment: p.environment,
    status: p.status,
    min_order_cents: p.min_order_cents ?? null,
  });

  const suppliers: ReorderSupplierGroup[] = [...grouped.entries()]
    .map(([partnerId, rawLines]) => {
      const partner = partnerById.get(partnerId)!;
      const sorted = sortLines(rawLines);
      let active_title_count = 0;
      let skipped_title_count = 0;
      let total_copies = 0;
      let known_cost_cents = 0;
      let unknown_cost_count = 0;
      let missing_price_count = 0;
      for (const line of sorted) {
        if (line.skipped || line.order_qty === 0) {
          if (line.skipped) skipped_title_count += 1;
          continue;
        }
        active_title_count += 1;
        total_copies += line.order_qty;
        if (line.unit_cost_cents !== null) known_cost_cents += line.unit_cost_cents * line.order_qty;
        else unknown_cost_count += 1;
        if (line.draft_price_cents === null) missing_price_count += 1;
      }
      return {
        partner: pickPartner(partner),
        lines: sorted,
        active_title_count,
        skipped_title_count,
        total_copies,
        known_cost_cents,
        unknown_cost_count,
        missing_price_count,
        warnings: warningsByPartner.get(partnerId) ?? [],
        draft: draftByPartner.get(partnerId) ?? null,
      };
    })
    .sort((a, b) => a.partner.name.localeCompare(b.partner.name, "en-CA"));

  const sortedUnassigned = sortLines(unassigned);

  let total_active_titles = 0;
  let total_skipped_titles = 0;
  let total_copies = 0;
  let known_cost_cents = 0;
  let unknown_cost_count = 0;

  for (const s of suppliers) {
    total_active_titles += s.active_title_count;
    total_skipped_titles += s.skipped_title_count;
    total_copies += s.total_copies;
    known_cost_cents += s.known_cost_cents;
    unknown_cost_count += s.unknown_cost_count;
  }
  for (const line of sortedUnassigned) {
    if (line.skipped || line.order_qty === 0) {
      if (line.skipped) total_skipped_titles += 1;
      continue;
    }
    total_active_titles += 1;
    total_copies += line.order_qty;
    if (line.unit_cost_cents !== null) known_cost_cents += line.unit_cost_cents * line.order_qty;
    else unknown_cost_count += 1;
  }

  const history_days = meta.history_start_date ? calendarDaysInclusive(meta.history_start_date, meta.as_of_date) : 0;

  return {
    ...meta,
    history_days,
    suppliers,
    unassigned: sortedUnassigned,
    total_active_titles,
    total_skipped_titles,
    total_copies,
    known_cost_cents,
    unknown_cost_count,
  };
}

function rowToLine(row: RunLineRow, lookback_weeks: number): ReorderLine {
  return {
    isbn13: row.isbn13,
    title: row.title,
    publisher: row.publisher,
    partner_id: row.partner_id,
    partner_source: row.partner_source,
    gross_sold: row.gross_sold,
    returned: row.returned,
    net_sold: row.net_sold,
    on_hand: row.on_hand,
    held: row.held,
    free_to_sell: row.free_to_sell,
    on_order: row.on_order,
    min_stock: row.min_stock,
    min_stock_by: row.min_stock_by,
    suggested_qty: row.suggested_qty,
    order_qty: row.order_qty,
    skipped: row.skipped === 1,
    unit_cost_cents: row.unit_cost_cents,
    list_price_cents: row.list_price_cents,
    draft_price_basis: row.draft_price_basis,
    draft_price_cents: row.draft_price_cents,
    reason: buildReorderReason({
      lookback_weeks,
      gross_sold: row.gross_sold,
      returned: row.returned,
      net_sold: row.net_sold,
      on_hand: row.on_hand,
      held: row.held,
      free_to_sell: row.free_to_sell,
      on_order: row.on_order,
      min_stock: row.min_stock,
      min_stock_by: row.min_stock_by,
    }),
    flags: JSON.parse(row.flags) as ReorderFlag[],
    draft_order_id: row.draft_order_id,
  };
}

function readRunRow(ctx: TenantContext, id: string): RunRow {
  const row = ctx.sql.get<RunRow>("SELECT * FROM reorder_runs WHERE id = ?", id);
  if (!row) throw notFound("The reorder run");
  return row;
}

export function getReorderRun(ctx: TenantContext, id: string): ReorderRun {
  const row = readRunRow(ctx, id);
  const unsentByIsbn = allUnsentDrafts(ctx);
  const lines = ctx.sql.all<RunLineRow>("SELECT * FROM reorder_run_lines WHERE run_id = ?", id)
    .map((line) => {
      const read = rowToLine(line, row.lookback_weeks);
      // Read live, so the page offers the "order again" tick whenever drafting would ask for it.
      const unsent = unsentByIsbn.get(read.isbn13) ?? [];
      read.flags = read.flags.filter((f) => f.kind !== "in_draft_order");
      if (unsent.length > 0) read.flags.push(draftFlag(unsent));
      return read;
    });
  const drafts = ctx.sql.all<RunDraftRow>("SELECT * FROM reorder_run_drafts WHERE run_id = ?", id);
  return assembleRun(ctx, row, lines, drafts);
}

export function listRecentReorderRuns(ctx: TenantContext, limit = 10): ReorderRunSummary[] {
  const rows = ctx.sql.all<RunRow>("SELECT * FROM reorder_runs WHERE id < ? ORDER BY id DESC LIMIT ?", cursorId({}), limit);
  return rows.map((row) => ({
    id: row.id,
    lookback_weeks: row.lookback_weeks,
    cover_weeks: row.cover_weeks,
    as_of_date: row.as_of_date,
    window_start_date: row.window_start_date,
    status: row.status,
    title_count: ctx.sql.get<{ n: number }>("SELECT count(*) AS n FROM reorder_run_lines WHERE run_id = ?", row.id)?.n ?? 0,
    draft_count: ctx.sql.get<{ n: number }>("SELECT count(*) AS n FROM reorder_run_drafts WHERE run_id = ?", row.id)?.n ?? 0,
    created_at: row.created_at,
    updated_at: row.updated_at,
    actor_id: row.actor_id,
    actor_name: row.actor_name,
  }));
}

/** Read-only current view: loads the requested run, or the latest open run, or computes a live preview. */
export function getReorderView(ctx: TenantContext, runId?: string | null): ReorderView {
  const settings = getReorderSettings(ctx);
  const today = localDate(ctx.now(), storeTimeZone(ctx));
  const partners = listPartners(ctx).map((p) => ({
    id: p.id,
    name: p.name,
    environment: p.environment,
    status: p.status,
    min_order_cents: p.min_order_cents ?? null,
  }));
  const rules = listReorderRules(ctx);
  const recent_runs = listRecentReorderRuns(ctx);

  let run: ReorderRun;
  if (runId) {
    run = getReorderRun(ctx, runId);
  } else {
    const open = ctx.sql.get<{ id: string }>(
      "SELECT id FROM reorder_runs INDEXED BY reorder_runs_open WHERE status = 'open' ORDER BY id DESC LIMIT 1",
    );
    const draftedToday = !open
      ? ctx.sql.get<{ id: string; as_of_date: string; status: string }>(
          "SELECT id, as_of_date, status FROM reorder_runs WHERE id < ? ORDER BY id DESC LIMIT 1",
          cursorId({}),
        )
      : null;
    if (open) {
      run = getReorderRun(ctx, open.id);
    } else if (draftedToday && draftedToday.status === "drafted" && draftedToday.as_of_date === today) {
      run = getReorderRun(ctx, draftedToday.id);
    } else {
      const computed = computeRunData(ctx, settings.lookback_weeks, settings.cover_weeks);
      const now = nowIso(ctx);
      run = assembleRun(ctx, {
        id: null,
        lookback_weeks: computed.lookback_weeks,
        cover_weeks: computed.cover_weeks,
        as_of_date: computed.as_of_date,
        window_start_date: computed.window_start_date,
        history_start_date: computed.history_start_date,
        sales_count: computed.sales_count,
        non_isbn_sold_count: computed.non_isbn_sold_count,
        status: "preview",
        created_at: now,
        updated_at: now,
        actor_id: ctx.actor?.id ?? null,
        actor_name: ctx.actor?.name ?? null,
      }, computed.lines, []);
    }
  }

  return { settings, today, run, partners, rules, recent_runs };
}

// --- Mutations: start run, update lines, create drafts, set standing rules ---------------------

function insertRunLine(ctx: TenantContext, runId: string, line: ReorderLine): void {
  ctx.sql.run(
    `INSERT INTO reorder_run_lines (
       run_id, isbn13, title, publisher, partner_id, partner_source,
       gross_sold, returned, net_sold, on_hand, held, free_to_sell, on_order,
       min_stock, min_stock_by, suggested_qty, order_qty, skipped,
       unit_cost_cents, list_price_cents, draft_price_basis, draft_price_cents, flags, draft_order_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    runId, line.isbn13, line.title, line.publisher, line.partner_id, line.partner_source,
    line.gross_sold, line.returned, line.net_sold, line.on_hand, line.held, line.free_to_sell, line.on_order,
    line.min_stock, line.min_stock_by, line.suggested_qty, line.order_qty, line.skipped ? 1 : 0,
    line.unit_cost_cents, line.list_price_cents, line.draft_price_basis, line.draft_price_cents,
    JSON.stringify(line.flags), line.draft_order_id,
  );
}

function draftedPartnerIds(ctx: TenantContext, runId: string): Set<string> {
  return new Set(
    ctx.sql.all<{ partner_id: string }>("SELECT partner_id FROM reorder_run_drafts WHERE run_id = ?", runId)
      .map((r) => r.partner_id),
  );
}

function applyQuantitiesInTx(ctx: TenantContext, runId: string, quantities: Record<string, number>, drafted: ReadonlySet<string>): void {
  for (const [rawIsbn, qty] of Object.entries(quantities)) {
    const isbn13 = normalizeIsbn(rawIsbn);
    if (!isbn13) continue;
    const row = ctx.sql.get<{ partner_id: string | null; order_qty: number }>(
      "SELECT partner_id, order_qty FROM reorder_run_lines WHERE run_id = ? AND isbn13 = ?",
      runId, isbn13,
    );
    if (!row) continue;
    if (row.partner_id && drafted.has(row.partner_id)) {
      if (row.order_qty !== qty) {
        throw conflict("supplier_already_drafted", "A draft order has already been made for this supplier in this run. Edit the draft order directly.");
      }
      continue;
    }
    ctx.sql.run("UPDATE reorder_run_lines SET order_qty = ? WHERE run_id = ? AND isbn13 = ?", qty, runId, isbn13);
  }
}

/** A closed run, or one with a newer run after it, must never be ordered from or reopened. */
function isSuperseded(ctx: TenantContext, runId: string): boolean {
  return readRunRow(ctx, runId).status === "closed"
    || ctx.sql.get("SELECT 1 FROM reorder_runs WHERE id > ? LIMIT 1", runId) !== null;
}

function refreshRunStatusInTx(ctx: TenantContext, runId: string): void {
  const drafted = draftedPartnerIds(ctx, runId);
  if (!drafted.size || readRunRow(ctx, runId).status === "closed") return;
  const activePartners = ctx.sql.all<{ partner_id: string | null }>(
    "SELECT DISTINCT partner_id FROM reorder_run_lines WHERE run_id = ? AND skipped = 0 AND order_qty > 0 AND partner_id IS NOT NULL",
    runId,
  );
  const allDrafted = activePartners.every((r) => r.partner_id !== null && drafted.has(r.partner_id));
  ctx.sql.run("UPDATE reorder_runs SET status = ?, updated_at = ? WHERE id = ?", allDrafted ? "drafted" : isSuperseded(ctx, runId) ? "closed" : "open", nowIso(ctx), runId);
}

export interface StartRunOutcome {
  run: ReorderRun;
  replayed: boolean;
  created: OrderDetail[];
  existing: OrderDetail[];
  skipped_deleted: string[];
}

/**
 * Start a persisted Friday Reorder run and remember the chosen lookback/cover weeks.
 * Closes any earlier open run so superseded runs cannot resurface.
 * Idempotent on `command_id`; optionally applies initial edits or creates drafts in the same transaction.
 */
export function startReorderRun(ctx: TenantContext, input: unknown): StartRunOutcome {
  const data = parseInput(startRunSchema, input);
  const current = getReorderSettings(ctx);
  const lookback_weeks = data.lookback_weeks ?? current.lookback_weeks;
  const cover_weeks = data.cover_weeks ?? current.cover_weeks;

  const outcome = ctx.sql.tx(() => {
    if (data.command_id !== undefined) {
      const existingRun = ctx.sql.get<RunRow>("SELECT * FROM reorder_runs WHERE command_id = ?", data.command_id);
      if (existingRun) {
        const drafted = draftedPartnerIds(ctx, existingRun.id);
        if (data.quantities) {
          if (data.draft_partner_id && drafted.has(data.draft_partner_id)) {
            // Replay of an already-drafted supplier: return existing draft without failing on quantities.
          } else {
            applyQuantitiesInTx(ctx, existingRun.id, data.quantities, drafted);
          }
        }
        if (data.skip_isbn) {
          const line = ctx.sql.get<{ partner_id: string | null }>(
            "SELECT partner_id FROM reorder_run_lines WHERE run_id = ? AND isbn13 = ?",
            existingRun.id, data.skip_isbn,
          );
          if (line && (!line.partner_id || !drafted.has(line.partner_id))) {
            ctx.sql.run("UPDATE reorder_run_lines SET skipped = 1 WHERE run_id = ? AND isbn13 = ?", existingRun.id, data.skip_isbn);
          }
        }
        let createdIds: string[] = [];
        let existingIds: string[] = [];
        let skippedDeleted: string[] = [];
        if (data.draft_partner_id || data.draft_all) {
          const res = createDraftsInTx(ctx, existingRun.id, data.draft_partner_id, data.confirm_unsent_overlap);
          createdIds = res.createdIds;
          existingIds = res.existingIds;
          skippedDeleted = res.skippedDeleted;
        }
        return {
          runId: existingRun.id,
          replayed: createdIds.length === 0,
          createdIds,
          existingIds,
          skippedDeleted,
        };
      }
    }

    saveReorderSettings(ctx, { lookback_weeks, cover_weeks });
    const computed = computeRunData(ctx, lookback_weeks, cover_weeks);
    const runId = ctx.id("rr");
    const now = nowIso(ctx);

    // Close any earlier open runs so only the newest open run is active.
    for (const old of ctx.sql.all<{ id: string }>(
      "SELECT id FROM reorder_runs INDEXED BY reorder_runs_open WHERE status = 'open' ORDER BY id DESC LIMIT 100",
    )) {
      ctx.sql.run("UPDATE reorder_runs SET status = 'closed', updated_at = ? WHERE id = ?", now, old.id);
    }

    ctx.sql.run(
      `INSERT INTO reorder_runs (
         id, command_id, lookback_weeks, cover_weeks, as_of_date, window_start_date,
         history_start_date, sales_count, non_isbn_sold_count, status, created_at, updated_at, actor_id, actor_name
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
      runId, data.command_id ?? null, computed.lookback_weeks, computed.cover_weeks, computed.as_of_date,
      computed.window_start_date, computed.history_start_date, computed.sales_count, computed.non_isbn_sold_count,
      now, now, ctx.actor?.id ?? null, ctx.actor?.name ?? null,
    );
    for (const line of computed.lines) insertRunLine(ctx, runId, line);

    if (data.quantities) applyQuantitiesInTx(ctx, runId, data.quantities, new Set());
    if (data.skip_isbn) {
      ctx.sql.run("UPDATE reorder_run_lines SET skipped = 1 WHERE run_id = ? AND isbn13 = ?", runId, data.skip_isbn);
    }

    let createdIds: string[] = [];
    let existingIds: string[] = [];
    let skippedDeleted: string[] = [];
    if (data.draft_partner_id || data.draft_all) {
      const drafted = createDraftsInTx(ctx, runId, data.draft_partner_id, data.confirm_unsent_overlap);
      createdIds = drafted.createdIds;
      existingIds = drafted.existingIds;
      skippedDeleted = drafted.skippedDeleted;
    }
    return { runId, replayed: false, createdIds, existingIds, skippedDeleted };
  });

  return {
    run: getReorderRun(ctx, outcome.runId),
    replayed: outcome.replayed,
    created: outcome.createdIds.map((id) => getOrder(ctx, id)),
    existing: outcome.existingIds.map((id) => getOrder(ctx, id)),
    skipped_deleted: outcome.skippedDeleted,
  };
}

/** Update quantities, one-run skips, or supplier assignment on an existing run. */
export function updateReorderRunLines(ctx: TenantContext, runId: string, input: unknown): ReorderRun {
  const data = parseInput(updateLinesSchema, input);
  ctx.sql.tx(() => {
    readRunRow(ctx, runId);
    const drafted = draftedPartnerIds(ctx, runId);

    if (data.quantities) applyQuantitiesInTx(ctx, runId, data.quantities, drafted);

    for (const isbn13 of data.skip ?? []) {
      const row = ctx.sql.get<{ partner_id: string | null }>("SELECT partner_id FROM reorder_run_lines WHERE run_id = ? AND isbn13 = ?", runId, isbn13);
      if (!row) continue;
      if (row.partner_id && drafted.has(row.partner_id)) {
        throw conflict("supplier_already_drafted", "A draft order has already been made for this supplier in this run. Edit the draft order directly.");
      }
      ctx.sql.run("UPDATE reorder_run_lines SET skipped = 1 WHERE run_id = ? AND isbn13 = ?", runId, isbn13);
    }

    for (const isbn13 of data.unskip ?? []) {
      const row = ctx.sql.get<{ partner_id: string | null }>("SELECT partner_id FROM reorder_run_lines WHERE run_id = ? AND isbn13 = ?", runId, isbn13);
      if (!row) continue;
      if (row.partner_id && drafted.has(row.partner_id)) {
        throw conflict("supplier_already_drafted", "A draft order has already been made for this supplier in this run. Edit the draft order directly.");
      }
      ctx.sql.run("UPDATE reorder_run_lines SET skipped = 0 WHERE run_id = ? AND isbn13 = ?", runId, isbn13);
    }

    if (data.assign) {
      const { isbn13, partner_id, remember } = data.assign;
      getPartner(ctx, partner_id);
      if (drafted.has(partner_id)) {
        throw conflict("supplier_already_drafted", "A draft order has already been made for that supplier in this run. Start a new run or edit the draft directly.");
      }
      const row = ctx.sql.get<{ partner_id: string | null }>("SELECT partner_id FROM reorder_run_lines WHERE run_id = ? AND isbn13 = ?", runId, isbn13);
      if (!row) throw notFound("That title in this run");
      if (row.partner_id && drafted.has(row.partner_id)) {
        throw conflict("supplier_already_drafted", "A draft order has already been made for this title's supplier in this run.");
      }
      const { unit_cost_cents, list_price_cents, draft_price_basis, draft_price_cents } =
        resolveLinePricing(ctx, isbn13, partner_id);

      ctx.sql.run(
        `UPDATE reorder_run_lines
         SET partner_id = ?, partner_source = 'title_rule', unit_cost_cents = ?, list_price_cents = ?,
             draft_price_basis = ?, draft_price_cents = ?
         WHERE run_id = ? AND isbn13 = ?`,
        partner_id, unit_cost_cents, list_price_cents, draft_price_basis, draft_price_cents, runId, isbn13,
      );
      if (remember) {
        const existingRule = getRuleRow(ctx, isbn13);
        ctx.sql.run(
          `INSERT INTO reorder_rules (isbn13, never_suggest, min_stock, partner_id, updated_at, updated_by_id, updated_by_name)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (isbn13) DO UPDATE SET partner_id = excluded.partner_id, updated_at = excluded.updated_at,
             updated_by_id = excluded.updated_by_id, updated_by_name = excluded.updated_by_name`,
          isbn13, existingRule?.never_suggest ?? 0, existingRule?.min_stock ?? null, partner_id,
          nowIso(ctx), ctx.actor?.id ?? null, ctx.actor?.name ?? null,
        );
      }
    }

    ctx.sql.run("UPDATE reorder_runs SET updated_at = ? WHERE id = ?", nowIso(ctx), runId);
    refreshRunStatusInTx(ctx, runId);
  });
  return getReorderRun(ctx, runId);
}

function createDraftsInTx(
  ctx: TenantContext,
  runId: string,
  partnerId?: string,
  confirmUnsentOverlap: boolean | readonly string[] = false,
): { createdIds: string[]; existingIds: string[]; skippedDeleted: string[] } {
  const run = readRunRow(ctx, runId);
  const targets: string[] = partnerId
    ? [partnerId]
    : ctx.sql.all<{ partner_id: string }>(
        `SELECT DISTINCT partner_id FROM reorder_run_lines
         WHERE run_id = ? AND partner_id IS NOT NULL AND skipped = 0 AND order_qty > 0
         ORDER BY partner_id ASC`,
        runId,
      ).map((r) => r.partner_id);

  if (!targets.length) {
    // Check whether drafts already exist for this run (idempotent repeat of "Make all drafts").
    const prior = ctx.sql.all<RunDraftRow>("SELECT * FROM reorder_run_drafts WHERE run_id = ? ORDER BY partner_id ASC", runId);
    if (prior.length) {
      const existingIds: string[] = [];
      const skippedDeleted: string[] = [];
      for (const d of prior) {
        if (!ctx.sql.get("SELECT 1 FROM orders WHERE id = ?", d.order_id)) {
          skippedDeleted.push(getPartner(ctx, d.partner_id).name);
          continue;
        }
        existingIds.push(d.order_id);
      }
      if (!existingIds.length && skippedDeleted.length) {
        throw conflict("draft_deleted", "The draft order(s) made from this run have been deleted. Start a new run if you want to order again.");
      }
      return { createdIds: [], existingIds, skippedDeleted };
    }
    throw conflict("nothing_to_order", "There are no assigned titles with copies to order in this run.");
  }

  const createdIds: string[] = [];
  const existingIds: string[] = [];
  const skippedDeleted: string[] = [];
  const superseded = isSuperseded(ctx, runId);

  for (const pid of targets) {
    const partner = getPartner(ctx, pid);
    const prior = ctx.sql.get<RunDraftRow>(
      "SELECT * FROM reorder_run_drafts WHERE run_id = ? AND partner_id = ?",
      runId, pid,
    );
    if (prior) {
      if (!ctx.sql.get("SELECT 1 FROM orders WHERE id = ?", prior.order_id)) {
        if (partnerId) {
          throw conflict(
            "draft_deleted",
            `The draft order made from this run for ${partner.name} was deleted, so it was not created again. Start a new run if you still want to order.`,
          );
        }
        skippedDeleted.push(partner.name);
        continue;
      }
      existingIds.push(prior.order_id);
      continue;
    }

    if (superseded) {
      throw conflict("run_closed", "A newer reorder run has replaced this one, so no draft was made. Order from the latest run.");
    }

    const lines = ctx.sql.all<RunLineRow>(
      `SELECT * FROM reorder_run_lines
       WHERE run_id = ? AND partner_id = ? AND skipped = 0 AND order_qty > 0
       ORDER BY title ASC, isbn13 ASC`,
      runId, pid,
    );
    if (!lines.length) {
      if (partnerId) throw conflict("nothing_to_order", `There are no copies to order for ${partner.name}.`);
      continue;
    }
    if (lines.length > MAX_850_LINES) {
      throw invalid("lines", `${partner.name} has ${lines.length} titles, above the ${MAX_850_LINES}-line limit for one order. Skip some titles or split them across runs.`);
    }

    // The run holds a snapshot: a title ordered since it started must not be ordered a second time.
    const since = lines.filter((l) => orderedSince(ctx, run, l.isbn13));
    if (since.length > 0) {
      const sample = since.slice(0, 4).map((l) => l.title).join("; ");
      const more = since.length > 4 ? ` and ${since.length - 4} more` : "";
      throw conflict(
        "ordered_since_run",
        `Another order was made or sent after this run started (${sample}${more}). Start a new run, or skip those titles.`,
      );
    }

    // Guard against ordering copies already sitting on an unsent draft/frozen order unless explicitly confirmed.
    if (confirmUnsentOverlap !== true && !(confirmUnsentOverlap || []).includes(pid)) {
      const overlaps: string[] = [];
      for (const l of lines) {
        const unsent = orderHistoryForIsbn(ctx, l.isbn13).unsent_drafts;
        if (unsent.length > 0) {
          overlaps.push(`${l.title} (${unsent.map((d) => `${d.po_number}: ${d.qty}`).join(", ")})`);
        }
      }
      if (overlaps.length > 0) {
        const sample = overlaps.slice(0, 4).join("; ");
        const more = overlaps.length > 4 ? ` and ${overlaps.length - 4} more` : "";
        throw conflict(
          "already_in_draft",
          `Some titles for ${partner.name} are already on an unsent draft or prepared order (${sample}${more}). Review those orders first, skip those titles, or tick the box to confirm ordering them again.`,
        );
      }
    }

    // Re-check live catalogue/inventory pricing for any line that was missing a price when the run started.
    const resolvedLines = lines.map((l) => {
      if (l.draft_price_cents !== null && l.draft_price_cents > 0 && l.draft_price_basis) return l;
      const fresh = resolveLinePricing(ctx, l.isbn13, pid);
      if (fresh.draft_price_cents !== null && fresh.draft_price_cents > 0 && fresh.draft_price_basis) {
        const nextFlags = (JSON.parse(l.flags) as ReorderFlag[]).filter((f) => f.kind !== "no_price");
        ctx.sql.run(
          `UPDATE reorder_run_lines
           SET unit_cost_cents = ?, list_price_cents = ?, draft_price_basis = ?, draft_price_cents = ?, flags = ?
           WHERE run_id = ? AND isbn13 = ?`,
          fresh.unit_cost_cents, fresh.list_price_cents, fresh.draft_price_basis, fresh.draft_price_cents,
          JSON.stringify(nextFlags), runId, l.isbn13,
        );
        return { ...l, ...fresh };
      }
      return l;
    });

    const missingPrice = resolvedLines.filter((l) => l.draft_price_cents === null || l.draft_price_cents <= 0 || !l.draft_price_basis);
    if (missingPrice.length > 0) {
      const sample = missingPrice.slice(0, 5).map((l) => `${l.title} (${l.isbn13})`).join(", ");
      const more = missingPrice.length > 5 ? ` and ${missingPrice.length - 5} more` : "";
      throw new AppError(
        422,
        "price_missing",
        `Endpaper will not invent a price. Skip or set a price in the catalogue before making a draft for ${partner.name}: ${sample}${more}.`,
      );
    }

    const { order } = createOrderOnce(ctx, {
      partner_id: pid,
      currency: "CAD",
      backorder: "O",
      lines: resolvedLines.map((l) => ({
        isbn13: l.isbn13,
        description: l.title.slice(0, 200),
        qty: l.order_qty,
        price_basis: l.draft_price_basis!,
        unit_price_cents: l.draft_price_cents!,
      })),
    });

    ctx.sql.run(
      "INSERT INTO reorder_run_drafts (run_id, partner_id, order_id, created_at) VALUES (?, ?, ?, ?)",
      runId, pid, order.id, nowIso(ctx),
    );
    ctx.sql.run(
      `UPDATE reorder_run_lines SET draft_order_id = ?
       WHERE run_id = ? AND partner_id = ? AND skipped = 0 AND order_qty > 0`,
      order.id, runId, pid,
    );
    createdIds.push(order.id);
  }

  if (!createdIds.length && !existingIds.length && skippedDeleted.length) {
    throw conflict(
      "draft_deleted",
      `The draft order(s) from this run for ${skippedDeleted.join(", ")} were deleted. Start a new run if you still want to order.`,
    );
  }

  refreshRunStatusInTx(ctx, runId);
  return { createdIds, existingIds, skippedDeleted };
}

export interface CreateDraftsResult {
  created: OrderDetail[];
  existing: OrderDetail[];
  skipped_deleted: string[];
  run: ReorderRun;
}

/**
 * Create draft order(s) from a reorder run. Strictly drafts only; nothing is ever frozen or sent.
 * Calling twice for the same run and supplier returns the existing draft without creating a second one.
 */
export function createReorderDrafts(ctx: TenantContext, runId: string, input: unknown = {}): CreateDraftsResult {
  const data = parseInput(createDraftsSchema, input);
  const { createdIds, existingIds, skippedDeleted } = ctx.sql.tx(() => {
    readRunRow(ctx, runId);
    const drafted = draftedPartnerIds(ctx, runId);
    // Apply any posted quantities for suppliers not yet drafted before building the draft.
    if (data.quantities) {
      if (data.partner_id && drafted.has(data.partner_id)) {
        // Repeat submit of an already-drafted supplier: return existing draft without creating a second one.
      } else {
        applyQuantitiesInTx(ctx, runId, data.quantities, drafted);
      }
    }
    return createDraftsInTx(ctx, runId, data.partner_id, data.confirm_unsent_overlap);
  });
  return {
    created: createdIds.map((id) => getOrder(ctx, id)),
    existing: existingIds.map((id) => getOrder(ctx, id)),
    skipped_deleted: skippedDeleted,
    run: getReorderRun(ctx, runId),
  };
}

/** Set, update, or clear standing reorder rules for a title (never-suggest, always-keep-at-least, preferred supplier). */
export function setReorderRule(ctx: TenantContext, input: unknown): { rule: ReorderTitleRule | null; run: ReorderRun | null } {
  const data = parseInput(setRuleSchema, input);
  let savedRunId: string | null = null;

  const stored = ctx.sql.tx(() => {
    const existing = getRuleRow(ctx, data.isbn13);
    const never_suggest = data.never_suggest !== undefined ? data.never_suggest : (existing?.never_suggest === 1);
    const min_stock = data.min_stock !== undefined ? data.min_stock : (existing?.min_stock ?? null);
    const partner_id = data.partner_id !== undefined ? data.partner_id : (existing?.partner_id ?? null);

    if (never_suggest && min_stock !== null) {
      throw invalid("min_stock", "A title cannot be both never-suggested and kept at a minimum. Clear one first.");
    }
    if (partner_id !== null) getPartner(ctx, partner_id);

    const now = nowIso(ctx);
    let nextRow: RuleRow | null = null;
    if (!never_suggest && min_stock === null && partner_id === null) {
      ctx.sql.run("DELETE FROM reorder_rules WHERE isbn13 = ?", data.isbn13);
    } else {
      ctx.sql.run(
        `INSERT INTO reorder_rules (isbn13, never_suggest, min_stock, partner_id, updated_at, updated_by_id, updated_by_name)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (isbn13) DO UPDATE SET
           never_suggest = excluded.never_suggest,
           min_stock = excluded.min_stock,
           partner_id = excluded.partner_id,
           updated_at = excluded.updated_at,
           updated_by_id = excluded.updated_by_id,
           updated_by_name = excluded.updated_by_name`,
        data.isbn13, never_suggest ? 1 : 0, min_stock, partner_id, now, ctx.actor?.id ?? null, ctx.actor?.name ?? null,
      );
      nextRow = getRuleRow(ctx, data.isbn13);
    }

    // Keep an open run in sync when a rule is edited from its screen.
    if (data.run_id) {
      const runRow = readRunRow(ctx, data.run_id);
      savedRunId = runRow.id;
      const drafted = draftedPartnerIds(ctx, runRow.id);
      const line = ctx.sql.get<RunLineRow>(
        "SELECT * FROM reorder_run_lines WHERE run_id = ? AND isbn13 = ?",
        runRow.id, data.isbn13,
      );
      if (line && line.partner_id && drafted.has(line.partner_id)) {
        // Standing rule is saved for future runs; do not mutate an already-drafted supplier's lines.
        return nextRow;
      }
      if (never_suggest) {
        if (line) ctx.sql.run("DELETE FROM reorder_run_lines WHERE run_id = ? AND isbn13 = ?", runRow.id, data.isbn13);
      } else if (line) {
        const calc = computeReorderSuggestion({
          lookback_weeks: runRow.lookback_weeks,
          cover_weeks: runRow.cover_weeks,
          gross_sold: line.gross_sold,
          returned: line.returned,
          on_hand: line.on_hand,
          held: line.held,
          on_order: line.on_order,
          never_suggest: false,
          min_stock,
          min_stock_by: min_stock !== null ? (ctx.actor?.name ?? null) : null,
        });
        const nextOrderQty = line.order_qty === line.suggested_qty ? calc.suggested_qty : line.order_qty;
        let nextPartnerId = line.partner_id;
        let nextPartnerSource = line.partner_source;
        if (data.partner_id !== undefined) {
          if (partner_id !== null) {
            if (!drafted.has(partner_id)) {
              nextPartnerId = partner_id;
              nextPartnerSource = "title_rule";
            }
          } else {
            const history = orderHistoryForIsbn(ctx, data.isbn13);
            const fallback = history.last_live_partner_id;
            // Never strand a line into a supplier that has already been drafted in this run.
            if (!fallback || !drafted.has(fallback)) {
              nextPartnerId = fallback;
              nextPartnerSource = fallback ? "last_ordered" : "none";
            }
          }
        }
        if (calc.suggested_qty <= 0 && nextOrderQty <= 0) {
          ctx.sql.run("DELETE FROM reorder_run_lines WHERE run_id = ? AND isbn13 = ?", runRow.id, data.isbn13);
        } else {
          // Recalculate pricing whenever the supplier changes (or if a price was missing).
          const pricing = nextPartnerId !== line.partner_id || line.draft_price_cents === null
            ? resolveLinePricing(ctx, data.isbn13, nextPartnerId)
            : {
                unit_cost_cents: line.unit_cost_cents,
                list_price_cents: line.list_price_cents,
                draft_price_basis: line.draft_price_basis,
                draft_price_cents: line.draft_price_cents,
              };
          ctx.sql.run(
            `UPDATE reorder_run_lines
             SET min_stock = ?, min_stock_by = ?, suggested_qty = ?, order_qty = ?, partner_id = ?, partner_source = ?,
                 unit_cost_cents = ?, list_price_cents = ?, draft_price_basis = ?, draft_price_cents = ?
             WHERE run_id = ? AND isbn13 = ?`,
            min_stock, min_stock !== null ? (ctx.actor?.name ?? null) : null, calc.suggested_qty, nextOrderQty,
            nextPartnerId, nextPartnerSource,
            pricing.unit_cost_cents, pricing.list_price_cents, pricing.draft_price_basis, pricing.draft_price_cents,
            runRow.id, data.isbn13,
          );
        }
      } else {
        // Recompute the full line (with true sales, returns, stock and pricing for this run's window)
        // so clearing never_suggest or adding min_stock restores real sales figures.
        const rebuilt = computeRunData(ctx, runRow.lookback_weeks, runRow.cover_weeks, runRow.as_of_date, data.isbn13).lines[0];
        if (rebuilt && (!rebuilt.partner_id || !drafted.has(rebuilt.partner_id))) {
          insertRunLine(ctx, runRow.id, rebuilt);
        }
      }
      ctx.sql.run("UPDATE reorder_runs SET updated_at = ? WHERE id = ?", now, runRow.id);
    }

    return nextRow;
  });

  const partnerNames = new Map(listPartners(ctx).map((p) => [p.id, p.name]));
  return {
    rule: stored ? mapRule(ctx, stored, partnerNames) : null,
    run: savedRunId ? getReorderRun(ctx, savedRunId) : null,
  };
}
