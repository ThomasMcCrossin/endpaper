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
  /** On an 855 fact, the replacement ISBNs it names, separated by spaces. */
  substitute_isbns?: string | null;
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
  substitute_isbns: string[];
  shipped: number;
  invoiced: number;
}

const CODE_ORDER: readonly ExceptionCode[] = [
  "ORDER_REJECTED", "NOT_ACKNOWLEDGED", "ACK_SHORT", "BACKORDERED", "CANCELLED", "SUBSTITUTED",
  "SHIPPED_OVER_ORDER", "SHIPPED_NOT_ACKNOWLEDGED", "COUNTED_OVER_ORDER", "INVOICED_NOT_SHIPPED", "INVOICED_OVER_SHIPPED",
  "PRICE_ABOVE_ORDER", "NOT_ORDERED", "INVOICE_ARITHMETIC", "CURRENCY_MISMATCH",
];
/**
 * Exceptions which do not stop an order from being complete: expected answers from a supplier, and
 * doubts about whether or how many books will arrive, which completion's count of them settles. A count
 * over the order is one only when shipping notices (856) say that many shipped; `reconcile` checks that itself.
 */
const SETTLED: ReadonlySet<ExceptionCode> = new Set([
  "BACKORDERED", "CANCELLED", "SUBSTITUTED", "ACK_SHORT", "NOT_ACKNOWLEDGED", "SHIPPED_OVER_ORDER", "SHIPPED_NOT_ACKNOWLEDGED", "COUNTED_OVER_ORDER",
]);

const none = (): LineProgress => ({ acknowledged: null, backordered: 0, cancelled: 0, substituted: 0, substitute_isbns: [], shipped: 0, invoiced: 0 });
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function progressOf(facts: readonly OrderFact[]): Map<string, LineProgress> {
  const out = new Map<string, LineProgress>();
  const standing = new Map<string, OrderFact>(); // ISBN -> a line of the 855 whose answer stands
  for (const fact of facts) {
    if (fact.st01 !== "855" || !fact.isbn13) continue;
    const latest = standing.get(fact.isbn13);
    // By arrival: one filed late, after a stay in the wrong mailbox, does not undo a newer answer.
    if (!latest || (byText(fact.received_at ?? "", latest.received_at ?? "") || byText(fact.transaction_id, latest.transaction_id)) > 0) standing.set(fact.isbn13, fact);
  }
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
      line.substitute_isbns = [...new Set([...line.substitute_isbns, ...(fact.substitute_isbns?.split(" ") ?? [])])].filter(Boolean);
    } else {
      line.shipped += fact.shipped;
      line.invoiced += fact.invoiced;
    }
  }
  return out;
}

/**
 * Which counted copies stand in for substituted ones, by ordered ISBN, with an ISBN on two lines totalled.
 * The copies to spare are those not on the order and those beyond an ordered book's quantity, and each stands in
 * once. Where the 855 names a replacement, only that ISBN stands in; otherwise any copy to spare does.
 */
function standIns(lines: readonly { isbn13: string; qty: number }[], progress: ReadonlyMap<string, LineProgress>, received: ReadonlyMap<string, number>) {
  const ordered = new Map<string, number>();
  for (const { isbn13, qty } of lines) ordered.set(isbn13, (ordered.get(isbn13) ?? 0) + qty);
  const books = new Map([...ordered].map(([isbn13, qty]) => {
    const p = progress.get(isbn13) ?? none();
    const due = Math.max(0, qty - p.cancelled - p.substituted);
    const arrived = received.get(isbn13) ?? 0;
    // The ordered book may arrive after all, in place of its own substitute.
    const own = Math.max(0, Math.min(arrived - due, p.substituted, qty - p.cancelled - due));
    return [isbn13, {
      qty, due, arrived, own, wanted: Math.min(p.substituted, qty) - own, named: p.substitute_isbns,
      billed: Math.max(0, p.invoiced - arrived), stoodIn: 0, lent: 0, used: 0,
    }];
  }));
  const spare = new Map<string, number>(); // books not on the order are used first
  for (const [isbn13, count] of received) if (!ordered.has(isbn13)) spare.set(isbn13, count);
  for (const [isbn13, { qty, arrived }] of books) spare.set(isbn13, Math.max(0, arrived - qty));

  // Named replacements first, the fewest names first. In each group, billed copies still missing come first.
  const byNames = [...books.values()].sort((a, b) => a.named.length - b.named.length);
  for (const group of [byNames.filter((book) => book.named.length), byNames.filter((book) => !book.named.length)]) {
    for (const billedOnly of [true, false]) {
      for (const book of group) {
        for (const isbn13 of book.named.length ? book.named : [...spare.keys()]) {
          const need = (billedOnly ? Math.min(book.wanted, book.billed) : book.wanted) - book.stoodIn;
          const take = Math.max(0, Math.min(need, spare.get(isbn13) ?? 0));
          if (!take) continue;
          spare.set(isbn13, spare.get(isbn13)! - take);
          book.stoodIn += take;
          const source = books.get(isbn13);
          if (!source) continue;
          source.used += take;
          // A copy covering another line's bill no longer covers its own.
          if (billedOnly) source.lent += take;
        }
      }
    }
  }
  return books;
}

/** Copies the supplier is replacing that have not been counted. */
export function substitutesToCome(lines: readonly { isbn13: string; qty: number }[], progress: ReadonlyMap<string, LineProgress>, received: ReadonlyMap<string, number>): number {
  return [...standIns(lines, progress, received).values()].reduce((sum, book) => sum + book.wanted - book.stoodIn, 0);
}

/** Compares exact dollar fractions with whole cents, so no amount passes through a float. */
function above(numerator: string | null, denominator: string | null, cents: number): boolean {
  if (numerator === null || denominator === null) return false;
  return BigInt(numerator) * 100n > BigInt(cents) * BigInt(denominator);
}

/** `received` is the copies counted for each ISBN. It is never added to what the documents say shipped. */
export function reconcile({ order, lines, facts, received = new Map() }: {
  order: ReconcileOrder; lines: readonly ReconcileLine[]; facts: readonly OrderFact[]; received?: ReadonlyMap<string, number>;
}): { status: OrderStatus; exceptions: OrderException[]; counted: boolean } {
  const sorted = [...facts].sort((a, b) => byText(a.transaction_id, b.transaction_id) || a.ordinal - b.ordinal);
  const progress = progressOf(sorted);
  const has855 = sorted.some((fact) => fact.st01 === "855");
  const has856 = sorted.some((fact) => fact.st01 === "856");
  const has810 = sorted.some((fact) => fact.st01 === "810");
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
  const books = standIns(inOrder, progress, received);
  let unexplained = false; // more counted than due, and no shipping notice says that many shipped
  let counted = inOrder.length > 0; // nothing is left to count
  inOrder.forEach((line, at) => {
    const isbn = line.isbn13;
    const p = progress.get(isbn) ?? none();
    const answered = p.acknowledged !== null;
    const accounted = (p.acknowledged ?? 0) + p.backordered + p.cancelled + p.substituted;
    const arrived = received.get(isbn) ?? 0;
    const due = Math.max(0, line.qty - p.cancelled - p.substituted);
    const outstanding = due - Math.max(p.shipped, arrived); // neither shipped nor arrived
    const book = books.get(isbn)!;
    const say = (code: ExceptionCode, message: string, transaction_id: string | null = null) => add(at, code, `Line ${line.line_no} (${isbn}): ${message}`, isbn, transaction_id);

    if (has855 && !answered) say("NOT_ACKNOWLEDGED", "the supplier's acknowledgement leaves this book out. Ask them whether it is coming.");
    if (answered && accounted < line.qty) say("ACK_SHORT", `the supplier answered for ${accounted} of ${line.qty} copies. Ask about the rest.`);
    if (p.backordered > 0 && outstanding > 0) say("BACKORDERED", `${Math.min(p.backordered, outstanding)} of ${line.qty} copies are backordered.`);
    if (p.cancelled > 0) say("CANCELLED", `${p.cancelled} of ${line.qty} copies are cancelled. Order them elsewhere if you still need them.`);
    if (p.substituted > 0) say("SUBSTITUTED", `${p.substituted} of ${line.qty} copies will be replaced with another edition or item. Check that you want it.`);
    if (p.shipped > line.qty) say("SHIPPED_OVER_ORDER", `${p.shipped} copies shipped but ${line.qty} were ordered. Count the box and contact the supplier about the extra.`);
    if (has855 && p.shipped > (p.acknowledged ?? 0) + p.backordered)
      say("SHIPPED_NOT_ACKNOWLEDGED", `${p.shipped} copies shipped, more than the supplier's acknowledgement said would come. Check the box when it arrives.`);
    if (arrived - book.due - book.own - book.used > 0) {
      if (p.shipped < arrived) unexplained = true;
      say("COUNTED_OVER_ORDER", `${arrived} copies have been counted but ${book.due} ${book.due === 1 ? "is" : "are"} due. If that was a typing mistake, cancel the count and enter it again. If the extra copies are really there, cancel it, count what was ordered, and record the rest as a delivery without an order.`);
    }

    // What was counted toward this book's bill, substitutes included.
    const have = arrived - book.lent + book.stoodIn;

    for (const fact of sorted) {
      if (fact.st01 !== "810" || fact.isbn13 !== isbn) continue;
      // Once any copies on the order are counted the bill is checked against the count alone:
      // a shipment notice may never come, and uncounted lines stay blank on the receiving screen.
      if (anyCounted) {
        if (p.invoiced > have)
          say(
            "INVOICED_OVER_SHIPPED",
            have > 0
              ? `billed for ${p.invoiced} copies but ${have} have been counted. Do not pay for the rest unless they arrive.`
              : p.invoiced === 1
                ? "billed for 1 copy, but none have been counted yet. Do not pay until it arrives."
                : `billed for ${p.invoiced} copies, but none have been counted yet. Do not pay until they arrive.`,
            fact.transaction_id,
          );
      } else if (p.invoiced > 0 && p.shipped === 0)
        say("INVOICED_NOT_SHIPPED", `billed for ${p.invoiced} copies with no shipment notice. Do not pay until the books arrive.`, fact.transaction_id);
      else if (p.shipped > 0 && p.invoiced > p.shipped)
        say("INVOICED_OVER_SHIPPED", `billed for ${p.invoiced} copies but ${p.shipped} shipped. Ask the supplier for a credit.`, fact.transaction_id);
      const overpriced = line.price_basis === "NT"
        ? above(fact.net_numerator, fact.net_denominator, line.unit_price_cents)
        : above(fact.list_numerator, fact.list_denominator, line.unit_price_cents);
      if (overpriced && (!fact.currency || fact.currency === order.currency))
        say("PRICE_ABOVE_ORDER", `the invoice's ${line.price_basis === "NT" ? "net" : "list"} price is higher than the order's. Check it with the supplier before paying.`, fact.transaction_id);
    }
    if (arrived < book.due) counted = false;
  });
  if (substitutesToCome(lines, progress, received) > 0) counted = false;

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

  let status: OrderStatus;
  if (order.status === "draft" || order.status === "frozen") status = order.status;
  else if (order.ack_result === "rejected" && !sorted.length && !anyCounted) status = "rejected";
  else if (counted && !unexplained && exceptions.every((e) => SETTLED.has(e.code))) status = "complete";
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
    const { status, exceptions, counted } = reconcile({ order, lines, facts, received: receivedCopies(ctx, order_id) });
    ctx.sql.run(
      "UPDATE orders SET status = ?, exceptions = ?, exception_count = ?, counted = ?, updated_at = ? WHERE id = ?",
      status, JSON.stringify(exceptions), exceptions.length, Number(counted), nowIso(ctx), order_id,
    );
    for (const id of new Set(facts.filter((f) => f.st01 === "810").map((f) => f.transaction_id))) refreshInvoiceMatch(ctx, id);
  });
}
