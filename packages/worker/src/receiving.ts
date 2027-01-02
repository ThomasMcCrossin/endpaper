// Counting a delivery into stock. Only a person's count moves stock: a shipping notice says what should
// be in the box, so it is shown as a hint and never added.
import type { OpenOrder, OpenOrderLine, OrderException, OrderStatus, Page, Receipt, ReceiptLine, ReceivingResult, Stamp, VoidResult } from "@endpaper/admin";
import { normalizeIsbn } from "@endpaper/edi";
import { MAX_UNIT_CENTS } from "@endpaper/pos/sale";
import { z } from "zod";
import { hasRole } from "./auth.ts";
import { addStock, adoptIsbn, bareSkuItems, type CatalogueItem, getItem, putItem, STOCK_IMPORTED, takeStock, toRecord } from "./catalogue/items.ts";
import { nowIso, type TenantContext } from "./context.ts";
import { cursorId, type PageRequest, pageLimit, readSetting, toPage } from "./db/store.ts";
import { orderLines, type OrderRow, readOrderRow } from "./edi/orders.ts";
import { getPartner, invalid, parseInput } from "./edi/partners.ts";
import { closedCopies, closedReceivedCopies, lineProgress, openLineCopies, receivedCopies, recomputeOrder, shareAcrossLines, substitutesToCome, supplierCancelledOpen } from "./edi/reconcile.ts";
import { AppError, conflict, notFound } from "./errors.ts";

const NOTHING_COUNTED = "Enter how many copies you counted for at least one book.";
const QUANTITY = "Enter a whole number of copies, from 1 to 999999.";
const PRICE = "Enter a price such as 24.95.";

const lineSchema = z.strictObject({
  isbn13: z.string({ error: "Enter an ISBN." }).transform((value, check) => {
    const isbn = normalizeIsbn(value);
    if (isbn) return isbn;
    check.addIssue({ code: "custom", message: "This is not a valid ISBN." });
    return z.NEVER;
  }),
  quantity: z.int({ error: QUANTITY }).min(1, QUANTITY).max(999_999, QUANTITY),
  title: z.string().trim().max(200, "Use 200 characters or fewer.").optional(),
  price_cents: z.int({ error: PRICE }).min(0, PRICE).max(MAX_UNIT_CENTS, PRICE).optional(),
  tax_class: z.enum(["book", "standard", "zero"], { error: "Choose a tax class." }).optional(),
});
const countSchema = z.strictObject({
  command_id: z.string({ error: "This count has no form id." }).regex(/^[A-Za-z0-9_-]{1,64}$/, "This count has no usable form id."),
  order_id: z.string().min(1).max(80).optional(),
  reference: z.string().trim().max(200, "Use 200 characters or fewer.").nullable().default(null).transform((value) => value || null),
  lines: z.array(lineSchema, { error: NOTHING_COUNTED }).min(1, NOTHING_COUNTED).max(2_000, "Count at most 2000 lines at a time."),
});
type CountLine = z.output<typeof lineSchema>;

/** JSON with sorted keys, so the same count always reads the same. */
const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v);

/** One line per ISBN in the order first seen, remembering where that was in what was submitted. */
function summed(lines: readonly CountLine[]): (CountLine & { at: number })[] {
  const books = new Map<string, CountLine & { at: number }>();
  lines.forEach((line, at) => {
    const book = books.get(line.isbn13);
    if (!book) return void books.set(line.isbn13, { ...line, at });
    book.quantity += line.quantity;
    book.title ||= line.title;
    book.price_cents ??= line.price_cents;
    book.tax_class ??= line.tax_class;
  });
  return [...books.values()];
}

/** The item with this ISBN, or failing that those that carry it only as their SKU. */
function itemsFor(ctx: TenantContext, isbn13: string): CatalogueItem[] {
  const item = getItem(ctx.sql, isbn13);
  return item ? [item] : bareSkuItems(ctx.sql, isbn13);
}

const TAXED = { book: "as a book", standard: "at the standard rate", zero: "as zero-rated" } as const;

/**
 * A count does not change a book that is already in the catalogue, so a price or tax class that differs is
 * refused, not dropped. The one exception settles the tax class of an item waiting for it, and is returned.
 * Titles are not compared: a supplier's rarely matches the store's.
 */
function checkKnown(ctx: TenantContext, item: CatalogueItem, isbn13: string, lines: readonly CountLine[], fields: Record<string, string>): CountLine["tax_class"] {
  const manages = hasRole(ctx.current ? ctx.current() : ctx.actor, "manager");
  let settled: CountLine["tax_class"];
  lines.forEach((line, at) => {
    if (line.isbn13 !== isbn13) return;
    if (line.price_cents !== undefined && line.price_cents !== item.price_cents)
      fields[`lines.${at}.price_cents`] = `“${item.title}” is in your catalogue at $${(item.price_cents / 100).toFixed(2)}. Leave the price blank.`;
    if (line.tax_class === undefined) return;
    if (item.tax_class !== "needs_review") {
      if (line.tax_class !== item.tax_class) fields[`lines.${at}.tax_class`] = `“${item.title}” is taxed ${TAXED[item.tax_class]} in your catalogue. Leave Sales tax blank.`;
    } else if (!manages) fields[`lines.${at}.tax_class`] = `A manager sets the sales tax for “${item.title}”. Leave Sales tax blank.`;
    else if (settled && settled !== line.tax_class) fields[`lines.${at}.tax_class`] = `Two lines give “${item.title}” different tax classes. Choose one.`;
    else settled = line.tax_class;
  });
  return settled;
}

/** Refuse an order whose books cannot be on a shelf yet, or are all there already. Closed-short orders stay receivable if closed copies turn up anyway. */
function receivable(ctx: TenantContext, order: OrderRow): OrderRow {
  const po = `PO ${order.po_number}`;
  if (getPartner(ctx, order.partner_id).environment === "sandbox") throw conflict("practice_order", `${po} is a practice order, so no books are coming. Record books that did come as a delivery without an order.`);
  if (order.status === "draft" || order.status === "frozen") throw conflict("order_not_sent", `${po} has not gone to the supplier. Send it, or mark its file delivered, first.`);
  if (order.status === "complete") throw conflict("order_complete", `${po} is complete. Record extra copies as a delivery without an order.`);
  if (order.status === "rejected") throw conflict("order_rejected", `The supplier rejected ${po}, so nothing can be counted against it. Record books that came anyway as a delivery without an order.`);
  return order;
}

/** A Canadian list price is what the book sells for; a net or foreign price is not. */
const listPrice = (order: OrderRow | null, line: { price_basis: "SR" | "NT"; unit_price_cents: number } | undefined): number | null =>
  line && line.price_basis === "SR" && order?.currency === "CAD" ? line.unit_price_cents : null;

/** The stamp is read from its columns: receipts stored before staff sign-in have none in their JSON. */
type Voided = Pick<Receipt, "voided_at" | "voided_by_id" | "voided_by_name">;
type StoredReceipt = Stamp & Voided & { result: string };
const STORED = "result, actor_id, actor_name, voided_at, voided_by_id, voided_by_name";
const receiptOf = ({ result, actor_id, actor_name, voided_at, voided_by_id, voided_by_name }: StoredReceipt): Receipt =>
  ({ ...(JSON.parse(result) as Receipt), actor_id, actor_name, voided_at, voided_by_id, voided_by_name });

/** Add the counted copies to stock, once for each `command_id`. Everything is written or nothing is. */
export function receiveCount(ctx: TenantContext, input: unknown): ReceivingResult {
  if (Array.isArray((input as { lines?: unknown } | null)?.lines) && !(input as { lines: unknown[] }).lines.length) throw invalid("lines", NOTHING_COUNTED);
  const data = parseInput(countSchema, input);
  const body = stable(data);
  return ctx.sql.tx((): ReceivingResult => {
    // A replay is answered before the order is looked at: the first count may have completed it.
    const stored = ctx.sql.get<StoredReceipt & { body: string }>(`SELECT body, ${STORED} FROM receipts WHERE command_id = ?`, data.command_id);
    if (stored) {
      if (stored.body !== body) throw conflict("idempotency_conflict", "This form was already used for a different count, so nothing was added. Start a new count.");
      return { status: "already_recorded", receipt: receiptOf(stored) };
    }
    const order = data.order_id === undefined ? null : receivable(ctx, readOrderRow(ctx, data.order_id));
    const ordered = new Map((order ? orderLines(ctx, order.id) : []).map((line) => [line.isbn13, line]));

    // Every book is checked before anything is written, so all the problems are reported together.
    const fields: Record<string, string> = {};
    const books = summed(data.lines).map((line) => {
      const [item, other] = itemsFor(ctx, line.isbn13);
      if (other) {
        fields[`lines.${line.at}.isbn13`] = `Two items in your catalogue share ISBN ${line.isbn13} as their SKU. Fix the catalogue first, then count this book.`;
        return { line, item: null, create: null, settle: undefined };
      }
      if (item) {
        // Each line as submitted, not the sum: a second line may say something else.
        return { line, item, create: null, settle: checkKnown(ctx, item, line.isbn13, data.lines, fields) };
      }
      const on = ordered.get(line.isbn13);
      const title = line.title || on?.description;
      const price_cents = line.price_cents ?? listPrice(order, on);
      if (!title) fields[`lines.${line.at}.title`] = "This book is not in your catalogue. Enter its title.";
      if (price_cents === null) fields[`lines.${line.at}.price_cents`] = "This book is not in your catalogue. Enter its selling price.";
      return {
        line, item: null, settle: undefined,
        create: title && price_cents !== null ? {
          isbn13: line.isbn13, sku: null, title, contributors: null, publisher: null, format: null, product_type: null,
          price_cents, tax_class: line.tax_class ?? "needs_review" as const, publication_date: null,
        } : null,
      };
    });
    if (Object.keys(fields).length) throw new AppError(422, "invalid", "Some books need a change before they can be counted in. Nothing was added.", fields);

    const lines: ReceiptLine[] = books.map(({ line: { isbn13, quantity }, item: found, create, settle }) => {
      if (create) putItem(ctx.sql, isbn13, create, nowIso(ctx));
      // A copy in hand is good evidence that the item carrying this ISBN as its SKU is this book.
      if (found && found.key !== isbn13) adoptIsbn(ctx.sql, found, isbn13);
      if (settle) putItem(ctx.sql, isbn13, { ...toRecord(getItem(ctx.sql, isbn13)!), tax_class: settle });
      addStock(ctx.sql, isbn13, quantity);
      if (order) ctx.sql.run(
        "INSERT INTO order_received (order_id, isbn13, received) VALUES (?, ?, ?) ON CONFLICT (order_id, isbn13) DO UPDATE SET received = received + excluded.received",
        order.id, isbn13, quantity,
      );
      const item = getItem(ctx.sql, isbn13)!;
      return {
        isbn13, title: item.title, quantity, on_hand: item.on_hand!, held: item.held, free: item.free ?? Math.max(0, item.on_hand!),
        on_order: ordered.has(isbn13), added: create !== null, needs_review: item.tax_class === "needs_review",
      };
    });
    if (order) recomputeOrder(ctx, order.id);

    const receipt: Receipt = {
      id: ctx.id("rc"), command_id: data.command_id, order_id: order?.id ?? null, po_number: order?.po_number ?? null,
      order_status: order ? readOrderRow(ctx, order.id).status : null, reference: data.reference,
      unit_count: lines.reduce((sum, line) => sum + line.quantity, 0), lines, received_at: nowIso(ctx),
      actor_id: ctx.actor?.id ?? null, actor_name: ctx.actor?.name ?? null, voided_at: null, voided_by_id: null, voided_by_name: null,
    };
    ctx.sql.run(
      "INSERT INTO receipts (id, command_id, order_id, body, result, received_at, actor_id, actor_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      receipt.id, receipt.command_id, receipt.order_id, body, JSON.stringify(receipt), receipt.received_at, receipt.actor_id, receipt.actor_name,
    );
    return { status: "recorded", receipt };
  });
}

type NamedOrderRow = OrderRow & { partner_name: string };
const NAMED = "SELECT *, (SELECT name FROM partners WHERE partners.id = orders.partner_id) AS partner_name FROM orders";
/** Written exactly as in the partial index, or SQLite will not use it. */
const RECEIVABLE: readonly OrderStatus[] = ["sent", "acknowledged", "shipping", "invoiced"];
const RECEIVABLE_SQL = `counted = 0 AND status IN (${RECEIVABLE.map((status) => `'${status}'`).join(", ")})`;

function openOrder(ctx: TenantContext, row: NamedOrderRow): OpenOrder {
  const progress = lineProgress(ctx, row.id);
  const received = receivedCopies(ctx, row.id);
  const closed = closedCopies(ctx, row.id);
  const noticed = ctx.sql.all<{ isbn13: string | null }>("SELECT isbn13 FROM order_facts WHERE order_id = ? AND st01 = '856'", row.id);
  const hasNotice = noticed.length > 0;
  const ordered = orderLines(ctx, row.id);
  const priceWarnings = (JSON.parse(row.exceptions) as OrderException[]).filter((e) => e.code === "PRICE_ABOVE_ORDER");

  const view = (isbn13: string, on?: (typeof ordered)[number]): OpenOrderLine => {
    // As a count would find it, so the form asks for no price the count would then refuse.
    const found = itemsFor(ctx, isbn13);
    const item = found.length === 1 ? found[0]! : null;
    const at = progress.get(isbn13);
    const counted = received.get(isbn13) ?? 0;
    const cl = closed.get(isbn13) ?? 0;
    const warning = priceWarnings.find((e) => e.isbn13 === isbn13);
    return {
      isbn13, title: on?.description || item?.title || "", ordered: on?.qty ?? 0, acknowledged: at?.acknowledged ?? null,
      backordered: at?.backordered ?? 0, cancelled: at?.cancelled ?? 0, substituted: at?.substituted ?? 0,
      expected: hasNotice ? at?.shipped ?? 0 : null, received: counted,
      closed: cl,
      closed_received: on ? closedReceivedCopies(on.qty, at?.substituted ?? 0, counted, cl) : 0,
      outstanding: 0,
      in_catalogue: found.length > 0, price_cents: item?.price_cents ?? (found.length ? null : listPrice(row, on)),
      ...(warning ? { price_warning: warning.message } : {}),
    };
  };
  const listed = new Set(ordered.map((line) => line.isbn13));
  const extras = new Set([...noticed.flatMap(({ isbn13 }) => isbn13 ?? []), ...received.keys()].filter((isbn13) => !listed.has(isbn13)));
  const open = shareAcrossLines(ordered, (isbn13, qty) =>
    openLineCopies(qty, progress.get(isbn13)?.substituted ?? 0, received.get(isbn13) ?? 0, closed.get(isbn13) ?? 0));
  const lines = [...ordered.map((line, at) => ({ ...view(line.isbn13, line), outstanding: open[at]! })), ...[...extras].map((isbn13) => view(isbn13))];
  const total = (of: (line: OpenOrderLine) => number): number => lines.reduce((sum, line) => sum + of(line), 0);
  const orderedByIsbn = new Map<string, number>();
  for (const line of ordered) orderedByIsbn.set(line.isbn13, (orderedByIsbn.get(line.isbn13) ?? 0) + line.qty);
  let cancelledOpen = 0;
  for (const [isbn13, qty] of orderedByIsbn) {
    const p = progress.get(isbn13);
    cancelledOpen += supplierCancelledOpen(qty, p?.substituted ?? 0, received.get(isbn13) ?? 0, closed.get(isbn13) ?? 0, p?.cancelled ?? 0);
  }

  return {
    id: row.id, partner_id: row.partner_id, partner_name: row.partner_name, po_number: row.po_number, order_date: row.order_date, status: row.status,
    ordered: total((line) => line.ordered), expected: hasNotice ? total((line) => line.expected ?? 0) : null,
    received: total((line) => line.received),
    closed: [...closed.values()].reduce((sum, n) => sum + n, 0),
    supplier_cancelled_open: cancelledOpen,
    outstanding: total((line) => line.outstanding) + substitutesToCome(ordered, progress, received, closed),
    shipments: ctx.sql.all<OpenOrder["shipments"][number]>(
      `SELECT s.transaction_id, s.shipment_id, s.carton_count FROM transaction_orders o CROSS JOIN transactions t ON t.id = o.transaction_id
       CROSS JOIN shipments s ON s.transaction_id = t.id WHERE o.order_id = ? AND t.status = 'applied' ORDER BY o.transaction_id`,
      row.id,
    ),
    ...(priceWarnings.length ? { price_warnings: priceWarnings } : {}),
    lines,
  };
}

/** Orders with copies still to count, newest first. No books come from a practice supplier. */
export function listOpenOrders(ctx: TenantContext, request: PageRequest = {}): Page<OpenOrder> {
  const limit = pageLimit({ limit: request.limit ?? 20 });
  const rows = ctx.sql.all<NamedOrderRow>(
    `${NAMED} INDEXED BY orders_receivable WHERE ${RECEIVABLE_SQL} AND id < ? AND partner_id NOT IN (SELECT id FROM partners WHERE environment = 'sandbox') ORDER BY id DESC LIMIT ?`,
    cursorId(request), limit + 1,
  );
  return toPage(rows, limit, (row) => openOrder(ctx, row));
}

export function getOpenOrder(ctx: TenantContext, id: string): OpenOrder {
  const row = ctx.sql.get<NamedOrderRow>(`${NAMED} WHERE id = ?`, id);
  if (!row) throw notFound("The purchase order");
  receivable(ctx, row);
  return openOrder(ctx, row);
}

export function getReceipt(ctx: TenantContext, id: string): Receipt {
  const row = ctx.sql.get<StoredReceipt>(`SELECT ${STORED} FROM receipts WHERE id = ?`, id);
  if (!row) throw notFound("The receipt");
  return receiptOf(row);
}

/** Newest first, for one order or for all of them. */
export function listReceipts(ctx: TenantContext, request: PageRequest & { order_id?: string | undefined } = {}): Page<Receipt> {
  const limit = pageLimit(request);
  const rows = request.order_id === undefined
    ? ctx.sql.all<StoredReceipt & { id: string }>(`SELECT id, ${STORED} FROM receipts WHERE id < ? ORDER BY id DESC LIMIT ?`, cursorId(request), limit + 1)
    : ctx.sql.all<StoredReceipt & { id: string }>(
        `SELECT id, ${STORED} FROM receipts INDEXED BY receipts_order WHERE order_id = ? AND id < ? ORDER BY id DESC LIMIT ?`, request.order_id, cursorId(request), limit + 1,
      );
  return toPage(rows, limit, receiptOf);
}

/** An import may have set stock to a figure that already allows for this count's copies, or lacks them. */
export const stockImportedSince = (ctx: TenantContext, receipt: Receipt): boolean =>
  (readSetting<string>(ctx.sql, STOCK_IMPORTED) ?? "") >= receipt.received_at;

/**
 * Take a count back, once: its copies come off the shelf and off the order, which may need counting again. Stock
 * goes below zero if copies were sold since. The command id stays used, and a book the count added stays.
 * After a stock import a person says whether the copies come off stock ("take") or stock stays ("keep").
 */
export function voidReceipt(ctx: TenantContext, id: string, stock?: unknown): VoidResult {
  return ctx.sql.tx((): VoidResult => {
    const receipt = getReceipt(ctx, id);
    if (receipt.voided_at) return { status: "already_voided", receipt };
    if (stock !== undefined && stock !== "take" && stock !== "keep") throw invalid("stock", "Choose whether to take the copies off stock (take) or keep stock as it is (keep).");
    if (stock === undefined && stockImportedSince(ctx, receipt)) throw new AppError(409, "stock_imported",
      "Stock was imported after this count, so nothing was changed. Choose what happens to stock: “take” takes these copies off it, and “keep” leaves it as the import set it. The count is cancelled either way.",
      { stock: "Send take or keep." });
    const keep = stock === "keep";
    for (const { isbn13, quantity } of receipt.lines) {
      if (!keep) takeStock(ctx.sql, isbn13, quantity);
      if (!receipt.order_id) continue;
      // A restored backup may be missing counts, so this never goes below zero. No copies, no row.
      ctx.sql.run("UPDATE order_received SET received = max(0, received - ?) WHERE order_id = ? AND isbn13 = ?", quantity, receipt.order_id, isbn13);
      ctx.sql.run("DELETE FROM order_received WHERE order_id = ? AND isbn13 = ? AND received = 0", receipt.order_id, isbn13);
    }
    ctx.sql.run("UPDATE receipts SET voided_at = ?, voided_by_id = ?, voided_by_name = ? WHERE id = ?", nowIso(ctx), ctx.actor?.id ?? null, ctx.actor?.name ?? null, id);
    // Kept in the stored receipt, so the page can still say it and a backup carries it.
    if (keep) ctx.sql.run("UPDATE receipts SET result = json_set(result, '$.stock_kept', json('true')) WHERE id = ?", id);
    if (receipt.order_id) recomputeOrder(ctx, receipt.order_id);
    return { status: "voided", receipt: getReceipt(ctx, id) };
  });
}
