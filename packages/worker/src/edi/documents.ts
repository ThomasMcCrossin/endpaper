// Turns one staged transaction into rows. Everything here runs inside the caller's transaction.
// A document is applied whole or held whole, with a reason staff can act on.
import type { Finding, Partner, TransactionStatus } from "@endpaper/admin";
import {
  check855Envelope, check855Parties, correlate997, invoice810Arithmetic, multiply810, stageInterchanges, summarize855,
  type AsnNode, type Edi810, type Edi810Tax, type Edi810TaxDecision, type Edi855, type Edi856, type Exact810,
  type SentGroup, type StagedGroup, type StagedTransaction,
} from "@endpaper/edi";
import { type TenantContext, nowIso } from "../context.ts";
import { readBytes } from "../db/store.ts";
import { markOutboundDelivered, mayHaveReached } from "./outbound.ts";
import { storeIdentity } from "./partners.ts";
import { recomputeOrder, refreshInvoiceMatch } from "./reconcile.ts";

export interface DocumentInput {
  partner: Partner;
  file_id: string;
  transaction_id: string;
  received_at: string;
  group: StagedGroup;
  staged: StagedTransaction;
  /** Framing findings that fall inside this transaction. */
  framing: Finding[];
  /** A person has read the content findings and wants the document filed anyway. */
  accept?: boolean;
  /** Why the document was held: what that person read. */
  told?: string | null;
}
export interface DocumentResult { status: TransactionStatus; hold_reason: string | null }

interface Order { id: string; po_number: string; outbound_id: string | null }
interface FactRow {
  order_id: string;
  isbn13: string | null;
  shipping?: number;
  backordered?: number;
  cancelled?: number;
  substituted?: number;
  substitute_isbns?: readonly string[];
  shipped?: number;
  invoiced?: number;
  net?: Exact810 | null;
  list?: Exact810 | null;
  currency: string | null;
}

const isoDate = (d: string): string => (/^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}` : d);
const hasError = (findings: readonly { severity: string }[]): boolean => findings.some((f) => f.severity === "error");

const CUT_OFF_CODES = new Set(["TOO_MANY_LINES", "HL_LIMIT", "ITEM_LIMIT", "EVIDENCE_LIMIT"]);
const OVERFLOW_CODES = new Set(["TOO_MANY_ISSUES", "FINDINGS_CUT"]);

/** Why content findings hold a document: the first error says more than a generic sentence. */
function contentReason(findings: readonly Finding[], doc: { type: string; complete?: boolean | undefined }): string {
  const cutOff = findings.find((f) => CUT_OFF_CODES.has(f.code));
  const cutOff856 = doc.type === "856" && doc.complete === false;
  if (cutOff || cutOff856) {
    const detail = cutOff?.message ?? "Parts of this shipment notice were not read.";
    // Hitting an 856 limit skips the rest of the segment/hierarchy, which causes follow-on parse errors of its own.
    const at = cutOff ? findings.indexOf(cutOff) : -1;
    const before = doc.type === "856" && at >= 0 ? findings.slice(0, at) : findings;
    const other = before.find((f) => f.severity === "error" && !CUT_OFF_CODES.has(f.code) && !OVERFLOW_CODES.has(f.code));
    const overflowed = before.some((f) => OVERFLOW_CODES.has(f.code));
    const more = other ? ` It also has other problems; for example: ${other.message}`
      : overflowed ? " It also has other problems listed in the findings." : "";
    return `This document cannot be filed because it was cut off. ${detail}${more} Ask the supplier to split it into smaller documents${other ? " and fix those problems" : ""}, or dismiss it.`;
  }
  const first = findings.find((f) => f.severity === "error") ?? findings[0];
  return `This document needs checking before it is filed. ${first?.message ?? ""} Read it, then accept or dismiss it.`;
}

/** The partner's own, sent or waiting, orders among the PO numbers a document names. */
function knownOrders(ctx: TenantContext, partner: Partner, poNumbers: readonly string[]): Map<string, Order> {
  const out = new Map<string, Order>();
  for (const po of poNumbers) {
    const row = ctx.sql.get<Order & { partner_id: string; status: string }>(
      "SELECT id, po_number, outbound_id, partner_id, status FROM orders WHERE po_number = ?", po,
    );
    if (row && row.partner_id === partner.id && row.status !== "draft") out.set(po, row);
  }
  return out;
}

/** POs the document names that are still drafts here: the store believes they were never sent. */
function draftsNamed(ctx: TenantContext, partner: Partner, poNumbers: readonly string[]): string[] {
  return poNumbers.filter((po) => {
    const row = ctx.sql.get<{ partner_id: string; status: string }>("SELECT partner_id, status FROM orders WHERE po_number = ?", po);
    return row?.partner_id === partner.id && row.status === "draft";
  });
}

/** No try has been made to send this file, and none before may have arrived. A manual one may have been uploaded. */
function neverSent(ctx: TenantContext, outbound_id: string): boolean {
  const row = ctx.sql.get<{ status: string; attempts: number }>("SELECT status, attempts FROM outbound WHERE id = ?", outbound_id);
  return !!row && (row.status === "frozen" || row.status === "queued") && row.attempts === 0 && !mayHaveReached(ctx, outbound_id);
}

const unsent = (poNumbers: readonly string[]): string =>
  `The supplier has answered PO ${poNumbers.join(", ")}, which this store has not sent. Ask them how they got it, then accept this to mark the order delivered, or dismiss it.`;

// Checked once for each group, so one holding many acknowledgements stays linear.
const envelopes = new WeakMap<StagedGroup, string[]>();

/** An 855 has to be addressed to this store and name it as the buyer. */
function check855(ctx: TenantContext, input: DocumentInput, poa: Edi855): Finding[] {
  const store = storeIdentity(ctx);
  const { partner, group } = input;
  let envelope = envelopes.get(group);
  if (!envelope) {
    // The practice partner always signs as ZZ, whatever qualifier it was set up with.
    const qualifier = partner.transport.kind === "virtual" ? "ZZ" : partner.qualifier;
    envelope = check855Envelope(group.interchange, { mailbox_id: store.mailbox_id, environment: partner.environment, multi_st: true, qualifier });
    envelopes.set(group, envelope);
  }
  const finding = (code: string, message: string): Finding => ({ severity: "error", code, message, offset: null });
  return [
    ...envelope.map((p) => finding("ENVELOPE_855", `The acknowledgement's envelope is not as expected: ${p}. Check with the supplier before accepting it.`)),
    ...check855Parties(poa, { san: store.san }).map((p) => finding("PARTIES_855", `The acknowledgement may not be for this store: ${p}. Check with the supplier before accepting it.`)),
  ];
}

/** A supplier answering an order is proof the order arrived, whatever our queue says. */
function proveDelivery(ctx: TenantContext, outbound_id: string | null): void {
  if (!outbound_id) return;
  const row = ctx.sql.get<{ status: string }>("SELECT status FROM outbound WHERE id = ?", outbound_id);
  if (row && row.status !== "sent" && row.status !== "cancelled") markOutboundDelivered(ctx, outbound_id);
}

function documentFindings(staged: StagedTransaction): { findings: Finding[]; holds: boolean; reference: string } {
  const doc = staged.document;
  const named = staged.po_references[0] ?? staged.st02;
  switch (doc.type) {
    case "855": {
      const summary = summarize855(doc.value);
      const findings = summary.issues.map((i) => ({ severity: i.severity, code: i.code, message: i.message, offset: null }));
      return { findings, holds: summary.held || hasError(findings), reference: doc.value.po_number };
    }
    case "856":
      return { findings: doc.value.findings, holds: hasError(doc.value.findings) || !doc.value.complete, reference: doc.value.bsn[0]?.[1] ?? "" };
    case "810":
      // Arithmetic problems are shown and flag the invoice; only the document's own errors hold it.
      return { findings: arithmetic(doc.value).findings, holds: hasError(doc.value.findings), reference: doc.value.invoice_number };
    case "997":
      return { findings: doc.value.findings, holds: false, reference: `${doc.value.group_code} ${doc.value.group_control}` };
    case "850":
      return { findings: doc.value.findings, holds: false, reference: doc.value.po_number };
    default:
      return { findings: [], holds: false, reference: named };
  }
}

/**
 * Tax printed under the freight charge is read as part of the invoice tax of the same type. If a
 * supplier means it as extra, the total no longer adds up and the invoice is flagged.
 */
export function arithmetic(invoice: Edi810) {
  // Indexed once, so a document with many taxes is still read in linear time.
  const freight = new Set(invoice.sacs.filter((s) => s.treatment === "additive_freight").map((s) => s.ordinal));
  const parents = new Map<string, Edi810Tax>();
  for (const t of invoice.taxes) if (t.sac_ordinal === null && !parents.has(t.type)) parents.set(t.type, t);
  const decisions = new Map<number, Edi810TaxDecision>();
  for (const tax of invoice.taxes) {
    if (tax.sac_ordinal === null || decisions.has(tax.sac_ordinal)) continue;
    const parent = parents.get(tax.type);
    if (freight.has(tax.sac_ordinal) && parent)
      decisions.set(tax.sac_ordinal, { sac_ordinal: tax.sac_ordinal, role: "included_breakdown", invoice_tax_ordinal: parent.ordinal, evidence_ref: "freight tax is part of the invoice tax" });
  }
  return invoice810Arithmetic(invoice, [...decisions.values()]);
}

const inCents = (cents: number | null) => (cents === null ? null : { numerator: String(cents), denominator: "100" });

function facts855(poa: Edi855, orders: Map<string, Order>): FactRow[] {
  const summary = summarize855(poa);
  const out: FactRow[] = [];
  const first = orders.values().next().value;
  for (const line of summary.lines) {
    const order = orders.get(poa.lines[line.line - 1]!.po_override ?? poa.po_number);
    if (!order) {
      // Answered for a PO of no order here: a fact with no ISBN keeps the difference visible.
      if (first) out.push({ order_id: first.id, isbn13: null, currency: summary.currency_raw });
      continue;
    }
    out.push({
      order_id: order.id,
      isbn13: line.isbn13,
      // Copies shipping separately are still coming; the summary counts substitutes as cancelled too.
      shipping: line.qty_shipping + line.qty_separate,
      backordered: line.qty_backordered,
      cancelled: line.qty_cancelled - line.qty_substituted,
      substituted: line.qty_substituted,
      net: inCents(line.unit_cost_cents),
      list: inCents(line.list_cents),
      substitute_isbns: line.substitute_isbns,
      currency: summary.currency_raw,
    });
  }
  return out;
}

function facts856(asn: Edi856, orders: Map<string, Order>): FactRow[] {
  const out: FactRow[] = [];
  const first = orders.values().next().value;
  for (const item of asn.items) {
    const order = item.po_number ? orders.get(item.po_number) : undefined;
    if (order) out.push({ order_id: order.id, isbn13: item.isbn13, shipped: item.announced_qty ?? 0, currency: null });
    // Shipped against no order here: a fact with no ISBN keeps the difference through every recompute.
    else if (first) out.push({ order_id: first.id, isbn13: null, currency: null });
  }
  return out;
}

function facts810(invoice: Edi810, orders: Map<string, Order>): FactRow[] {
  const out: FactRow[] = [];
  const first = orders.values().next().value;
  for (const line of invoice.lines) {
    const order = orders.get(line.po_references[0] ?? "");
    if (!order) {
      // Billed against no order of ours: a fact with no ISBN keeps the difference through every recompute.
      if (first) out.push({ order_id: first.id, isbn13: null, currency: invoice.currency });
      continue;
    }
    const ctp = line.ctp?.list && line.ctp.multiplier ? multiply810(line.ctp.list, line.ctp.multiplier) : null;
    out.push({
      order_id: order.id,
      isbn13: line.isbn13,
      invoiced: Number(line.quantity ?? 0),
      net: line.net_raw ? line.net : ctp,
      list: line.ctp?.list ?? null,
      currency: invoice.currency,
    });
  }
  return out;
}

/** An 855 that says exactly what the last one said, dates and prices included, adds nothing, however it was enveloped. */
function repeats855(ctx: TenantContext, input: DocumentInput, orders: Iterable<Order>, said: string): boolean {
  return [...orders].every((order) => {
    const latest = ctx.sql.get<Filed>(
      `SELECT t.id, t.file_id, t.wire_key, t.received_at FROM transaction_orders o CROSS JOIN transactions t ON t.id = o.transaction_id
       WHERE o.order_id = ? AND t.st01 = '855' AND t.status = 'applied' ORDER BY t.received_at DESC, t.id DESC LIMIT 1`, order.id,
    );
    return latest !== null && filedContent(ctx, input, latest) === said;
  });
}

const wireKey = (input: DocumentInput): string => `${input.partner.id}/${input.staged.key}`;

/** Applied documents filed under this control number, the plain key and every "\n" + id one a person accepted. */
const filedUnder = (ctx: TenantContext, key: string): Filed[] => ctx.sql.all<Filed>(
  "SELECT id, file_id, wire_key, received_at FROM transactions WHERE wire_key >= ? AND wire_key < ? AND status = 'applied'", key, `${key}\v`,
);

/** What a document says, whatever its envelope, control numbers and delimiters. */
const contentOf = (staged: StagedTransaction, component: string): string => JSON.stringify(
  staged.transaction.segments.filter((s) => s.id !== "ST" && s.id !== "SE")
    .map((s) => [s.id, ...s.elements.map((e) => e.split(component))]),
);

interface Filed { id: string; file_id: string; wire_key: string; received_at: string }

// The earlier files read for each incoming group, so one holding many invoices is staged once. The oldest
// read are dropped when together they grow large.
const earlierFiles = new WeakMap<StagedGroup, Map<string, { contents: Map<string, string>; size: number }>>();
const MAX_EARLIER = 32_000_000;

function filedContent(ctx: TenantContext, input: DocumentInput, filed: Filed): string | undefined {
  let files = earlierFiles.get(input.group);
  if (!files) earlierFiles.set(input.group, files = new Map());
  let read = files.get(filed.file_id);
  if (!read) {
    const contents = new Map<string, string>();
    for (const g of stageInterchanges(readBytes(ctx.sql, filed.file_id)).groups)
      for (const t of g.transactions) contents.set(`${input.partner.id}/${t.key}`, contentOf(t, g.interchange.delimiters.component));
    read = { contents, size: [...contents.values()].reduce((sum, text) => sum + text.length, 0) };
    let total = [...files.values()].reduce((sum, file) => sum + file.size, read.size);
    for (const [id, file] of files) {
      if (total <= MAX_EARLIER) break;
      files.delete(id);
      total -= file.size;
    }
    files.set(filed.file_id, read);
  }
  return read.contents.get(filed.wire_key.replace(`\n${filed.id}`, ""));
}

/** Versions of this invoice or shipment since replaced, found through the orders the new document names. */
function earlierVersions(ctx: TenantContext, input: DocumentInput, reference: string, orders: Iterable<Order>): Filed[] {
  const out = new Map<string, Filed>();
  for (const order of orders)
    for (const row of ctx.sql.all<Filed>(
      `SELECT t.id, t.file_id, t.wire_key, t.received_at FROM transaction_orders o CROSS JOIN transactions t ON t.id = o.transaction_id
       WHERE o.order_id = ? AND t.st01 = ? AND t.partner_id = ? AND t.reference = ? AND t.status = 'superseded'`,
      order.id, input.staged.st01, input.partner.id, reference,
    )) out.set(row.id, row);
  // Side by side, so each file is read once.
  return [...out.values()].sort((a, b) => (a.file_id < b.file_id ? -1 : 1));
}

/** Take a replaced invoice or shipment notice out of the counts. Its document and file stay as the record. */
function retire(ctx: TenantContext, filed: Filed, orderIds: readonly string[], reason: string): void {
  ctx.sql.run("UPDATE transactions SET status = 'superseded', hold_reason = ? WHERE id = ?", reason, filed.id);
  for (const order_id of orderIds) ctx.sql.run("DELETE FROM order_facts WHERE order_id = ? AND transaction_id = ?", order_id, filed.id);
  for (const table of ["invoices", "shipments", "shipment_packs", "shipment_items"])
    ctx.sql.run(`DELETE FROM ${table} WHERE transaction_id = ?`, filed.id);
}

/** The one row every transaction gets, whatever became of it. */
export function recordTransaction(
  ctx: TenantContext, input: DocumentInput, result: DocumentResult,
  reference: string, poNumbers: readonly string[], findings: readonly Finding[],
): void {
  // A control number can be applied once. A reuse a person accepted is stored beside it.
  const key = wireKey(input);
  const taken = result.status === "applied" && ctx.sql.get("SELECT id FROM transactions WHERE wire_key = ? AND status = 'applied'", key) !== null;
  ctx.sql.run(
    `INSERT INTO transactions (id, file_id, partner_id, wire_key, st01, st02, gs06, status, hold_reason, reference, po_numbers, findings, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.transaction_id, input.file_id, input.partner.id, taken ? `${key}\n${input.transaction_id}` : key, input.staged.st01, input.staged.st02,
    input.staged.group_control, result.status, result.hold_reason, reference, JSON.stringify(poNumbers),
    JSON.stringify([...input.framing, ...findings]), input.received_at,
  );
}

function linkOrders(ctx: TenantContext, transaction_id: string, orders: Iterable<Order>): void {
  for (const order of orders)
    ctx.sql.run("INSERT INTO transaction_orders (order_id, transaction_id) VALUES (?, ?)", order.id, transaction_id);
}

function writeFacts(ctx: TenantContext, input: DocumentInput, rows: readonly FactRow[]): void {
  rows.forEach((r, ordinal) => ctx.sql.run(
    `INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipping, backordered, cancelled, substituted, shipped, invoiced,
       net_numerator, net_denominator, list_numerator, list_denominator, currency, substitute_isbns)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    r.order_id, input.transaction_id, ordinal, input.staged.st01, r.isbn13, r.shipping ?? 0, r.backordered ?? 0, r.cancelled ?? 0,
    r.substituted ?? 0, r.shipped ?? 0, r.invoiced ?? 0, r.net?.numerator ?? null, r.net?.denominator ?? null,
    r.list?.numerator ?? null, r.list?.denominator ?? null, r.currency, r.substitute_isbns?.join(" ") || null,
  ));
}

const PACK_KINDS: Record<string, string> = { S: "shipment", O: "order", T: "pallet", P: "carton", I: "item" };

function writeShipment(ctx: TenantContext, input: DocumentInput, asn: Edi856, orders: Map<string, Order>): void {
  // A repeated HL number names no parent: either could be meant.
  const byId = new Map<string, AsnNode | null>();
  for (const node of asn.nodes) byId.set(node.id, byId.has(node.id) ? null : node);
  const shipDate = asn.dates.find((d) => d.qualifier === "011")?.value;
  ctx.sql.run(
    "INSERT INTO shipments (transaction_id, partner_id, shipment_id, ship_date, carton_count, unit_count, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    input.transaction_id, input.partner.id, asn.bsn[0]?.[1] ?? "", shipDate ? isoDate(shipDate) : null,
    asn.packs.filter((p) => p.kind === "carton").length, asn.items.reduce((sum, i) => sum + (i.announced_qty ?? 0), 0), input.received_at,
  );
  const books = new Map<string, Set<string>>();
  const ordered = (po: string | null, isbn: string | null): boolean => {
    const order = po ? orders.get(po) : undefined;
    if (!order || !isbn) return false;
    let set = books.get(order.id);
    if (!set) {
      set = new Set(ctx.sql.all<{ isbn13: string }>("SELECT isbn13 FROM order_lines WHERE order_id = ?", order.id).map((r) => r.isbn13));
      books.set(order.id, set);
    }
    return set.has(isbn);
  };
  for (const node of asn.nodes) {
    const sscc = node.aliases.find((a) => a.interpretation === "sscc" && a.sscc_valid)?.value ?? null;
    ctx.sql.run(
      "INSERT INTO shipment_packs (transaction_id, hl, parent_hl, kind, sscc) VALUES (?, ?, ?, ?, ?)",
      input.transaction_id, node.occurrence, byId.get(node.parent_id)?.occurrence ?? null, PACK_KINDS[node.level] ?? "item", sscc,
    );
    node.items.forEach((item, ordinal) => ctx.sql.run(
      "INSERT INTO shipment_items (transaction_id, hl, ordinal, isbn13, po_number, quantity, ordered) VALUES (?, ?, ?, ?, ?, ?, ?)",
      input.transaction_id, node.occurrence, ordinal, item.isbn13, item.po_number, item.announced_qty, ordered(item.po_number, item.isbn13) ? 1 : 0,
    ));
  }
}

function writeInvoice(ctx: TenantContext, input: DocumentInput, invoice: Edi810, held: boolean): void {
  const sums = arithmetic(invoice);
  const cents = (value: string | null): number | null => (value === null ? null : Number(value));
  ctx.sql.run(
    "INSERT INTO invoices (transaction_id, partner_id, invoice_number, invoice_date, currency, po_numbers, total_cents, residual_cents, match, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    input.transaction_id, input.partner.id, invoice.invoice_number, isoDate(invoice.invoice_date), invoice.currency,
    JSON.stringify(input.staged.po_references), cents(invoice.total_cents), cents(sums.residual_cents),
    held ? "held" : "exceptions", input.received_at,
  );
}

const DAMAGED = "This document arrived damaged: its segment counts or control numbers do not match. Ask the supplier to send it again.";
const VERSION = "This document is in an X12 version the store cannot read. Ask the supplier to send it as 004010.";
const REUSED = "The supplier reused a control number: this differs from a document already filed under it. Accept it if it is a new document, or dismiss it.";
/** Thrown when a person accepts a document over a later one without having been told of it. */
export class LaterFiled extends Error {}

/**
 * A document that waited, or first came to the wrong mailbox, may be older than one filed since. Returns
 * what a person must read before it takes that one's place, and stops an acceptance made without reading it.
 */
function laterFiled(input: DocumentInput, what: string, later: { received_at: string } | null): string | null {
  if (!later || later.received_at <= input.received_at) return null;
  const said = `A later ${what}, received ${later.received_at.slice(0, 16).replace("T", " ")} UTC, is already filed. Dismiss this older one, unless the supplier says it is the right one; accepting it puts it in place of the later one.`;
  if (input.accept && !input.told?.includes(said)) throw new LaterFiled(said);
  return said;
}

/** When the last receipt filed for any of these orders arrived. */
function lastReceipt(ctx: TenantContext, orders: readonly Order[]): { received_at: string } | null {
  const times = orders.flatMap((order) => ctx.sql.get<{ received_at: string | null }>(
    `SELECT max(t.received_at) AS received_at FROM transaction_orders o CROSS JOIN transactions t ON t.id = o.transaction_id
     WHERE o.order_id = ? AND t.st01 = '997' AND t.status = 'applied'`, order.id,
  )?.received_at ?? []);
  return times.length ? { received_at: times.reduce((max, at) => (at > max ? at : max)) } : null;
}

const CANCELLED_FILE = "This acknowledges an order file you cancelled, so the supplier may be filling an order the store thinks was never sent. Ask them before sending it again, then dismiss this.";

/** Name what an 810 that is not billed appears to be, from BIG07 and BIG08. */
function paperReason({ transaction_type: type, purpose }: Edi810): string {
  const kind = type === "CR" || type === "CN" ? "a credit memo" : type === "DR" ? "a debit memo" : purpose === "01" ? "a cancellation of an invoice" : null;
  const what = kind ? `This is ${kind}.` : `This is not a plain product invoice (BIG07 ${type || "-"}, BIG08 ${purpose || "-"}). Ask the supplier what it is.`;
  return `${what} Record it by hand in your books, then dismiss it.`;
}

function applyAck(ctx: TenantContext, input: DocumentInput, findings: Finding[], reference: string, reused: boolean): DocumentResult {
  const value = input.staged.document.value as { group_control: string };
  const row = /^\d{1,9}$/.test(value.group_control)
    ? ctx.sql.get<{ id: string; sent_group: string; status: string }>(
      "SELECT id, sent_group, status FROM outbound WHERE partner_id = ? AND kind = '850' AND gs06 = ?", input.partner.id, Number(value.group_control))
    : null;
  const correlation = correlate997(input.staged, input.group.group, row ? [JSON.parse(row.sent_group) as SentGroup] : []);
  if (!row || !correlation.matched) {
    const result: DocumentResult = { status: "held", hold_reason: `This acknowledgement does not match an order file we sent. ${correlation.issues.join(" ")}` };
    recordTransaction(ctx, input, result, reference, [], findings);
    return result;
  }
  const orders = ctx.sql.all<Order & { st02: string | null }>("SELECT id, po_number, outbound_id, st02 FROM orders WHERE outbound_id = ?", row.id);
  const poNumbers = orders.map((o) => o.po_number);
  const later = row.status === "cancelled" ? null : laterFiled(input, "receipt for this order file", lastReceipt(ctx, orders));
  const doubts = row.status === "cancelled" ? [CANCELLED_FILE]
    : input.accept ? [] : [reused ? REUSED : null, neverSent(ctx, row.id) ? unsent(poNumbers) : null, later].filter((d) => d !== null);
  if (doubts.length) {
    const result: DocumentResult = { status: "held", hold_reason: doubts.join(" ") };
    recordTransaction(ctx, input, result, reference, poNumbers, findings);
    linkOrders(ctx, input.transaction_id, orders);
    return result;
  }
  proveDelivery(ctx, row.id);
  const statuses = correlation.transactions.map((t) => t.status);
  const every = (s: string) => statuses.length > 0 && statuses.every((x) => x === s);
  const ack = every("accepted") ? "accepted"
    : every("rejected") ? "rejected"
    : statuses.includes("rejected") && statuses.some((s) => s === "accepted" || s === "errors") ? "partial"
    : statuses.includes("errors") ? "errors" : "unreported";
  const issues = [
    ...correlation.issues,
    ...correlation.transactions.filter((t) => t.status !== "accepted")
      .map((t) => `Transaction ${t.st02} was reported ${t.status}${t.syntax_errors.length ? ` (codes ${t.syntax_errors.join(", ")})` : ""}.`),
  ];
  ctx.sql.run(
    "UPDATE outbound SET ack_status = ?, ack_issues = ?, acknowledged_at = ? WHERE id = ?",
    ack, JSON.stringify(issues), nowIso(ctx), row.id,
  );
  const result: DocumentResult = { status: "applied", hold_reason: null };
  recordTransaction(ctx, input, result, reference, poNumbers, findings);
  linkOrders(ctx, input.transaction_id, orders);
  for (const order of orders) {
    const answer = correlation.transactions.find((t) => t.st02 === order.st02);
    if (!answer) continue;
    ctx.sql.run("UPDATE orders SET ack_result = ? WHERE id = ?", answer.status, order.id);
    recomputeOrder(ctx, order.id);
  }
  return result;
}

export function applyDocument(ctx: TenantContext, input: DocumentInput): DocumentResult {
  const { staged, partner } = input;
  const doc = staged.document;
  const content = documentFindings(staged);
  const { reference } = content;
  const extra = doc.type === "855" ? check855(ctx, input, doc.value) : [];
  const findings = [...content.findings, ...extra];
  const holds = content.holds || extra.length > 0;
  const orders = doc.type === "997" ? new Map<string, Order>() : knownOrders(ctx, partner, staged.po_references);
  const finish = (status: TransactionStatus, hold_reason: string | null, notes: readonly Finding[] = []): DocumentResult => {
    const result = { status, hold_reason };
    recordTransaction(ctx, input, result, reference, staged.po_references, [...findings, ...notes]);
    linkOrders(ctx, input.transaction_id, orders.values());
    // A held invoice is still listed, so it is not forgotten.
    if (status === "held" && doc.type === "810") writeInvoice(ctx, input, doc.value, true);
    return result;
  };

  if (staged.syntax_errors.length || input.group.syntax_errors.length)
    return finish("held", !staged.syntax_errors.length && input.group.syntax_errors.every((code) => code === "2") ? VERSION : DAMAGED);
  // The applied invoice or shipment with this number. Different content under it is a correction.
  const filed = doc.type !== "810" && doc.type !== "856" ? null : ctx.sql.get<Filed>(
    "SELECT id, file_id, wire_key, received_at FROM transactions WHERE partner_id = ? AND st01 = ? AND reference = ? AND status = 'applied' AND st01 IN ('810', '856')",
    partner.id, staged.st01, reference,
  );
  // A control number alone proves nothing: only the same content is a repeat.
  const wired = filedUnder(ctx, wireKey(input));
  const said = contentOf(staged, input.group.interchange.delimiters.component);
  if ([...(filed ? [filed] : []), ...wired].some((v) => filedContent(ctx, input, v) === said))
    return finish("superseded", "This repeats a document that is already filed. Nothing to do.");
  const reused = wired.length > 0 && !wired.some((v) => v.id === filed?.id);
  if (doc.type === "997") return applyAck(ctx, input, findings, reference, reused);
  if (doc.type === "850") return finish("held", "This is a purchase order sent to the store, which is not filed. Dismiss it, and tell the sender if it was a mistake.");
  if (doc.type === "unsupported") return finish("held", `Document type ${staged.st01} is not one the store uses. Ask the supplier what it is, then dismiss it.`);
  if (doc.type === "810" && doc.value.route === "paper_evidence") return finish("held", paperReason(doc.value));

  // BSN01: 01 cancels a shipment, 05 replaces it.
  const purpose = doc.type === "856" ? doc.value.bsn[0]?.[0] : undefined;
  const cancels = purpose === "01";
  const replaced = !filed ? [] : ctx.sql.all<{ order_id: string }>("SELECT order_id FROM transaction_orders WHERE transaction_id = ?", filed.id).map((r) => r.order_id);
  const shipped = doc.type === "856" && !!filed && ctx.sql.get("SELECT transaction_id FROM shipments WHERE transaction_id = ?", filed.id) !== null;
  if (cancels) {
    if (!shipped) return finish("held", `This cancels shipment ${reference}, but no shipment with that ID is filed. Check with the supplier, then dismiss it.`);
    // A cancellation need not name any order: it concerns those of the shipment.
    for (const id of replaced) {
      const order = ctx.sql.get<Order>("SELECT id, po_number, outbound_id FROM orders WHERE id = ?", id);
      if (order) orders.set(order.po_number, order);
    }
  }
  const drafts = draftsNamed(ctx, partner, staged.po_references);
  const draftDoubt = drafts.length
    ? `PO ${drafts.join(", ")} is still a draft here, so the supplier may be filling an order the store thinks was never sent. Ask them before sending it again.`
    : null;
  if (!orders.size)
    return finish("held", draftDoubt ?? `No sent order from this supplier matches PO ${staged.po_references.join(", ") || "(none named)"}. Check the PO number with them.`);

  const waiting = [...orders.values()].filter((o) => o.outbound_id !== null && neverSent(ctx, o.outbound_id));
  const doubts = [reused ? REUSED : null, draftDoubt, waiting.length ? unsent(waiting.map((o) => o.po_number)) : null];
  // An older acknowledgement does no harm: the newest answer for each book stands.
  if (doc.type !== "855") doubts.push(laterFiled(input, doc.type === "810" ? `version of invoice ${reference}` : `notice for shipment ${reference}`, filed));
  const notes: Finding[] = [];
  if (filed) {
    const what = doc.type === "810" ? "invoice" : "shipment";
    const earlier = earlierVersions(ctx, input, reference, orders.values());
    if (earlier.some((v) => filedContent(ctx, input, v) === said))
      doubts.push(`This is an earlier version of ${what} ${reference}, which has since been ${doc.type === "810" ? "corrected" : "replaced or cancelled"}. Dismiss it, unless the supplier says it should count again.`);
    else if (doc.type === "810") {
      if (![...orders.values()].some((o) => replaced.includes(o.id)))
        doubts.push(`Invoice ${reference} is already filed for a different order. Ask the supplier whether this corrects it or reuses the number, then accept it to replace the filed one, or dismiss it.`);
    } else if (cancels) doubts.push(`This cancels shipment ${reference}. Accept it to take that shipment off the order, or dismiss it.`);
    else if (!shipped) doubts.push(`Shipment ${reference} was cancelled. Accept this to file it again, or dismiss it.`);
    else if (purpose === "05") doubts.push(`This notice replaces shipment ${reference}. Accept it to replace the filed one, or dismiss it.`);
    else doubts.push(`Shipment ${reference} is already filed with different contents. Accept this to replace the filed one, or dismiss it.`);
    const first = earlier.reduce((min, v) => (v.received_at < min ? v.received_at : min), filed.received_at).slice(0, 10);
    const note = (code: string, message: string) => notes.push({ severity: "warning", code, offset: null, message });
    if (doc.type === "810")
      note("INVOICE_REVISED", `This corrects invoice ${reference}, first filed ${first}. The earlier version no longer counts. If you already paid it, settle the difference with the supplier.`);
    else if (cancels) note("SHIPMENT_CANCELLED", `This cancels shipment ${reference}, first filed ${first}. It no longer counts. If any of it has arrived, ask the supplier what to do.`);
    else note("SHIPMENT_REVISED", `This replaces shipment ${reference}, first filed ${first}. The earlier notice no longer counts.`);
  }
  // Every reason is given: accepting the document settles them all.
  const reasons = doubts.filter((d) => d !== null);
  // A replacement or cancellation is bound to fail the "original notice" check, which would only confuse.
  const shown = filed && doc.type === "856" ? findings.filter((f) => f.code !== "BSN") : findings;
  if (!input.accept && (holds || reasons.length))
    return finish("held", [...reasons, holds && (shown === findings || hasError(shown))
      ? contentReason(shown, { type: doc.type, complete: doc.type === "856" ? doc.value.complete : undefined }) : null].filter(Boolean).join(" "));

  const rows = doc.type === "855" ? facts855(doc.value, orders)
    : doc.type === "856" ? (cancels ? [] : facts856(doc.value, orders))
    : facts810(doc.value, orders);
  // An accepted reuse is filed even if it says the same, so that its replay is known.
  if (doc.type === "855" && !reused && repeats855(ctx, input, orders.values(), said))
    return finish("superseded", "This says the same as the acknowledgement already filed. Nothing to do.");

  for (const order of orders.values()) proveDelivery(ctx, order.outbound_id);
  if (filed) {
    const day = input.received_at.slice(0, 10);
    retire(ctx, filed, replaced, doc.type === "810" ? `Replaced by a corrected version of this invoice received ${day}.`
      : cancels ? `This shipment was cancelled by a notice received ${day}.` : `Replaced by a later notice for this shipment received ${day}.`);
  }
  const result = finish("applied", null, notes);
  writeFacts(ctx, input, rows);
  if (doc.type === "856" && !cancels) writeShipment(ctx, input, doc.value, orders);
  if (doc.type === "810") writeInvoice(ctx, input, doc.value, false);
  for (const id of new Set([...replaced, ...[...orders.values()].map((o) => o.id)])) recomputeOrder(ctx, id);
  if (doc.type === "810") refreshInvoiceMatch(ctx, input.transaction_id);
  return result;
}
