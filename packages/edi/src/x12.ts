// X12 interchange framing for CBISAC 004010. Pure: no I/O.
//
// One reader and one writer for the ISA/GS/ST envelope. The reader works on bytes (latin1, so a
// character offset IS a byte offset) and never normalizes what it was given: every segment carries
// its exact start/end so a transaction can be located in, and re-hashed from, the original file.
// It reports every framing fault as a finding instead of guessing; a file with any error finding is
// not a document anyone may act on.
//
// The writer emits exactly one interchange with one functional group (the profile refuses more than
// one GS/GE loop, error 8999), ASCII only, and refuses any data element that would carry a delimiter
// rather than corrupting the file.

export const MAX_X12_BYTES = 8_000_000; // maximum inbound X12 interchange size
export const MAX_X12_SEGMENTS = 200_000;
export const MAX_X12_SEGMENT_BYTES = 4_096;
export const ISA_LENGTH = 106; // including its terminator

export interface X12Delimiters {
  element: string;
  component: string;
  segment: string;
}

export interface X12Finding {
  severity: "error" | "warning";
  code: string;
  message: string;
  offset: number | null;
}

export interface X12Segment {
  id: string;
  /** Elements after the segment id: `elements[0]` is element 01. */
  elements: string[];
  /** Byte offset of the segment id, and one past its terminator. */
  start: number;
  end: number;
}

export interface X12Transaction {
  st01: string;
  st02: string;
  /** ST through SE inclusive. */
  segments: X12Segment[];
  start: number;
  end: number;
}

export interface X12Group {
  gs01: string;
  gs02: string;
  gs03: string;
  gs04: string;
  gs05: string;
  gs06: string;
  gs07: string; // responsible agency: X for X12
  gs08: string;
  ge01: string; // transaction count as the sender declared it
  transactions: X12Transaction[];
  start: number;
  end: number;
}

export interface X12Interchange {
  delimiters: X12Delimiters;
  sender_qualifier: string;
  sender_id: string; // ISA06 without its padding
  receiver_qualifier: string;
  receiver_id: string;
  isa09: string;
  isa10: string;
  isa11: string; // U: the US standards agency
  isa12: string;
  isa13: string;
  usage: string; // ISA15: P production, T test
  groups: X12Group[];
  start: number;
  end: number;
}

export interface X12ParseResult {
  interchanges: X12Interchange[];
  findings: X12Finding[];
  ok: boolean;
}

/** Bytes to a string where each character is one byte (latin1), so offsets stay byte offsets. */
export function bytesToLatin1(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return s;
}

/**
 * Whether an INBOUND interchange's ISA15 is acceptable. Production accepts only P. Sandbox accepts T
 * or P: a trading partner sandbox may send ISA15=P. Applies only to inbound files; outbound
 * interchanges (850s, 997s) keep T in sandbox and P in production, and mailbox/policy usage
 * settings are unchanged.
 */
export function inboundUsageAccepted(environment: "sandbox" | "production", usage: string): boolean {
  return environment === "sandbox" ? usage === "T" || usage === "P" : usage === "P";
}

const ISA_WIDTHS = [2, 10, 2, 10, 2, 15, 2, 15, 6, 4, 1, 5, 9, 1, 1, 1];

export function parseX12(input: string | Uint8Array): X12ParseResult {
  const text = typeof input === "string" ? input : bytesToLatin1(input);
  const findings: X12Finding[] = [];
  const err = (code: string, message: string, offset: number | null) => findings.push({ severity: "error", code, message, offset });
  const warn = (code: string, message: string, offset: number | null) => findings.push({ severity: "warning", code, message, offset });
  const interchanges: X12Interchange[] = [];
  const done = () => ({ interchanges, findings, ok: !findings.some((f) => f.severity === "error") });

  if (text.length > MAX_X12_BYTES) { err("TOO_LARGE", `File exceeds ${MAX_X12_BYTES} bytes.`, null); return done(); }
  if (/[^\x00-\xff]/.test(text)) { err("NOT_BYTES", "Input must be bytes (latin1), not decoded Unicode.", null); return done(); }

  let pos = skipWhitespace(text, 0);
  if (pos > 0) warn("LEADING_WHITESPACE", "Whitespace before the first ISA.", 0);
  if (pos >= text.length) { err("NO_ISA", "No ISA segment found.", null); return done(); }
  let segmentCount = 0;

  while (pos < text.length) {
    if (text.slice(pos, pos + 3) !== "ISA") { err("NO_ISA", "Expected an ISA segment.", pos); return done(); }
    if (text.length < pos + ISA_LENGTH) { err("SHORT_ISA", "The ISA segment does not have 106 characters.", pos); return done(); }
    const element = text[pos + 3];
    const component = text[pos + 104];
    const segment = text[pos + 105];
    const isaText = text.slice(pos, pos + 105);
    const isa = isaText.split(element);
    if (isa.length !== 17 || isa.slice(1).some((v, i) => v.length !== ISA_WIDTHS[i])) {
      err("BAD_ISA", "The ISA segment is not the fixed 106-byte layout.", pos); return done();
    }
    const delims = new Set([element, component, segment]);
    if (delims.size !== 3 || [...delims].some((d) => /[A-Za-z0-9 ]/.test(d))) {
      err("BAD_DELIMITERS", "Element, component and segment delimiters must be three distinct non-alphanumeric characters.", pos); return done();
    }
    const delimiters = { element, component, segment };
    if (isa[11] !== "U") warn("ISA11", `ISA11 is '${isa[11]}', not 'U'.`, pos);
    if (!/^\d{9}$/.test(isa[13])) err("ISA13", "ISA13 must be nine digits.", pos);
    const ic: X12Interchange = {
      delimiters,
      sender_qualifier: isa[5], sender_id: isa[6].replace(/ +$/, ""), receiver_qualifier: isa[7], receiver_id: isa[8].replace(/ +$/, ""), // only ISA's space padding
      isa09: isa[9], isa10: isa[10], isa11: isa[11], isa12: isa[12], isa13: isa[13], usage: isa[15], groups: [], start: pos, end: pos + ISA_LENGTH,
    };
    interchanges.push(ic);
    pos = skipSuffix(text, pos + ISA_LENGTH, segment);

    let group: X12Group | null = null;
    let tx: X12Transaction | null = null;
    // Sets, not array scans: a file may hold 100,000 groups or transactions.
    const groupControls = new Set<string>();
    let transactionControls = new Set<string>();
    let closed = false;
    while (pos < text.length && !closed) {
      const term = text.indexOf(segment, pos);
      if (term < 0) { err("UNTERMINATED", "The last segment has no terminator.", pos); return done(); }
      if (term - pos > MAX_X12_SEGMENT_BYTES) { err("SEGMENT_TOO_LONG", "A segment exceeds 4096 bytes.", pos); return done(); }
      if (++segmentCount > MAX_X12_SEGMENTS) { err("TOO_MANY_SEGMENTS", `More than ${MAX_X12_SEGMENTS} segments.`, pos); return done(); }
      const raw = text.slice(pos, term);
      const parts = raw.split(element);
      const seg: X12Segment = { id: parts[0], elements: parts.slice(1), start: pos, end: term + 1 };
      if (!/^[A-Z][A-Z0-9]{1,2}$/.test(seg.id)) { err("BAD_SEGMENT_ID", `Unreadable segment id '${seg.id.slice(0, 10)}'.`, pos); return done(); }
      pos = skipSuffix(text, term + 1, segment);
      const e = (n: number) => seg.elements[n - 1] ?? "";

      if (tx) {
        tx.segments.push(seg);
        if (seg.id === "SE") {
          tx.end = seg.end;
          if (e(2) !== tx.st02) err("SE02", `SE02 '${e(2)}' does not match ST02 '${tx.st02}'.`, seg.start);
          if (Number(e(1)) !== tx.segments.length || !/^\d+$/.test(e(1))) err("SE01", `SE01 says ${e(1)} segments; the transaction has ${tx.segments.length}.`, seg.start);
          tx = null;
        } else if (["ST", "GS", "GE", "ISA", "IEA"].includes(seg.id)) {
          err("UNCLOSED_ST", `${seg.id} inside an open transaction ${tx.st02}.`, seg.start); return done();
        }
        continue;
      }
      switch (seg.id) {
        case "GS":
          if (group) { err("UNCLOSED_GS", "GS inside an open group.", seg.start); return done(); }
          group = { gs01: e(1), gs02: e(2), gs03: e(3), gs04: e(4), gs05: e(5), gs06: e(6), gs07: e(7), gs08: e(8), ge01: "", transactions: [], start: seg.start, end: seg.end };
          if (!/^\d{1,9}$/.test(group.gs06)) err("GS06", "GS06 must be 1–9 digits.", seg.start);
          if (groupControls.has(group.gs06)) err("DUPLICATE_GS06", `Group control ${group.gs06} repeats in one interchange.`, seg.start);
          transactionControls = new Set();
          break;
        case "ST":
          if (!group) { err("ST_OUTSIDE_GS", "ST outside a functional group.", seg.start); return done(); }
          tx = { st01: e(1), st02: e(2), segments: [seg], start: seg.start, end: seg.end };
          if (!/^\d{4,9}$/.test(tx.st02)) err("ST02", "ST02 must be 4–9 digits.", seg.start);
          if (transactionControls.has(tx.st02)) err("DUPLICATE_ST02", `Transaction control ${tx.st02} repeats in one group.`, seg.start);
          transactionControls.add(tx.st02);
          group.transactions.push(tx);
          break;
        case "GE":
          if (!group) { err("GE_OUTSIDE_GS", "GE without a GS.", seg.start); return done(); }
          if (e(2) !== group.gs06) err("GE02", `GE02 '${e(2)}' does not match GS06 '${group.gs06}'.`, seg.start);
          if (Number(e(1)) !== group.transactions.length || !/^\d+$/.test(e(1))) err("GE01", `GE01 says ${e(1)} transactions; the group has ${group.transactions.length}.`, seg.start);
          group.ge01 = e(1);
          group.end = seg.end;
          ic.groups.push(group);
          groupControls.add(group.gs06);
          group = null;
          break;
        case "IEA":
          if (group) { err("UNCLOSED_GS", "IEA inside an open group.", seg.start); return done(); }
          if (e(2) !== ic.isa13) err("IEA02", `IEA02 '${e(2)}' does not match ISA13 '${ic.isa13}'.`, seg.start);
          if (Number(e(1)) !== ic.groups.length || !/^\d+$/.test(e(1))) err("IEA01", `IEA01 says ${e(1)} groups; the interchange has ${ic.groups.length}.`, seg.start);
          ic.end = seg.end;
          closed = true;
          break;
        default:
          err("OUTSIDE_ST", `Segment ${seg.id} outside a transaction.`, seg.start); return done();
      }
    }
    if (!closed) { err("NO_IEA", "The interchange has no IEA.", ic.start); return done(); }
    if (!ic.groups.length) err("NO_GS", "The interchange contains no functional group.", ic.start);
    pos = skipWhitespace(text, pos);
  }
  return done();
}

function skipWhitespace(text: string, pos: number): number {
  while (pos < text.length && (text[pos] === "\r" || text[pos] === "\n" || text[pos] === " " || text[pos] === "\t")) pos++;
  return pos;
}

// A CR and/or LF after a non-newline terminator is line wrapping, not data.
function skipSuffix(text: string, pos: number, terminator: string): number {
  if (terminator === "\n") return pos;
  if (text[pos] === "\r") pos++;
  if (text[pos] === "\n") pos++;
  return pos;
}

/** The exact bytes of one transaction (ST..SE) as they appear in the file. */
export function transactionText(text: string, tx: X12Transaction): string {
  return text.slice(tx.start, tx.end);
}

// ---------------------------------------------------------------------------------------------
// Writer

export const PUBNET_DELIMITERS: X12Delimiters = { element: "*", component: ">", segment: "\n" };

export interface X12EnvelopeInput {
  sender_id: string; // sender mailbox, e.g. S1000012
  receiver_id: string; // receiver mailbox, e.g. S2000024
  qualifier?: string; // ISA05/ISA07 qualifier, typically ZZ
  isa13: number;
  gs06: number;
  usage: "P" | "T";
  /** The moment the interchange is frozen, as UTC parts: YYYYMMDD and HHMM. */
  date: string;
  time: string;
  functional_id: string; // GS01: PO, PR, SH, IN, FA
  gs_sender?: string; // defaults to the mailbox ids
  gs_receiver?: string;
  transaction: { st01: string; st02: string; body: string[][] };
  delimiters?: X12Delimiters;
}

export class X12RenderError extends Error {
  constructor(message: string) { super(message); this.name = "X12RenderError"; }
}

const ISA13_MAX = 999_999_999;
const ENVELOPE_SEGMENTS = new Set(["ISA", "GS", "ST", "SE", "GE", "IEA"]);

/** Render one interchange holding one functional group with one transaction set. */
export function renderX12({ transaction, ...envelope }: X12EnvelopeInput): string {
  return renderX12Group({ ...envelope, transactions: [transaction] });
}

/** Several transaction sets of one type for a single ISA/GS envelope. */
export type X12GroupInput = Omit<X12EnvelopeInput, "transaction"> & { transactions: X12EnvelopeInput["transaction"][] };

/** Render one interchange holding one functional group with every given transaction set, in order. */
export function renderX12Group(input: X12GroupInput): string {
  const d = input.delimiters ?? PUBNET_DELIMITERS;
  const delimiters = [d.element, d.component, d.segment];
  if (new Set(delimiters).size !== 3 || delimiters.some((c) => !/^[\x00-\xff]$/.test(c) || /[A-Za-z0-9 ]/.test(c)))
    throw new X12RenderError("Delimiters must be three distinct non-alphanumeric bytes other than a space.");
  const q = input.qualifier ?? "ZZ";
  const check = (v: string, what: string) => {
    if (!/^[\x20-\x7e]*$/.test(v)) throw new X12RenderError(`${what} contains a non-ASCII or control character.`);
    for (const c of [d.element, d.component, d.segment]) if (v.includes(c)) throw new X12RenderError(`${what} contains the delimiter '${c === "\n" ? "\\n" : c}'.`);
    return v;
  };
  const id15 = (v: string, what: string) => {
    if (!/^[A-Z0-9]{2,15}$/.test(v)) throw new X12RenderError(`${what} must be 2–15 upper-case letters or digits.`);
    return v.padEnd(15, " ");
  };
  if (!Number.isInteger(input.isa13) || input.isa13 < 1 || input.isa13 > ISA13_MAX) throw new X12RenderError("ISA13 must be 1–999999999.");
  if (!Number.isInteger(input.gs06) || input.gs06 < 1 || input.gs06 > ISA13_MAX) throw new X12RenderError("GS06 must be 1–999999999.");
  if (!/^\d{8}$/.test(input.date) || !/^\d{4}$/.test(input.time)) throw new X12RenderError("Date is YYYYMMDD and time HHMM.");
  if (!input.transactions.length) throw new X12RenderError("A functional group needs at least one transaction.");
  if (!/^[A-Z]{2}$/.test(input.functional_id)) throw new X12RenderError("Bad GS01 or ST01.");
  const controls = new Set<string>();
  for (const { st01, st02 } of input.transactions) {
    if (!/^\d{4,9}$/.test(st02)) throw new X12RenderError("ST02 must be 4–9 digits.");
    if (!/^\d{3}$/.test(st01)) throw new X12RenderError("Bad GS01 or ST01.");
    if (st01 !== input.transactions[0].st01) throw new X12RenderError("A functional group carries one type of transaction.");
    if (controls.has(st02)) throw new X12RenderError(`ST02 ${st02} repeats in one group.`);
    controls.add(st02);
  }
  const isa13 = String(input.isa13).padStart(9, "0");
  const gs06 = String(input.gs06);
  const isa = ["ISA", "00", " ".repeat(10), "00", " ".repeat(10), q, id15(input.sender_id, "Sender mailbox"), q, id15(input.receiver_id, "Receiver mailbox"),
    input.date.slice(2), input.time, "U", "00401", isa13, "0", input.usage, d.component].join(d.element) + d.segment;
  if (isa.length !== ISA_LENGTH) throw new X12RenderError("ISA did not render to 106 bytes.");

  const seg = (elements: string[], what: string) => {
    let last = elements.length;
    while (last > 1 && elements[last - 1] === "") last--; // X12: no trailing empty elements
    const kept = elements.slice(0, last);
    if (!/^[A-Z][A-Z0-9]{1,2}$/.test(kept[0])) throw new X12RenderError(`Bad segment id in ${what}.`);
    const text = kept.map((v, i) => check(v, `${kept[0]}${String(i).padStart(2, "0")}`)).join(d.element);
    if (text.length > MAX_X12_SEGMENT_BYTES) throw new X12RenderError(`${kept[0]} is longer than ${MAX_X12_SEGMENT_BYTES} bytes.`);
    return text + d.segment;
  };
  for (const tx of input.transactions) for (const [id] of tx.body)
    if (ENVELOPE_SEGMENTS.has(id)) throw new X12RenderError(`${id} is an envelope segment and cannot appear in a transaction body.`);
  const body = input.transactions.flatMap((tx) => [
    ["ST", tx.st01, tx.st02], ...tx.body, ["SE", String(tx.body.length + 2), tx.st02],
  ]);
  const gsSender = input.gs_sender ?? input.sender_id, gsReceiver = input.gs_receiver ?? input.receiver_id;
  return isa
    + seg(["GS", input.functional_id, gsSender, gsReceiver, input.date, input.time, gs06, "X", "004010"], "GS")
    + body.map((s) => seg(s, s[0] ?? "segment")).join("")
    + seg(["GE", String(input.transactions.length), gs06], "GE")
    + seg(["IEA", "1", isa13], "IEA");
}

// ---------------------------------------------------------------------------------------------
// Shared value helpers

/** A SAN: six digits and a mod-11 check character (weights 7..2; 10 is X). */
export function computeSanCheckDigit(sixDigits: string): string {
  if (!/^\d{6}$/.test(sixDigits)) throw new X12RenderError("A SAN base must be six digits.");
  let sum = 0;
  for (let i = 0; i < 6; i++) sum += Number(sixDigits[i]) * (7 - i);
  const check = (11 - (sum % 11)) % 11;
  return check === 10 ? "X" : String(check);
}

export function isValidSan(san: string): boolean {
  if (!/^\d{6}[\dX]$/.test(san)) return false;
  return san[6] === computeSanCheckDigit(san.slice(0, 6));
}

/**
 * Integer cents to an X12 decimal with exactly two places: 2495 -> "24.95", 900 -> "9.00". R type
 * allows "9", but CBISAC profile samples always carry cents and some receivers read a fixed
 * scale.
 */
export function centsToX12(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new X12RenderError("Price must be a non-negative integer of cents.");
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

/**
 * An X12 decimal (R type, explicit point) to exact cents, or null when it carries a finer fraction
 * than a cent or is not a plain non-negative decimal. Never rounds.
 */
export function x12ToCents(value: string): number | null {
  const m = /^(\d*)(?:\.(\d*))?$/.exec(value.trim());
  if (!m || (!m[1] && !m[2])) return null;
  const frac = (m[2] ?? "").replace(/0+$/, "");
  if (frac.length > 2) return null;
  const cents = Number(m[1] || "0") * 100 + Number(frac.padEnd(2, "0") || "0");
  return Number.isSafeInteger(cents) ? cents : null;
}

/** Whether a value is a real calendar date written CCYYMMDD. */
export function isX12Date(value: string): boolean {
  if (!/^\d{8}$/.test(value)) return false;
  const iso = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
  const at = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === iso;
}

/** Whether a value is a 24-hour clock time written HHMM. */
export function isX12Time(value: string): boolean {
  return /^(?:[01]\d|2[0-3])[0-5]\d$/.test(value);
}

/** UTC YYYYMMDD and HHMM for an instant. */
export function x12DateTime(at: Date): { date: string; time: string } {
  const iso = at.toISOString();
  return { date: iso.slice(0, 10).replaceAll("-", ""), time: iso.slice(11, 16).replace(":", "") };
}
