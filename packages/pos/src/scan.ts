import { normalizeIsbn } from "@endpaper/edi/isbn";

export type ScanResult =
  | { kind: "isbn"; isbn: string }
  | { kind: "ean"; ean: string }
  | { kind: "sku"; sku: string }
  | { kind: "unreadable"; reason: UnreadableReason; raw: string };

export type UnreadableReason = "empty" | "bad_check_digit" | "bad_length" | "bad_characters";

const SKU = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,31}$/;

function validEan13(code: string): boolean {
  let sum = 0;
  for (let i = 0; i < 13; i++) sum += Number(code[i]) * (i % 2 === 0 ? 1 : 3);
  return sum % 10 === 0;
}

/**
 * Numeric codes of 10, 12, 13, 14, 15, 17 or 18 digits are barcodes and must carry a valid check digit,
 * so store SKUs cannot be all digits of those lengths.
 */
export function parseScan(raw: string): ScanResult {
  const text = raw.trim();
  const unreadable = (reason: UnreadableReason): ScanResult => ({ kind: "unreadable", reason, raw: text });
  if (text === "") return unreadable("empty");

  const compact = text.replace(/[\s-]/g, "").toUpperCase();
  if (!/^\d+$/.test(compact) && !/^\d{9}X(\d{2}|\d{5})?$/.test(compact)) {
    return SKU.test(text) ? { kind: "sku", sku: text } : unreadable("bad_characters");
  }

  const isbn = (code: string): ScanResult | null => {
    const found = normalizeIsbn(code);
    return found === null ? null : { kind: "isbn", isbn: found };
  };
  const ean = (code: string): ScanResult =>
    validEan13(code)
      ? (isbn(code) ?? { kind: "ean", ean: code })
      : unreadable("bad_check_digit");

  switch (compact.length) {
    case 10:
      return isbn(compact) ?? unreadable("bad_check_digit");
    // UPC-A. Checked before ISBN-10 with a two-digit add-on, which has the same length.
    case 12:
      return /^\d+$/.test(compact) ? ean(`0${compact}`) : (isbn(compact.slice(0, 10)) ?? unreadable("bad_check_digit"));
    case 13:
      return /^\d+$/.test(compact) ? ean(compact) : unreadable("bad_check_digit");
    // Two- or five-digit add-on after UPC-A.
    case 14:
    case 17:
      return ean(`0${compact.slice(0, 12)}`);
    // Two-digit add-on after EAN-13, or five digits after ISBN-10.
    case 15: {
      const asEan13 = /^\d+$/.test(compact) ? ean(compact.slice(0, 13)) : null;
      // A damaged 978/979 barcode must not become the ISBN-10 its first ten digits happen to spell.
      if (asEan13 !== null && (asEan13.kind !== "unreadable" || /^97[89]/.test(compact))) return asEan13;
      return isbn(compact.slice(0, 10)) ?? unreadable("bad_check_digit");
    }
    case 18:
      return ean(compact.slice(0, 13));
    default:
      if (compact.length < 10 && SKU.test(text)) return { kind: "sku", sku: text };
      return unreadable("bad_length");
  }
}

export type FocusTarget = "text-field" | "other";

export interface KeyInput {
  key: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  target: FocusTarget;
}

export interface KeyOutcome {
  /** True when the caller should preventDefault. Characters are never consumed. */
  consume: boolean;
  /** This key may begin a burst: remember the field as it is now, in case it has to be put back. */
  starts?: true;
  /** Set when a scanner burst just ended. `typedIntoField` means the caller must put the field back as it was at `starts`. */
  scan?: { code: string; typedIntoField: boolean };
}

export interface ScanCollectorOptions {
  now: () => number;
  /** Longest pause between two keys of one burst. */
  maxGapMs?: number;
  minLength?: number;
}

export function createScanCollector(options: ScanCollectorOptions) {
  const maxGap = options.maxGapMs ?? 50;
  const minLength = options.minLength ?? 4;
  let buffer = "";
  let last = 0;
  let inField = false;

  return function handle(input: KeyInput): KeyOutcome {
    const pass: KeyOutcome = { consume: false };
    // Scanners send Shift before capitals.
    if (input.key === "Shift" || input.key === "CapsLock") return pass;
    if (input.ctrlKey || input.altKey || input.metaKey) {
      buffer = "";
      return pass;
    }
    const at = options.now();
    const inTime = buffer !== "" && at - last <= maxGap;
    const field = input.target === "text-field";

    if (input.key === "Enter" || input.key === "Tab") {
      const code = buffer;
      buffer = "";
      if (!inTime || code.length < minLength || field !== inField) return pass;
      return { consume: true, scan: { code, typedIntoField: inField } };
    }
    if (input.key.length !== 1) {
      buffer = "";
      return pass;
    }
    if (!inTime || field !== inField) {
      buffer = "";
      inField = field;
    }
    buffer += input.key;
    last = at;
    return buffer.length === 1 ? { consume: false, starts: true } : pass;
  };
}
