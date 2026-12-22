// Technical receipt only. Pure: no commercial decisions or I/O.
import { renderX12, type X12EnvelopeInput, type X12Finding, type X12Segment, type X12Transaction } from "./x12.ts";

export type FunctionalAckStatus = "accepted" | "errors" | "partial" | "rejected";
export const functionalAckStatus = (code: string): FunctionalAckStatus | null =>
  code === "A" ? "accepted" : code === "E" ? "errors" : code === "P" ? "partial" : /^[MRWX]$/.test(code) ? "rejected" : null;
export interface AckElementError {
  position: string; // AK401 composite, retained exactly (element > component)
  reference: string;
  code: string;
  data: string; // decoded UTF-8; original bytes remain in the source
}
export interface AckSegmentError {
  segment: string;
  position: string;
  loop: string;
  code: string;
  elements: AckElementError[];
}
export interface AckTransaction {
  st01: string;
  st02: string;
  result: string;
  syntax_errors: string[];
  segments: AckSegmentError[];
}
export interface Edi997 {
  group_code: string;
  group_control: string;
  result: string;
  status: FunctionalAckStatus | null;
  counts: { included: number; received: number; accepted: number } | null;
  syntax_errors: string[];
  transactions: AckTransaction[];
  findings: X12Finding[];
}

/** Grammar is AK1, (AK2, (AK3, AK4*)*, AK5)*, AK9. Never repair/trim supplier values. */
export function parse997(tx: X12Transaction, component = ">"): Edi997 {
  const out: Edi997 = { group_code: "", group_control: "", result: "", status: null, counts: null, syntax_errors: [], transactions: [], findings: [] };
  const err = (code: string, seg?: X12Segment) => out.findings.push({ severity: "error", code, message: `Invalid 997: ${code}.`, offset: seg?.start ?? tx.start });
  if (tx.st01 !== "997") err("NOT_997");
  let haveAK1 = false, haveAK9 = false, current: AckTransaction | null = null, detail: AckSegmentError | null = null;
  const seen = new Set<string>();
  const close = () => { if (current && !current.result) err("NO_AK5"); current = null; detail = null; };
  for (const [index, seg] of tx.segments.entries()) {
    const e = (n: number) => seg.elements[n - 1] ?? "";
    const width = (min: number, max: number) => { if (seg.elements.length < min || seg.elements.length > max) err("ELEMENT_COUNT", seg); };
    const syntax = (start: number) => { const codes = seg.elements.slice(start); if (codes.some(c => !/^\d{1,3}$/.test(c))) err("SYNTAX_CODE", seg); return codes; };
    if (seg.id === "ST") { if (index !== 0 || seg.elements.length !== 2 || !/^\d{4,9}$/.test(e(2)) || e(1) !== "997" || e(2) !== tx.st02) err("ST_POSITION", seg); continue; }
    if (seg.id === "SE") { if (index !== tx.segments.length - 1) err("SE_POSITION", seg); continue; }
    if (haveAK9) err("AFTER_AK9", seg);
    if (seg.id !== "AK1" && !haveAK1) err("BEFORE_AK1", seg);
    switch (seg.id) {
      case "AK1":
        width(2, 2);
        if (haveAK1 || index !== 1) err("AK1_POSITION", seg);
        haveAK1 = true;
        out.group_code = e(1); out.group_control = e(2);
        if (!/^[A-Z]{2}$/.test(e(1)) || !/^\d{1,9}$/.test(e(2))) err("AK1_REFERENCE", seg);
        break;
      case "AK2":
        width(2, 2); close();
        current = { st01: e(1), st02: e(2), result: "", syntax_errors: [], segments: [] };
        out.transactions.push(current);
        if (!/^\d{3}$/.test(e(1)) || !/^\d{4,9}$/.test(e(2))) err("AK2_REFERENCE", seg);
        if (seen.has(e(2))) err("DUPLICATE_AK2", seg);
        seen.add(e(2));
        break;
      case "AK3":
        width(2, 4);
        if (!current || current.result) { err("AK3_POSITION", seg); break; }
        detail = { segment: e(1), position: e(2), loop: e(3), code: e(4), elements: [] };
        current.segments.push(detail);
        if (!/^[A-Z][A-Z0-9]{1,2}$/.test(e(1)) || !/^[1-9]\d{0,5}$/.test(e(2)) || e(3).length > 6 || (e(4) && !/^\d{1,3}$/.test(e(4)))) err("AK3_VALUE", seg);
        break;
      case "AK4": {
        width(3, 4);
        if (!detail || !current || current.result) { err("AK4_POSITION", seg); break; }
        const parts = e(1).split(component);
        if (parts.length > 2 || parts.some(p => !/^[1-9]\d?$/.test(p)) || (e(2) && !/^\d{1,4}$/.test(e(2))) || !/^\d{1,3}$/.test(e(3))) err("AK4_VALUE", seg);
        let data = "";
        try { data = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(e(4), c => c.charCodeAt(0))); }
        catch { err("AK4_ENCODING", seg); }
        if ([...data].length > 99) err("AK4_DATA_LENGTH", seg);
        detail.elements.push({ position: e(1), reference: e(2), code: e(3), data });
        break;
      }
      case "AK5":
        width(1, 6);
        if (!current || current.result) { err("AK5_POSITION", seg); break; }
        current.result = e(1); current.syntax_errors = syntax(1); detail = null;
        if (!functionalAckStatus(e(1)) || e(1) === "P") err("AK5_RESULT", seg);
        if (e(1) === "A" && (current.segments.length || current.syntax_errors.length)) err("AK5_CONTRADICTION", seg);
        break;
      case "AK9": {
        width(4, 9); close();
        if (haveAK9) err("DUPLICATE_AK9", seg);
        haveAK9 = true; out.result = e(1); out.status = functionalAckStatus(e(1)); out.syntax_errors = syntax(4);
        if (!out.status) err("AK9_RESULT", seg);
        const raw = [e(2), e(3), e(4)];
        if (raw.some(c => !/^\d{1,6}$/.test(c))) err("AK9_COUNT", seg);
        else {
          const included = Number(e(2)), received = Number(e(3)), accepted = Number(e(4));
          out.counts = { included, received, accepted };
          // AK902 repeats the sender's GE01, so a group whose GE01 is wrong may report more received.
          if (Math.max(included, received) < 1 || accepted > received || out.transactions.length > received) err("AK9_COUNT", seg);
          if ((e(1) === "A" || e(1) === "E") && (included !== received || accepted !== received)) err("AK9_CONTRADICTION", seg);
          if (e(1) === "P" && (accepted === 0 || accepted >= Math.max(included, received))) err("AK9_CONTRADICTION", seg);
          if (out.status === "rejected" && accepted !== 0) err("AK9_CONTRADICTION", seg);
        }
        break;
      }
      default: err("UNEXPECTED_SEGMENT", seg);
    }
  }
  close();
  if (!haveAK1) err("NO_AK1");
  if (!haveAK9) err("NO_AK9");
  if (tx.segments[0]?.id !== "ST" || tx.segments.at(-1)?.id !== "SE") err("MISSING_FRAME");
  const trailer = tx.segments.at(-1);
  if (trailer?.id === "SE" && (trailer.elements.length !== 2 || trailer.elements[0] !== String(tx.segments.length) || trailer.elements[1] !== tx.st02)) err("SE_COUNT_OR_CONTROL", trailer);
  if (out.counts) {
    const acceptedDetails = out.transactions.filter(t => t.result === "A" || t.result === "E").length;
    const rejectedDetails = out.transactions.length - acceptedDetails;
    if (acceptedDetails > out.counts.accepted || rejectedDetails > out.counts.received - out.counts.accepted) err("DETAIL_COUNT");
    if (out.result === "A" && (out.syntax_errors.length || out.transactions.some(t => t.result !== "A"))) err("AK9_CONTRADICTION");
  }
  return out;
}

export interface FunctionalAckBody {
  group_code: string;
  group_control: string;
  result: string;
  counts: NonNullable<Edi997["counts"]>;
  syntax_errors?: string[];
  transactions?: AckTransaction[];
}
/** Validated 4010 body, including AK401 element/component positions. */
export function build997Body(ack: FunctionalAckBody): string[][] {
  const body = [["AK1", ack.group_code, ack.group_control]];
  for (const tx of ack.transactions ?? []) {
    body.push(["AK2", tx.st01, tx.st02]);
    for (const s of tx.segments) {
      body.push(["AK3", s.segment, s.position, s.loop, s.code]);
      for (const e of s.elements) {
        body.push(["AK4", e.position, e.reference, e.code, e.data]);
      }
    }
    body.push(["AK5", tx.result, ...tx.syntax_errors]);
  }
  body.push(["AK9", ack.result, String(ack.counts.included), String(ack.counts.received), String(ack.counts.accepted), ...(ack.syntax_errors ?? [])]);
  const segments = [["ST", "997", "0001"], ...body, ["SE", String(body.length + 2), "0001"]].map((row, i) => ({ id: row[0]!, elements: row.slice(1), start: i, end: i + 1 }));
  const parsed = parse997({ st01: "997", st02: "0001", segments, start: 0, end: segments.length });
  if (parsed.findings.length) throw new Error(`Invalid outbound 997: ${parsed.findings.map(f => f.code).join(", ")}`);
  return body;
}
export function render997(envelope: Omit<X12EnvelopeInput, "functional_id" | "transaction" | "delimiters"> & { st02: string }, ack: FunctionalAckBody): string {
  const body = build997Body(ack);
  // The generic writer forbids component delimiters in scalar elements. Validate the composite
  // above, render its first numeric component, then restore ONLY AK401 in the finished segment.
  const positions = body.filter(s => s[0] === "AK4").map(s => s[1]);
  const scalarBody = body.map(s => s[0] === "AK4" ? [s[0]!, s[1]!.split(">")[0]!, ...s.slice(2)] : s);
  const wire = renderX12({ ...envelope, functional_id: "FA", transaction: { st01: "997", st02: envelope.st02, body: scalarBody } });
  let i = 0;
  return wire.replace(/^AK4\*[^*\n]+/gm, () => `AK4*${positions[i++]}`);
}
