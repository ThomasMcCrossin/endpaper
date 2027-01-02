import { classifyBookTax, isProvince, type BookTaxClass, type MoneyLocale, type Province } from "@endpaper/domain";
import { normalizeIsbn } from "@endpaper/edi/isbn";
import { readCsv, type CsvEncoding, type CsvOptions, type Delimiter } from "./csv.ts";
import type { Finding, ImportKind } from "./finding.ts";
import { mapColumns, type MappingOverride, type ProfileName } from "./profiles.ts";

export type DateOrder = "mdy" | "dmy";

export interface ParseOptions {
  profile?: ProfileName | undefined;
  locale?: MoneyLocale | undefined;
  date_order?: DateOrder | undefined;
}

export interface ItemRef {
  isbn13: string | null;
  sku: string | null;
}

export interface CatalogueRecord extends ItemRef {
  title: string;
  contributors: string[] | null;
  publisher: string | null;
  format: string | null;
  product_type: string | null;
  price_cents: number;
  tax_class: BookTaxClass;
  publication_date: string | null;
}

export interface InventoryRecord extends ItemRef {
  on_hand: number;
  location: string;
  unit_cost_cents: number | null;
}

/** A null field means the file did not provide it. */
export interface CustomerRecord {
  source_id: string;
  card_code: string | null;
  name: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  city: string | null;
  province: Province | null;
  postal_code: string | null;
  marketing_consent: boolean | null;
}

export interface CreditRecord {
  customer_id: string | null;
  card_code: string | null;
  balance_cents: number;
}

export interface RecordOf {
  catalogue: CatalogueRecord;
  inventory: InventoryRecord;
  customers: CustomerRecord;
  store_credit: CreditRecord;
}

export interface ParsedRow<T> {
  line: number;
  record: T;
  /** The untouched cells, used to tell identical rows from rows that only parse alike. */
  raw: string[];
  /** The ISBN cell, trimmed. An earlier import may have stored it whole as a SKU. */
  isbn_cell?: string | undefined;
}

export interface RejectedRow {
  line: number;
  raw: string[];
  codes: string[];
}

export interface SourceTotals {
  units_on_hand: number;
  stock_value_cents: number;
  rows_without_cost: number;
  store_credit_cents: number;
  rows_not_counted: number;
}

export interface FileInput extends Pick<CsvOptions, "delimiter" | "limits"> {
  data: Uint8Array | string;
  name?: string | undefined;
  mapping?: MappingOverride | undefined;
}

export interface ParsedFile<K extends ImportKind = ImportKind> {
  kind: K;
  name: string;
  encoding: CsvEncoding;
  delimiter: Delimiter;
  header: string[];
  mapped: Record<string, string>;
  unmapped: string[];
  row_count: number;
  rows: ParsedRow<RecordOf[K]>[];
  rejected: RejectedRow[];
  findings: Finding[];
  totals: SourceTotals;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; code: string; message: string; fix: string };

const ok = <T>(value: T): Parsed<T> => ({ ok: true, value });
const no = (code: string, message: string, fix: string): Parsed<never> => ({ ok: false, code, message, fix });

const NUMBER_GRAMMAR: Record<MoneyLocale, RegExp> = {
  "en-CA": /^(?=\.?\d)(\d{1,3}(?:,\d{3})+|\d*)(?:\.(\d*))?$/,
  "fr-CA": /^(?=,?\d)(\d{1,3}(?: \d{3})+|\d*)(?:,(\d*))?$/,
};

function readDigits(body: string, locale: MoneyLocale): { whole: string; fraction: string } | null {
  const match = NUMBER_GRAMMAR[locale].exec(body);
  return match ? { whole: match[1]!.replace(/[, ]/g, ""), fraction: match[2] ?? "" } : null;
}

/**
 * Exact decimal text to hundredths. `trailingZeros` allows "12.5000", which loses nothing.
 */
export function parseMoney(text: string, locale?: MoneyLocale, trailingZeros = false): Parsed<number> {
  let body = text.trim().replace(/[\u00a0\u202f]/g, " ");
  // One negative marker only; a second one stays in the text and fails the grammar.
  let negative = false;
  const bracketed = /^\((.*)\)$/.exec(body);
  if (bracketed) {
    negative = true;
    body = bracketed[1]!.trim();
  }
  const takeSign = () => {
    if (!negative && body.startsWith("-")) {
      negative = true;
      body = body.slice(1).trim();
    }
  };
  takeSign();
  body = body.replace(/^(?:CA)?\$\s*/, "").replace(/\s*(?:\$|CAD)$/, "");
  takeSign();

  const locales: MoneyLocale[] = locale ? [locale] : ["en-CA", "fr-CA"];
  const readings = locales.flatMap((l) => readDigits(body, l) ?? []);
  const first = readings[0];
  if (!first) {
    return no("not_a_number", "This is not an amount.", locale ? `Write it in ${locale} form.` : "Write it as 1234.56, or declare the locale.");
  }
  const second = readings[1];
  if (second && (first.whole !== second.whole || first.fraction !== second.fraction)) {
    const show = (r: { whole: string; fraction: string }) => (r.fraction ? `${r.whole}.${r.fraction}` : r.whole);
    return no(
      "ambiguous_number",
      `"${text.trim()}" could be ${show(first)} (en-CA) or ${show(second)} (fr-CA).`,
      "Declare the locale.",
    );
  }
  let fraction = first.fraction;
  if (trailingZeros) fraction = fraction.replace(/0+$/, "");
  if (fraction.length > 2) return no("too_many_decimals", "There are more than two decimal places.", "Round to cents in the export.");
  const cents = Number(`${first.whole || "0"}${fraction.padEnd(2, "0")}`);
  if (!Number.isSafeInteger(cents)) return no("number_too_large", "The amount is too large.", "Check the value.");
  return ok(negative && cents !== 0 ? -cents : cents);
}

export function parseQuantity(text: string, locale?: MoneyLocale): Parsed<number> {
  const parsed = parseMoney(text, locale, true);
  if (!parsed.ok) {
    return parsed.code === "too_many_decimals" ? no("not_a_whole_number", "Quantity is not a whole number.", "Use whole units.") : parsed;
  }
  return parsed.value % 100 === 0 && !/\$|CAD/.test(text) ? ok(parsed.value / 100) : no("not_a_whole_number", "Quantity is not a whole number.", "Use whole units.");
}

// Spreadsheets write "E+"; without the plus, require a decimal so a SKU like 12E45 survives.
const SCIENTIFIC = /^[+-]?(?:\d+(?:[.,]\d+)?[Ee]\+\d+|\d[.,]\d+[Ee]\d+)$/;

const scientific = () =>
  no(
    "scientific_notation",
    "The identifier was turned into scientific notation by a spreadsheet, so digits are lost.",
    "Export again with this column formatted as text. It cannot be repaired.",
  );

// "ISBN", "ISBN-13:" and the like, only when a number follows.
const ISBN_LABEL = /^ISBN(?:-?1[03](?=[\s:#])| 1[03](?=\s*[:#]))?[\s:#-]*(?=\d)/i;
// A 10 or 13 that may belong to the label or begin the number.
const LENGTH_LABEL = /^ISBN[\s-]*1[03][\s:#-]+/i;

function stripLabel(text: string): string {
  const rest = text.replace(LENGTH_LABEL, "");
  // Only a whole, valid ISBN after it shows that the 10 or 13 was part of the label.
  const whole = rest !== text && /^(\d{9}[\dX]|\d{13})$/i.test(rest.replace(/[\s-]/g, "")) && normalizeIsbn(rest) !== null;
  return whole ? rest : text.replace(ISBN_LABEL, "");
}

/** Spreadsheets write ="978..." to keep a number as text. */
export const unwrapCell = (text: string): string => text.trim().replace(/^="(.*)"$/s, "$1").trim();

// Text people and spreadsheets write for "no code": N/A, #N/A, none, 0, --.
const isPlaceholder = (text: string) => /^(?:na|none|null|nil|unknown|tb[ad]|0*)$/i.test(text.replace(/[^\p{L}\p{N}]/gu, ""));

/** Reads a cell from an ISBN or barcode column. A non-ISBN code comes back as `sku`. */
export function parseIdentifier(text: string): Parsed<ItemRef> {
  const unwrapped = unwrapCell(text);
  const value = stripLabel(unwrapped.replace(/[\p{Pd}\u2212]/gu, "-"));
  // Nine or ten zeros would otherwise read as an ISBN-10.
  if (isPlaceholder(value)) return ok({ isbn13: null, sku: unwrapped });
  if (SCIENTIFIC.test(value)) return scientific();
  if (/^\d{9,13}[.,]0+$/.test(value)) {
    return no("isbn_as_decimal", "The identifier was saved as a decimal number.", "Export again with this column formatted as text.");
  }
  // A SKU keeps its own characters.
  if (!/^\d[\d\s-]*[\dXx]$/.test(value)) return ok({ isbn13: null, sku: unwrapped });
  const compact = value.replace(/[\s-]/g, "").toUpperCase();
  // Twelve digits is a UPC. normalizeIsbn would read it as an ISBN-10 plus a price add-on.
  const isbn13 = compact.length === 12 ? null : normalizeIsbn(value);
  if (isbn13) return ok({ isbn13, sku: null });
  if (/^\d{8}[\dX]$/.test(compact) && normalizeIsbn(`0${compact}`)) {
    return no(
      "isbn_lost_leading_zero",
      `"${value}" has nine characters; with a leading zero it is a valid ISBN-10. A spreadsheet probably dropped the zero.`,
      `Check the book, then write 0${compact} and format the column as text.`,
    );
  }
  // 979-0 is printed music, not an ISBN.
  if (/^(?:978\d|979[1-9])\d{9}$/.test(compact) || /^\d{9}[\dX]$/.test(compact)) {
    return no("isbn_checksum", `"${value}" looks like an ISBN but its check digit is wrong.`, "Check it against the book.");
  }
  return ok({ isbn13: null, sku: unwrapped });
}

// A year, a year and month, or a month name and year. Zeros stand in for the unknown parts elsewhere.
const PARTIAL_DATE = /^(?:\d{4}(?:[/.-]\d{1,2})?|\d{1,2}[/.-]\d{4}|\p{L}{3,}\.?[\s-]+\d{4}|\d{4}-00-\d{2}|\d{4}-\d{2}-00|00[/.-]\d{1,2}[/.-]\d{4}|\d{1,2}[/.-]00[/.-]\d{4})$/u;

export function parseDate(text: string, order?: DateOrder): Parsed<string> {
  const value = text.trim();
  if (PARTIAL_DATE.test(value)) return no("date_partial", `"${value}" is not a full date.`, "Use YYYY-MM-DD.");
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  let year: number;
  let month: number;
  let day: number;
  if (iso) {
    [year, month, day] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  } else {
    const slashed = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(value);
    if (!slashed) return no("date_invalid", `"${value}" is not a date this import reads.`, "Use YYYY-MM-DD.");
    const a = Number(slashed[1]);
    const b = Number(slashed[2]);
    year = Number(slashed[3]);
    if (!order && a <= 12 && b <= 12 && a !== b) {
      return no("date_ambiguous", `"${value}" could be month/day or day/month.`, "Declare the date order (mdy or dmy).");
    }
    const dayFirst = order === "dmy" || (!order && a > 12);
    [month, day] = dayFirst ? [b, a] : [a, b];
  }
  const date = new Date(Date.UTC(2000, month - 1, day));
  date.setUTCFullYear(year);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return no("date_invalid", `"${value}" is not a calendar date.`, "Correct the date.");
  }
  const pad = (n: number, width: number) => String(n).padStart(width, "0");
  return ok(`${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`);
}

const CONSENT_YES = new Set(["yes", "y", "true", "1", "oui"]);
const CONSENT_NO = new Set(["", "no", "n", "false", "0", "non"]);

interface RowContext {
  options: ParseOptions;
  /** The column is mapped. */
  has(field: string): boolean;
  /** Trimmed cell, or "" when the column is absent. */
  get(field: string): string;
  error(field: string, code: string, message: string, fix: string): null;
  warn(field: string, code: string, message: string, fix: string): void;
  take<T>(field: string, parsed: Parsed<T>): T | null;
}

const optional = (row: RowContext, field: string): string | null => row.get(field) || null;

/** Eleven digits that a zero in front makes a 12-digit barcode, check digit and all. */
const lostZero = (code: string): boolean =>
  /^\d{11}$/.test(code) && [...code].reduce((sum, digit, at) => sum + Number(digit) * (at % 2 ? 3 : 1), 0) % 10 === 0;

function itemRef(row: RowContext): ItemRef | null {
  let isbn13: string | null = null;
  let other: string | null = null;
  const barcode = row.get("isbn");
  if (barcode) {
    const parsed = row.take("isbn", parseIdentifier(barcode));
    if (!parsed) return null;
    isbn13 = parsed.isbn13;
    other = parsed.sku;
  }
  let sku: string | null = row.get("sku") || null;
  if (sku && SCIENTIFIC.test(sku)) {
    row.take("sku", scientific());
    return null;
  }
  // Beside a real identifier, a placeholder must not match an item that happens to have it as its SKU.
  if (other && sku && isPlaceholder(other)) {
    row.warn("isbn", "not_an_isbn", "The ISBN cell is not an ISBN and was ignored in favour of the SKU.", "Check the value.");
    other = null;
  } else if (barcode && sku && isPlaceholder(sku)) {
    row.warn("sku", "not_a_sku", "The SKU cell is a placeholder and was ignored in favour of the ISBN cell.", "Leave the cell blank.");
    sku = null;
  }
  if (sku && !isbn13 && /^97[89]\d{10}$/.test(sku) && normalizeIsbn(sku)) {
    isbn13 = sku;
    sku = null;
  }
  let from = "sku";
  if (other) {
    if (sku) row.warn("isbn", "not_an_isbn", "The ISBN cell is not an ISBN and was ignored in favour of the SKU.", "Check the value.");
    else {
      if (!lostZero(other)) row.warn("isbn", "not_an_isbn", "This is not an ISBN and was kept as a SKU.", "Check the value.");
      sku = other;
      from = "isbn";
    }
  }
  if (sku && !isbn13 && lostZero(sku)) {
    row.warn(from, "barcode_lost_leading_zero", "With a zero in front this is a valid barcode. A spreadsheet probably dropped it, and a scan will not find the item.",
      "Add the zero and format the column as text before the first import. Once the item is in the store, the longer code makes a second item.");
  }
  if (!isbn13 && !sku) return row.error(barcode ? "isbn" : "sku", "identifier_missing", "The row has no ISBN or SKU.", "Add one.");
  return { isbn13, sku };
}

function money(row: RowContext, field: string, trailingZeros = false): number | null {
  const value = row.take(field, parseMoney(row.get(field), row.options.locale, trailingZeros));
  if (value === null || value >= 0) return value;
  return row.error(field, "negative_amount", "The amount is negative.", "Correct the value.");
}

const PARSERS: { [K in ImportKind]: (row: RowContext) => RecordOf[K] | null } = {
  catalogue(row) {
    const ref = itemRef(row);
    const title = row.get("title") || row.error("title", "title_missing", "The title is blank.", "Add a title.");
    const price_cents = row.get("price") ? money(row, "price") : row.error("price", "price_missing", "The price is blank.", "Add a price.");
    // Many systems export a missing price as 0.00.
    if (price_cents === 0) row.warn("price", "price_zero", "The price is zero, so the item would sell for nothing.", "Add the price, unless it is free.");
    const dateText = row.get("publication_date");
    let publication_date: string | null = null;
    if (dateText) {
      const date = parseDate(dateText, row.options.date_order);
      // A date known only in part must not hold back the title and its stock.
      if (!date.ok && date.code === "date_partial") row.warn("publication_date", date.code, `${date.message} It was left out.`, date.fix);
      else publication_date = row.take("publication_date", date);
    }
    if (!ref || !title || price_cents === null) return null;
    const format = optional(row, "format");
    const product_type = optional(row, "product_type");
    const tax = classifyBookTax({ isbn: ref.isbn13, format, product_type });
    if (tax.tax_class === "needs_review") {
      row.warn("format", "tax_needs_review", `The tax class needs review (${tax.reason}).`, "Set the tax class before selling this item.");
    }
    const contributors = row.get("contributors").split(/[;|]/).map((c) => c.trim()).filter(Boolean);
    return {
      ...ref,
      title,
      contributors: contributors.length > 0 ? contributors : null,
      publisher: optional(row, "publisher"),
      format,
      product_type,
      price_cents,
      tax_class: tax.tax_class,
      publication_date,
    };
  },

  inventory(row) {
    const ref = itemRef(row);
    const on_hand = row.take("on_hand", parseQuantity(row.get("on_hand"), row.options.locale));
    const costText = row.get("unit_cost");
    const unit_cost_cents = costText ? money(row, "unit_cost", true) : null;
    if (!ref || on_hand === null || (costText && unit_cost_cents === null)) return null;
    if (on_hand < 0) row.warn("on_hand", "negative_on_hand", "On-hand quantity is negative and was kept.", "Count the shelf.");
    return { ...ref, on_hand, location: row.get("location"), unit_cost_cents };
  },

  customers(row) {
    // Messages here never quote a cell: reports get pasted into support threads.
    const source_id = row.get("source_id") || row.error("source_id", "source_id_missing", "The customer id is blank.", "Add the old system's id.");
    const full = row.get("name") || [row.get("first_name"), row.get("last_name")].filter(Boolean).join(" ");
    let email = optional(row, "email");
    if (email && !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email)) {
      row.warn("email", "email_invalid", "The email address is not usable and was left out.", "Correct the address.");
      email = null;
    }
    const provinceText = row.get("province").toUpperCase();
    const province = isProvince(provinceText) ? provinceText : null;
    if (provinceText && !province) row.warn("province", "province_unrecognized", "The province is not a two-letter Canadian code and was left out.", "Use a code such as NS or ON.");
    let postal_code = optional(row, "postal_code");
    if (postal_code) {
      const canadian = /^([A-Z]\d[A-Z])[\s-]?(\d[A-Z]\d)$/.exec(postal_code.toUpperCase());
      if (canadian) postal_code = `${canadian[1]} ${canadian[2]}`;
      else row.warn("postal_code", "postal_code_unrecognized", "The postal code is not in Canadian form and was kept as written.", "Check it.");
    }
    let marketing_consent: boolean | null = null;
    if (row.has("marketing_consent")) {
      const answer = row.get("marketing_consent").toLowerCase();
      marketing_consent = CONSENT_YES.has(answer);
      if (!marketing_consent && !CONSENT_NO.has(answer)) {
        row.warn("marketing_consent", "consent_unrecognized", "The consent value is not an explicit yes, so consent is false.", "Use yes or no.");
      }
    }
    if (!source_id) return null;
    return {
      source_id,
      card_code: optional(row, "card_code"),
      name: full || null,
      email,
      phone: optional(row, "phone"),
      address: optional(row, "address"),
      city: optional(row, "city"),
      province,
      postal_code,
      marketing_consent,
    };
  },

  store_credit(row) {
    const customer_id = optional(row, "customer_id");
    const card_code = optional(row, "card_code");
    if (!customer_id && !card_code) row.error(row.has("customer_id") ? "customer_id" : "card_code", "customer_missing", "The row names no customer id or card code.", "Add one.");
    const balance = row.get("balance") ? money(row, "balance") : row.error("balance", "balance_missing", "The balance is blank.", "Enter 0 or remove the row.");
    if ((!customer_id && !card_code) || balance === null) return null;
    return { customer_id, card_code, balance_cents: balance };
  },
};

export function parseFile<K extends ImportKind>(kind: K, input: FileInput, options: ParseOptions = {}): ParsedFile<K> {
  const table = readCsv(input.data, { ...(input.delimiter === undefined ? {} : { delimiter: input.delimiter }), ...(input.limits === undefined ? {} : { limits: input.limits }) });
  const totals: SourceTotals = { units_on_hand: 0, stock_value_cents: 0, rows_without_cost: 0, store_credit_cents: 0, rows_not_counted: 0 };
  const file: ParsedFile<K> = {
    kind,
    name: input.name ?? kind,
    encoding: table.encoding,
    delimiter: table.delimiter,
    header: table.header,
    mapped: {},
    unmapped: [],
    row_count: table.rows.length,
    rows: [],
    rejected: [],
    findings: table.findings.map((f) => ({ ...f, file: kind })),
    totals,
  };
  if (table.findings.some((f) => f.fatal)) return file;
  const mapping = mapColumns(kind, table.header, options.profile, input.mapping);
  file.mapped = mapping.mapped;
  file.unmapped = mapping.unmapped;
  for (const finding of mapping.findings) file.findings.push(finding);
  if (!mapping.ok) return file;

  const codesByLine = new Map<number, string[]>();
  for (const f of table.findings) {
    if (f.severity === "error" && f.line !== undefined) codesByLine.set(f.line, [...(codesByLine.get(f.line) ?? []), f.code]);
  }

  for (const row of table.rows) {
    if (row.bad) {
      file.rejected.push({ line: row.line, raw: row.fields, codes: codesByLine.get(row.line) ?? [] });
      if (kind === "inventory" || kind === "store_credit") totals.rows_not_counted++;
      continue;
    }
    const codes: string[] = [];
    const add = (severity: Finding["severity"], field: string, code: string, message: string, fix: string) => {
      const column = mapping.mapped[field];
      file.findings.push({ severity, code, message, fix, file: kind, line: row.line, ...(column === undefined ? {} : { column }) });
    };
    const context: RowContext = {
      options,
      has: (field) => mapping.columns[field] !== undefined,
      get: (field) => {
        const index = mapping.columns[field];
        return index === undefined ? "" : row.fields[index]!.trim();
      },
      error(field, code, message, fix) {
        codes.push(code);
        add("error", field, code, message, fix);
        return null;
      },
      warn: (field, code, message, fix) => add("warning", field, code, message, fix),
      take(field, parsed) {
        return parsed.ok ? parsed.value : this.error(field, parsed.code, parsed.message, parsed.fix);
      },
    };
    const record = PARSERS[kind](context);
    const isbn_cell = context.get("isbn");
    if (record && codes.length === 0) file.rows.push({ line: row.line, record: record as RecordOf[K], raw: row.fields, ...(isbn_cell ? { isbn_cell } : {}) });
    else file.rejected.push({ line: row.line, raw: row.fields, codes });

    // Totals come straight from the cells, so a row rejected for another reason still counts.
    if (kind === "inventory") {
      const quantity = parseQuantity(context.get("on_hand"), options.locale);
      const cost = parseMoney(context.get("unit_cost"), options.locale, true);
      const units = quantity.ok ? totals.units_on_hand + quantity.value : Number.NaN;
      const worth = quantity.ok && cost.ok ? totals.stock_value_cents + quantity.value * cost.value : totals.stock_value_cents;
      // An absurd value is left out and reported, rather than losing precision.
      if (!Number.isSafeInteger(units) || !Number.isSafeInteger(worth)) totals.rows_not_counted++;
      else {
        totals.units_on_hand = units;
        totals.stock_value_cents = worth;
        if (!cost.ok) totals.rows_without_cost++;
      }
    } else if (kind === "store_credit") {
      const balance = parseMoney(context.get("balance"), options.locale);
      const sum = balance.ok ? totals.store_credit_cents + balance.value : Number.NaN;
      if (Number.isSafeInteger(sum)) totals.store_credit_cents = sum;
      else totals.rows_not_counted++;
    }
  }
  return file;
}

export interface Collapsed<T> {
  unique: ParsedRow<T>[];
  /** Rows sharing a key but disagreeing. */
  conflicts: ParsedRow<T>[][];
  /** Rows folded into an earlier one. */
  duplicates: { kept: number; dropped: number; identical: boolean }[];
}

/** `exact` requires every cell to match, for amounts where two alike rows may both be real. */
export function collapseDuplicates<T>(rows: readonly ParsedRow<T>[], keyOf: (record: T) => string, exact = false): Collapsed<T> {
  const groups = new Map<string, ParsedRow<T>[]>();
  for (const row of rows) {
    const key = keyOf(row.record);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  const result: Collapsed<T> = { unique: [], conflicts: [], duplicates: [] };
  for (const group of groups.values()) {
    const first = group[0]!;
    if (group.length === 1) {
      result.unique.push(first);
      continue;
    }
    const raw = JSON.stringify(first.raw);
    const record = JSON.stringify(first.record);
    const same = group.every((row) => (exact ? JSON.stringify(row.raw) === raw : JSON.stringify(row.record) === record));
    if (!same) {
      result.conflicts.push(group);
      continue;
    }
    result.unique.push(first);
    for (const row of group.slice(1)) {
      result.duplicates.push({ kept: first.line, dropped: row.line, identical: JSON.stringify(row.raw) === raw });
    }
  }
  return result;
}
