// CBISAC 004010 855 purchase order acknowledgement (POA) parsing and summary. Pure: no I/O.
//
// An 855 is the supplier's statement about an order: what it will ship, owe later or cancel. It is
// never a receipt. Lines are matched by ISBN, not by PO101 (line numbers are only meaningful inside
// one transaction set).
import { isbn10to13, isValidIsbn10, isValidIsbn13 } from "./isbn.ts";
import { CBISAC_ACK_CODES, CREDIT_HOLD_CODES, CBISAC_DRAFT_ACK_CODES, type AckEffect } from "./ack-codes.ts";
import { inboundUsageAccepted, isValidSan, x12ToCents, type X12Finding, type X12Group, type X12Interchange, type X12Segment, type X12Transaction } from "./x12.ts";

export const EDI_855_ADAPTER = "x12-855-cbisac4010/6";

export interface Edi855Ack {
  status: string; // ACK01: IA, IB or IR
  qty: number | null;
  uom: string;
  date_qualifier: string; // 067 delivery, 068 ship
  date: string;
  // Normalized to the PO1 vocabulary (IB/EN/UK); `wire` keeps ACK07/09 as sent (AI/RR/SR).
  substitutes: { qualifier: string; wire: string; id: string }[];
  code: string; // ACK29 as sent
  cbisac: boolean; // ACK27/28 are BI/ACK, so `code` has its CBISAC meaning
  list: string; // ACK27/ACK28 as sent
  meaning: string | null;
  effect: AckEffect | null; // null: no status this reader can apply, so the document is held
}

export interface Edi855Line {
  segment_index: number; // position of PO1 within the transaction, 1-based from ST
  line_no: string;
  qty_ordered: number | null;
  uom: string;
  price_cents: number | null;
  price_raw: string;
  price_qualifier: string; // NT net, SR suggested list
  ids: { qualifier: string; id: string }[];
  isbn13: string | null;
  po_override: string | null;
  list_cents: number | null;
  list_raw: string; // CTP03 as sent; set but unreadable when list_cents is null
  ctp: { slp: string; price: string; dis: string; multiplier: string } | null; // CTP02/03/06/07 as sent
  discount_multiplier: string | null;
  description: string;
  acks: Edi855Ack[];
  schedules: { qty: number | null; uom: string; ship_from: string; date_qualifier: string; date: string }[];
  raw: string; // PO1 alone
  segments: string[]; // PO1 and every segment after it up to the next PO1 or CTT, decoded and uncut
}

export interface Edi855 {
  purpose: string; // BAK01: 00 original, 04 change
  ack_type: string; // BAK02: AC complete, AE exception
  po_number: string;
  po_date: string;
  reference: string; // BAK06
  reference_id: string; // BAK08
  ack_date: string; // BAK09
  currency: string | null;
  parties: Record<string, { name: string; qualifier: string; id: string }>;
  lines: Edi855Line[];
  ctt_lines: number | null;
  ctt_units: number | null;
  findings: X12Finding[];
}

const SUBSTITUTION_CODES = ["IS", "AN", "BC"];
const MAX_LINES = 2000; // line count limit for one acknowledgement
const present = (v: string) => v.trim() !== "";
// What ACK01 alone means, for a line that sends no detailed status (ACK29).
const ACK01_EFFECT: ReadonlyMap<string, AckEffect> = new Map<string, AckEffect>([["IA", "shipping"], ["IB", "backordered"], ["IR", "cancelled"]]);
const ISBN_QUALIFIERS = ["IB", "EN", "UK"];
const UNITS = ["UN", "EA"]; // the 855's only units: one copy each
// CBISAC ACK07/09 name a substitute in their own codes: AI ISBN-10, RR ISBN-13/EAN, SR EAN/UCC-14.
const ACK_ID_QUALIFIER: Record<string, string> = { AI: "IB", RR: "EN", SR: "UK" };

/**
 * Element text from the byte-per-character (latin1) parse. Offsets stay byte offsets; text is read
 * as UTF-8, the single encoding accepted. Bytes that are not UTF-8 are kept as Latin-1 and
 * reported, never silently re-encoded.
 */
function elementText(s: string, bad: () => void): string {
  if (!/[\x80-\xff]/.test(s)) return s;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(s, (c) => c.charCodeAt(0)));
  } catch {
    bad();
    return s;
  }
}

// A purchase order number as the 850 sent it: printable ASCII, BAK03's 1-22 characters.
const goodPo = (v: string) => /^[\x21-\x7e](?:[\x20-\x7e]{0,20}[\x21-\x7e])?$/.test(v);

// Statuses whose quantities already say shipping in full: nothing more to report.
const PLAIN_ACK = ["AC", "IA", "AS"];

const num = (v: string): number | null => (/^\d{1,15}$/.test(v) ? Number(v) : null);

export function parse855(tx: X12Transaction, element = "*"): Edi855 {
  const findings: X12Finding[] = [];
  const warn = (code: string, message: string, seg: X12Segment | null) => findings.push({ severity: "warning", code, message, offset: seg?.start ?? null });
  const err = (code: string, message: string, seg: X12Segment | null) => findings.push({ severity: "error", code, message, offset: seg?.start ?? null });
  const out: Edi855 = { purpose: "", ack_type: "", po_number: "", po_date: "", reference: "", reference_id: "", ack_date: "", currency: null, parties: {}, lines: [], ctt_lines: null, ctt_units: null, findings };
  if (tx.st01 !== "855") err("NOT_855", `Transaction is ${tx.st01}, not 855.`, tx.segments[0] ?? null);
  let line: Edi855Line | null = null;
  let sawBak = false;
  let badText = false;
  let sawCur = false;
  let sawCtt = false;
  const text = (v: string) => elementText(v, () => { badText = true; });
  for (let index = 0; index < tx.segments.length; index++) {
    const seg = tx.segments[index]!;
    // Every element is read as UTF-8 (a byte-order mark is kept, never stripped into a valid id)
    // text, references and identifiers as much as names: a multi-byte character never contains a
    // delimiter, so each element decodes alone. Structural checks run on the decoded value, and a
    // non-ASCII character fails each of them exactly as its bytes would.
    const e = (n: number) => text(seg.elements[n - 1] ?? "");
    // CTT closes the detail: after it, only SE.
    if (sawCtt && seg.id !== "SE" && seg.id !== "CTT") err("CTT_POSITION", `${seg.id} comes after CTT; the acknowledgement is held.`, seg);
    // A line's evidence is every segment it owns, so review sees its ACK, CTP, PID and SCH as sent.
    if (seg.id === "CTT" || seg.id === "SE") line = null;
    else if (line && seg.id !== "PO1") line.segments.push(text([seg.id, ...seg.elements].join(element)));
    switch (seg.id) {
      case "BAK":
        // One BAK, ahead of the lines: a second one never replaces the PO this document is about.
        if (sawBak) { err("BAK_REPEATED", `A second BAK (PO ${e(3).trim() || "-"}) follows the first; the acknowledgement is held.`, seg); break; }
        if (out.lines.length) err("BAK_POSITION", "BAK comes after the lines; the acknowledgement is held.", seg);
        sawBak = true;
        // Checked as sent: nothing is trimmed into agreement.
        if (!goodPo(e(3))) err("BAK03", `BAK03 '${cut(e(3), 40)}' is not a 1-22 character ASCII purchase order number; the acknowledgement is held.`, seg);
        Object.assign(out, { purpose: e(1), ack_type: e(2), po_number: e(3), po_date: e(4), reference: e(6), reference_id: e(8), ack_date: e(9) });
        if (!["00", "04"].includes(e(1))) err("BAK01", `BAK01 '${e(1)}' is neither 00 original nor 04 change.`, seg);
        if (!["AC", "AE"].includes(e(2))) err("BAK02", `BAK02 '${e(2)}' is neither AC complete nor AE exception.`, seg);
        if (e(1) === "00" && e(2) === "AE") warn("BAK02", "An exception acknowledgement (AE) is only valid on a follow-up 855.", seg);
        break;
      case "CUR":
        // One currency, before the lines: a second never re-denominates the prices already read.
        if (sawCur || out.lines.length) { err("CUR_REPEATED", `A ${sawCur ? "second " : ""}CUR (${e(2) || "-"}) ${out.lines.length ? "after the lines" : ""}; the acknowledgement is held.`, seg); break; }
        sawCur = true;
        out.currency = e(2) || null;
        break;
      case "N1":
        if (out.parties[e(1)]) { err("N1_REPEATED", `A second N1 ${e(1)}; the acknowledgement is held.`, seg); break; }
        out.parties[e(1)] = { name: e(2), qualifier: e(3), id: e(4) };
        break;
      case "PO1": {
        if (out.lines.length === MAX_LINES) {
          if (badText) warn("TEXT_ENCODING", "Some text is not UTF-8; it is shown as Latin-1. The original bytes are kept.", null);
          err("TOO_MANY_LINES", `The acknowledgement has more than ${MAX_LINES} lines; the limit is ${MAX_LINES}, so lines after ${MAX_LINES} were not read and it is held.`, seg);
          return out;
        }
        const ids: { qualifier: string; id: string }[] = [];
        for (let i = 6; i <= seg.elements.length; i += 2) {
          if (present(e(i)) && present(e(i + 1))) ids.push({ qualifier: e(i), id: e(i + 1) });
          else if (e(i) || e(i + 1)) err("ID_PAIR", `Line ${e(1)}: PO1${String(i).padStart(2, "0")}/${String(i + 1).padStart(2, "0")} is half sent ('${e(i)}', '${e(i + 1)}'); the acknowledgement is held.`, seg);
        }
        // Every PO override must be a whole PO number; more than one must agree.
        const pos = ids.filter((x) => x.qualifier === "PO").map((x) => x.id);
        for (const po of pos) if (!goodPo(po)) err("PO_OVERRIDE", `Line ${e(1)}: PO override '${cut(po, 40)}' is not a 1-22 character ASCII PO number.`, seg);
        if (new Set(pos).size > 1) err("MULTI_PO", `Line ${e(1)}: PO overrides disagree (${[...new Set(pos)].join(", ")}); the acknowledgement is held.`, seg);
        // Every ISBN-bearing identifier must name the same book; two books on one line is never resolved by a preference.
        for (const x of ids) if (ISBN_QUALIFIERS.includes(x.qualifier) && !pickIsbn13([x]))
          err("ID_INVALID", `Line ${e(1)}: ${x.qualifier} '${cut(x.id, 40)}' is not a valid identifier for its qualifier; the acknowledgement is held.`, seg);
        const books = isbnsOf(ids);
        if (books.size > 1) err("ID_CONFLICT", `Line ${e(1)}: its identifiers name different books (${[...books].join(", ")}); the acknowledgement is held.`, seg);
        const isbn13 = books.size === 1 ? [...books][0]! : null;
        line = {
          segment_index: index + 1, line_no: e(1), qty_ordered: num(e(2)), uom: e(3), price_raw: e(4), price_cents: e(4) ? x12ToCents(e(4)) : null, price_qualifier: e(5),
          ids, isbn13, po_override: pos.find((x) => x !== out.po_number) ?? pos[0] ?? null, list_cents: null, list_raw: "", ctp: null, discount_multiplier: null, description: "", acks: [], schedules: [],
          raw: segText(seg, element, text), segments: [text([seg.id, ...seg.elements].join(element))],
        };
        if (e(4) && !["NT", "SR"].includes(e(5))) warn("PRICE_QUALIFIER", `Line ${e(1)}: price '${e(4)}' has qualifier '${e(5) || "-"}', neither NT net nor SR list, so it is not used.`, seg);
        if (e(4) && line.price_cents === null) warn("PRICE_PRECISION", `Line ${e(1)}: price '${e(4)}' is not an exact amount in cents; review the price.`, seg);
        if (!isbn13) warn("NO_ISBN", `Line ${e(1)}: no valid ISBN-13 or ISBN-10 identifier.`, seg);
        if (e(1).length > 20) err("PO101", `Line ${cut(e(1), 20)}…: PO101 is longer than its 20 characters; the acknowledgement is held.`, seg);
        if (!UNITS.includes(line.uom)) err("UNIT", `Line ${e(1)}: unit '${e(3) || "-"}' is not a single copy (UN or EA).`, seg);
        if (line.qty_ordered === null) err("PO102", `Line ${e(1)}: quantity '${e(2)}' is not a whole number.`, seg);
        out.lines.push(line);
        break;
      }
      case "CTP":
        if (!line) { warn("ORPHAN", "CTP before any PO1.", seg); break; }
        // One current price per line: a second never silently replaces the first.
        if (line.ctp) { err("CTP_REPEATED", `Line ${line.line_no}: more than one CTP; the acknowledgement is held.`, seg); break; }
        line.ctp = { slp: e(2), price: e(3), dis: e(6), multiplier: e(7) };
        if (e(2) === "SLP") { line.list_raw = e(3); line.list_cents = x12ToCents(e(3)); }
        if (e(6) === "DIS") line.discount_multiplier = e(7) || null;
        break;
      case "PID":
        if (line) line.description = cut(e(5).trim(), 300);
        break;
      case "ACK": {
        if (!line) { warn("ORPHAN", "ACK before any PO1.", seg); break; }
        const code = e(29);
        const known = CBISAC_ACK_CODES.get(code);
        const subs: { qualifier: string; wire: string; id: string }[] = [];
        for (const [n, q, v] of [[7, e(7), e(8)], [9, e(9), e(10)]] as const) {
          if (present(q) && present(v)) subs.push({ qualifier: ACK_ID_QUALIFIER[q] ?? q, wire: q, id: v });
          else if (q || v) err("SUBSTITUTE_PAIR", `Line ${line.line_no}: ACK${String(n).padStart(2, "0")}/${n + 1} is half sent ('${q}', '${v}'); a substitute can't be read, so the acknowledgement is held.`, seg);
        }
        const ack: Edi855Ack = { status: e(1), qty: num(e(2)), uom: e(3), date_qualifier: e(4), date: e(5), substitutes: subs, code, cbisac: e(27) === "BI" && e(28) === "ACK", list: `${e(27) || "-"}/${e(28) || "-"}`,
          meaning: known?.meaning ?? CBISAC_DRAFT_ACK_CODES.get(code) ?? null, effect: known?.effect ?? null };
        // ACK29 is a CBISAC code only under BI/ACK (ACK27/28); another list's code is never guessed.
        if (code && !ack.cbisac) {
          ack.effect = null;
          ack.meaning = null;
          warn("ACK_LIST", `Line ${line.line_no}: status '${code}' is from list ${e(27) || "-"}/${e(28) || "-"}, not CBISAC BI/ACK; its status code is not applied.`, seg);
        }
        if (isbnsOf(subs).size > 1) err("ID_CONFLICT", `Line ${line.line_no}: the substitute identifiers name different books; the acknowledgement is held.`, seg);
        if (!UNITS.includes(ack.uom)) err("UNIT", `Line ${line.line_no}: ACK unit '${ack.uom || "-"}' is not a single copy (UN or EA).`, seg);
        // ACK01 speaks only when ACK29 is empty: a code that can't be applied is never replaced by it,
        // except that a rejected item (IR) is cancelled, so its substitute is never counted as coming.
        if (!code) ack.effect = ACK01_EFFECT.get(ack.status) ?? null;
        else if (!ack.effect && ack.status === "IR") ack.effect = "cancelled";
        if (ack.effect && ((ack.status === "IR") !== (ack.effect === "cancelled") || (ack.status === "IB" && ack.effect !== "backordered")))
          warn("ACK_CONFLICT", `Line ${line.line_no}: ACK01 '${ack.status}' and status '${code}' (${ack.effect}) disagree; the detailed status is used.`, seg);
        if (code && !ACK01_EFFECT.has(ack.status)) warn("ACK01", `Line ${line.line_no}: ACK01 '${ack.status}' is not IA, IB or IR.`, seg);
        if (!code && !ack.effect) err("NO_EFFECT", `Line ${line.line_no}: no detailed status (ACK29), and ACK01 '${ack.status || "-"}' is not IA, IB or IR, so it is unknown what will happen to these copies. The acknowledgement is held.`, seg);
        else if (!code) warn("NO_ACK29", `Line ${line.line_no}: no detailed status (ACK29); using ACK01 only.`, seg);
        else if (!known) warn("UNKNOWN_ACK29", `Line ${line.line_no}: status code '${code}' is ${CBISAC_DRAFT_ACK_CODES.has(code) ? "only in the v3.6 draft list" : "not on the CBISAC v3.5 list"}.`, seg);
        if (ack.qty === null) err("ACK02", `Line ${line.line_no}: acknowledged quantity '${e(2)}' is not a whole number.`, seg);
        line.acks.push(ack);
        break;
      }
      case "SCH":
        if (!line) { warn("ORPHAN", "SCH before any PO1.", seg); break; }
        if (!UNITS.includes(e(2))) err("UNIT", `Line ${line.line_no}: schedule unit '${e(2) || "-"}' is not a single copy (UN or EA).`, seg);
        line.schedules.push({ qty: num(e(1)), uom: e(2), ship_from: e(4), date_qualifier: e(5), date: e(6) });
        break;
      case "CTT":
        if (sawCtt) { err("CTT_REPEATED", "More than one CTT.", seg); break; }
        sawCtt = true;
        if (!out.lines.length) err("CTT_POSITION", "CTT comes before the lines.", seg);
        out.ctt_lines = num(e(1)); out.ctt_units = num(e(2));
        if (out.ctt_lines === null || out.ctt_units === null) err("CTT_UNREADABLE", `CTT '${e(1)}'/'${e(2)}' does not give whole line and unit totals; the acknowledgement is held.`, seg);
        break;
      case "ST": case "SE": case "REF": case "DTM": case "PER": case "N2": case "N3": case "N4": break;
      default: warn("UNHANDLED_SEGMENT", `Segment ${seg.id} is kept in the source but not read.`, seg);
    }
  }
  if (badText) warn("TEXT_ENCODING", "Some text is not UTF-8; it is shown as Latin-1. The original bytes are kept.", null);
  if (!sawBak) err("NO_BAK", "No BAK segment.", null);
  if (!sawCtt) err("NO_CTT", "No CTT totals segment (mandatory); the acknowledgement is held.", null);
  if (!out.po_number) err("NO_PO", "BAK03 carries no purchase order number.", null);
  if (!out.lines.length) err("NO_LINES", "The acknowledgement has no PO1 lines.", null);
  if (out.ctt_lines !== null && out.ctt_lines !== out.lines.length) err("CTT01", `CTT01 says ${out.ctt_lines} lines; the document has ${out.lines.length}. The acknowledgement is held.`, null);
  const units = out.lines.reduce((s, l) => s + (l.qty_ordered ?? 0), 0);
  if (out.ctt_units !== null && out.ctt_units !== units) err("CTT02", `CTT02 says ${out.ctt_units} units; the PO1 lines total ${units}. The acknowledgement is held.`, null);
  for (const l of out.lines) {
    if (!l.acks.length) { err("NO_ACK", `Line ${l.line_no}: no ACK status, so the supplier has not said what will happen to it. The acknowledgement is held.`, null); continue; }
    const acked = l.acks.reduce((s, a) => s + (a.qty ?? 0), 0);
    if (l.qty_ordered !== null && acked > l.qty_ordered) err("ACK_EXCEEDS", `Line ${l.line_no}: statuses cover ${acked} but only ${l.qty_ordered} were ordered. The acknowledgement is held.`, null);
    else if (l.qty_ordered !== null && acked < l.qty_ordered) warn("ACK_SUM", `Line ${l.line_no}: statuses cover ${acked} of ${l.qty_ordered} ordered.`, null);
  }
  const isbns = out.lines.map((l) => l.isbn13).filter(Boolean);
  if (new Set(isbns).size !== isbns.length) warn("REPEATED_ISBN", "An ISBN appears on more than one line; match by hand.", null);
  return out;
}

// Each qualifier's identifier must be valid as a whole: an ISBN-13/EAN is exactly 13 digits, an
// EAN/UCC-14 is accepted only as the book's EAN with indicator 0, an ISBN-10 is exactly 10.
function pickIsbn13(ids: { qualifier: string; id: string }[]): string | null {
  for (const { qualifier, id } of ids) {
    const v = id.replace(/-/g, "");
    if (qualifier === "EN" && /^\d{13}$/.test(v) && isValidIsbn13(v)) return v;
    if (qualifier === "UK" && /^0\d{13}$/.test(v) && isValidIsbn13(v.slice(1))) return v.slice(1);
  }
  for (const { qualifier, id } of ids) {
    const v = id.replace(/-/g, "").toUpperCase();
    if (qualifier === "IB" && /^\d{9}[\dX]$/.test(v) && isValidIsbn10(v)) return isbn10to13(v);
  }
  return null;
}

/** Every book the identifiers name, as ISBN-13s. */
function isbnsOf(ids: { qualifier: string; id: string }[]): Set<string> {
  const out = new Set<string>();
  for (const x of ids) { const b = pickIsbn13([x]); if (b) out.add(b); }
  return out;
}

/** A CTP multiplier as an exact fraction: ".7" is 7/10. Null unless it is a decimal from 0 to 1. */
function multiplier(raw: string): { num: bigint; den: bigint } | null {
  const m = /^(\d*)\.?(\d*)$/.exec(raw);
  if (!raw || !m || (!m[1] && !m[2]) || m[2]!.length > 9) return null;
  const den = 10n ** BigInt(m[2]!.length), num = BigInt((m[1] || "0") + m[2]);
  return num <= den ? { num, den } : null;
}

// A length cut that never leaves half a surrogate pair (a lone surrogate re-encodes as U+FFFD).
function cut(s: string, n: number): string {
  const c = s.slice(0, n);
  return c.length && c.length < s.length && /[\ud800-\udbff]/.test(c.slice(-1)) ? c.slice(0, -1) : c;
}

// Decoded before it is cut, so the cut never splits a multi-byte character into a false encoding warning.
function segText(seg: X12Segment, element: string, text: (v: string) => string) {
  return cut(text([seg.id, ...seg.elements].join(element)), 2000);
}

export interface Edi855SummaryIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  line: number | null;
}

export interface Edi855LineSummary {
  line: number;
  line_no: string;
  segment_index: number;
  isbn13: string | null;
  qty_ordered: number | null;
  uom: string;
  qty_shipping: number;
  qty_backordered: number;
  qty_cancelled: number;
  qty_separate: number;
  qty_substituted: number;
  substitute_isbns: string[];
  substitution_codes: string[];
  suggested_isbns: string[]; // other books named on cancelled copies: nothing is coming
  credit_hold: boolean;
  credit_hold_codes: string[];
  non_returnable: boolean;
  free_qty: number;
  free: boolean;
  original_net_cents: number | null;
  list_cents: number | null;
  current_net_cents: number | null;
  discount_percent: number | null;
  unit_cost_cents: number | null;
  price_unreadable: boolean;
  statuses: {
    status: string;
    code: string;
    qty: number | null;
    uom: string;
    cbisac: boolean;
    list: string;
    meaning: string | null;
    effect: AckEffect | null;
    known: boolean;
    draft: boolean;
    unknown: boolean;
  }[];
  dates: { source: "ACK" | "SCH"; kind: string; date: string; qty: number | null; code: string }[];
  evidence_truncated: boolean;
  segment_count: number;
}

export interface Edi855Summary {
  adapter_version: string;
  po_number: string;
  document_number: string;
  document_date: string;
  purpose: string;
  ack_type: string;
  currency: "CAD" | "USD" | null;
  currency_raw: string | null;
  declared_lines: number | null;
  declared_units: number | null;
  lines: Edi855LineSummary[];
  counts: { ordered: number; shipping: number; backordered: number; cancelled: number; separate: number; substituted: number };
  issues: Edi855SummaryIssue[];
  held: boolean;
  hold_codes: string[];
}

const HOLD_CODES = new Set([
  "NO_PO", "CUR", "EVIDENCE_CUT", "EVIDENCE_TOO_LARGE", "UNKNOWN_ACK29", "DRAFT_ACK29",
  "ACK_LIST", "PRICE_UNREADABLE", "TOO_MANY_ISSUES",
]);

/**
 * Pure-TS summary of an 855: per-line shipping, backordered, cancelled and separate quantities,
 * credit holds, substitute ISBNs, unknown/draft ACK29 status codes, current-price selection and
 * hold-worthy findings. Nothing is invoiced or received; review resolves PO lines and tax.
 */
export function summarize855(poa: Edi855, transactionFindings: X12Finding[] = []): Edi855Summary {
  const issues: Edi855SummaryIssue[] = [...transactionFindings, ...poa.findings].map((f) => ({
    severity: f.severity, code: f.code, message: f.message, line: null,
  }));
  const add = (severity: "error" | "warning", code: string, message: string, line: number | null = null) => {
    issues.push({ severity, code, message, line });
  };

  const currency = poa.currency === "CAD" || poa.currency === "USD" ? poa.currency : null;
  if (!currency) add("warning", "CUR", `Currency '${poa.currency ?? ""}' is not CAD or USD.`);
  if (!poa.po_number && !issues.some((i) => i.code === "NO_PO")) add("error", "NO_PO", "No purchase order number (BAK03).");

  // A change (BAK01 04) restates prices against an earlier 855, and an exception acknowledgement
  // (BAK02 AE) requires manual matching; both are held.
  if (poa.purpose === "04" || poa.ack_type === "AE")
    add("error", "CHANGE_855", `This is a follow-up acknowledgement (BAK01 ${poa.purpose || "-"}, BAK02 ${poa.ack_type || "-"}) for PO ${poa.po_number}. It is held: compare its prices and discounts with the original by hand.`);

  // CCYYMMDD on the wire; summary takes ISO dates.
  const isoDate = (d: string) => /^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : d;
  const dateKind = (q: string) => q === "067" ? "delivery" : q === "068" ? "ship" : `date ${q}`;
  const money = (c: number) => `$${(c / 100).toFixed(2)}`;

  // A line is named by its PO101 when that fits (1-20 characters), else by its position.
  const lineNo = (line: number) => { const n = poa.lines[line - 1]!.line_no; return n.length <= 20 ? n : `#${line}`; };

  // A substitution ships another item: the ordered ISBN is not coming for that quantity. AN and BC
  // mean a new edition or ISBN even when no identifier is sent. A substitute id naming the ordered
  // book itself (ISBN-10, hyphens) is not a substitution; one sent as a book number but unreadable as
  // an ISBN is, so review sees it. An item number (VN, SK, UP, …) is the
  // supplier's own and names no other book; one that is another book's ISBN-13 is pointed out.
  // Cancelled copies are never substituted: another book named on them is only a suggestion.
  const otherBooks = (l: Edi855Line, a: Edi855Ack) => a.substitutes.filter((x) => { const isbn = pickIsbn13([x]); return ISBN_QUALIFIERS.includes(x.qualifier) && (isbn === null || isbn !== l.isbn13); });
  const substituted = (l: Edi855Line) => l.acks.filter((a) => a.effect !== "cancelled"
    && ((a.cbisac && SUBSTITUTION_CODES.includes(a.code)) || otherBooks(l, a).length > 0));

  // PO1 repeats the original order; CTP carries the list price and discount that apply now, so the
  // current net is list × multiplier.
  const pricing = (l: Edi855Line) => {
    // A CTP that was sent must be complete and exact: SLP with a price and/or DIS with a multiplier,
    // nothing half-sent. Otherwise the current price is unreadable and never falls back to PO1's.
    const c = l.ctp;
    const listPart = !c ? "none" : !c.slp && !c.price ? "none" : c.slp === "SLP" && l.list_cents !== null ? "ok" : "bad";
    const fraction = c && c.dis === "DIS" ? multiplier(c.multiplier) : null;
    const disPart = !c ? "none" : !c.dis && !c.multiplier ? "none" : fraction ? "ok" : "bad";
    // The current net needs both: a list price alone or a multiplier alone says the price changed
    // without saying to what.
    const unreadable = !!c && (listPart !== "ok" || disPart !== "ok");
    const originalNet = l.price_qualifier === "NT" ? l.price_cents : null;
    const list = unreadable ? null : listPart === "ok" ? l.list_cents : l.price_qualifier === "SR" ? l.price_cents : null;
    // Nearest cent, halves up, in exact integers: 1285 × 7/10 = 899.5, so 900.
    const currentNet = !unreadable && listPart === "ok" && fraction
      ? Number((2n * BigInt(l.list_cents!) * fraction.num + fraction.den) / (2n * fraction.den)) : null;
    const discount = !unreadable && fraction ? Number(((fraction.den - fraction.num) * 10000n * 2n + fraction.den) / (2n * fraction.den)) / 100 : null;
    // Free books (AX) for the whole line cost nothing; part of a line free is flagged below.
    const allFree = l.acks.length > 0 && l.acks.every((a) => a.cbisac && a.code === "AX");
    return { unreadable, originalNet, list, currentNet, discount, net: unreadable ? null : allFree ? 0 : currentNet ?? originalNet };
  };

  // Evidence review must read whole: a message too long holds the acknowledgement rather than cut it.
  const evidence = (line: number, code: string, body: string) => {
    if (body.length <= 1000) add("warning", code, body, line);
    else add("error", code, `Line ${lineNo(line)} has more than one issue can show; the acknowledgement is held. Read the line in the source file.`, line);
  };

  const lines: Edi855LineSummary[] = [];
  const counts = { ordered: 0, shipping: 0, backordered: 0, cancelled: 0, separate: 0, substituted: 0 };

  // Codes parse855 already reported, so each status is not searched for in every issue.
  const reportedCodes = new Set(issues.filter((x) => x.code === "UNKNOWN_ACK29").map((x) => /status code '(.*)' is /s.exec(x.message)?.[1]));

  poa.lines.forEach((l, i) => {
    const line = i + 1;
    const no = lineNo(line);
    if (l.po_override && l.po_override !== poa.po_number)
      add("error", "MULTI_PO", `Line ${no} belongs to PO ${l.po_override}, not ${poa.po_number}. The acknowledgement is held for matching by hand.`, line);

    const subs = substituted(l);
    for (const a of subs) {
      const sub = a.substitutes.map((x) => `${x.wire} ${x.id}`).join(", ") || "an item not named";
      add("warning", "SUBSTITUTION", `Line ${no} (${l.isbn13 ?? "no ISBN"}): ${a.qty ?? "?"} ${a.code ? `(${a.code}) ` : ""}will come as ${sub} instead. They are not expected under the ordered ISBN; add the substitute on review if you accept it.`, line);
    }
    for (const a of l.acks.filter((a) => !subs.includes(a))) {
      const items = a.substitutes.filter((x) => !ISBN_QUALIFIERS.includes(x.qualifier));
      if (!items.length) continue;
      const other = items.some((x) => { const isbn = pickIsbn13([{ qualifier: "EN", id: x.id }]); return isbn !== null && isbn !== l.isbn13; });
      add("warning", "ITEM_NUMBER", `Line ${no} (${l.isbn13 ?? "no ISBN"}): ${a.qty ?? "?"}${a.code ? ` (${a.code})` : ""} also named ${items.map((x) => `${x.wire} ${x.id}`).join(", ")}, the supplier's own item number, so the copies are not counted as a substitution.${other ? " It is also another book's ISBN; ask the supplier which book is coming." : ""}`, line);
    }
    const isbnList = (ids: Edi855Ack["substitutes"]) => [...new Set(ids.map((x) => pickIsbn13([x])).filter((x): x is string => x !== null))];
    const suggestions = l.acks.filter((a) => a.effect === "cancelled").map((a) => ({ a, others: otherBooks(l, a) })).filter((s) => s.others.length > 0);
    for (const { a, others } of suggestions) {
      const named = [...new Set(others.map((x) => { const isbn = pickIsbn13([x]); return isbn ? `ISBN ${isbn}` : `${x.wire} ${x.id}`; }))].join(", ");
      add("warning", "SUGGESTION", `Line ${no} (${l.isbn13 ?? "no ISBN"}): ${a.qty ?? "?"}${a.code ? ` (${a.code})` : ""} cancelled, so nothing is coming. The supplier suggests ${named}; order it separately if wanted.`, line);
    }
    const substituteIsbns = isbnList(subs.flatMap((a) => a.substitutes));
    const suggestedIsbns = isbnList(suggestions.flatMap((s) => s.others));
    const substitutionCodes = [...new Set(subs.filter((a) => a.cbisac && SUBSTITUTION_CODES.includes(a.code)).map((a) => a.code))];

    const p = pricing(l);
    if (p.unreadable)
      add("warning", "PRICE_UNREADABLE", `Line ${no}: the current price (CTP ${[l.ctp?.slp, l.ctp?.price, l.ctp?.dis, l.ctp?.multiplier].map((x) => x || "-").join(" ")}) can't be read exactly; the summary leaves the cost blank rather than use the order's.`, line);
    const free = l.acks.filter((a) => a.cbisac && a.code === "AX").reduce((n, a) => n + (a.qty ?? 0), 0);
    if (free) add("warning", "FREE", `Line ${no}: the supplier says ${free} ${free === 1 ? "copy is" : "copies are"} free (AX)${p.net === 0 ? "; the line is costed at $0.00" : p.net === null ? "; the cost is blank, so set it on review" : "; every copy on the line is costed, so adjust the cost on review"}.`, line);
    if (p.currentNet !== null && p.originalNet !== null && p.currentNet !== p.originalNet)
      add("warning", "PRICE_CHANGED", `Line ${no}: the order said net ${money(p.originalNet)}; the acknowledgement's current price is ${money(l.list_cents!)} × ${l.discount_multiplier} = ${money(p.currentNet)}.${p.net === 0 ? " The line is free (AX), so it is costed at $0.00." : " The current price is used; check it against the order."}`, line);
    if (l.list_cents !== null && l.price_qualifier === "SR" && l.price_cents !== null && l.price_cents !== l.list_cents)
      add("warning", "LIST_CHANGED", `Line ${no}: the order said list ${money(l.price_cents)}; the current list is ${money(l.list_cents)}. The current list is used.`, line);

    const statuses = l.acks.map((a) => {
      const known = CBISAC_ACK_CODES.has(a.code);
      const draft = !known && CBISAC_DRAFT_ACK_CODES.has(a.code);
      const unknown = !!a.code && !known && !draft;
      if (draft && !reportedCodes.has(a.code))
        add("warning", "DRAFT_ACK29", `Line ${no}: status code '${a.code}' is only in the v3.6 draft list.`, line);
      if (unknown && !reportedCodes.has(a.code)) {
        add("warning", "UNKNOWN_ACK29", `Line ${no}: status code '${a.code}' is not on the CBISAC v3.5 list.`, line);
        reportedCodes.add(a.code);
      }
      return { status: a.status, code: a.code, qty: a.qty, uom: a.uom, cbisac: a.cbisac, list: a.list, meaning: a.meaning, effect: a.effect, known, draft, unknown };
    });

    // An ACK29 reason has no separate field: the quantities say shipping, owed or cancelled, never
    // why. Any status beyond plain shipping is listed with its quantity, code and meaning, and a
    // credit hold is called out on its own.
    const said = (a: Edi855Ack) => `${a.qty ?? "?"} ${!a.code ? `ACK01 ${a.status}, no ACK29`
      : a.cbisac ? `${a.code} (${a.meaning ?? "not on the CBISAC list"})` : `${a.code} (list ${a.list}, not read as CBISAC)`}`;
    if (l.acks.some((a) => !(a.cbisac && PLAIN_ACK.includes(a.code))))
      evidence(line, "STATUS", `Line ${no} (${l.isbn13 ?? "no ISBN"}): ${l.acks.map(said).join("; ")}.`);
    const heldAcks = l.acks.filter((a) => a.cbisac && CREDIT_HOLD_CODES.includes(a.code));
    const creditHoldCodes = [...new Set(heldAcks.map((a) => a.code))];
    if (heldAcks.length)
      evidence(line, "CREDIT_HOLD", `Line ${no} (${l.isbn13 ?? "no ISBN"}): ${heldAcks.map(said).join("; ")}. The supplier cites a credit hold on the account; settle it before counting on these copies.`);

    const dates = [
      ...l.acks.filter((a) => a.date).map((a) => ({ source: "ACK" as const, kind: dateKind(a.date_qualifier), date: isoDate(a.date), qty: a.qty, code: a.code || a.status })),
      ...l.schedules.map((x) => ({ source: "SCH" as const, kind: dateKind(x.date_qualifier), date: isoDate(x.date), qty: x.qty, code: x.ship_from })),
    ];
    const when = [
      ...l.acks.filter((a) => a.date).map((a) => `${a.qty ?? "?"} ${a.code || a.status}: ${dateKind(a.date_qualifier)} ${isoDate(a.date)}`),
      ...l.schedules.map((x) => `${x.qty ?? "?"} scheduled${x.ship_from ? ` from ${x.ship_from}` : ""}: ${dateKind(x.date_qualifier)} ${isoDate(x.date)}`),
    ];
    if (when.length) evidence(line, "DATES", `Line ${no}: ${when.join("; ")}.`);

    const segmentText = l.segments.join("\n");
    const evidenceTruncated = segmentText.length > 2000;
    if (evidenceTruncated)
      add("warning", "EVIDENCE_CUT", `Line ${no}: its ${l.segments.length} segments run past the 2000-character evidence limit; read the rest in the source file.`, line);

    const replaced = new Set(subs);
    const sumEffect = (effect: AckEffect) => l.acks.filter((a) => a.effect === effect && !replaced.has(a)).reduce((s, a) => s + (a.qty ?? 0), 0);
    const qtySubstituted = subs.reduce((s, a) => s + (a.qty ?? 0), 0);
    const qtyShipping = sumEffect("shipping");
    const qtyBackordered = sumEffect("backordered");
    const qtyCancelled = sumEffect("cancelled") + qtySubstituted;
    const qtySeparate = sumEffect("separate");

    counts.ordered += l.qty_ordered ?? 0;
    counts.shipping += qtyShipping;
    counts.backordered += qtyBackordered;
    counts.cancelled += qtyCancelled;
    counts.separate += qtySeparate;
    counts.substituted += qtySubstituted;

    lines.push({
      line, line_no: l.line_no, segment_index: l.segment_index, isbn13: l.isbn13,
      qty_ordered: l.qty_ordered, uom: l.uom,
      qty_shipping: qtyShipping, qty_backordered: qtyBackordered, qty_cancelled: qtyCancelled,
      qty_separate: qtySeparate, qty_substituted: qtySubstituted,
      substitute_isbns: substituteIsbns, substitution_codes: substitutionCodes,
      suggested_isbns: suggestedIsbns,
      credit_hold: heldAcks.length > 0, credit_hold_codes: creditHoldCodes,
      non_returnable: l.acks.some((a) => a.cbisac && a.code === "WI"),
      free_qty: free, free: free > 0,
      original_net_cents: p.originalNet, list_cents: p.list, current_net_cents: p.currentNet,
      discount_percent: p.discount !== null && p.discount >= 0 && p.discount <= 100 ? p.discount : null,
      unit_cost_cents: p.net, price_unreadable: p.unreadable,
      statuses, dates, evidence_truncated: evidenceTruncated, segment_count: l.segments.length,
    });
  });

  // Keep issue messages bounded and errors first; anything cut becomes a hold so no reviewer sees
  // a summary that silently lost a warning.
  const bounded = issues.map((i) => i.message.length <= 1000 ? i
    : { severity: "error" as const, code: i.code, line: i.line, message: `${cut(i.message, 940)}... (cut: too long for one issue; the acknowledgement is held)` });
  const ordered = [...bounded.filter((i) => i.severity === "error"), ...bounded.filter((i) => i.severity !== "error")];
  let kept = ordered.length <= 200 ? ordered : [...ordered.slice(0, 199), {
    severity: "error" as const, code: "TOO_MANY_ISSUES", line: null,
    message: `${ordered.length - 199} more issues are not shown. The acknowledgement is held; read the source file.`,
  }];
  if (ordered.length > 200 && !kept.some((i) => i.code === "TOO_MANY_LINES")) {
    const tooMany = ordered.find((i) => i.code === "TOO_MANY_LINES");
    if (tooMany) kept = [...kept.slice(0, 198), tooMany, kept[199]!];
  }

  const holdCodes = [...new Set(kept.filter((i) => i.severity === "error" || HOLD_CODES.has(i.code)).map((i) => i.code))];
  return {
    adapter_version: EDI_855_ADAPTER,
    po_number: poa.po_number,
    document_number: cut(poa.reference_id || poa.reference, 100),
    document_date: cut(isoDate(poa.ack_date || poa.po_date), 40),
    purpose: poa.purpose,
    ack_type: poa.ack_type,
    currency,
    currency_raw: poa.currency,
    declared_lines: poa.ctt_lines,
    declared_units: poa.ctt_units,
    lines,
    counts,
    issues: kept,
    held: holdCodes.length > 0,
    hold_codes: holdCodes,
  };
}

/**
 * Whether an interchange is the CBISAC 4010 855 this adapter reads, sent to our mailbox: anything
 * else is kept as received and not staged. Returns the reasons it is not. One 855 is expected unless
 * `multi_st` is set, when the group may carry any number of them.
 */
export function check855Envelope(
  ic: X12Interchange,
  expect: { mailbox_id: string; environment: "sandbox" | "production"; multi_st?: boolean; qualifier?: string },
): string[] {
  const out: string[] = [];
  if (ic.isa11 !== "U") out.push(`ISA11 is ${ic.isa11 || "-"}, not U`);
  if (ic.isa12 !== "00401") out.push(`ISA12 is ${ic.isa12 || "-"}, not 00401`);
  const qualifier = expect.qualifier ?? "ZZ"; // the sender's; ours is always sent as ZZ
  if (ic.sender_qualifier !== qualifier || ic.receiver_qualifier !== "ZZ") out.push(`ISA05/ISA07 are ${ic.sender_qualifier || "-"}/${ic.receiver_qualifier || "-"}, not ${qualifier}/ZZ mailbox ids`);
  if (ic.receiver_id !== expect.mailbox_id) out.push(`addressed to ${ic.receiver_id}, not our mailbox ${expect.mailbox_id}`);
  if (!/^[A-Z0-9]{2,15}$/.test(ic.sender_id)) out.push(`ISA06 '${ic.sender_id}' is not a mailbox id`);
  if (ic.sender_id === expect.mailbox_id) out.push("sent from our own mailbox");
  if (!inboundUsageAccepted(expect.environment, ic.usage)) out.push(`ISA15 is ${ic.usage || "-"}, not ${expect.environment === "sandbox" ? "T or P" : "P"}`);
  // Exactly one group, holding only 855s: an extra or empty group is never skipped over.
  const groups: X12Group[] = ic.groups;
  if (groups.length !== 1) out.push(`the interchange carries ${groups.length} groups, not one`);
  for (const g of groups) {
    if (g.gs01 !== "PR") out.push(`GS01 is ${g.gs01 || "-"}, not PR (acknowledgement)`);
    if (g.gs07 !== "X") out.push(`GS07 is ${g.gs07 || "-"}, not X`);
    if (g.gs08 !== "004010") out.push(`GS08 is ${g.gs08 || "-"}, not 004010`);
    if (g.gs03 !== expect.mailbox_id) out.push(`GS03 is ${g.gs03}, not our mailbox ${expect.mailbox_id}`);
    if (g.gs02 !== ic.sender_id) out.push(`GS02 ${g.gs02} differs from the ISA sender ${ic.sender_id}`);
    if (expect.multi_st) {
      if (!g.transactions.length || g.transactions.some((t) => t.st01 !== "855")) out.push("the group does not carry only 855s");
    } else if (g.transactions.length !== 1 || g.transactions[0]!.st01 !== "855") out.push("the group does not carry exactly one 855");
  }
  return out;
}

/**
 * Whether the acknowledgement is about our store: N1 BT and ST must be present, by SAN (qualifier
 * 15), and be our SAN. The mailbox address is checked separately; this is the buyer named inside.
 */
export function check855Parties(poa: Edi855, expect: { san: string }): string[] {
  const out: string[] = [];
  for (const role of ["BT", "ST"]) {
    const p = poa.parties[role];
    if (!p) out.push(`no N1 ${role}`);
    else if (p.qualifier !== "15" || p.id !== expect.san) out.push(`N1 ${role} is ${p.qualifier || "-"} ${p.id || "-"}, not our SAN ${expect.san}`);
  }
  const vn = poa.parties.VN;
  if (!vn) out.push("no N1 VN (vendor)");
  else if (vn.qualifier !== "15" || !isValidSan(vn.id)) out.push(`N1 VN is ${vn.qualifier || "-"} ${vn.id || "-"}, not a vendor SAN`);
  else if (vn.id === expect.san) out.push("N1 VN names our own SAN");
  return out;
}
