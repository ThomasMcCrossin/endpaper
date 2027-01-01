// Canadian CBISAC 004010 810 invoice evidence. Pure; never a payable or stock command.
import { isbn10to13, isValidIsbn10, isValidIsbn13 } from "./isbn.ts";
import { isX12Date, type X12Finding, type X12Transaction } from "./x12.ts";

/** JSON-safe exact rational in dollars. No binary floating point enters money arithmetic. */
export interface Exact810 { numerator: string; denominator: string }
const gcd = (a: bigint, b: bigint): bigint => b === 0n ? a : gcd(b, a % b);
const rational = (n: bigint, d = 1n): Exact810 => {
  const g = gcd(n < 0n ? -n : n, d);
  return { numerator: String(n / g), denominator: String(d / g) };
};
export function decimal810(raw: string, maxLength = 17): Exact810 | null {
  if (raw.length > maxLength || !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw)) return null;
  const [whole, frac = ""] = raw.split(".");
  return rational(BigInt((whole || "0") + frac), 10n ** BigInt(frac.length));
}
export const add810 = (a: Exact810, b: Exact810): Exact810 => rational(BigInt(a.numerator) * BigInt(b.denominator) + BigInt(b.numerator) * BigInt(a.denominator), BigInt(a.denominator) * BigInt(b.denominator));
export const multiply810 = (a: Exact810, b: Exact810): Exact810 => rational(BigInt(a.numerator) * BigInt(b.numerator), BigInt(a.denominator) * BigInt(b.denominator));
/** Half-up, once at the extension boundary; signed so residuals remain exact. */
export function roundedCents810(a: Exact810): string {
  const n = BigInt(a.numerator) * 100n, d = BigInt(a.denominator);
  return String(n < 0n ? -((-n * 2n + d) / (2n * d)) : (n * 2n + d) / (2n * d));
}
const equal = (a: Exact810, b: Exact810) => a.numerator === b.numerator && a.denominator === b.denominator;
const integer = (v: string, length: number): string | null => new RegExp(`^\\d{1,${length}}$`).test(v) ? String(BigInt(v)) : null;
const cents = (v: string): string | null => integer(v, 15);
const explicitCents = (v: string): string | null => {
  const r = decimal810(v, 15);
  return r && (BigInt(r.numerator) * 100n) % BigInt(r.denominator) === 0n ? String(BigInt(r.numerator) * 100n / BigInt(r.denominator)) : null;
};
const reference = (v: string) => /^[\x21-\x7e](?:[\x20-\x7e]{0,20}[\x21-\x7e])?$/.test(v);
/** Whether IT104 is the exact product rounded half-up to IT104's own decimals, never fewer than two. */
function agreesWithProduct(net: Exact810, netRaw: string, product: Exact810): boolean {
  const scale = 10n ** BigInt(Math.max(2, netRaw.split(".")[1]?.length ?? 0));
  const n = BigInt(product.numerator) * scale, d = BigInt(product.denominator);
  return equal(net, rational((n * 2n + d) / (2n * d), scale));
}

const MAX_FINDINGS = 200;
/** Keeps the list bounded while always preserving TOO_MANY_LINES so callers know the invoice was truncated. */
function report(findings: X12Finding[], finding: X12Finding): void {
  if (findings.length < MAX_FINDINGS - 1) findings.push(finding);
  else if (findings.length === MAX_FINDINGS - 1) {
    findings.push(finding.code === "TOO_MANY_LINES"
      ? finding
      : { severity: "error", code: "TOO_MANY_ISSUES", message: "There are more problems than are listed here. The invoice is held; check the original file.", offset: finding.offset });
  } else if (finding.code === "TOO_MANY_LINES") {
    findings[MAX_FINDINGS - 2] = finding;
  }
}

export interface Edi810Line {
  ordinal: number; line_no: string; quantity_raw: string; quantity: string | null; uom: string;
  ids: { qualifier: string; id: string }[]; isbn13: string | null; po_references: string[];
  net_raw: string; net_qualifier: string; net: Exact810 | null;
  ctp: { elements: string[]; list_raw: string; multiplier_raw: string; list: Exact810 | null; multiplier: Exact810 | null } | null;
  extension: Exact810 | null; rounded_extension_cents: string | null; description: string;
}
export interface Edi810Sac {
  ordinal: number; line_ordinal: number | null; elements: string[]; indicator: string; code: string;
  amount_cents: string | null; treatment: "additive_freight" | "unresolved";
}
export interface Edi810Tax {
  ordinal: number; sac_ordinal: number | null; elements: string[]; type: string; amount_cents: string | null;
  coverage: "invoice_total" | "unresolved_sac_tax";
}
export interface Edi810 {
  invoice_number: string; invoice_date: string; default_po: string; transaction_type: string; purpose: string;
  currency: string | null; parties: Record<string, { name: string; qualifier: string; id: string }>;
  references: { qualifier: string; value: string; elements: string[] }[];
  terms: string[][]; dates: string[][]; carriers: string[][]; shipment_totals: string[][];
  lines: Edi810Line[]; sacs: Edi810Sac[]; taxes: Edi810Tax[];
  total_cents: string | null; ctt_lines: string | null; ctt_units: string | null;
  route: "invoice_review" | "paper_evidence"; findings: X12Finding[];
  // Every decoded segment and original byte offset, including unsupported fields, is retained.
  evidence: { id: string; elements: string[]; start: number; end: number }[];
}

const used: Record<string, number[]> = { ST: [1,2], SE: [1,2], BIG: [1,2,4,7,8], CUR: [1,2], N1: [1,2,3,4], REF: [1,2], ITD: [1,2,7], DTM: [1,2], CTP: [2,3,6,7], PID: [1,5], TDS: [1], TXI: [1,2], CAD: [1,5], ISS: [1,2,3,4], CTT: [1,2] };

/** Parses one framed transaction. Ingress must validate envelope, source bytes and locator too. */
export function parse810(tx: X12Transaction): Edi810 {
  const out: Edi810 = { invoice_number: "", invoice_date: "", default_po: "", transaction_type: "", purpose: "", currency: null, parties: {}, references: [], terms: [], dates: [], carriers: [], shipment_totals: [], lines: [], sacs: [], taxes: [], total_cents: null, ctt_lines: null, ctt_units: null, route: "invoice_review", findings: [], evidence: [] };
  const err = (code: string, message: string, offset: number | null = null) => report(out.findings, { severity: "error", code, message, offset });
  let line: Edi810Line | null = null, sac: Edi810Sac | null = null;
  let big = 0, cur = 0, tds = 0, ctt = 0;
  const taxCoverage = new Set<string>(), sacCoverage = new Set<string>();
  const decode = (v: string): string => {
    try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(v, c => c.charCodeAt(0))); }
    catch { err("ENCODING", "Invalid UTF-8; original bytes require manual handling."); return v; }
  };
  if (tx.st01 !== "810") err("NOT_810", "Transaction is not an 810.");
  for (const seg of tx.segments) {
    const elements = seg.elements.map(decode), e = (n: number) => elements[n - 1] ?? "";
    out.evidence.push({ id: seg.id, elements, start: seg.start, end: seg.end });
    // Populated fields outside the ratified map are evidence, never silently applied terms.

    const mapped = used[seg.id];
    if (mapped && elements.some((v,i) => v !== "" && !mapped.includes(i+1))) err("UNMAPPED_ELEMENT", `${seg.id} has populated fields outside the supported map.`, seg.start);
    if (seg.id === "IT1" && elements.slice(13).some(v => v !== "")) err("UNMAPPED_ELEMENT", "IT1 has unsupported extra identifiers/fields.", seg.start);
    if (seg.id === "SAC" && elements.some((v,i) => v !== "" && ![0,1,4,11].includes(i))) err("SAC_TREATMENT", "Extended SAC terms require manual handling.", seg.start);
    if (ctt && seg.id !== "SE") err("CTT_POSITION", "Only SE may follow CTT.", seg.start);
    if (!["ST", "BIG", "SE"].includes(seg.id) && !big) err("BIG_POSITION", "BIG must precede invoice facts.", seg.start);
    const header = () => { if (line || tds || ctt) err("HEADER_POSITION", `${seg.id} is outside the header.`, seg.start); };
    switch (seg.id) {
      case "ST": case "SE": break;
      case "BIG":
        if (++big !== 1 || out.lines.length || tds) { err("BIG_REPEATED", "Repeated or misplaced BIG.", seg.start); break; }
        out.invoice_date = e(1); out.invoice_number = e(2); out.default_po = e(4); out.transaction_type = e(7); out.purpose = e(8);
        if (!reference(e(2)) || (e(4) && !reference(e(4)))) err("REFERENCE", "Invoice/PO reference is not 1–22 printable ASCII characters.", seg.start);
        if (!isX12Date(e(1))) err("DATE", "Invalid invoice date.", seg.start);
        // BIG07/08 are unused in the ratified Canadian table. Only a plain product invoice (BIG07 empty
        // or PR, BIG08 empty or 00) is billed; any other code may be a credit and is never a positive bill.
        if (!["", "PR"].includes(e(7)) || !["", "00"].includes(e(8))) out.route = "paper_evidence";
        if (elements.slice(6).some(v => v !== "")) err("PURPOSE", "Nonstandard invoice purpose/type; retain as held evidence.", seg.start);
        break;
      case "CUR":
        header(); if (++cur !== 1) { err("CUR_REPEATED", "More than one currency.", seg.start); break; }
        out.currency = e(2) || null;
        if (!["SE", "BY"].includes(e(1)) || !["CAD", "USD"].includes(e(2))) err("CURRENCY", "Missing/unsupported currency.", seg.start);
        break;
      case "N1":
        header(); if (Object.hasOwn(out.parties, e(1))) { err("PARTY_REPEATED", "Repeated party role.", seg.start); break; }
        if (!["BT", "ST", "VN"].includes(e(1))) { err("PARTY_ROLE", "Unsupported party role.", seg.start); break; }
        out.parties[e(1)] = { name: e(2), qualifier: e(3), id: e(4) }; break;
      case "REF": header(); out.references.push({ qualifier: e(1), value: e(2), elements }); if (!e(2)) err("REF", "Reference value is missing.", seg.start); break;
      case "ITD": header(); out.terms.push(elements); if (e(1) !== "01" || e(2) !== "3" || integer(e(7), 3) === null || elements.some((v, i) => v && ![0,1,6].includes(i))) err("TERMS", "Terms need manual interpretation.", seg.start); break;
      case "DTM":
        header(); out.dates.push(elements);
        if (e(1) !== "011") err("DATE_QUALIFIER", "Unsupported DTM qualifier; retain for review.", seg.start);
        if (!isX12Date(e(2))) err("DATE", "Invalid shipped date.", seg.start);
        break;
      case "IT1": {
        if (tds) err("IT1_POSITION", "Invoice line follows summary.", seg.start);
        if (out.lines.length === 2000) { err("TOO_MANY_LINES", "More than 2,000 invoice lines.", seg.start); return out; }
        sac = null;
        const ids: Edi810Line["ids"] = [];
        for (let n = 6; n <= elements.length; n += 2) {
          if (!e(n) || !e(n+1)) { err("ID_PAIR", "Half-empty item identifier pair.", seg.start); continue; }
          ids.push({ qualifier: e(n), id: e(n+1) });
        }
        const books = new Set<string>();
        for (const id of ids) {
          const normalized = id.qualifier === "IB" && isValidIsbn10(id.id) ? isbn10to13(id.id) : id.qualifier === "EN" && isValidIsbn13(id.id) ? id.id : id.qualifier === "UK" && /^0\d{13}$/.test(id.id) && isValidIsbn13(id.id.slice(1)) ? id.id.slice(1) : null;
          if (normalized) books.add(normalized);
          else if (!["PO", "VN", "MG"].includes(id.qualifier)) err("ITEM_ID", "Invalid or unsupported item identifier; review identity.", seg.start);
        }
        const pos = ids.filter(id => id.qualifier === "PO").map(id => id.id);
        if (pos.some(po => !reference(po)) || new Set(pos).size > 1) err("LINE_PO", "Invalid or conflicting line PO references.", seg.start);
        line = { ordinal: out.lines.length + 1, line_no: e(1), quantity_raw: e(2), quantity: integer(e(2), 10), uom: e(3), ids, isbn13: books.size === 1 ? [...books][0]! : null, po_references: pos.length ? pos : out.default_po ? [out.default_po] : [], net_raw: e(4), net_qualifier: e(5), net: e(5) === "NT" ? decimal810(e(4)) : null, ctp: null, extension: null, rounded_extension_cents: null, description: "" };
        if (!reference(e(1)) || e(1).length > 20) err("LINE_NUMBER", "Invalid line number.", seg.start);
        if (!line.isbn13) err("ITEM_ID", "No unambiguous supported ISBN.", seg.start);
        if (!line.quantity || BigInt(line.quantity) === 0n) err("QUANTITY", "Missing/unsupported positive whole-copy quantity.", seg.start);
        if (!["EA", "UN"].includes(line.uom)) err("UOM", "Unsupported unit; no pack conversion is inferred.", seg.start);
        if ((e(4) && !line.net) || (e(5) && e(5) !== "NT")) err("NET_PRICE", "Unreadable/non-net IT1 price.", seg.start);
        if (!line.po_references.length) err("PO_MISSING", "Line needs a reviewed PO/reference decision.", seg.start);
        out.lines.push(line); break;
      }
      case "CTP":
        if (!line || tds || line.ctp) { err("CTP_POSITION", "CTP is repeated or outside a line.", seg.start); break; }
        line.ctp = { elements, list_raw: e(3), multiplier_raw: e(7), list: decimal810(e(3)), multiplier: decimal810(e(7), 10) };
        if (e(2) !== "SLP" || e(6) !== "DIS" || !line.ctp.list || !line.ctp.multiplier || (line.ctp.multiplier && BigInt(line.ctp.multiplier.numerator) > BigInt(line.ctp.multiplier.denominator))) err("CTP", "Missing/unsupported list price or discount multiplier.", seg.start);
        break;
      case "PID":
        if (!line || tds || line.description || e(1) !== "F") err("PID", "Repeated/misplaced/unsupported description.", seg.start);
        else line.description = e(5); break;
      case "TDS":
        line = null; sac = null;
        if (++tds !== 1) { err("TDS_REPEATED", "Repeated invoice total.", seg.start); break; }
        out.total_cents = cents(e(1)); if (out.total_cents === null) err("TDS", "Invoice total must be implied integer cents.", seg.start); break;
      case "TXI": {
        if (!tds) err("TXI_POSITION", "Tax precedes invoice summary.", seg.start);
        const tax: Edi810Tax = { ordinal: out.taxes.length + 1, sac_ordinal: sac?.ordinal ?? null, elements, type: e(1), amount_cents: explicitCents(e(2)), coverage: sac ? "unresolved_sac_tax" : "invoice_total" };
        if (!["GS", "SP"].includes(tax.type) || tax.amount_cents === null) err("TAX", "Missing/unsupported tax type or exact decimal amount.", seg.start);
        const taxKey = `${tax.sac_ordinal}/${tax.type}`;
        if (taxCoverage.has(taxKey)) err("TAX_REPEATED", "Repeated tax coverage; do not sum duplicate representations.", seg.start);
        taxCoverage.add(taxKey);
        out.taxes.push(tax); break;
      }
      case "SAC":
        sac = { ordinal: out.sacs.length + 1, line_ordinal: line?.ordinal ?? null, elements, indicator: e(1), code: e(2), amount_cents: cents(e(5)), treatment: tds && e(1) === "C" && e(2) === "G830" && e(12) === "06" ? "additive_freight" : "unresolved" };
        if (sac.amount_cents === null) err("SAC_AMOUNT", "SAC amount must be implied integer cents.", seg.start);
        if (sac.treatment === "unresolved") err("SAC_TREATMENT", "Allowance/charge/informational treatment needs review; never subtract a discount twice.", seg.start);
        const sacKey = `${sac.line_ordinal}/${sac.code}`;
        if (sacCoverage.has(sacKey)) err("SAC_REPEATED", "Repeated charge/allowance coverage needs manual resolution.", seg.start);
        sacCoverage.add(sacKey);
        out.sacs.push(sac); break;
      case "CAD": if (!tds) err("CAD_POSITION", "Carrier outside summary.", seg.start); sac = null; out.carriers.push(elements); break;
      case "ISS": if (!tds) err("ISS_POSITION", "Shipping total outside summary.", seg.start); sac = null; out.shipment_totals.push(elements); break;
      case "CTT":
        sac = null; line = null;
        if (++ctt !== 1 || !tds) err("CTT_POSITION", "Repeated/misplaced CTT.", seg.start);
        out.ctt_lines = integer(e(1), 6); out.ctt_units = integer(e(2), 10); break;
      default: err("UNSUPPORTED_SEGMENT", `Unsupported ${seg.id}; original evidence retained.`, seg.start);
    }
  }
  if (big !== 1 || cur !== 1 || tds !== 1 || ctt !== 1 || !out.lines.length) err("REQUIRED", "BIG, CUR, lines, TDS and CTT are required.");
  for (const role of ["BT", "ST", "VN"]) if (!out.parties[role]) err("PARTY_MISSING", `Missing ${role}.`);
  if (!out.taxes.some(t => t.coverage === "invoice_total" && t.type === "GS")) err("TAX_MISSING", "No stated invoice GST/HST; no zero or retail-tax default is inferred.");
  const gstSacs = new Set(out.taxes.filter(t => t.type === "GS").map(t => t.sac_ordinal));
  for (const s of out.sacs) if (s.code === "G830" && !gstSacs.has(s.ordinal)) err("FREIGHT_TAX_MISSING", "Freight SAC needs its own stated tax evidence.");
  for (const l of out.lines) {
    const ctpNet = l.ctp?.list && l.ctp?.multiplier ? multiply810(l.ctp.list, l.ctp.multiplier) : null;
    if (!ctpNet) err("COST_MISSING", `Line ${l.ordinal}: mandatory CTP price/discount is incomplete.`);
    if (ctpNet && l.net && !agreesWithProduct(l.net, l.net_raw, ctpNet)) err("PRICE_CONFLICT", `Line ${l.ordinal}: IT1 net disagrees with CTP list × multiplier.`);
    // Explicit IT1 wins as evidence, but disagreement holds. Never replace a malformed IT1 with CTP.
    const net = l.net_raw ? l.net : ctpNet;
    if (net && l.quantity !== null) { l.extension = multiply810(net, rational(BigInt(l.quantity))); l.rounded_extension_cents = roundedCents810(l.extension); }
    else err("COST_MISSING", `Line ${l.ordinal}: no exact extension.`);
  }
  if (out.ctt_lines !== String(out.lines.length) || out.ctt_units === null || out.lines.some(l => l.quantity === null) || out.ctt_units !== String(out.lines.reduce((n,l) => n + BigInt(l.quantity ?? "0"), 0n))) err("CTT", "Declared line/unit totals do not match details.");
  return out;
}

export interface Edi810TaxDecision { sac_ordinal: number; role: "included_breakdown" | "additive"; invoice_tax_ordinal?: number; evidence_ref: string }
export interface Edi810Arithmetic {
  ready_for_review: boolean; calculated_cents: string | null; declared_cents: string | null;
  residual_cents: string | null; exact_line_total: Exact810 | null; findings: X12Finding[];
}
/** Explicit source-backed coverage decisions are review inputs, never inferred from a matching sum. */
export function invoice810Arithmetic(invoice: Edi810, decisions: Edi810TaxDecision[] = []): Edi810Arithmetic {
  const findings = [...invoice.findings];
  const err = (code: string, message: string) => report(findings, { severity: "error", code, message, offset: null });
  let total = 0n, exact = rational(0n), complete = true;
  for (const l of invoice.lines) {
    if (!l.extension || l.rounded_extension_cents === null) complete = false;
    else { exact = add810(exact, l.extension); total += BigInt(l.rounded_extension_cents); }
  }
  for (const s of invoice.sacs) {
    if (s.amount_cents === null || s.treatment === "unresolved") complete = false;
    else total += BigInt(s.amount_cents);
  }
  for (const t of invoice.taxes.filter(t => t.coverage === "invoice_total")) {
    if (t.amount_cents === null) complete = false; else total += BigInt(t.amount_cents);
  }
  // Indexed once, so a document with many charges is still checked in linear time.
  const bySac = new Map<number | null, Edi810TaxDecision[]>();
  for (const d of decisions) {
    const same = bySac.get(d.sac_ordinal);
    if (same) same.push(d); else bySac.set(d.sac_ordinal, [d]);
  }
  const invoiceTaxes = new Map<string, Edi810Tax>();
  const taxSacs = new Set<number | null>();
  for (const t of invoice.taxes) {
    taxSacs.add(t.sac_ordinal);
    const key = `${t.ordinal}/${t.type}`;
    if (t.coverage === "invoice_total" && t.amount_cents !== null && !invoiceTaxes.has(key)) invoiceTaxes.set(key, t);
  }
  const parents = new Map<number, bigint>();
  for (const t of invoice.taxes.filter(t => t.coverage === "unresolved_sac_tax")) {
    const choices = bySac.get(t.sac_ordinal) ?? [];
    const d = choices[0];
    if (choices.length !== 1 || !d?.evidence_ref.trim() || t.amount_cents === null) { err("TAX_COVERAGE", "SAC tax coverage needs one explicit sourced decision."); complete = false; continue; }
    if (d.role === "additive") total += BigInt(t.amount_cents);
    else {
      const p = invoiceTaxes.get(`${d.invoice_tax_ordinal}/${t.type}`);
      if (!p) { err("TAX_PARENT", "Included tax must name an additive invoice tax of the same type."); complete = false; continue; }
      const sum = (parents.get(p.ordinal) ?? 0n) + BigInt(t.amount_cents);
      parents.set(p.ordinal, sum);
      if (sum > BigInt(p.amount_cents!)) { err("TAX_OVERLAP", "Included breakdowns exceed their invoice tax coverage."); complete = false; }
    }
  }
  if (decisions.some(d => !taxSacs.has(d.sac_ordinal))) err("TAX_DECISION", "Coverage decision does not name a SAC tax.");
  const declared = invoice.total_cents;
  const residual = complete && declared !== null ? String(BigInt(declared) - total) : null;
  if (residual !== null && residual !== "0") err("ROUNDING_RESIDUAL", "Declared total differs from independently rounded extensions; explicit review required.");
  return { ready_for_review: complete && residual === "0" && invoice.route === "invoice_review" && !findings.some(f => f.severity === "error"), calculated_cents: complete ? String(total) : null, declared_cents: declared, residual_cents: residual, exact_line_total: complete ? exact : null, findings };
}
