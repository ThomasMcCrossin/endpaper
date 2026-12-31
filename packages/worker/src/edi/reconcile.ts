// What the applied documents say about an order, and what has been counted, against what was ordered.
// `reconcile` is pure and ignores the order facts arrive in; `recomputeOrder` stores its answer.
import type { ExceptionCode, OrderException, OrderStatus } from "@endpaper/admin";
import { type TenantContext, nowIso } from "../context.ts";

export interface ReconcileOrder { status: OrderStatus; currency: string; ack_result: string | null }
export interface ReconcileLine { line_no: number; isbn13: string; qty: number; price_basis: "SR" | "NT"; unit_price_cents: number }
/** One `order_facts` row, with when its document arrived. `residual_cents` comes from the invoice row of an 810 fact. */
export interface OrderFact {
  transaction_id: string;
  ordinal: number;
  st01: string;
  isbn13: string | null;
  shipping: number;
  backordered: number;
  cancelled: number;
  substituted: number;
  shipped: number;
  invoiced: number;
  net_numerator: string | null;
  net_denominator: string | null;
  list_numerator: string | null;
  list_denominator: string | null;
  currency: string | null;
  residual_cents?: number | null;
  received_at?: string | null;
}
export interface LineProgress {
  acknowledged: number | null;
  backordered: number;
  cancelled: number;
  substituted: number;
  shipped: number;
  invoiced: number;
}

const CODE_ORDER: readonly ExceptionCode[] = [
  "ORDER_REJECTED", "NOT_ACKNOWLEDGED", "ACK_SHORT", "BACKORDERED", "CANCELLED", "SUBSTITUTED",
  "SHIPPED_OVER_ORDER", "SHIPPED_NOT_ACKNOWLEDGED", "COUNTED_OVER_ORDER", "INVOICED_NOT_SHIPPED", "INVOICED_OVER_SHIPPED",
  "INVOICED_CLOSED", "PRICE_ABOVE_ORDER", "NOT_ORDERED", "INVOICE_ARITHMETIC", "CURRENCY_MISMATCH",
];
/**
 * Exceptions which do not stop an order from being complete: expected answers from a supplier, and
 * doubts about whether or how many books will arrive, which completion's count of them settles. A count
 * over the order is one only when shipping notices (856) say that many shipped; `reconcile` checks that itself.
 */
const SETTLED: ReadonlySet<ExceptionCode> = new Set([
  "BACKORDERED", "CANCELLED", "SUBSTITUTED", "ACK_SHORT", "NOT_ACKNOWLEDGED", "SHIPPED_OVER_ORDER", "SHIPPED_NOT_ACKNOWLEDGED", "COUNTED_OVER_ORDER",
]);

const none = (): LineProgress => ({ acknowledged: null, backordered: 0, cancelled: 0, substituted: 0, shipped: 0, invoiced: 0 });
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** ISBN -> a line of the 855 whose answer stands. */
function standing855(facts: readonly OrderFact[]): Map<string, OrderFact> {
  const standing = new Map<string, OrderFact>();
  for (const fact of facts) {
    if (fact.st01 !== "855" || !fact.isbn13) continue;
    const latest = standing.get(fact.isbn13);
    // By arrival: one filed late, after a stay in the wrong mailbox, does not undo a newer answer.
    if (!latest || (byText(fact.received_at ?? "", latest.received_at ?? "") || byText(fact.transaction_id, latest.transaction_id)) > 0) standing.set(fact.isbn13, fact);
  }
  return standing;
}

function progressOf(facts: readonly OrderFact[]): Map<string, LineProgress> {
  const out = new Map<string, LineProgress>();
  const standing = standing855(facts);
  for (const fact of facts) {
    if (!fact.isbn13) continue;
    const line = out.get(fact.isbn13) ?? none();
    out.set(fact.isbn13, line);
    if (fact.st01 === "855") {
      if (standing.get(fact.isbn13)?.transaction_id !== fact.transaction_id) continue;
      line.acknowledged = (line.acknowledged ?? 0) + fact.shipping;
      line.backordered += fact.backordered;
      line.cancelled += fact.cancelled;
      line.substituted += fact.substituted;
    } else {
      line.shipped += fact.shipped;
      line.invoiced += fact.invoiced;
    }
  }
  return out;
}

/** Copies still open (on the way) for a line: ordered less substituted, received and closed short. */
export const openLineCopies = (ordered: number, substituted: number, received: number, closed: number): number =>
  Math.max(0, ordered - substituted - received - closed);

/** Closed copies of this book itself: closures beyond its open copies are of its substitutes. */
function closedOwnCopies(ordered: number, substituted: number, received: number, closed: number): number {
  const sub = Math.min(substituted, ordered);
  return closed - Math.min(sub, Math.max(0, closed - Math.max(0, ordered - sub - received)));
}

/** Closed copies that turned up and were counted anyway. A closed substitute is not a copy of this book. */
export function closedReceivedCopies(ordered: number, substituted: number, received: number, closed: number): number {
  const sub = Math.min(substituted, ordered);
  const own = closedOwnCopies(ordered, substituted, received, closed);
  return Math.min(own, Math.max(0, received - Math.max(0, ordered - sub - own)));
}

/** Supplier-cancelled copies that are still open and have not yet been closed by staff. */
export const supplierCancelledOpen = (ordered: number, substituted: number, received: number, closed: number, cancelled: number): number =>
  Math.min(openLineCopies(ordered, substituted, received, closed), Math.max(0, cancelled - closed));

/**
 * Copies the supplier is replacing that have not been counted or closed short. The replacement's ISBN is not on
 * the order, so any counted copy beyond what its own line is due (before closures) stands for one.
 */
export function substitutesToCome(
  lines: readonly { isbn13: string; qty: number }[],
  progress: ReadonlyMap<string, LineProgress>,
  received: ReadonlyMap<string, number>,
  closed: ReadonlyMap<string, number> = new Map(),
): number {
  let substituted = 0, surplus = [...received.values()].reduce((sum, count) => sum + count, 0);
  for (const { isbn13, qty } of lines) {
    const p = progress.get(isbn13) ?? none();
    const rec = received.get(isbn13) ?? 0;
    const c = closed.get(isbn13) ?? 0;
    const sub = Math.min(p.substituted, qty);
    // Closures beyond open non-substituted copies close the substituted copies.
    const closedSubs = Math.min(sub, Math.max(0, c - Math.max(0, qty - sub - rec)));
    substituted += sub - closedSubs;
    // A closed copy of an ordered book that arrives anyway is that book, never a substitute.
    surplus -= Math.min(rec, Math.max(0, qty - sub));
  }
  return Math.max(0, substituted - surplus);
}

/**
 * Copies of ordered books counted beyond what was ordered (less substitutes), by ISBN. Closed copies that
 * turn up anyway are still within the ordered quantity, so they are received normally without flagging over-count.
 */
function countedOver(lines: readonly ReconcileLine[], progress: ReadonlyMap<string, LineProgress>, received: ReadonlyMap<string, number>): Map<string, { due: number; over: number }> {
  const ordered = new Map<string, number>(); // an ISBN may be on two lines
  for (const { isbn13, qty } of lines) ordered.set(isbn13, (ordered.get(isbn13) ?? 0) + qty);
  let standing = lines.reduce((sum, { isbn13, qty }) => sum + Math.min(progress.get(isbn13)?.substituted ?? 0, qty), 0);
  for (const [isbn13, count] of received) if (!ordered.has(isbn13)) standing -= count;
  standing = Math.max(0, standing);
  const out = new Map<string, { due: number; over: number }>();
  for (const [isbn13, qty] of ordered) {
    const p = progress.get(isbn13) ?? none();
    const due = Math.max(0, qty - p.substituted);
    const surplus = Math.max(0, (received.get(isbn13) ?? 0) - due);
    const covered = Math.min(surplus, standing);
    standing -= covered;
    if (surplus > covered) out.set(isbn13, { due, over: surplus - covered });
  }
  return out;
}

/** Compares exact dollar fractions with whole cents, so no amount passes through a float. */
function above(numerator: string | null, denominator: string | null, cents: number): boolean {
  if (numerator === null || denominator === null) return false;
  return BigInt(numerator) * 100n > BigInt(cents) * BigInt(denominator);
}

const basis = (line: ReconcileLine): string => (line.price_basis === "NT" ? "net" : "list");
const overpriced = (line: ReconcileLine, fact: OrderFact): boolean => (line.price_basis === "NT"
  ? above(fact.net_numerator, fact.net_denominator, line.unit_price_cents)
  : above(fact.list_numerator, fact.list_denominator, line.unit_price_cents));

/** `received` is the copies counted for each ISBN; `closed` is copies closed short by staff. */
export function reconcile({ order, lines, facts, received = new Map(), closed = new Map() }: {
  order: ReconcileOrder; lines: readonly ReconcileLine[]; facts: readonly OrderFact[];
  received?: ReadonlyMap<string, number>; closed?: ReadonlyMap<string, number>;
}): { status: OrderStatus; exceptions: OrderException[]; counted: boolean } {
  const sorted = [...facts].sort((a, b) => byText(a.transaction_id, b.transaction_id) || a.ordinal - b.ordinal);
  const progress = progressOf(sorted);
  const has855 = sorted.some((fact) => fact.st01 === "855");
  const has856 = sorted.some((fact) => fact.st01 === "856");
  const has810 = sorted.some((fact) => fact.st01 === "810");
  const confirmed = standing855(sorted);
  const found: { at: number; isbn: string; exception: OrderException }[] = [];
  const add = (at: number, code: ExceptionCode, message: string, isbn13: string | null = null, transaction_id: string | null = null) => {
    if (found.some((f) => f.exception.code === code && f.exception.isbn13 === isbn13 && f.exception.transaction_id === transaction_id)) return;
    found.push({ at, isbn: isbn13 ?? "", exception: { code, message, isbn13, transaction_id } });
  };

  // Order-wide problems come before the lines, books the order lacks after them.
  if (order.ack_result === "rejected")
    add(-1, "ORDER_REJECTED", "The supplier rejected this order. Ask them why, then send a corrected order.");
  for (const fact of sorted) {
    if (fact.currency && fact.currency !== order.currency)
      add(-1, "CURRENCY_MISMATCH", `The ${fact.st01} is in ${fact.currency} but the order is in ${order.currency}. Confirm the currency with the supplier before paying.`, null, fact.transaction_id);
    if (fact.st01 === "810" && fact.residual_cents !== 0)
      add(-1, "INVOICE_ARITHMETIC", "An invoice total does not add up from its lines, freight and tax. Check it against the supplier's copy before paying.", null, fact.transaction_id);
  }

  const ordered = new Set(lines.map((line) => line.isbn13));
  const inOrder = [...lines].sort((a, b) => a.line_no - b.line_no);
  const anyCounted = [...received.values()].some((n) => n > 0);
  const excess = countedOver(inOrder, progress, received);
  let unexplained = false; // more counted than due, and no shipping notice says that many shipped
  let counted = inOrder.length > 0; // nothing is left to count
  inOrder.forEach((line, at) => {
    const isbn = line.isbn13;
    const p = progress.get(isbn) ?? none();
    const c = closed.get(isbn) ?? 0;
    const answered = p.acknowledged !== null;
    const accounted = (p.acknowledged ?? 0) + p.backordered + p.cancelled + p.substituted;
    const arrived = received.get(isbn) ?? 0;
    const due = Math.max(0, line.qty - p.substituted - c);
    const outstanding = due - Math.max(p.shipped, arrived); // neither shipped nor arrived
    const say = (code: ExceptionCode, message: string, transaction_id: string | null = null) => add(at, code, `Line ${line.line_no} (${isbn}): ${message}`, isbn, transaction_id);

    if (has855 && !answered && c < line.qty) say("NOT_ACKNOWLEDGED", "the supplier's acknowledgement leaves this book out. Ask them whether it is coming.");
    if (answered && accounted < line.qty - c) say("ACK_SHORT", `the supplier answered for ${accounted} of ${line.qty} copies. Ask about the rest.`);
    const backorderedLeft = Math.min(p.backordered, outstanding, Math.max(0, (p.acknowledged ?? 0) + p.backordered - Math.max(p.shipped, arrived)));
    if (backorderedLeft > 0) say("BACKORDERED", `${backorderedLeft} of ${line.qty} copies are backordered.`);
    if (p.cancelled > c) say("CANCELLED", `${p.cancelled - c} of ${line.qty} copies are cancelled by the supplier. Close them if they are not coming, or order elsewhere if you still need them.`);
    if (p.substituted > 0) say("SUBSTITUTED", `${p.substituted} of ${line.qty} copies will be replaced with another edition or item. Check that you want it.`);
    // Until the bill says what is really charged, or the books are all here and only the bill is left to check.
    const answer = confirmed.get(isbn);
    if (answer && p.invoiced === 0 && arrived < due && (p.acknowledged ?? 0) + p.backordered > 0
      && (!answer.currency || answer.currency === order.currency) && overpriced(line, answer))
      say("PRICE_ABOVE_ORDER", `confirmed at a higher ${basis(line)} price than the order's. Ask the supplier about it now, before the bill comes.`, answer.transaction_id);
    if (p.shipped > line.qty) say("SHIPPED_OVER_ORDER", `${p.shipped} copies shipped but ${line.qty} were ordered. Count the box and contact the supplier about the extra.`);
    if (has855 && p.shipped > (p.acknowledged ?? 0) + p.backordered)
      say("SHIPPED_NOT_ACKNOWLEDGED", `${p.shipped} copies shipped, more than the supplier's acknowledgement said would come. Check the box when it arrives.`);
    const extra = excess.get(isbn);
    if (extra) {
      if (p.shipped < arrived) unexplained = true;
      say("COUNTED_OVER_ORDER", `${arrived} copies have been counted but ${extra.due} ${extra.due === 1 ? "is" : "are"} due. If that was a typing mistake, cancel the count and enter it again. If the extra copies are really there, cancel it, count what was ordered, and record the rest as a delivery without an order.`);
    }

    for (const fact of sorted) {
      if (fact.st01 !== "810" || fact.isbn13 !== isbn) continue;
      // A bill covering closed copies that were never received is always pointed out, capped at unreceived closed copies.
      const unreceivedClosed = Math.max(0, closedOwnCopies(line.qty, p.substituted, arrived, c) - closedReceivedCopies(line.qty, p.substituted, arrived, c));
      const billedClosed = unreceivedClosed > 0 ? Math.min(unreceivedClosed, Math.max(0, p.invoiced - Math.max(arrived, due))) : 0;
      if (billedClosed > 0) {
        const uncounted = Math.max(0, p.invoiced - arrived - billedClosed);
        const rest = uncounted === 0 ? "" : uncounted === 1
          ? " 1 other billed copy has not been counted: do not pay for it unless it arrives."
          : ` ${uncounted} other billed copies have not been counted: do not pay for them unless they arrive.`;
        say(
          "INVOICED_CLOSED",
          `billed for ${p.invoiced} ${p.invoiced === 1 ? "copy" : "copies"}, including ${billedClosed} closed ${billedClosed === 1 ? "copy that was" : "copies that were"} never received. Ask the supplier for a credit.${rest}`,
          fact.transaction_id,
        );
      } else if (anyCounted || (c > 0 && p.invoiced > due)) {
        // Once any copies on the order are counted the bill is checked against the count alone:
        // a shipment notice may never come, and uncounted lines stay blank on the receiving screen.
        if (p.invoiced > arrived)
          say(
            "INVOICED_OVER_SHIPPED",
            arrived > 0
              ? `billed for ${p.invoiced} copies but ${arrived} have been counted. Do not pay for the rest unless they arrive.`
              : p.invoiced === 1
                ? "billed for 1 copy, but none have been counted yet. Do not pay until it arrives."
                : `billed for ${p.invoiced} copies, but none have been counted yet. Do not pay until they arrive.`,
            fact.transaction_id,
          );
      } else if (p.invoiced > 0 && p.shipped === 0)
        say("INVOICED_NOT_SHIPPED", `billed for ${p.invoiced} copies with no shipment notice. Do not pay until the books arrive.`, fact.transaction_id);
      else if (p.shipped > 0 && p.invoiced > p.shipped)
        say("INVOICED_OVER_SHIPPED", `billed for ${p.invoiced} copies but ${p.shipped} shipped. Ask the supplier for a credit.`, fact.transaction_id);
      if (overpriced(line, fact) && (!fact.currency || fact.currency === order.currency))
        say("PRICE_ABOVE_ORDER", `the invoice's ${basis(line)} price is higher than the order's. Check it with the supplier before paying.`, fact.transaction_id);
    }
    if (arrived < due) counted = false;
  });
  if (substitutesToCome(lines, progress, received, closed) > 0) counted = false;

  const extras = lines.length + 1;
  for (const fact of sorted) {
    if (fact.isbn13 && ordered.has(fact.isbn13)) continue;
    add(extras, "NOT_ORDERED", fact.isbn13
      ? `The ${fact.st01} names ${fact.isbn13}, which is not on this order. Check whether you want it before accepting or paying.`
      : `The ${fact.st01} has a line with no readable ISBN or no PO number of an order here. Open the document and match it by hand.`, fact.isbn13, fact.transaction_id);
  }

  found.sort((a, b) => a.at - b.at || byText(a.isbn, b.isbn) || CODE_ORDER.indexOf(a.exception.code) - CODE_ORDER.indexOf(b.exception.code)
    || byText(a.exception.transaction_id ?? "", b.exception.transaction_id ?? ""));
  const exceptions = found.map((f) => f.exception);

  const anyClosed = inOrder.some((line) => (closed.get(line.isbn13) ?? 0) > 0);
  const shortOfOrdered = inOrder.some((line) => {
    const p = progress.get(line.isbn13) ?? none();
    return (received.get(line.isbn13) ?? 0) < Math.max(0, line.qty - p.substituted);
  }) || substitutesToCome(lines, progress, received) > 0;

  let status: OrderStatus;
  if (order.status === "draft" || order.status === "frozen") status = order.status;
  else if (order.ack_result === "rejected" && !sorted.length && !anyCounted) status = "rejected";
  else if (counted && !unexplained && exceptions.every((e) => SETTLED.has(e.code))) status = anyClosed && shortOfOrdered ? "closed" : "complete";
  else status = has810 ? "invoiced" : has856 ? "shipping" : has855 ? "acknowledged" : "sent";
  return { status, exceptions, counted };
}

function readFacts(ctx: TenantContext, order_id: string): OrderFact[] {
  return ctx.sql.all<OrderFact>(
    "SELECT f.*, i.residual_cents, t.received_at FROM order_facts f LEFT JOIN transactions t ON t.id = f.transaction_id LEFT JOIN invoices i ON i.transaction_id = f.transaction_id WHERE f.order_id = ?",
    order_id,
  );
}

/** Copies at each step for every ISBN the applied documents name. */
export function lineProgress(ctx: TenantContext, order_id: string): Map<string, LineProgress> {
  return progressOf(readFacts(ctx, order_id));
}

/** Copies counted for every ISBN with a count against the order. */
export function receivedCopies(ctx: TenantContext, order_id: string): Map<string, number> {
  const rows = ctx.sql.all<{ isbn13: string; received: number }>("SELECT isbn13, received FROM order_received WHERE order_id = ?", order_id);
  return new Map(rows.map((row) => [row.isbn13, row.received]));
}

/** Copies closed short by staff for every ISBN on the order. */
export function closedCopies(ctx: TenantContext, order_id: string): Map<string, number> {
  const rows = ctx.sql.all<{ isbn13: string; closed: number }>("SELECT isbn13, closed FROM order_closed WHERE order_id = ?", order_id);
  return new Map(rows.map((row) => [row.isbn13, row.closed]));
}

/** An invoice agrees when nothing on any of its orders is held against it and every PO it names is ours. */
export function refreshInvoiceMatch(ctx: TenantContext, transaction_id: string): void {
  const invoice = ctx.sql.get<{ po_numbers: string; residual_cents: number | null; match: string }>(
    "SELECT po_numbers, residual_cents, match FROM invoices WHERE transaction_id = ?", transaction_id,
  );
  if (!invoice || invoice.match === "held") return;
  const orders = ctx.sql.all<{ exceptions: string }>(
    "SELECT o.exceptions FROM transaction_orders t JOIN orders o ON o.id = t.order_id WHERE t.transaction_id = ?", transaction_id,
  );
  const disputed = invoice.residual_cents !== 0
    || orders.length < (JSON.parse(invoice.po_numbers) as string[]).length
    || orders.some((row) => (JSON.parse(row.exceptions) as OrderException[]).some((e) => e.transaction_id === transaction_id));
  ctx.sql.run("UPDATE invoices SET match = ? WHERE transaction_id = ?", disputed ? "exceptions" : "matched", transaction_id);
}

export function recomputeOrder(ctx: TenantContext, order_id: string): void {
  ctx.sql.tx(() => {
    const order = ctx.sql.get<{ status: OrderStatus; currency: string; ack_result: string | null }>(
      "SELECT status, currency, ack_result FROM orders WHERE id = ?", order_id,
    );
    if (!order) return;
    const lines = ctx.sql.all<ReconcileLine>(
      "SELECT line_no, isbn13, qty, price_basis, unit_price_cents FROM order_lines WHERE order_id = ? ORDER BY line_no", order_id,
    );
    const facts = readFacts(ctx, order_id);
    const { status, exceptions, counted } = reconcile({ order, lines, facts, received: receivedCopies(ctx, order_id), closed: closedCopies(ctx, order_id) });
    ctx.sql.run(
      "UPDATE orders SET status = ?, exceptions = ?, exception_count = ?, counted = ?, updated_at = ? WHERE id = ?",
      status, JSON.stringify(exceptions), exceptions.length, Number(counted), nowIso(ctx), order_id,
    );
    for (const id of new Set(facts.filter((f) => f.st01 === "810").map((f) => f.transaction_id))) refreshInvoiceMatch(ctx, id);
  });
}
