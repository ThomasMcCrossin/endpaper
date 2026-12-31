// Purchase orders. A draft is checked by building its 850 body, so anything saved can be sent.
import type { OrderDetail, OrderDocument, OrderException, OrderStatus, OrderSummary, Page, TransactionStatus } from "@endpaper/admin";
import { type BackorderRule, build850Body, type Edi850Order, MAX_850_LINES, normalizeIsbn, X12RenderError } from "@endpaper/edi";
import { z } from "zod";
import { type TenantContext, nowIso } from "../context.ts";
import { cursorId, deleteSetting, type PageRequest, pageLimit, readSetting, toPage, writeSetting } from "../db/store.ts";
import { AppError, conflict, notFound } from "../errors.ts";
import { listOrderClosures } from "./close-short.ts";
import { getSendHold, mayHaveBeenSent, settleMayHaveBeenSent } from "./holds.ts";
import { invalid, parseInput, storeIdentity } from "./partners.ts";
import { closedCopies, closedReceivedCopies, lineProgress, openLineCopies, receivedCopies, substitutesToCome, supplierCancelledOpen } from "./reconcile.ts";

export interface OrderRow {
  id: string; partner_id: string; po_number: string; order_date: string; currency: "CAD" | "USD";
  backorder: BackorderRule; promo_code: string | null; cancel_after: string | null; status: OrderStatus;
  line_count: number; unit_count: number; exception_count: number; exceptions: string; outbound_id: string | null;
  st02: string | null; ack_result: string | null; created_at: string; updated_at: string; actor_id: string | null; actor_name: string | null;
}
export interface OrderLineRow {
  line_no: number; isbn13: string; description: string; qty: number; price_basis: "SR" | "NT"; unit_price_cents: number;
}

const date = z.iso.date("Enter a date as YYYY-MM-DD.");
const whole = (message: string, max: number) => z.number({ error: message }).int(message).min(1, message).max(max, message);
const lineSchema = z.object({
  isbn13: z.string({ error: "Enter an ISBN." }).transform((value, check) => {
    const isbn = normalizeIsbn(value);
    if (isbn) return isbn;
    check.addIssue({ code: "custom", message: "This is not a valid ISBN." });
    return z.NEVER;
  }),
  description: z.string().max(200, "Use 200 characters or fewer.").default(""),
  qty: whole("Enter a whole number of copies, at least 1.", 999_999),
  price_basis: z.enum(["SR", "NT"], { error: "Choose SR (list price) or NT (net cost)." }).default("SR"),
  unit_price_cents: whole("Enter a price above zero, such as 24.95.", 100_000_000),
});
const orderSchema = z.object({
  partner_id: z.string({ error: "Choose a trading partner." }).min(1, "Choose a trading partner."),
  po_number: z.string({ error: "Enter a PO number." }).trim().min(1, "Enter a PO number."),
  order_date: date.optional(),
  currency: z.enum(["CAD", "USD"], { error: "Choose CAD or USD." }).default("CAD"),
  backorder: z.enum(["O", "B", "Y", "N"], { error: "Choose a backorder rule." }).default("O"),
  promo_code: z.string().trim().nullable().default(null).transform((value) => value || null),
  cancel_after: date.nullable().default(null),
  lines: z.array(lineSchema, { error: "Add at least one line." }).min(1, "Add at least one line.").max(MAX_850_LINES, `An order can have at most ${MAX_850_LINES} lines.`),
});
type OrderInput = z.output<typeof orderSchema>;
// Only a new order may leave its number out: one is chosen when it is saved.
const newOrderSchema = orderSchema.extend({
  po_number: z.string({ error: "Enter a PO number." }).trim().default(""),
  // Names one request to make an order, so sending it again makes no second one.
  command_id: z.string({ error: "This order has no usable form id." }).regex(/^[A-Za-z0-9_-]{1,64}$/, "This order has no usable form id.").optional(),
});
/** JSON with sorted keys, so the same order always reads the same. */
const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v);
export const LAST_PO = "orders.last_po_number";
/** Marks a number whose order was deleted or renumbered. The supplier may have seen it, so it is not handed out again. */
export const retiredPo = (number: string): string => `orders.retired_po:${number}`;

/**
 * What an order went out as in a file that a restore took away. It may not go again until it gets a new
 * number, which says that the supplier was asked.
 */
export interface PreparedBefore { po_number: string; supplier: string }
export const preparedBefore = (orderId: string): string => `orders.prepared_before:${orderId}`;

/** The last number used, counted on by one with its prefix and zero padding kept. Takes nothing. */
export function nextPoNumber(ctx: TenantContext, maxLength = 22): string {
  const last = readSetting<string>(ctx.sql, LAST_PO) ?? ctx.sql.get<{ po_number: string }>("SELECT po_number FROM orders WHERE id < ? ORDER BY id DESC LIMIT 1", cursorId({}))?.po_number;
  let [, prefix, digits] = /^(.*?)(\d+)$/.exec(last ?? "") ?? ["", "PO-", "1000"];
  for (let tries = 0; tries < 1_000; tries += 1) {
    digits = String(BigInt(digits!) + 1n).padStart(digits!.length, "0");
    const number = [prefix + digits, digits].find((candidate) => candidate.length <= maxLength);
    if (!number) break;
    if (!ctx.sql.get("SELECT 1 FROM orders WHERE po_number = ?", number) && readSetting(ctx.sql, retiredPo(number)) === null) return number;
  }
  throw invalid("po_number", "A PO number could not be chosen for this supplier. Enter one.");
}

export const readOrderRow = (ctx: TenantContext, id: string): OrderRow => {
  const row = ctx.sql.get<OrderRow>("SELECT * FROM orders WHERE id = ?", id);
  if (!row) throw notFound("The purchase order");
  return row;
};
export const orderLines = (ctx: TenantContext, orderId: string): OrderLineRow[] =>
  ctx.sql.all<OrderLineRow>("SELECT line_no, isbn13, description, qty, price_basis, unit_price_cents FROM order_lines WHERE order_id = ? ORDER BY line_no", orderId);

const compact = (day: string): string => day.replaceAll("-", "");

/** The order as the 850 builder takes it. The store is both bill-to and ship-to. */
export function edi850Order(
  order: Pick<OrderRow, "po_number" | "order_date" | "currency" | "backorder" | "promo_code" | "cancel_after">,
  lines: Omit<OrderLineRow, "line_no">[],
  storeSan: string,
  partner: { san: string; max_po_length: number },
): Edi850Order {
  return {
    po_number: order.po_number, order_date: compact(order.order_date), currency: order.currency, backorder: order.backorder,
    bill_to_san: storeSan, ship_to_san: storeSan, vendor_san: partner.san, promo_code: order.promo_code,
    cancel_after: order.cancel_after ? compact(order.cancel_after) : null, max_po_length: partner.max_po_length, lines,
  };
}

function today(ctx: TenantContext, timeZone: string): string {
  // en-CA writes dates as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(ctx.now());
}

/** Validate and write one order and its lines. Call inside a transaction. */
function save(ctx: TenantContext, id: string, data: OrderInput, exists: boolean): void {
  const store = storeIdentity(ctx);
  const partner = ctx.sql.get<{ san: string; max_po_length: number }>("SELECT san, max_po_length FROM partners WHERE id = ?", data.partner_id);
  if (!partner) throw invalid("partner_id", "Choose a trading partner.");
  const orderDate = data.order_date ?? today(ctx, store.timezone);
  try {
    build850Body(edi850Order({ ...data, order_date: orderDate }, data.lines, store.san, partner));
  } catch (error) {
    if (error instanceof X12RenderError) throw new AppError(422, "invalid", error.message);
    throw error;
  }
  const duplicate = ctx.sql.get<{ id: string }>("SELECT id FROM orders WHERE po_number = ?", data.po_number);
  if (duplicate && duplicate.id !== id) throw conflict("po_number_used", `PO number ${data.po_number} is already used. Choose another.`);

  const units = data.lines.reduce((sum, line) => sum + line.qty, 0);
  const values = [data.partner_id, data.po_number, orderDate, data.currency, data.backorder, data.promo_code, data.cancel_after, data.lines.length, units, nowIso(ctx)] as const;
  if (exists) {
    ctx.sql.run(
      `UPDATE orders SET partner_id = ?, po_number = ?, order_date = ?, currency = ?, backorder = ?, promo_code = ?, cancel_after = ?,
        line_count = ?, unit_count = ?, updated_at = ? WHERE id = ?`,
      ...values, id,
    );
    ctx.sql.run("DELETE FROM order_lines WHERE order_id = ?", id);
  } else {
    ctx.sql.run(
      `INSERT INTO orders (partner_id, po_number, order_date, currency, backorder, promo_code, cancel_after, line_count, unit_count, updated_at, id, status, created_at, actor_id, actor_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)`,
      ...values, id, nowIso(ctx), ctx.actor?.id ?? null, ctx.actor?.name ?? null,
    );
  }
  data.lines.forEach((line, index) => ctx.sql.run(
    "INSERT INTO order_lines (order_id, line_no, isbn13, description, qty, price_basis, unit_price_cents) VALUES (?, ?, ?, ?, ?, ?, ?)",
    id, index + 1, line.isbn13, line.description, line.qty, line.price_basis, line.unit_price_cents,
  ));
}

function draft(ctx: TenantContext, id: string): OrderRow {
  const row = readOrderRow(ctx, id);
  if (row.status !== "draft") throw conflict("order_not_draft", `PO ${row.po_number} is no longer a draft. Cancel its unsent file first if you need to change it.`);
  return row;
}

/** Releasing a restore lists each supplier's open orders as possibly sent. One deleted or moved before then would be missed. */
function refuseDuringRestore(ctx: TenantContext): void {
  if (getSendHold(ctx)?.reason === "restore")
    throw conflict("restore_hold", "Data was restored, and suppliers may already have some of these orders. An order can be deleted or moved to another supplier once the owner releases the hold.");
}

/** A used `command_id` answers the order it made, as it is now. The field error is shown on the form, which then takes a new id. */
export function createOrderOnce(ctx: TenantContext, input: unknown): { order: OrderDetail; replayed: boolean } {
  const { command_id, ...data } = parseInput(newOrderSchema, input);
  // Compared as understood, before a number or date is filled in.
  const body = stable(data);
  const made = ctx.sql.tx(() => {
    if (command_id !== undefined) {
      const stored = ctx.sql.get<{ order_id: string; body: string }>("SELECT order_id, body FROM order_commands WHERE command_id = ?", command_id);
      if (stored) {
        if (stored.body !== body) throw new AppError(409, "idempotency_conflict", "This form was already used for a different order, so nothing was saved. Check the orders list first.",
          { command_id: "Saving again makes a separate order from what is typed here." });
        if (!ctx.sql.get("SELECT 1 FROM orders WHERE id = ?", stored.order_id)) throw new AppError(409, "order_deleted", "The order this form made has been deleted, so it was not made again. Start a new order.",
          { command_id: "Saving again starts a new order from what is typed here." });
        return { id: stored.order_id, replayed: true };
      }
    }
    const id = ctx.id("po");
    const po_number = data.po_number
      || nextPoNumber(ctx, ctx.sql.get<{ max_po_length: number }>("SELECT max_po_length FROM partners WHERE id = ?", data.partner_id)?.max_po_length);
    save(ctx, id, { ...data, po_number }, false);
    if (/\d$/.test(po_number)) writeSetting(ctx, LAST_PO, po_number);
    if (command_id !== undefined) ctx.sql.run("INSERT INTO order_commands (command_id, order_id, body) VALUES (?, ?, ?)", command_id, id, body);
    return { id, replayed: false };
  });
  return { order: getOrder(ctx, made.id), replayed: made.replayed };
}

export const createOrder = (ctx: TenantContext, input: unknown): OrderDetail => createOrderOnce(ctx, input).order;

export function updateOrder(ctx: TenantContext, id: string, input: unknown): OrderDetail {
  ctx.sql.tx(() => {
    const row = draft(ctx, id);
    const changes = parseInput(z.record(z.string(), z.unknown()), input);
    const data = parseInput(orderSchema, {
      partner_id: row.partner_id, po_number: row.po_number, order_date: row.order_date, currency: row.currency,
      backorder: row.backorder, promo_code: row.promo_code, cancel_after: row.cancel_after,
      lines: changes.lines === undefined ? orderLines(ctx, id) : undefined,
      ...changes,
    });
    if (data.partner_id !== row.partner_id) refuseDuringRestore(ctx);
    save(ctx, id, data, true);
    if (data.po_number !== row.po_number) {
      writeSetting(ctx, retiredPo(row.po_number), true);
      if (readSetting(ctx.sql, preparedBefore(id)) !== null) {
        deleteSetting(ctx.sql, preparedBefore(id));
        settleMayHaveBeenSent(ctx, [id]); // the same question, answered once
      }
    }
  });
  return getOrder(ctx, id);
}

export function deleteOrder(ctx: TenantContext, id: string): void {
  ctx.sql.tx(() => {
    const { po_number } = draft(ctx, id);
    refuseDuringRestore(ctx);
    writeSetting(ctx, retiredPo(po_number), true);
    // A reopened rejected order still has its document links.
    ctx.sql.run("DELETE FROM transaction_orders WHERE order_id = ?", id);
    ctx.sql.run("DELETE FROM order_facts WHERE order_id = ?", id);
    ctx.sql.run("DELETE FROM order_lines WHERE order_id = ?", id);
    ctx.sql.run("DELETE FROM orders WHERE id = ?", id);
  });
}

export function reopenRejected(ctx: TenantContext, id: string): OrderDetail {
  ctx.sql.tx(() => {
    if (readOrderRow(ctx, id).status !== "rejected") throw conflict("order_not_rejected", "Only a rejected order can be reopened.");
    ctx.sql.run("DELETE FROM order_closed WHERE order_id = ?", id);
    ctx.sql.run(
      "UPDATE orders SET status = 'draft', outbound_id = NULL, st02 = NULL, ack_result = NULL, exceptions = '[]', exception_count = 0, counted = 0, updated_at = ? WHERE id = ?",
      nowIso(ctx), id,
    );
  });
  return getOrder(ctx, id);
}

type NamedOrderRow = OrderRow & { partner_name: string; closed_units: number };
const NAMED = `SELECT *, (SELECT name FROM partners WHERE partners.id = orders.partner_id) AS partner_name,
  (SELECT coalesce(sum(closed), 0) FROM order_closed WHERE order_closed.order_id = orders.id) AS closed_units FROM orders`;

function summary(row: NamedOrderRow, asked: Set<string>): OrderSummary {
  return {
    id: row.id, partner_id: row.partner_id, partner_name: row.partner_name, po_number: row.po_number, order_date: row.order_date,
    currency: row.currency, status: row.status, line_count: row.line_count, unit_count: row.unit_count,
    closed_units: row.closed_units,
    exception_count: row.exception_count, outbound_id: row.outbound_id, created_at: row.created_at, updated_at: row.updated_at, actor_id: row.actor_id, actor_name: row.actor_name,
    may_have_been_sent: row.status === "draft" && asked.has(row.id),
  };
}

export function getOrder(ctx: TenantContext, id: string): OrderDetail {
  const row = ctx.sql.get<NamedOrderRow>(`${NAMED} WHERE id = ?`, id);
  if (!row) throw notFound("The purchase order");
  const progress = lineProgress(ctx, id), received = receivedCopies(ctx, id), closed = closedCopies(ctx, id);
  const rawLines = orderLines(ctx, id);
  const orderedByIsbn = new Map<string, number>();
  for (const line of rawLines) orderedByIsbn.set(line.isbn13, (orderedByIsbn.get(line.isbn13) ?? 0) + line.qty);
  let cancelledOpen = 0;
  for (const [isbn13, qty] of orderedByIsbn) {
    const p = progress.get(isbn13);
    cancelledOpen += supplierCancelledOpen(qty, p?.substituted ?? 0, received.get(isbn13) ?? 0, closed.get(isbn13) ?? 0, p?.cancelled ?? 0);
  }
  const documents: OrderDocument[] = ctx.sql.all<{
    transaction_id: string; file_id: string; st01: string; reference: string; status: TransactionStatus; received_at: string; has_shipment: number;
  }>(
    `SELECT t.id AS transaction_id, t.file_id, t.st01, t.reference, t.status, t.received_at,
       (s.transaction_id IS NOT NULL) AS has_shipment
     FROM transaction_orders o CROSS JOIN transactions t ON t.id = o.transaction_id
     LEFT JOIN shipments s ON s.transaction_id = t.id WHERE o.order_id = ? ORDER BY o.transaction_id`,
    id,
  ).map(({ has_shipment, ...doc }) => ({ ...doc, ...(doc.st01 === "856" ? { has_shipment: has_shipment === 1 } : {}) }));
  let subsLeft = substitutesToCome(rawLines, progress, received, closed);
  return {
    ...summary(row, mayHaveBeenSent(ctx)),
    backorder: row.backorder, promo_code: row.promo_code, cancel_after: row.cancel_after,
    supplier_cancelled_open: cancelledOpen,
    lines: rawLines.map(({ qty, ...line }) => {
      const p = progress.get(line.isbn13) ?? { acknowledged: null, backordered: 0, cancelled: 0, substituted: 0, shipped: 0, invoiced: 0 };
      const rec = received.get(line.isbn13) ?? 0;
      const cl = closed.get(line.isbn13) ?? 0;
      const sub = Math.min(p.substituted, qty);
      const closedSubs = Math.min(sub, Math.max(0, cl - Math.max(0, qty - sub - rec)));
      const openSub = Math.min(Math.max(0, sub - closedSubs), subsLeft);
      subsLeft -= openSub;
      return {
        ...line,
        ordered: qty,
        ...p,
        received: rec,
        closed: cl,
        closed_received: closedReceivedCopies(qty, p.substituted, rec, cl),
        outstanding: openLineCopies(qty, p.substituted, rec, cl) + openSub,
      };
    }),
    exceptions: JSON.parse(row.exceptions) as OrderException[],
    documents,
    closures: listOrderClosures(ctx, id),
  };
}

export interface OrderFilter extends PageRequest { partner_id?: string | undefined; status?: OrderStatus | undefined; exceptions?: boolean | undefined }

export function listOrders(ctx: TenantContext, filter: OrderFilter): Page<OrderSummary> {
  const limit = pageLimit(filter);
  // Every combination of supplier and status has its own index, so a page reads only its own rows.
  // With differences, the small index of such orders is read instead: `+` keeps the others out of it.
  const own = filter.exceptions ? "+" : "";
  const where: string[] = [], bindings: string[] = [];
  if (filter.exceptions) where.push("exception_count > 0");
  if (filter.partner_id) { where.push(`${own}partner_id = ?`); bindings.push(filter.partner_id); }
  if (filter.status) { where.push(`${own}status = ?`); bindings.push(filter.status); }
  const rows = ctx.sql.all<NamedOrderRow>(
    `${NAMED} WHERE ${[...where, "id < ?"].join(" AND ")} ORDER BY id DESC LIMIT ?`, ...bindings, cursorId(filter), limit + 1,
  );
  const asked = mayHaveBeenSent(ctx);
  return toPage(rows, limit, (row) => summary(row, asked));
}
