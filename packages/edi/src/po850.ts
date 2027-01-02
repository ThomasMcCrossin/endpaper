// CBISAC 004010 850 purchase order, the transaction body only. Pure: no I/O.
//
// Rules from BookNet Canada's 850 guide and PubNet's best practices; SOURCES.md links to both:
// - BEG*00*SA*<po>**<CCYYMMDD>**AC; some older supplier systems do not acknowledge without the AC.
// - CUR*SE*<CAD|USD> is mandatory. CSH carries the caller's backorder rule.
// - N1 BT/ST/VN carry bare SANs with qualifier 15, never the S-prefixed mailbox id. Suppliers route
//   by the ship-to SAN; address segments are ignored, so none are sent.
// - PO1 uses EN (ISBN-13), an explicit unit of measure and a positive known price with its basis.
//   A known unit price is required on every line; unknown or zero prices are refused.
// - One wire line per ISBN: suppliers de-duplicate on PO/SAN/ISBN and may cancel later lines, so a
//   repeated ISBN is refused here; the caller aggregates only lines whose terms agree.
// - The PO number is never truncated; a supplier's shorter limit is an error.
import { isbn10to13, isValidIsbn10, isValidIsbn13 } from "./isbn.ts";
import {
  centsToX12, isValidSan, isX12Date, renderX12, X12RenderError, x12ToCents,
  type X12EnvelopeInput, type X12Finding, type X12Transaction,
} from "./x12.ts";

export type BackorderRule = "O" | "B" | "Y" | "N";

interface Edi850LineItem {
  isbn13: string;
  qty: number;
  /** Printed on PID; sanitized to ASCII and cut to 80 characters (informational only). */
  description?: string | null;
}

/** Explicit prices bind PO104 to PO105; legacy net callers still render NT. */
export type Edi850Line = Edi850LineItem & (
  | { price_basis: "SR" | "NT"; unit_price_cents: number | null; net_unit_cents?: never }
  | { net_unit_cents: number | null; price_basis?: never; unit_price_cents?: never }
);

export interface Edi850Order {
  po_number: string;
  order_date: string; // CCYYMMDD
  currency: "CAD" | "USD";
  backorder: BackorderRule;
  bill_to_san: string;
  ship_to_san: string;
  vendor_san: string;
  promo_code?: string | null;
  cancel_after?: string | null; // CCYYMMDD
  max_po_length?: number; // a supplier profile's limit (e.g. 13); the spec allows 22
  lines: Edi850Line[];
}

export const MAX_850_LINES = 2_000;
const MAX_850_QTY = 999_999_999;
const MAX_FINDINGS = 200;

/** The segments between ST and SE, each as [id, ...elements]. */
export function build850Body(order: Edi850Order): string[][] {
  const max = order.max_po_length ?? 22;
  if (max < 1 || max > 22) throw new X12RenderError("A PO number limit must be 1–22.");
  if (!/^[A-Za-z0-9-]+$/.test(order.po_number) || order.po_number.length > max)
    throw new X12RenderError(`PO number '${order.po_number}' must be 1–${max} letters, digits or hyphens.`);
  if (!isX12Date(order.order_date)) throw new X12RenderError("Order date must be a real date written CCYYMMDD.");
  if (order.cancel_after != null) {
    if (!isX12Date(order.cancel_after)) throw new X12RenderError("Cancel date must be a real date written CCYYMMDD.");
    if (order.cancel_after < order.order_date) throw new X12RenderError("Cancel date cannot be before the order date.");
  }
  for (const [what, san] of [["Bill-to", order.bill_to_san], ["Ship-to", order.ship_to_san], ["Vendor", order.vendor_san]] as const)
    if (!isValidSan(san)) throw new X12RenderError(`${what} SAN '${san}' is not a valid SAN.`);
  if (order.promo_code != null && !/^[A-Za-z0-9-]{1,30}$/.test(order.promo_code)) throw new X12RenderError("A promotion code is 1–30 letters, digits or hyphens.");
  if (!order.lines.length) throw new X12RenderError("A purchase order needs at least one line.");
  if (order.lines.length > MAX_850_LINES) throw new X12RenderError(`At most ${MAX_850_LINES} lines per order.`);

  const seen = new Set<string>();
  const body: string[][] = [
    ["BEG", "00", "SA", order.po_number, "", order.order_date, "", "AC"],
    ["CUR", "SE", order.currency],
  ];
  if (order.promo_code) body.push(["REF", "PD", order.promo_code]);
  body.push(["CSH", order.backorder]);
  if (order.cancel_after) body.push(["DTM", "001", order.cancel_after]);
  body.push(["N1", "BT", "", "15", order.bill_to_san], ["N1", "ST", "", "15", order.ship_to_san], ["N1", "VN", "", "15", order.vendor_san]);
  let units = 0;
  order.lines.forEach((l, i) => {
    if (!isValidIsbn13(l.isbn13)) throw new X12RenderError(`Line ${i + 1}: '${l.isbn13}' is not a valid ISBN-13.`);
    if (seen.has(l.isbn13)) throw new X12RenderError(`Line ${i + 1}: ISBN ${l.isbn13} is already on this order; send one line per ISBN.`);
    seen.add(l.isbn13);
    if (!Number.isSafeInteger(l.qty) || l.qty < 1 || l.qty > MAX_850_QTY) throw new X12RenderError(`Line ${i + 1}: quantity must be a positive whole number.`);
    units += l.qty;
    let basis: "SR" | "NT";
    let cents: number | null | undefined;
    if ("price_basis" in l || "unit_price_cents" in l) {
      if ((l.price_basis !== "SR" && l.price_basis !== "NT") || "net_unit_cents" in l)
        throw new X12RenderError(`Line ${i + 1}: specify an SR or NT price basis and unit price, without a legacy net cost.`);
      basis = l.price_basis;
      cents = l.unit_price_cents;
    } else {
      basis = "NT";
      cents = l.net_unit_cents;
    }
    const label = basis === "SR" ? "list unit price" : "net unit cost";
    if (typeof cents !== "number" || !Number.isSafeInteger(cents) || cents <= 0)
      throw new X12RenderError(`PO ${order.po_number}, line ${i + 1}, ISBN ${l.isbn13}: enter a positive known ${label} in ${order.currency} (whole cents) before creating an 850.`);
    body.push(["PO1", String(i + 1), String(l.qty), "UN", centsToX12(cents), basis, "EN", l.isbn13]);
    const description = pidText(l.description);
    if (description) body.push(["PID", "F", "", "", "", description]);
  });
  if (units > 9_999_999_999) throw new X12RenderError("CTT02 exceeds ten digits.");
  body.push(["CTT", String(order.lines.length), String(units)]);
  return body;
}

// Titles carry accents and punctuation; PID is free text, so fold to plain ASCII and drop anything
// that could be a delimiter. It never identifies the item (the ISBN does).
// Letters and punctuation that decomposition leaves whole, so they would otherwise be dropped.
const PID_FOLDS: readonly (readonly [RegExp, string])[] = [
  [/[œŒ]/g, "oe"], [/[æÆ]/g, "ae"], [/[ßẞ]/g, "ss"], [/[øØ]/g, "o"], [/[đĐ]/g, "d"], [/[łŁ]/g, "l"],
  [/[\u2018-\u201b]/g, "'"], [/[\u201c-\u201f]/g, '"'], [/[\u2010-\u2015\u2212]/g, "-"],
];

function pidText(text: string | null | undefined): string {
  if (!text) return "";
  const folded = PID_FOLDS.reduce((value, [from, to]) => value.replace(from, to), text);
  return folded.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\x20-\x7e]/g, "").replace(/[*>~^|]/g, " ")
    .replace(/\s+/g, " ").trim().toUpperCase().slice(0, 80).trim();
}

/** Render one complete interchange containing one 850 transaction for `order`. */
export function render850(
  envelope: Omit<X12EnvelopeInput, "functional_id" | "transaction"> & { st02: string },
  order: Edi850Order,
): string {
  const { st02, ...rest } = envelope;
  return renderX12({
    ...rest,
    functional_id: "PO",
    transaction: { st01: "850", st02, body: build850Body(order) },
  });
}

/** A PO1 line read back from an inbound or archived 850. */
export interface Edi850ParsedLine {
  line_number: number | null;
  line_no: string;
  qty: number | null;
  uom: string;
  price_basis: string;
  price_cents: number | null;
  unit_price_cents: number | null;
  isbn13: string | null;
  isbn_qualifier: string;
  qualifiers: { price_basis: string; item_id: string };
  identifiers: { qualifier: string; value: string }[];
  description: string;
}

/** The facts extracted from one framed 850 transaction. */
export interface Edi850Parsed {
  /** BEG01 as sent: "00" is a new order, "01" a cancellation. */
  purpose: string;
  po_number: string;
  order_date: string;
  currency: string | null;
  backorder: string | null;
  bill_to_san: string;
  ship_to_san: string;
  vendor_san: string;
  promo_code: string | null;
  cancel_after: string | null;
  lines: Edi850ParsedLine[];
  ctt_lines: number | null;
  ctt_units: number | null;
  ctt_count: number | null;
  findings: X12Finding[];
}

/** Parse one framed 850 transaction into header facts, PO1 lines and CTT counts. */
export function parse850(tx: X12Transaction): Edi850Parsed {
  const findings: X12Finding[] = [];
  const err = (code: string, message: string, offset: number | null = null) => {
    const finding: X12Finding = { severity: "error", code, message, offset };
    if (findings.length < MAX_FINDINGS - 1) findings.push(finding);
    else if (findings.length === MAX_FINDINGS - 1) {
      findings.push(code === "TOO_MANY_LINES" ? finding : { severity: "error", code: "TOO_MANY_ISSUES", message: "There are more problems than are listed here. Check the original file.", offset });
    } else if (code === "TOO_MANY_LINES") {
      findings[MAX_FINDINGS - 2] = finding;
    }
  };
  const out: Edi850Parsed = {
    purpose: "",
    po_number: "",
    order_date: "",
    currency: null,
    backorder: null,
    bill_to_san: "",
    ship_to_san: "",
    vendor_san: "",
    promo_code: null,
    cancel_after: null,
    lines: [],
    ctt_lines: null,
    ctt_units: null,
    ctt_count: null,
    findings,
  };
  if (tx.st01 !== "850") err("NOT_850", `Transaction is ${tx.st01}, not 850.`, tx.start);
  let haveBeg = false, haveCur = false, haveCtt = false, haveCancel = false;
  let current: Edi850ParsedLine | null = null;

  const parties = new Set<string>();
  for (const seg of tx.segments) {
    const e = (n: number) => seg.elements[n - 1] ?? "";
    if (haveCtt && seg.id !== "SE") {
      err("AFTER_CTT", `${seg.id} comes after the CTT totals and is not read.`, seg.start);
      continue;
    }
    switch (seg.id) {
      case "BEG":
        if (haveBeg) {
          err("BEG_REPEATED", "The 850 has more than one BEG segment; only the first one is read.", seg.start);
          break;
        }
        haveBeg = true;
        out.purpose = e(1);
        if (out.purpose !== "00") {
          err("BEG01", `BEG01 is '${out.purpose.slice(0, 10)}', not 00 (01 is a cancellation). Do not treat this as a new order.`, seg.start);
        }
        out.po_number = e(3);
        out.order_date = e(5);
        if (!/^[\x21-\x7e](?:[\x20-\x7e]{0,20}[\x21-\x7e])?$/.test(out.po_number)) {
          err("BEG03", `BEG03 '${out.po_number.slice(0, 40)}' is not a 1-22 character ASCII purchase order number.`, seg.start);
        }
        if (!isX12Date(out.order_date)) err("BEG05", "Order date must be a real date written CCYYMMDD.", seg.start);
        break;
      case "CUR":
        if (haveCur) {
          err("CUR_REPEATED", "The 850 names a currency more than once; only the first one is read.", seg.start);
          break;
        }
        haveCur = true;
        out.currency = e(2) || null;
        if (!["SE", "BY"].includes(e(1)) || !["CAD", "USD"].includes(e(2))) err("CURRENCY", "Missing or unsupported currency.", seg.start);
        break;
      case "REF":
        if (e(1) === "PD") out.promo_code = e(2) || null;
        break;
      case "CSH":
        out.backorder = e(1) || null;
        if (!["O", "B", "Y", "N"].includes(e(1))) err("CSH", `Backorder rule '${e(1)}' is not O, B, Y or N.`, seg.start);
        break;
      case "DTM":
        if (e(1) === "001") {
          if (haveCancel) {
            err("DTM_REPEATED", "The 850 gives a cancel date more than once; only the first one is read.", seg.start);
            break;
          }
          haveCancel = true;
          out.cancel_after = e(2) || null;
        }
        if ((e(1) === "001" || e(2)) && !isX12Date(e(2))) err("DTM", `DTM date '${e(2).slice(0, 20)}' is not a real date written CCYYMMDD.`, seg.start);
        break;
      case "N1": {
        if (parties.has(e(1))) {
          err("N1_REPEATED", `The 850 names N1 ${e(1)} more than once; only the first one is read.`, seg.start);
          break;
        }
        parties.add(e(1));
        const qualifier = e(3);
        const san = e(4);
        if (!isValidSan(san)) err("N1_SAN", `N1 ${e(1)} SAN '${san}' is not a valid SAN.`, seg.start);
        if (qualifier && qualifier !== "15") err("N1_QUALIFIER", `N1 ${e(1)} qualifier is '${qualifier}', not 15.`, seg.start);
        if (e(1) === "BT") out.bill_to_san = san;
        else if (e(1) === "ST") out.ship_to_san = san;
        else if (e(1) === "VN") out.vendor_san = san;
        break;
      }
      case "PO1": {
        if (out.lines.length === MAX_850_LINES) {
          err("TOO_MANY_LINES", `More than ${MAX_850_LINES} purchase order lines.`, seg.start);
          return out;
        }
        const line_no = e(1);
        const line_number = /^\d+$/.test(line_no) ? Number(line_no) : null;
        if (line_number === null || line_number < 1) err("PO101", `Line number '${line_no}' is not a positive whole number.`, seg.start);
        const sent = /^\d+$/.test(e(2)) ? Number(e(2)) : null;
        const qty = sent !== null && sent <= MAX_850_QTY ? sent : null;
        if (qty === null || qty < 1) err("PO102", `Line ${line_no || "?"}: quantity '${e(2).slice(0, 20)}' is not a whole number from 1 to 999,999,999.`, seg.start);
        const uom = e(3);
        if (!["UN", "EA"].includes(uom)) err("PO103", `Line ${line_no || "?"}: unit '${uom || "-"}' is not UN or EA.`, seg.start);
        const price_basis = e(5);
        if (price_basis && !["NT", "SR"].includes(price_basis)) {
          err("PO105", `Line ${line_no || "?"}: price qualifier '${price_basis}' is neither NT nor SR.`, seg.start);
        }
        const price_cents = e(4) ? x12ToCents(e(4)) : null;
        if (price_cents === null || price_cents <= 0) {
          err("PO104", `Line ${line_no || "?"}: price '${e(4)}' is not a positive exact amount in cents.`, seg.start);
        }
        const identifiers: { qualifier: string; value: string }[] = [];
        for (let n = 6; n <= seg.elements.length; n += 2) {
          if (e(n) || e(n + 1)) identifiers.push({ qualifier: e(n), value: e(n + 1) });
        }
        const isbn_qualifier = e(6);
        const isbn_values = new Set<string>();
        for (const id of identifiers) {
          const value = id.value;
          if (id.qualifier === "EN") {
            if (isValidIsbn13(value)) isbn_values.add(value);
            else err("ID_INVALID", `Line ${line_no || "?"}: EN '${value.slice(0, 40)}' is not a valid ISBN-13.`, seg.start);
          } else if (id.qualifier === "IB") {
            if (isValidIsbn10(value)) isbn_values.add(isbn10to13(value));
            else err("ID_INVALID", `Line ${line_no || "?"}: IB '${value.slice(0, 40)}' is not a valid ISBN-10.`, seg.start);
          } else if (id.qualifier === "UK") {
            const isbn = /^0\d{13}$/.test(value) && isValidIsbn13(value.slice(1)) ? value.slice(1) : null;
            if (isbn) isbn_values.add(isbn);
            else err("ID_INVALID", `Line ${line_no || "?"}: UK '${value.slice(0, 40)}' is not a valid GTIN-14 ISBN.`, seg.start);
          }
        }
        if (isbn_values.size > 1) {
          err("ID_CONFLICT", `Line ${line_no || "?"}: identifiers name different books (${[...isbn_values].join(", ")}).`, seg.start);
        }
        const isbn13 = isbn_values.size === 1 ? [...isbn_values][0]! : null;
        if (!identifiers.some((id) => ["EN", "IB", "UK"].includes(id.qualifier))) {
          err("NO_ISBN", `Line ${line_no || "?"}: no ISBN identifier.`, seg.start);
        }
        current = {
          line_number,
          line_no,
          qty,
          uom,
          price_basis,
          price_cents,
          unit_price_cents: price_cents,
          isbn13,
          isbn_qualifier,
          qualifiers: { price_basis, item_id: isbn_qualifier },
          identifiers,
          description: "",
        };
        out.lines.push(current);
        break;
      }
      case "PID":
        if (current && e(1) === "F") current.description = e(5);
        break;
      case "CTT": {
        haveCtt = true;
        const ctt_lines = /^\d+$/.test(e(1)) ? Number(e(1)) : null;
        const ctt_units = /^\d+$/.test(e(2)) ? Number(e(2)) : null;
        if (ctt_lines === null) err("CTT01", `CTT01 '${e(1)}' is not a whole number.`, seg.start);
        if (e(2) && ctt_units === null) err("CTT02", `CTT02 '${e(2)}' is not a whole number.`, seg.start);
        out.ctt_lines = ctt_lines;
        out.ctt_units = ctt_units;
        out.ctt_count = ctt_lines;
        if (ctt_lines !== null && ctt_lines !== out.lines.length) {
          err("CTT_COUNT", `CTT01 says ${ctt_lines} lines; the transaction has ${out.lines.length}.`, seg.start);
        }
        const totalUnits = out.lines.reduce((sum, line) => sum + (line.qty ?? 0), 0);
        if (ctt_units !== null && ctt_units !== totalUnits) {
          err("CTT_UNITS", `CTT02 says ${ctt_units} units; the lines total ${totalUnits}.`, seg.start);
        }
        break;
      }
      default:
        break;
    }
  }
  if (!haveBeg) err("NO_BEG", "The 850 has no BEG segment.", tx.start);
  if (!haveCur) err("NO_CUR", "The 850 has no CUR segment, so the currency is unknown.", tx.start);
  if (!out.lines.length) err("NO_LINES", "The 850 has no PO1 lines.", tx.start);
  if (!haveCtt) err("NO_CTT", "The 850 has no CTT totals segment, so lines may be missing.", tx.start);
  for (const [role, key] of [["BT", "bill_to_san"], ["ST", "ship_to_san"], ["VN", "vendor_san"]] as const) {
    if (!out[key]) err("PARTY_MISSING", `Missing N1 ${role}.`, tx.start);
  }
  return out;
}
