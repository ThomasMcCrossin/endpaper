// One plain sentence for each segment the EDI package reads. Pure, and never throws: a value that is
// missing or not understood is said to be so, not guessed.
import { CBISAC_ACK_CODES, functionalAckStatus, isX12Date, type FunctionalAckStatus } from "@endpaper/edi";

export interface ExplainedSegment {
  id: string;
  label?: string | null;
  elements: readonly { value: string }[];
}
export interface ExplainContext {
  /** ST01 of the document the segment is in. */
  transaction?: string | undefined;
}

const MAX_QUOTED = 60;

/** Text from the file without the characters that could reorder or break up the words around it. */
export const plain = (value: string): string =>
  value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, " ").trim();

/** A value from the file, made safe to read inside a sentence. */
function clean(value: string): string {
  const text = plain(value);
  return text.length > MAX_QUOTED ? `${text.slice(0, MAX_QUOTED)}…` : text;
}

const look = (table: Readonly<Record<string, string>>, key: string): string | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined;

/** The meaning of a code, or the code itself when it is not one we know. */
const named = (table: Readonly<Record<string, string>>, code: string, what: string): string =>
  look(table, code) ?? (code ? `${what} "${code}" (not a code this page knows)` : `${what} not given`);

const given = (value: string): string => value || "not given";

/** CCYYMMDD or YYMMDD with dashes; anything else as sent. */
function date(value: string): string {
  if (!value) return "not given";
  const full = /^\d{6}$/.test(value) ? `20${value}` : value;
  if (!isX12Date(full)) return `"${value}" (not a real date)`;
  return `${full.slice(0, 4)}-${full.slice(4, 6)}-${full.slice(6)}`;
}

/** A decimal amount in dollars, as sent: "25" and "25.00" both read $25.00. No floating point. */
export function dollars(value: string): string {
  const parts = /^(-?)(\d*)(?:\.(\d*))?$/.exec(value);
  if (!parts || !(parts[2] || parts[3])) return value ? `"${value}" (not a readable amount)` : "an amount not given";
  const whole = parts[2]!.replace(/^0+(?=\d)/, "") || "0";
  return `${parts[1]}$${whole}.${(parts[3] ?? "").padEnd(2, "0")}`;
}

/** An amount sent as whole cents, as TDS01 and SAC05 are: "13976" reads $139.76. */
export function cents(value: string): string {
  const parts = /^(-?)(\d+)$/.exec(value);
  if (!parts) return value ? `"${value}" (not a whole number of cents)` : "an amount not given";
  const digits = parts[2]!.replace(/^0+/, "").padStart(3, "0");
  return `${parts[1]}$${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

function count(value: string, one: string, many = `${one}s`): string {
  if (!value) return `an unstated number of ${many}`;
  if (!/^\d+$/.test(value)) return `"${value}" ${many} (not a whole number)`;
  return `${value} ${/^0*1$/.test(value) ? one : many}`;
}

/** A quantity with its unit: UN and EA are single copies. */
function copies(quantity: string, unit: string): string {
  if (unit === "UN" || unit === "EA" || !unit) return count(quantity, "copy", "copies");
  return `quantity ${given(quantity)} (unit "${unit}")`;
}

/** The book named by the qualifier and number pairs that start at `from`. */
function book(values: readonly string[], from: number): string {
  const names: Record<string, string> = { EN: "ISBN", IB: "ISBN-10", UK: "GTIN-14" };
  let other = "";
  for (let i = from; i < values.length; i += 2) {
    const qualifier = values[i]!, number = values[i + 1] ?? "";
    // A purchase order number is not the book; the line sentence gives it separately.
    if (!number || qualifier === "PO") continue;
    const name = look(names, qualifier);
    if (name) return `${name} ${number}`;
    other ||= `item number ${number} (type "${qualifier}")`;
  }
  return other || "no book number given";
}

const PERCENT = /^(\d*)(?:\.(\d{0,9}))?$/;
/** "0.60" as a discount: 40%. Null unless the multiplier is from 0 to 1. */
function discount(multiplier: string): string | null {
  const parts = PERCENT.exec(multiplier);
  if (!parts || !(parts[1] || parts[2])) return null;
  const places = (parts[2] ?? "").length;
  const scale = 10n ** BigInt(places);
  const off = (scale - BigInt((parts[1] || "0") + (parts[2] ?? ""))) * 100n;
  if (off < 0n) return null;
  const rest = places ? String(off % scale).padStart(places, "0").replace(/0+$/, "") : "";
  return `${off / scale}${rest ? `.${rest}` : ""}%`;
}

const GROUPS: Record<string, string> = { PO: "purchase orders", PR: "order acknowledgements", SH: "ship notices", IN: "invoices", FA: "functional acknowledgements" };
export const DOCUMENTS: Readonly<Record<string, string>> = { "850": "purchase order", "855": "order acknowledgement", "856": "ship notice", "810": "invoice", "997": "functional acknowledgement" };
const BACKORDER: Record<string, string> = {
  O: "backorder anything out of stock, including books not yet published",
  Y: "backorder a book that is out of stock",
  B: "backorder new titles only",
  N: "do not backorder",
};
const DATES: Record<string, string> = { "001": "Cancel anything not shipped by", "011": "Shipped on", "067": "Expected delivery date:", "068": "Expected ship date:" };
const PARTIES: Record<string, string> = { BT: "Bill to", ST: "Ship to", VN: "Supplier", SF: "Shipped from" };
const PRICES: Record<string, string> = { SR: "list price", NT: "net price" };
const LEVELS: Record<string, string> = { S: "the shipment", O: "an order", T: "a pallet", P: "a carton", I: "a book" };
const TAXES: Record<string, string> = { GS: "GST or HST", SP: "Provincial sales tax" };
const LINE_STATUS: Record<string, string> = { IA: "Accepted", IB: "Backordered", IR: "Rejected" };
export const RESULTS: Readonly<Record<FunctionalAckStatus, string>> = { accepted: "accepted", errors: "accepted, with errors noted", partial: "partly accepted", rejected: "rejected" };

const verdict = (code: string): string => {
  const status = functionalAckStatus(code);
  return status ? RESULTS[status] : (code ? `result "${code}" (not a code this page knows)` : "result not given");
};

const documentName = (type: string): string => {
  const name = look(DOCUMENTS, type);
  return name ? `${/^[aeiou]/.test(name) ? "an" : "a"} ${name} (${type})` : `a document of type "${type}"`;
};

type Writer = (e: (n: number) => string, values: readonly string[], context: ExplainContext) => string;

const orderLine: Writer = (e, values) => {
  const basis = look(PRICES, e(5)) ?? (e(5) ? `price (type "${e(5)}")` : "price (type not given)");
  const price = e(4) ? `at ${dollars(e(4))} ${basis}` : "with no price given";
  let order = "";
  for (let i = 5; i < values.length; i += 2) if (values[i] === "PO" && values[i + 1]) order ||= `, for purchase order ${values[i + 1]}`;
  return `Line ${given(e(1))}: ${copies(e(2), e(3))} ${price}, ${book(values, 5)}${order}.`;
};

const WRITERS: Record<string, Writer> = {
  ISA: (e) => {
    const usage = e(15) === "T" ? "marked as test data" : e(15) === "P" ? "marked as live data" : "not clearly marked as test or live";
    return `Opens envelope ${given(e(13))} from ${given(e(6))} to ${given(e(8))}, made ${date(e(9))}, ${usage}.`;
  },
  GS: (e) => `Opens group ${given(e(6))} of ${named(GROUPS, e(1), "document group")} from ${given(e(2))} to ${given(e(3))}.`,
  ST: (e) => `Starts document ${given(e(2))}: ${e(1) ? documentName(e(1)) : "type not given"}.`,
  SE: (e) => `Ends document ${given(e(2))}, which says it has ${count(e(1), "segment")}.`,
  GE: (e) => `Ends group ${given(e(2))}, which says it holds ${count(e(1), "document")}.`,
  IEA: (e) => `Closes envelope ${given(e(2))}, which says it holds ${count(e(1), "group")}.`,
  BEG: (e) => {
    const kind = e(1) === "00" ? "New purchase order" : e(1) === "01" ? "Cancellation of purchase order" : `Purchase order (purpose "${given(e(1))}")`;
    return `${kind} ${given(e(3))}, dated ${date(e(5))}.`;
  },
  BAK: (e) => {
    const kind = e(1) === "04" ? "A change to the answer" : "The answer";
    const reach = e(2) === "AE" ? " It lists exceptions only." : "";
    return `${kind} to purchase order ${given(e(3))} of ${date(e(4))}, sent ${date(e(9))}.${reach}`;
  },
  BSN: (e) => `Ship notice ${given(e(2))}, made ${date(e(3))}.${e(1) === "00" ? "" : ` It is not marked as a new notice (purpose "${given(e(1))}").`}`,
  BIG: (e) => `${["", "PR"].includes(e(7)) && ["", "00"].includes(e(8)) ? "Invoice" : `Invoice, credit or cancellation (type "${given(e(7))}", purpose "${given(e(8))}")`} ${given(e(2))}, dated ${date(e(1))}, for purchase order ${given(e(4))}.`,
  CUR: (e) => {
    const currency = look({ CAD: "Canadian dollars (CAD)", USD: "US dollars (USD)" }, e(2));
    return currency ? `Amounts are in ${currency}.` : `Currency "${given(e(2))}" (not one this page knows).`;
  },
  CSH: (e) => `Backorder rule: ${named(BACKORDER, e(1), "rule")}.`,
  REF: (e) => e(1) === "PD" ? `Promotion code ${given(e(2))}.` : `Reference ${given(e(2))}, of type "${given(e(1))}".`,
  DTM: (e) => {
    const what = look(DATES, e(1));
    return what ? `${what} ${date(e(2))}.` : `Date ${date(e(2))}, of type "${given(e(1))}".`;
  },
  N1: (e) => {
    const who = look(PARTIES, e(1)) ?? `Party of type "${given(e(1))}"`;
    const id = !e(4) ? "" : e(3) === "15" ? `SAN ${e(4)}` : `number ${e(4)}`;
    return `${who}: ${[e(2), id].filter(Boolean).join(", ") || "not given"}.`;
  },
  PO1: orderLine,
  IT1: orderLine,
  PID: (e) => e(5) ? `Title or description: ${e(5)}.` : "A description line with no text.",
  CTP: (e) => {
    const kind = e(2) === "SLP" ? "List price" : `Price of type "${given(e(2))}":`;
    const list = e(3) ? `${kind} ${dollars(e(3))}` : `${kind} not given`;
    if (!e(7)) return `${list}.`;
    const off = e(6) === "DIS" ? discount(e(7)) : null;
    return off ? `${list}, multiplied by ${e(7)} (a ${off} discount).` : `${list}, with multiplier "${e(7)}" (not a discount this page can read).`;
  },
  CTT: (e, _values, { transaction }) => transaction === "856"
    ? `Check totals: ${count(e(1), "shipment level")} and ${count(e(2), "copy", "copies")}.`
    : `Check totals: ${count(e(1), "order line")} and ${count(e(2), "copy", "copies")}.`,
  ACK: (e) => {
    const code = e(29);
    const known = e(27) === "BI" && e(28) === "ACK" ? CBISAC_ACK_CODES.get(code) : undefined;
    const meaning = known ? `${known.meaning} (code ${code}).`
      : code ? `Status code "${code}" is not one this page knows.`
      : `${named(LINE_STATUS, e(1), "status")}.`;
    const when = e(5) ? ` ${e(4) === "067" ? "Delivery" : e(4) === "068" ? "Ship" : "Status"} date ${date(e(5))}.` : "";
    return `For ${copies(e(2), e(3))}: ${meaning}${when}`;
  },
  SCH: (e) => {
    const when = e(5) === "067" ? "for delivery" : e(5) === "068" ? "to ship" : "scheduled";
    return `Schedule: ${copies(e(1), e(2))} ${when} on ${date(e(6))}.`;
  },
  HL: (e) => `Level ${given(e(1))} is ${named(LEVELS, e(3), "level type")}${e(2) ? `, inside level ${e(2)}` : ""}.`,
  TD1: (e) => `Packaging: ${count(e(2), "package")}${e(1) ? `, packaging code ${e(1)}` : ""}.`,
  TD5: (e) => e(5) || e(3) ? `Carrier or route: ${[e(5), e(3) && `code ${e(3)}`].filter(Boolean).join(", ")}.` : "Carrier and routing details, with no carrier named.",
  PRF: (e) => `These goods are for purchase order ${given(e(1))}${e(4) ? `, dated ${date(e(4))}` : ""}.`,
  MAN: (e) => {
    const mark = (type: string, number: string) => type === "GM" || type === "AA"
      ? `Barcode on this carton or pallet (SSCC): ${given(number)}.`
      : `Mark on this carton or pallet: ${given(number)}, of type "${given(type)}".`;
    return `${mark(e(1), e(2))}${e(4) || e(5) ? ` ${mark(e(4), e(5))}` : ""}`;
  },
  LIN: (e, values) => `Line ${given(e(1))} is ${book(values, 1)}.`,
  SN1: (e) => `${copies(e(2), e(3))} shipped.`,
  ITD: (e) => e(2) === "3" && e(7) ? `Payment is due ${count(e(7), "day")} after the invoice date.` : "Payment terms that need to be read by a person.",
  TDS: (e) => `Invoice total: ${cents(e(1))}.`,
  TXI: (e) => `${look(TAXES, e(1)) ?? `Tax of type "${given(e(1))}"`}: ${dollars(e(2))}.`,
  SAC: (e) => {
    const kind = e(1) === "C" ? "Charge" : e(1) === "A" ? "Allowance (money off)" : `Allowance or charge (type "${given(e(1))}")`;
    const what = e(2) === "G830" ? " for freight" : e(2) ? ` with code ${e(2)}` : "";
    return `${kind}${what}: ${cents(e(5))}.`;
  },
  CAD: (e) => e(5) ? `Carrier or route: ${e(5)}.` : "Carrier details, with no carrier named.",
  ISS: (e) => {
    const weight = e(3) ? `, weight ${e(3)}${e(4) ? ` (unit "${e(4)}")` : ""}` : "";
    return `Shipment totals: quantity ${given(e(1))}${e(2) ? ` (unit "${e(2)}")` : ""}${weight}.`;
  },
  AK1: (e) => `This answers group ${given(e(2))} of ${named(GROUPS, e(1), "document group")}.`,
  AK2: (e) => `About document ${given(e(2))}, ${e(1) ? documentName(e(1)) : "type not given"}.`,
  AK3: (e) => `Error in segment ${given(e(1))}, number ${given(e(2))} in the document${e(4) ? ` (error code ${e(4)})` : ""}.`,
  AK4: (e) => `Error in element ${given(e(1))} of that segment${e(3) ? ` (error code ${e(3)})` : ""}${e(4) ? `. The value was "${e(4)}"` : ""}.`,
  AK5: (e) => `That document was ${verdict(e(1))}.`,
  AK9: (e) => `The whole group was ${verdict(e(1))}: ${given(e(4))} of ${count(e(3), "document")} received ${/^0*1$/.test(e(4)) ? "was" : "were"} accepted.`,
};

export function explainSegment(segment: ExplainedSegment, context: ExplainContext = {}): string {
  const write = Object.hasOwn(WRITERS, segment.id) ? WRITERS[segment.id]! : null;
  if (!write) {
    const name = segment.label || `Segment "${clean(segment.id)}"`;
    return `${name}. This page has no further explanation for it.`;
  }
  const values = segment.elements.map((element) => clean(element.value));
  return write((n) => values[n - 1] ?? "", values, context);
}
