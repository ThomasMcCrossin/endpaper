// The raw X12 view: every segment of a stored file, in file order, with its findings.
//
// The parser stops at the first fault it cannot read past and does not return envelope segments, so
// the file is tokenised again here, from the ISA delimiters, by the parser's own framing rules. Only
// offsets are kept for the whole file; elements are read for the page that was asked for.
//
// A response stays small whatever the file holds: the envelope tree covers the page only, and
// findings and text are capped. Sizes are counted as the bytes they take in JSON.
import { stageInterchanges, type StagedFile } from "./interchange.ts";
import {
  ISA_LENGTH, MAX_X12_BYTES, MAX_X12_SEGMENTS, MAX_X12_SEGMENT_BYTES, bytesToLatin1,
  type X12Delimiters, type X12Finding,
} from "./x12.ts";

export interface InspectorElement {
  /** Position name such as BEG03. */
  ref: string;
  value: string;
}
export interface InspectorSegment {
  /** 1-based across the whole file. */
  index: number;
  id: string;
  /** Plain-language name, when the segment is a common one. */
  label: string | null;
  start: number;
  end: number;
  depth: number;
  elements: InspectorElement[];
  findings: X12Finding[];
}
export interface InspectorEnvelope {
  sender: string;
  receiver: string;
  isa13: string;
  usage: string;
  created: string;
  delimiters: X12Delimiters;
  groups: { gs01: string; gs06: string; gs08: string; transactions: { st01: string; st02: string; first_segment: number; segment_count: number; ok: boolean }[] }[];
}
export interface InspectorView {
  /** False when the file has a framing error. */
  ok: boolean;
  byte_length: number;
  envelopes: InspectorEnvelope[];
  segments: InspectorSegment[];
  segment_total: number;
  offset: number;
  next_offset: number | null;
  /** Findings that do not fall on a segment shown on any page. */
  file_findings: X12Finding[];
  /** The start of the file as text when it could not be framed at all. */
  raw_preview: string | null;
}

export interface InspectorPageOptions { offset?: number; limit?: number }

export interface OpenedX12 {
  staged: StagedFile;
  /** Every envelope, group and transaction in the file. */
  outline(): InspectorEnvelope[];
  page(options?: InspectorPageOptions): InspectorView;
  /** The segment holding a byte, and the transaction that segment is in. */
  locate(offset: number): { segment: { index: number; id: string }; transaction: { st01: string; st02: string } | null } | null;
}

const MAX_LIMIT = 500;
const PREVIEW_BYTES = 2_000;
const MAX_ELEMENT_BYTES = 800_000; // every element on a page, names and punctuation included
const MAX_FILE_FINDINGS = 200;
const MAX_SEGMENT_FINDINGS = 500;
const MAX_MESSAGE_BYTES = 600;
const MAX_HEADER_BYTES = 32; // the longest real envelope or transaction header value is far shorter
const ISA_WIDTHS = [2, 10, 2, 10, 2, 15, 2, 15, 6, 4, 1, 5, 9, 1, 1, 1];

const LABELS: Record<string, string> = {
  ISA: "Interchange header", IEA: "Interchange trailer", GS: "Group header", GE: "Group trailer",
  ST: "Transaction header", SE: "Transaction trailer",
  BEG: "Purchase order header", BAK: "Order acknowledgement header", BSN: "Ship notice header", BIG: "Invoice header",
  CUR: "Currency", REF: "Reference", CSH: "Backorder instruction", DTM: "Date", ITD: "Payment terms",
  N1: "Party", N2: "Party name, continued", N3: "Street address", N4: "City, province and postal code",
  PO1: "Order line", IT1: "Invoice line", LIN: "Item identification", PID: "Item description",
  ACK: "Line status", SCH: "Line schedule", CTP: "Price", SN1: "Quantity shipped",
  HL: "Shipment level", TD1: "Packaging", TD5: "Carrier and routing", MAN: "Carton or pallet mark", PRF: "Purchase order reference",
  TDS: "Invoice total", TXI: "Tax", SAC: "Allowance or charge", CAD: "Carrier", ISS: "Shipment totals",
  CTT: "Totals",
  AK1: "Group being acknowledged", AK2: "Transaction being acknowledged", AK3: "Segment with an error",
  AK4: "Element with an error", AK5: "Transaction result", AK9: "Group result",
};

interface Slice {
  start: number;
  /** One past the terminator, or the end of the file. */
  end: number;
  /** One past the last character before the terminator. */
  stop: number;
  id: string;
  depth: number;
  delimiters: X12Delimiters;
  /** Where the segment sits, to build the tree for a page. */
  envelope: Envelope | null;
  group: Group | null;
  tx: Transaction | null;
}

/** The envelope as it is built, with each transaction's byte range kept to judge it by. */
type ShownGroup = InspectorEnvelope["groups"][number];
type Transaction = ShownGroup["transactions"][number] & { start: number; end: number };
type Group = Omit<ShownGroup, "transactions"> & { transactions: Transaction[] };
type Envelope = Omit<InspectorEnvelope, "groups"> & { groups: Group[] };

export function inspectX12(bytes: Uint8Array, options: InspectorPageOptions = {}): InspectorView {
  checkPage(options);
  return openX12(bytes).page(options);
}

function checkPage({ offset = 0, limit = 200 }: InspectorPageOptions): void {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("offset must be 0 or more.");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new RangeError(`limit must be 1 to ${MAX_LIMIT}.`);
}

/** Reads the file once, for a caller that needs several pages or the place of a byte. */
export function openX12(bytes: Uint8Array): OpenedX12 {
  const staged = stageInterchanges(bytes);
  const findings = allFindings(staged);
  // The parser refuses an oversized file, so there is nothing to line segments up with.
  const text = bytes.length > MAX_X12_BYTES ? "" : bytesToLatin1(bytes);
  const { slices, envelopes, truncated } = tokenise(text);
  // First, so the cap on findings cannot drop it.
  if (truncated) findings.unshift({ severity: "warning", code: "VIEW_TRUNCATED", message: `Only the first ${MAX_X12_SEGMENTS} segments are shown.`, offset: null });

  const onSegment = new Map<number, X12Finding[]>();
  const file_findings: X12Finding[] = [];
  const errorOffsets: number[] = [];
  for (const finding of findings) {
    if (finding.severity === "error" && finding.offset !== null) errorOffsets.push(finding.offset);
    const at = finding.offset === null ? -1 : containing(slices, finding.offset);
    if (at < 0) file_findings.push(finding);
    else {
      const list = onSegment.get(at);
      if (list) list.push(finding);
      else onSegment.set(at, [finding]);
    }
  }
  errorOffsets.sort((a, b) => a - b);

  const locate: OpenedX12["locate"] = (offset) => {
    const at = containing(slices, offset);
    if (at < 0) return null;
    const { id, tx } = slices[at]!;
    return { segment: { index: at + 1, id }, transaction: tx ? { st01: tx.st01, st02: tx.st02 } : null };
  };

  const header = (value: string) => cut(value, MAX_HEADER_BYTES);
  const outline = (keep: (item: Envelope | Group | Transaction) => boolean = () => true): InspectorEnvelope[] =>
    envelopes.filter(keep).map((envelope) => ({
      ...envelope,
      groups: envelope.groups.filter(keep).map((group) => ({
        gs01: header(group.gs01),
        gs06: header(group.gs06),
        gs08: header(group.gs08),
        transactions: group.transactions.filter(keep).map(({ start, end, ok, st01, st02, ...tx }) => (
          { ...tx, st01: header(st01), st02: header(st02), ok: ok && !anyWithin(errorOffsets, start, end) }
        )),
      })),
    }));

  const view = (options: InspectorPageOptions = {}): InspectorView => {
    checkPage(options);
    const { offset = 0, limit = 200 } = options;
    const page = slices.slice(offset, offset + limit);
    const found = page.map((_, i) => onSegment.get(offset + i) ?? []);
    const findingShare = fairShare(found.map((list) => list.length), MAX_SEGMENT_FINDINGS);
    const textShare = fairShare(page.map((slice) => elementBytes(text, slice)), MAX_ELEMENT_BYTES);
    let shortened = false;
    const segments = page.map((slice, i): InspectorSegment => {
      const { elements, short } = elementsWithin(text, slice, textShare);
      shortened ||= short;
      return {
        index: offset + i + 1,
        id: slice.id,
        label: Object.hasOwn(LABELS, slice.id) ? LABELS[slice.id]! : null,
        start: slice.start,
        end: slice.end,
        depth: slice.depth,
        elements,
        findings: found[i]!.slice(0, findingShare).map(brief),
      };
    });

    const hidden = Math.max(0, file_findings.length - MAX_FILE_FINDINGS)
      + found.reduce((sum, list) => sum + Math.max(0, list.length - findingShare), 0);
    const fileShown = file_findings.slice(0, MAX_FILE_FINDINGS).map(brief);
    if (hidden) fileShown.push({ severity: "warning", code: "FINDINGS_NOT_SHOWN", message: `${hidden} more findings are not shown. Correct the ones listed, then check the new file.`, offset: null });
    if (shortened) fileShown.push({ severity: "warning", code: "TEXT_SHORTENED", message: "Some long segments are cut short here (…). Open the original file to see them whole.", offset: null });

    // Only what the page touches, plus the first envelope, which names the sender and the separators.
    let lead: { group: Group; tx: Transaction } | null = null;
    const onPage = new Set<Envelope | Group | Transaction | null>(page.flatMap((slice) => [slice.envelope, slice.group, slice.tx]));
    // The screen finds a page's separators by the last transaction to start at or before it, so keep that one too.
    for (const group of page[0]?.envelope?.groups ?? [])
      for (const tx of group.transactions) if (tx.first_segment <= offset + 1) lead = { group, tx };
    if (lead) onPage.add(lead.group).add(lead.tx);

    return {
      ok: staged.ok && slices.length > 0,
      byte_length: bytes.length,
      envelopes: outline((item) => item === envelopes[0] || onPage.has(item)),
      segments,
      segment_total: slices.length,
      offset,
      next_offset: offset + limit < slices.length ? offset + limit : null,
      file_findings: fileShown,
      raw_preview: slices.length ? null : preview(bytes),
    };
  };
  return { staged, outline: () => outline(), page: view, locate };
}

/** The file's framing findings and each document's own, without repeats. */
function allFindings(staged: ReturnType<typeof stageInterchanges>): X12Finding[] {
  const seen = new Set<string>();
  const out: X12Finding[] = [];
  const add = ({ severity, code, message, offset }: X12Finding) => {
    const key = JSON.stringify([severity, code, offset, message]);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ severity, code, message, offset });
  };
  for (const finding of staged.findings) add(finding);
  for (const { document } of staged.transactions) for (const finding of document.value?.findings ?? []) add(finding);
  return out;
}

/** The delimiters an ISA at `pos` declares, or null when it is not the fixed 106-byte layout. */
function readIsa(text: string, pos: number): X12Delimiters | null {
  if (!text.startsWith("ISA", pos) || text.length < pos + ISA_LENGTH) return null;
  const element = text[pos + 3]!;
  const component = text[pos + 104]!;
  const segment = text[pos + 105]!;
  const parts = text.slice(pos, pos + 105).split(element);
  if (parts.length !== 17 || parts.slice(1).some((value, i) => value.length !== ISA_WIDTHS[i])) return null;
  const distinct = new Set([element, component, segment]);
  if (distinct.size !== 3 || [...distinct].some((d) => /[A-Za-z0-9 ]/.test(d))) return null;
  return { element, component, segment };
}

function skipWhitespace(text: string, pos: number): number {
  while (pos < text.length && " \t\r\n".includes(text[pos]!)) pos++;
  return pos;
}

function tokenise(text: string): { slices: Slice[]; envelopes: Envelope[]; truncated: boolean } {
  const slices: Slice[] = [];
  const envelopes: Envelope[] = [];
  let delimiters: X12Delimiters | null = null;
  let envelope: Envelope | null = null;
  let group: Group | null = null;
  let tx: Transaction | null = null;
  let pos = skipWhitespace(text, 0);

  while (pos < text.length) {
    if (slices.length >= MAX_X12_SEGMENTS) return { slices, envelopes, truncated: true };
    const isa: X12Delimiters | null = readIsa(text, pos);
    if (isa) delimiters = isa;
    // Without one readable ISA there are no delimiters to split on.
    if (!delimiters) break;

    // The ISA is fixed width, so its terminator is found by position.
    const found: number = isa ? pos + ISA_LENGTH - 1 : text.indexOf(delimiters.segment, pos);
    const stop = found < 0 ? text.length : found;
    const end = found < 0 ? text.length : found + 1;
    // Only the head is needed for envelope bookkeeping, and junk may be megabytes long.
    const head = text.slice(pos, Math.min(stop, pos + MAX_X12_SEGMENT_BYTES)).split(delimiters.element);
    const id = head[0]!.slice(0, 16);
    const e = (n: number) => head[n] ?? "";
    let depth = tx ? 3 : group ? 2 : envelope ? 1 : 0;
    // A trailer still belongs to what it closes.
    const open = { envelope, group, tx };

    if (isa) {
      depth = 0;
      group = tx = null;
      envelope = {
        sender: e(6).replace(/ +$/, ""), receiver: e(8).replace(/ +$/, ""), isa13: e(13), usage: e(15),
        created: created(e(9), e(10)), delimiters: isa, groups: [],
      };
      envelopes.push(envelope);
    } else if (id === "IEA") {
      depth = 0;
      envelope = group = null;
      tx = null;
    } else if (id === "GS" && envelope) {
      depth = 1;
      tx = null;
      group = { gs01: e(1), gs06: e(6), gs08: e(8), transactions: [] };
      envelope.groups.push(group);
    } else if (id === "GE" && group) {
      depth = 1;
      group = tx = null;
    } else if (id === "ST" && group) {
      depth = 2;
      // `ok` stays false until the SE arrives.
      tx = { st01: e(1), st02: e(2), first_segment: slices.length + 1, segment_count: 1, ok: false, start: pos, end };
      group.transactions.push(tx);
    } else if (tx) {
      tx.segment_count += 1;
      tx.end = end;
      if (id === "SE") {
        depth = 2;
        tx.ok = found >= 0;
        tx = null;
      }
    }

    slices.push({
      start: pos, end, stop, id, depth, delimiters,
      // A header belongs to what it opens.
      envelope: envelope ?? open.envelope, group: group ?? (isa ? null : open.group), tx: tx ?? (id === "SE" ? open.tx : null),
    });
    pos = end;
    // The parser skips whitespace between segments, so positions must too.
    pos = skipWhitespace(text, pos);
  }
  return { slices, envelopes, truncated: false };
}

function created(date: string, time: string): string {
  if (!/^\d{6}$/.test(date) || !/^\d{4}$/.test(time)) return `${date} ${time}`;
  return `20${date.slice(0, 2)}-${date.slice(2, 4)}-${date.slice(4)} ${time.slice(0, 2)}:${time.slice(2)}`;
}

/** Bytes a string takes in JSON, rounded up. */
function weight(code: number): number {
  if (code < 0x20 || (code >= 0xd800 && code < 0xe000)) return 6;
  if (code === 0x22 || code === 0x5c) return 2;
  return code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
}

function size(value: string): number {
  let total = 0;
  for (let i = 0; i < value.length; i++) total += weight(value.charCodeAt(i));
  return total;
}

/** `value`, cut with "…" when it takes more than `max` bytes. */
function cut(value: string, max: number): string {
  let used = 0;
  for (let i = 0; i < value.length; i++) {
    used += weight(value.charCodeAt(i));
    if (used > max) return `${value.slice(0, i)}…`;
  }
  return value;
}

const brief = (finding: X12Finding): X12Finding => ({ ...finding, message: cut(finding.message, MAX_MESSAGE_BYTES) });

/** The most each item may keep so that all of them fit in `total`: small ones stay whole. */
function fairShare(sizes: readonly number[], total: number): number {
  let left = total;
  const sorted = [...sizes].sort((a, b) => a - b);
  for (let i = 0; i < sorted.length; i++) {
    const share = Math.floor(left / (sorted.length - i));
    if (sorted[i]! > share) return share;
    left -= sorted[i]!;
  }
  return Infinity;
}

/** Values exactly as sent. A segment past the X12 size limit is cut, and says so. */
function valuesOf(text: string, slice: Slice): string[] {
  const long = slice.stop - slice.start > MAX_X12_SEGMENT_BYTES;
  const raw = text.slice(slice.start, long ? slice.start + MAX_X12_SEGMENT_BYTES : slice.stop);
  // ISA16 is the component separator itself, which the fixed layout keeps out of the split.
  const values = raw.split(slice.delimiters.element).slice(1);
  if (long && values.length) values[values.length - 1] += "…";
  return values;
}

/** What one element takes besides its value: `{"ref":"BEG03","value":""},`. */
const elementOverhead = (slice: Slice): number => 26 + size(slice.id);

function elementBytes(text: string, slice: Slice): number {
  const overhead = elementOverhead(slice);
  return valuesOf(text, slice).reduce((sum, value) => sum + overhead + size(value), 0);
}

/** The segment's elements, as many as fit in `max` bytes; the last one kept may be cut. */
function elementsWithin(text: string, slice: Slice, max: number): { elements: InspectorSegment["elements"]; short: boolean } {
  const overhead = elementOverhead(slice);
  const elements: InspectorSegment["elements"] = [];
  let left = max;
  for (const [i, value] of valuesOf(text, slice).entries()) {
    const room = left - overhead;
    const kept = room < 0 ? null : cut(value, room);
    if (kept !== null) elements.push({ ref: `${slice.id}${String(i + 1).padStart(2, "0")}`, value: kept });
    if (kept !== value) {
      // With no room for another element, the one before says there was more.
      if (kept === null && elements.length) elements[elements.length - 1]!.value += "…";
      return { elements, short: true };
    }
    left = room - size(value);
  }
  return { elements, short: false };
}

/** Index of the segment holding byte `offset`, or -1 when it falls between segments. */
function containing(slices: readonly Slice[], offset: number): number {
  let low = 0;
  let high = slices.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (offset < slices[mid]!.start) high = mid - 1;
    else if (offset >= slices[mid]!.end) low = mid + 1;
    else return mid;
  }
  return -1;
}

function anyWithin(sorted: readonly number[], start: number, end: number): boolean {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (sorted[mid]! < start) low = mid + 1;
    else high = mid;
  }
  return low < sorted.length && sorted[low]! < end;
}

function preview(bytes: Uint8Array): string {
  // Control characters become their Unicode "control picture" so they can be seen.
  return bytesToLatin1(bytes.subarray(0, PREVIEW_BYTES))
    .replace(/[\x00-\x1f]/g, (c) => String.fromCharCode(0x2400 + c.charCodeAt(0)))
    .replace(/\x7f/g, "␡")
    .replace(/[\x80-\x9f]/g, "·");
}

/** Values come back one character per byte. Gives the text as written when it is UTF-8. */
export function utf8Text(value: string): string {
  if (!/[\x80-\xff]/.test(value)) return value;
  // Cutting a long value adds a "…", and may split the character before it.
  const short = value.endsWith("…");
  const body = short ? value.slice(0, -1) : value;
  if (/[^\x00-\xff]/.test(body)) return value;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(body, (c) => c.charCodeAt(0)), { stream: short }) + (short ? "…" : "");
  } catch {
    return value;
  }
}
