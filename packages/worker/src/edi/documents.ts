// Turns one staged transaction into rows. Everything here runs inside the caller's transaction.
// A document is applied whole or held whole, with a reason staff can act on.
import type { Finding, Partner, TransactionStatus } from "@endpaper/admin";
import {
  correlate997, invoice810Arithmetic, multiply810, stageInterchanges, summarize855,
  type AsnNode, type Edi810, type Edi810TaxDecision, type Edi855, type Edi856, type Exact810,
  type SentGroup, type StagedGroup, type StagedTransaction,
} from "@endpaper/edi";
import { type TenantContext, nowIso } from "../context.ts";
import { readBytes } from "../db/store.ts";
import { markOutboundDelivered } from "./outbound.ts";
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
  shipped?: number;
  invoiced?: number;
  net?: Exact810 | null;
  list?: Exact810 | null;
  currency: string | null;
}

const isoDate = (d: string): string => (/^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}` : d);
const hasError = (findings: readonly { severity: string }[]): boolean => findings.some((f) => f.severity === "error");

/** Why content findings hold a document: the first error says more than a generic sentence. */
function contentReason(findings: readonly Finding[]): string {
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
      return { findings: doc.value.findings, holds: hasError(doc.value.findings), reference: doc.value.bsn[0]?.[1] ?? "" };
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
function arithmetic(invoice: Edi810) {
  const decisions: Edi810TaxDecision[] = [];
  for (const tax of invoice.taxes) {
    if (tax.sac_ordinal === null || decisions.some((d) => d.sac_ordinal === tax.sac_ordinal)) continue;
    const freight = invoice.sacs.some((s) => s.ordinal === tax.sac_ordinal && s.treatment === "additive_freight");
    const parent = invoice.taxes.find((t) => t.sac_ordinal === null && t.type === tax.type);
    if (freight && parent)
      decisions.push({ sac_ordinal: tax.sac_ordinal, role: "included_breakdown", invoice_tax_ordinal: parent.ordinal, evidence_ref: "freight tax is part of the invoice tax" });
  }
  return invoice810Arithmetic(invoice, decisions);
}

function facts855(poa: Edi855, orders: Map<string, Order>): FactRow[] {
  const summary = summarize855(poa);
  const out: FactRow[] = [];
  for (const line of summary.lines) {
    const order = orders.get(poa.lines[line.line - 1]!.po_override ?? poa.po_number);
    if (!order) continue;
    out.push({
      order_id: order.id,
      isbn13: line.isbn13,
      // Copies shipping separately are still coming; the summary counts substitutes as cancelled too.
      shipping: line.qty_shipping + line.qty_separate,
      backordered: line.qty_backordered,
      cancelled: line.qty_cancelled - line.qty_substituted,
      substituted: line.qty_substituted,
      currency: summary.currency_raw,
    });
  }
  return out;
}

function facts856(asn: Edi856, orders: Map<string, Order>): FactRow[] {
  const out: FactRow[] = [];
  for (const item of asn.items) {
    const order = item.po_number ? orders.get(item.po_number) : undefined;
    if (order) out.push({ order_id: order.id, isbn13: item.isbn13, shipped: item.announced_qty ?? 0, currency: null });
  }
  return out;
}

function facts810(invoice: Edi810, orders: Map<string, Order>): FactRow[] {
  const out: FactRow[] = [];
  for (const line of invoice.lines) {
    const order = orders.get(line.po_references[0] ?? "");
    if (!order) continue;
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

/** An 855 that says exactly what the last one said adds nothing, however it was enveloped. */
function repeats855(ctx: TenantContext, rows: readonly FactRow[]): boolean {
  const key = (r: { isbn13: string | null; shipping?: number; backordered?: number; cancelled?: number; substituted?: number; currency: string | null }) =>
    [r.isbn13, r.shipping, r.backordered, r.cancelled, r.substituted, r.currency].join("|");
  const orderIds = [...new Set(rows.map((r) => r.order_id))];
  return orderIds.length > 0 && orderIds.every((id) => {
    const applied = ctx.sql.all<FactRow & { transaction_id: string; st01: string }>(
      "SELECT order_id, transaction_id, st01, isbn13, shipping, backordered, cancelled, substituted, currency FROM order_facts WHERE order_id = ?", id,
    ).filter((r) => r.st01 === "855");
    const latest = applied.reduce((max, r) => (r.transaction_id > max ? r.transaction_id : max), "");
    const before = applied.filter((r) => r.transaction_id === latest).map(key).sort().join(";");
    return before === rows.filter((r) => r.order_id === id).map(key).sort().join(";");
  });
}

const wireKey = (input: DocumentInput): string => `${input.partner.id}/${input.staged.key}`;

function alreadyApplied(ctx: TenantContext, input: DocumentInput, reference: string): boolean {
  if (ctx.sql.get("SELECT id FROM transactions WHERE wire_key = ? AND status = 'applied'", wireKey(input))) return true;
  if (input.staged.st01 !== "856") return false;
  return ctx.sql.get(
    "SELECT id FROM transactions WHERE partner_id = ? AND st01 = '856' AND reference = ? AND status = 'applied' AND st01 IN ('810', '856')",
    input.partner.id, reference,
  ) !== null;
}

/** What a document says, whatever its envelope, control numbers and delimiters. */
const contentOf = (staged: StagedTransaction, component: string): string => JSON.stringify(
  staged.transaction.segments.filter((s) => s.id !== "ST" && s.id !== "SE")
    .map((s) => [s.id, ...s.elements.map((e) => e.split(component))]),
);

interface Filed { id: string; file_id: string; wire_key: string; received_at: string }

// The last earlier file read for each incoming group, so one holding many invoices is staged once.
const earlierFiles = new WeakMap<StagedGroup, { file_id: string; contents: Map<string, string> }>();

function filedContent(ctx: TenantContext, input: DocumentInput, filed: Filed): string | undefined {
  let read = earlierFiles.get(input.group);
  if (read?.file_id !== filed.file_id) {
    const contents = new Map<string, string>();
    for (const g of stageInterchanges(readBytes(ctx.sql, filed.file_id)).groups)
      for (const t of g.transactions) contents.set(`${input.partner.id}/${t.key}`, contentOf(t, g.interchange.delimiters.component));
    read = { file_id: filed.file_id, contents };
    earlierFiles.set(input.group, read);
  }
  return read.contents.get(filed.wire_key);
}

/** Versions of this invoice since replaced, found through the orders the new document names. */
function earlierVersions(ctx: TenantContext, input: DocumentInput, reference: string, orders: Iterable<Order>): Filed[] {
  const out = new Map<string, Filed>();
  for (const order of orders)
    for (const row of ctx.sql.all<Filed>(
      `SELECT t.id, t.file_id, t.wire_key, t.received_at FROM transaction_orders o CROSS JOIN transactions t ON t.id = o.transaction_id
       WHERE o.order_id = ? AND t.st01 = '810' AND t.partner_id = ? AND t.reference = ? AND t.status = 'superseded'`,
      order.id, input.partner.id, reference,
    )) out.set(row.id, row);
  // Side by side, so each file is read once.
  return [...out.values()].sort((a, b) => (a.file_id < b.file_id ? -1 : 1));
}

/** Take a corrected invoice's predecessor out of the counts. Its document and file stay as the record. */
function retire(ctx: TenantContext, filed: Filed, orderIds: readonly string[], received_at: string): void {
  ctx.sql.run(
    "UPDATE transactions SET status = 'superseded', hold_reason = ? WHERE id = ?",
    `Replaced by a corrected version of this invoice received ${received_at.slice(0, 10)}.`, filed.id,
  );
  for (const order_id of orderIds) ctx.sql.run("DELETE FROM order_facts WHERE order_id = ? AND transaction_id = ?", order_id, filed.id);
  ctx.sql.run("DELETE FROM invoices WHERE transaction_id = ?", filed.id);
}

/** The one row every transaction gets, whatever became of it. */
export function recordTransaction(
  ctx: TenantContext, input: DocumentInput, result: DocumentResult,
  reference: string, poNumbers: readonly string[], findings: readonly Finding[],
): void {
  ctx.sql.run(
    `INSERT INTO transactions (id, file_id, partner_id, wire_key, st01, st02, gs06, status, hold_reason, reference, po_numbers, findings, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.transaction_id, input.file_id, input.partner.id, wireKey(input), input.staged.st01, input.staged.st02,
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
       net_numerator, net_denominator, list_numerator, list_denominator, currency)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    r.order_id, input.transaction_id, ordinal, input.staged.st01, r.isbn13, r.shipping ?? 0, r.backordered ?? 0, r.cancelled ?? 0,
    r.substituted ?? 0, r.shipped ?? 0, r.invoiced ?? 0, r.net?.numerator ?? null, r.net?.denominator ?? null,
    r.list?.numerator ?? null, r.list?.denominator ?? null, r.currency,
  ));
}

const PACK_KINDS: Record<string, string> = { S: "shipment", O: "order", T: "pallet", P: "carton", I: "item" };

function writeShipment(ctx: TenantContext, input: DocumentInput, asn: Edi856, orders: Map<string, Order>): void {
  const byId = new Map<string, AsnNode>();
  for (const node of asn.nodes) if (!byId.has(node.id)) byId.set(node.id, node);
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

function applyAck(ctx: TenantContext, input: DocumentInput, findings: Finding[], reference: string): DocumentResult {
  const value = input.staged.document.value as { group_control: string };
  const row = /^\d{1,9}$/.test(value.group_control)
    ? ctx.sql.get<{ id: string; sent_group: string }>(
      "SELECT id, sent_group FROM outbound WHERE partner_id = ? AND kind = '850' AND gs06 = ?", input.partner.id, Number(value.group_control))
    : null;
  const correlation = correlate997(input.staged, input.group.group, row ? [JSON.parse(row.sent_group) as SentGroup] : []);
  if (!row || !correlation.matched) {
    const result: DocumentResult = { status: "held", hold_reason: `This acknowledgement does not match an order file we sent. ${correlation.issues.join(" ")}` };
    recordTransaction(ctx, input, result, reference, [], findings);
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
  const orders = ctx.sql.all<Order & { st02: string | null }>("SELECT id, po_number, outbound_id, st02 FROM orders WHERE outbound_id = ?", row.id);
  const result: DocumentResult = { status: "applied", hold_reason: null };
  recordTransaction(ctx, input, result, reference, orders.map((o) => o.po_number), findings);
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
  const { findings, holds, reference } = documentFindings(staged);
  const orders = doc.type === "997" ? new Map<string, Order>() : knownOrders(ctx, partner, staged.po_references);
  const finish = (status: TransactionStatus, hold_reason: string | null, notes: readonly Finding[] = []): DocumentResult => {
    const result = { status, hold_reason };
    recordTransaction(ctx, input, result, reference, staged.po_references, [...findings, ...notes]);
    linkOrders(ctx, input.transaction_id, orders.values());
    // A held invoice is still listed, so it is not forgotten.
    if (status === "held" && doc.type === "810") writeInvoice(ctx, input, doc.value, true);
    return result;
  };

  if (staged.syntax_errors.length || input.group.syntax_errors.length) return finish("held", DAMAGED);
  // The applied invoice with this number. Different content under it is a correction.
  const filed = doc.type !== "810" ? null : ctx.sql.get<Filed>(
    "SELECT id, file_id, wire_key, received_at FROM transactions WHERE partner_id = ? AND st01 = '810' AND reference = ? AND status = 'applied' AND st01 IN ('810', '856')",
    partner.id, reference,
  );
  const content = filed ? contentOf(staged, input.group.interchange.delimiters.component) : "";
  const wired = filed ? ctx.sql.get<{ id: string }>("SELECT id FROM transactions WHERE wire_key = ? AND status = 'applied'", wireKey(input)) : null;
  const repeated = filed
    ? (wired !== null && wired.id !== filed.id) || filedContent(ctx, input, filed) === content
    : alreadyApplied(ctx, input, reference);
  if (repeated) return finish("superseded", "This repeats a document that is already filed. Nothing to do.");
  if (doc.type === "997") return applyAck(ctx, input, findings, reference);
  if (doc.type === "850") return finish("held", "This is a purchase order sent to the store, which is not filed. Dismiss it, and tell the sender if it was a mistake.");
  if (doc.type === "unsupported") return finish("held", `Document type ${staged.st01} is not one the store uses. Ask the supplier what it is, then dismiss it.`);
  if (doc.type === "810" && doc.value.route === "paper_evidence")
    return finish("held", "This is a credit or debit memo. Record it by hand in your books, then dismiss it.");
  if (!orders.size)
    return finish("held", `No sent order from this supplier matches PO ${staged.po_references.join(", ") || "(none named)"}. Check the PO number with them.`);

  for (const order of orders.values()) proveDelivery(ctx, order.outbound_id);

  let replaced: string[] = [];
  let doubt: string | null = null;
  const notes: Finding[] = [];
  if (filed) {
    const earlier = earlierVersions(ctx, input, reference, orders.values());
    replaced = ctx.sql.all<{ order_id: string }>("SELECT order_id FROM transaction_orders WHERE transaction_id = ?", filed.id).map((r) => r.order_id);
    if (earlier.some((v) => filedContent(ctx, input, v) === content))
      doubt = `This is an earlier version of invoice ${reference}, which has since been corrected. Dismiss it, unless the supplier says it should count again.`;
    else if (![...orders.values()].some((o) => replaced.includes(o.id)))
      doubt = `Invoice ${reference} is already filed for a different order. Ask the supplier whether this corrects it or reuses the number, then accept it to replace the filed one, or dismiss it.`;
    const first = earlier.reduce((min, v) => (v.received_at < min ? v.received_at : min), filed.received_at);
    notes.push({
      severity: "warning", code: "INVOICE_REVISED", offset: null,
      message: `This corrects invoice ${reference}, first filed ${first.slice(0, 10)}. The earlier version no longer counts. If you already paid it, settle the difference with the supplier.`,
    });
  }
  // Both reasons are given: accepting the document settles both.
  if (!input.accept && (holds || doubt)) return finish("held", [doubt, holds ? contentReason(findings) : null].filter(Boolean).join(" "));

  const rows = doc.type === "855" ? facts855(doc.value, orders)
    : doc.type === "856" ? facts856(doc.value, orders)
    : facts810(doc.value, orders);
  if (doc.type === "855" && repeats855(ctx, rows)) return finish("superseded", "This says the same as the acknowledgement already filed. Nothing to do.");

  if (filed) retire(ctx, filed, replaced, input.received_at);
  const result = finish("applied", null, notes);
  writeFacts(ctx, input, rows);
  if (doc.type === "856") writeShipment(ctx, input, doc.value, orders);
  if (doc.type === "810") writeInvoice(ctx, input, doc.value, false);
  for (const id of new Set([...replaced, ...[...orders.values()].map((o) => o.id)])) recomputeOrder(ctx, id);
  if (doc.type === "810") refreshInvoiceMatch(ctx, input.transaction_id);
  return result;
}
