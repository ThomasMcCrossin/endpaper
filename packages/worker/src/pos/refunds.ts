// Server-side till refunds: look up a stored sale by receipt number, validate against everything
// already refunded in one SQLite transaction, restock chosen copies, and notify books on filed days.
import type { Page, StoreProfile } from "@endpaper/admin";
import {
  computeRefund, MAX_REFUND_REASON, REFUND_REQUEST_SCHEMA, REFUND_SCHEMA, refundableState, saleCash, settleRefund,
  type AmbiguousSaleCandidate, type RefundDocument, type RefundRequest, type RefundSummary, type SaleLookupResult,
} from "@endpaper/pos/refund";
import { MAX_QUANTITY, MAX_UNIT_CENTS, storeDate, type SaleDocument } from "@endpaper/pos/sale";
import { z } from "zod";
import { noteLateRefund } from "../books/late-sales.ts";
import { approvalFor, assertMayRefund } from "../approvals.ts";
import { returnStock } from "../catalogue/items.ts";
import { nowIso, type TenantContext } from "../context.ts";
import { type PageRequest, pageLimit, readSetting, takeNumbers } from "../db/store.ts";
import { AppError, conflict, notFound } from "../errors.ts";
import { resolveLine } from "./catalogue.ts";
import { openDrawerId } from "./drawers.ts";
import { applyRefundStoredValue, resolveRefundStoredValueTenders, validateAndPrepareGiftCardReturns } from "./stored-value.ts";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).refine((value) => !/^R-\d+$/i.test(value), "Refund ID cannot use the server refund number format.");
const saleIdRe = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
const cents = z.int();
const maxAmount = MAX_UNIT_CENTS * MAX_QUANTITY;

const svId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const customerIdRe = z.string().trim().min(1).max(120);

const refundTenderSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("cash"), amount_cents: cents.min(0).max(maxAmount) }),
  z.strictObject({
    kind: z.literal("card"),
    amount_cents: cents.min(1).max(maxAmount),
    approval_ref: z.string().max(200),
    terminal: z.enum(["standalone", "integrated"]),
    original_tender_index: z.int().min(0).max(99).optional(),
  }),
  z.strictObject({
    kind: z.literal("stored_value"),
    amount_cents: cents.min(1).max(maxAmount),
    original_tender_index: z.int().min(0).max(99).optional(),
    account_id: svId.optional(),
    customer_id: customerIdRe.optional(),
  }),
]);

const refundRequestSchema = z.strictObject({
  schema: z.literal(REFUND_REQUEST_SCHEMA),
  refund_id: id,
  register_id: saleIdRe,
  sale_id: saleIdRe,
  receipt_number: saleIdRe,
  lines: z.array(z.strictObject({
    line_id: saleIdRe,
    quantity: z.int().min(1).max(MAX_QUANTITY),
    restock_quantity: z.int().min(0).max(MAX_QUANTITY),
  })).min(1).max(5_000),
  tenders: z.array(refundTenderSchema).max(100),
  reason: z.string().trim().min(1).max(MAX_REFUND_REASON).regex(/^[^\u0000-\u001f\u007f]*$/),
  expected_total_cents: cents.min(0).max(maxAmount).optional(),
});

const badRefund = (message: string): AppError => new AppError(422, "bad_refund", message);

/** Equality of parsed JSON, ignoring object key order. */
function same(a: unknown, b: unknown): boolean {
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((entry, i) => same(entry, b[i]));
  }
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((key) => key in b && same((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

interface StoredSaleRow {
  command_id: string;
  register_id: string;
  receipt_number: string;
  sold_at: string;
  total_cents: number;
  body: string;
  received_at: string;
  actor_id: string | null;
  actor_name: string | null;
  flag: "own_rates" | "store_settings" | "future_dated" | null;
}

interface StoredRefundRow extends RefundSummary {
  body: string;
}

const SALE_COLS = "command_id, register_id, receipt_number, sold_at, total_cents, body, received_at, actor_id, actor_name, flag";
const REFUND_SUMMARY_COLS = "command_id AS id, refund_number, sale_id, receipt_number, refunded_at, business_date, total_cents, reason, received_at, actor_id, actor_name";

function priorRefundRows(ctx: TenantContext, saleId: string): StoredRefundRow[] {
  return ctx.sql.all<StoredRefundRow>(
    `SELECT ${REFUND_SUMMARY_COLS}, body FROM refunds WHERE sale_id = ? ORDER BY rowid ASC`,
    saleId,
  );
}

export type SaleLookupOutcome =
  | { kind: "found"; lookup: SaleLookupResult }
  | { kind: "ambiguous"; sales: AmbiguousSaleCandidate[] };

/** Look up a stored sale by its printed receipt number, along with everything still refundable on it. */
export function lookupSaleForRefund(
  ctx: TenantContext,
  input: { receipt_number: string | null; sale_id?: string | null },
): SaleLookupOutcome {
  const receipt = input.receipt_number?.trim() ?? "";
  if (!receipt || !saleIdRe.safeParse(receipt).success) {
    throw new AppError(400, "bad_query", "Enter a receipt number to look up.");
  }
  const saleId = input.sale_id?.trim() || null;
  let row: StoredSaleRow | null = null;
  if (saleId) {
    if (!saleIdRe.safeParse(saleId).success) throw new AppError(400, "bad_query", "That sale identifier is not valid.");
    row = ctx.sql.get<StoredSaleRow>(`SELECT ${SALE_COLS} FROM sales WHERE command_id = ?`, saleId);
    if (!row || row.receipt_number !== receipt) throw notFound("A sale with that receipt number");
  } else {
    const matches = ctx.sql.all<StoredSaleRow>(
      `SELECT ${SALE_COLS} FROM sales WHERE receipt_number = ? ORDER BY rowid DESC LIMIT 10`,
      receipt,
    );
    if (matches.length === 0) throw notFound("A sale with that receipt number");
    if (matches.length > 1) {
      return {
        kind: "ambiguous",
        sales: matches.map((m) => ({
          sale_id: m.command_id,
          register_id: m.register_id,
          receipt_number: m.receipt_number,
          sold_at: m.sold_at,
          total_cents: m.total_cents,
        })),
      };
    }
    row = matches[0]!;
  }

  const sale = JSON.parse(row.body) as SaleDocument;
  const rows = priorRefundRows(ctx, row.command_id);
  const priorDocs = rows.map((r) => JSON.parse(r.body) as RefundDocument);
  const refunds: RefundSummary[] = rows.map(({ body: _body, ...summary }) => summary);
  return {
    kind: "found",
    lookup: {
      sale,
      sale_meta: {
        received_at: row.received_at,
        actor_id: row.actor_id,
        actor_name: row.actor_name,
        flag: row.flag,
      },
      refundable: refundableState(sale, priorDocs),
      refunds,
    },
  };
}

/**
 * Record one refund against a known stored sale. Idempotent on `Idempotency-Key` (`refund_id`),
 * serialized inside one SQLite transaction so two tills racing on the same copy never double-refund.
 */
export function recordRefund(
  ctx: TenantContext,
  key: string | null,
  bytes: Uint8Array,
): { status: 200 | 201; body: { refund_id: string; status: "accepted" | "already_accepted"; refund: RefundDocument } } {
  let body: string, json: unknown;
  try {
    body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    json = JSON.parse(body);
  } catch {
    throw new AppError(400, "bad_json", "The refund is not valid JSON.");
  }
  const named = (typeof json === "object" && json !== null ? json : {}) as Record<string, unknown>;
  if (named.schema !== REFUND_REQUEST_SCHEMA) throw badRefund('This refund could not be read. Check "schema".');
  if (!key || named.refund_id !== key) throw badRefund('This refund could not be read. Check "refund_id".');

  /** Replay check: answered before remaining-quantity checks so a retry of a completed refund still succeeds. */
  const replay = () => {
    const stored = ctx.sql.get<{ request_body: string; body: string }>(
      "SELECT request_body, body FROM refunds WHERE command_id = ?",
      key,
    );
    if (!stored) return null;
    const sameRequest = stored.request_body === body || same(JSON.parse(stored.request_body), json);
    if (!sameRequest) {
      throw conflict("idempotency_conflict", "A different refund is already stored under this refund number.");
    }
    return {
      status: 200 as const,
      body: { refund_id: key, status: "already_accepted" as const, refund: JSON.parse(stored.body) as RefundDocument },
    };
  };

  const answered = replay();
  if (answered) return answered;

  const parsed = refundRequestSchema.safeParse(json);
  if (!parsed.success) {
    const path = parsed.error.issues[0]!.path.join(".") || "the document";
    throw badRefund(`This refund could not be read. Check "${path}".`);
  }
  const request = parsed.data as RefundRequest;

  return ctx.sql.tx(() => {
    const raced = replay();
    if (raced) return raced;

    // Read here: permissions and the setting may have changed while the request was arriving.
    assertMayRefund(ctx);
    const approver = approvalFor(ctx, "refunds");

    const saleRow = ctx.sql.get<{ command_id: string; receipt_number: string; body: string }>(
      "SELECT command_id, receipt_number, body FROM sales WHERE command_id = ?",
      request.sale_id,
    );
    if (!saleRow) throw notFound("The original sale");
    if (saleRow.receipt_number !== request.receipt_number) {
      throw badRefund("The receipt number does not match that sale.");
    }

    const sale = JSON.parse(saleRow.body) as SaleDocument;
    const priorDocs = ctx.sql.all<{ body: string }>(
      "SELECT body FROM refunds WHERE sale_id = ? ORDER BY rowid ASC",
      sale.sale_id,
    ).map((r) => JSON.parse(r.body) as RefundDocument);

    const calc = computeRefund(sale, priorDocs, request.lines);
    if (!calc.ok) {
      const err = calc.error;
      if (err.kind === "exceeds_remaining") {
        const message = err.remaining === 0
          ? `All copies of "${err.title}" have already been refunded.`
          : `Only ${err.remaining} ${err.remaining === 1 ? "copy" : "copies"} of "${err.title}" left to refund.`;
        throw conflict("exceeds_remaining", message);
      }
      if (err.kind === "duplicate_line") throw badRefund(`Line "${err.line_id}" appears more than once.`);
      if (err.kind === "unknown_line") throw badRefund(`Line "${err.line_id}" is not on this sale.`);
      if (err.kind === "bad_restock") throw badRefund(`Restock quantity for line "${err.line_id}" cannot exceed the quantity returned.`);
      throw badRefund("Choose at least one copy to refund.");
    }

    const { computed, state } = calc;
    if (request.expected_total_cents !== undefined && request.expected_total_cents !== computed.total_cents) {
      throw conflict("totals_changed", "The refund total changed because another refund was recorded on this sale. Look up the sale again and check the amounts.");
    }
    if (computed.total_cents > state.remaining_total_cents) {
      throw conflict("exceeds_remaining", "This refund exceeds the amount left on the sale.");
    }

    // Check unused gift-card return rules before touching balances or stock.
    const giftCardClawbacks = validateAndPrepareGiftCardReturns(ctx, sale, computed.lines);

    // Resolve stored-value refund tenders (returning to original stored value / replacement, or named customer store credit).
    const resolvedTenders = resolveRefundStoredValueTenders(ctx, sale, request.tenders);

    const settled = settleRefund(computed.total_cents, resolvedTenders, state.cards, saleCash(state));
    if (!settled.ok) {
      const err = settled.error;
      if (err.kind === "card_exceeds_paid") {
        throw conflict(
          "card_exceeds_paid",
          err.tender_index === null
            ? "This sale was not paid by card, so it cannot be refunded to a card."
            : "Cannot refund more to that card than it paid.",
        );
      }
      if (err.kind === "card_exceeds_total") {
        throw new AppError(422, "card_exceeds_total", "Card refunds exceed the refund total.");
      }
      if (err.kind === "stored_value_exceeds_total") {
        throw new AppError(422, "stored_value_exceeds_total", "Stored value refunds exceed the refund total.");
      }
      if (err.kind === "stored_value_first") {
        throw conflict("stored_value_first", err.message);
      }
      if (err.kind === "card_ambiguous") {
        throw badRefund("Choose which card payment on the sale to refund to.");
      }
      if (err.kind === "bad_cash" || err.kind === "bad_card" || err.kind === "bad_stored_value") {
        throw badRefund(err.message);
      }
      throw new AppError(422, "tenders_mismatch", err.kind === "tenders_mismatch" ? err.message : "The refund payments do not match the refund total.");
    }

    const now = ctx.now();
    const refunded_at = now.toISOString();
    const timezone = readSetting<StoreProfile>(ctx.sql, "setup.profile")?.timezone ?? sale.store.time_zone;
    const business_date = storeDate(now, timezone);
    const refund_number = `R-${takeNumbers(ctx.sql, "pos_refund")}`;
    const actor_id = ctx.actor?.id ?? null;
    const actor_name = ctx.actor?.name ?? null;

    const doc: RefundDocument = {
      schema: REFUND_SCHEMA,
      refund_id: request.refund_id,
      refund_number,
      sale_id: sale.sale_id,
      receipt_number: sale.receipt_number,
      sale_business_date: sale.business_date,
      register_id: request.register_id,
      refunded_at,
      business_date,
      currency: "CAD",
      reason: request.reason,
      actor_id,
      actor_name,
      ...(approver && { approved_by_id: approver.id, approved_by_name: approver.name }),
      store: sale.store,
      lines: computed.lines,
      totals: {
        subtotal_cents: computed.subtotal_cents,
        tax_cents: computed.tax_cents,
        total_cents: computed.total_cents,
        cash_rounding_cents: settled.settlement.cash_rounding_cents,
        tax_components: computed.tax_components,
        tax_breakdown: computed.tax_breakdown,
      },
      tenders: settled.settlement.tenders,
      ...(settled.settlement.card_money_as_cash_cents !== undefined && {
        card_money_as_cash_cents: settled.settlement.card_money_as_cash_cents,
      }),
      ...(settled.settlement.stored_value_as_cash_cents !== undefined && {
        stored_value_as_cash_cents: settled.settlement.stored_value_as_cash_cents,
      }),
    };
    applyRefundStoredValue(ctx, doc, giftCardClawbacks);
    const storedBody = JSON.stringify(doc);
    ctx.sql.run(
      `INSERT INTO refunds (
         command_id, refund_number, sale_id, receipt_number, refunded_at, business_date,
         tax_cents, total_cents, reason, request_body, body, received_at, actor_id, actor_name, register_id, drawer_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      doc.refund_id, doc.refund_number, doc.sale_id, doc.receipt_number, doc.refunded_at, doc.business_date,
      doc.totals.tax_cents, doc.totals.total_cents, doc.reason, body, storedBody, nowIso(ctx), actor_id, actor_name,
      request.register_id, openDrawerId(ctx, request.register_id),
    );

    // A $0 refund changes no money in the day's journal, just like a $0 sale.
    if (doc.totals.total_cents !== 0) noteLateRefund(ctx, doc.business_date);
    const refundNow = nowIso(ctx);
    for (const line of doc.lines) {
      if (line.stored_value) continue;
      if (line.restock_quantity > 0) {
        const item = resolveLine(ctx.sql, line);
        if (item !== null) returnStock(ctx.sql, item, line.restock_quantity, refundNow);
      }
    }
    return { status: 201 as const, body: { refund_id: doc.refund_id, status: "accepted" as const, refund: doc } };
  });
}

/** Read one refund by its printed refund number (`R-N`) or idempotency id. */
export function getRefund(ctx: TenantContext, idOrNumber: string): RefundDocument {
  const row = ctx.sql.get<{ body: string }>("SELECT body FROM refunds WHERE refund_number = ?", idOrNumber)
    ?? ctx.sql.get<{ body: string }>("SELECT body FROM refunds WHERE command_id = ?", idOrNumber);
  if (!row) throw notFound("The refund");
  return JSON.parse(row.body) as RefundDocument;
}

/** Newest received first. The cursor is the last rowid of the page before. */
export function listRefunds(ctx: TenantContext, page: PageRequest & { sale_id?: string | undefined } = {}): Page<RefundSummary> {
  const limit = pageLimit(page);
  if (page.cursor && !/^\d{1,15}$/.test(page.cursor)) {
    throw new AppError(400, "bad_cursor", "This page of refunds could not be found. Start again from the first page.");
  }
  const before = page.cursor ? Number(page.cursor) : Number.MAX_SAFE_INTEGER;
  const columns = `rowid AS seq, ${REFUND_SUMMARY_COLS}, json_extract(body, '$.approved_by_name') AS approved_by_name`;
  const rows = page.sale_id
    ? ctx.sql.all<RefundSummary & { seq: number }>(
      `SELECT ${columns} FROM refunds WHERE sale_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?`,
      page.sale_id, before, limit + 1,
    )
    : ctx.sql.all<RefundSummary & { seq: number }>(
      `SELECT ${columns} FROM refunds WHERE rowid < ? ORDER BY rowid DESC LIMIT ?`,
      before, limit + 1,
    );
  const items = rows.slice(0, limit);
  return {
    items: items.map(({ seq: _seq, ...refund }) => refund),
    next_cursor: rows.length > limit ? String(items[items.length - 1]!.seq) : null,
  };
}
