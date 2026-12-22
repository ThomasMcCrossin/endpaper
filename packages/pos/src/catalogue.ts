import { isProvince, type TaxClass } from "@endpaper/domain";
import { normalizeIsbn } from "@endpaper/edi/isbn";
import { MAX_UNIT_CENTS, type StoreProfile } from "./sale.ts";
import { parseScan } from "./scan.ts";

export const CATALOGUE_SCHEMA = "endpaper.pos_catalogue/1";

export interface CatalogueItem {
  sku: string;
  title: string;
  author?: string;
  isbn?: string;
  barcode?: string;
  price_cents: number;
  tax_class: TaxClass;
}

export interface NeedsReviewItem {
  sku: string;
  title: string;
  isbn?: string;
  barcode?: string;
}

export interface CatalogueSnapshot {
  schema: typeof CATALOGUE_SCHEMA;
  generated_at: string;
  store: StoreProfile;
  items: CatalogueItem[];
  /** Items the server sent without a settled tax class; not for sale until someone sets it. */
  needs_review?: NeedsReviewItem[];
}

const TAX_CLASSES: readonly string[] = ["book", "standard", "zero", "exempt"];

function fail(what: string): never {
  throw new Error(`Catalogue not usable: ${what}`);
}

function text(value: unknown, what: string): string {
  return typeof value === "string" && value !== "" ? value : fail(what);
}

function record(value: unknown, what: string): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : fail(what);
}

function parseProfile(value: unknown): StoreProfile {
  const store = record(value, "store");
  const province = text(store.province, "store.province");
  if (!isProvince(province)) fail("store.province");
  const time_zone = text(store.time_zone, "store.time_zone");
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: time_zone });
  } catch {
    fail("store.time_zone");
  }
  if (!Array.isArray(store.address)) fail("store.address");
  // Left out when unset: the server checks the store strictly, and older snapshots have no such key.
  const qst = store.qst_number;
  return {
    name: text(store.name, "store.name"),
    address: store.address.map((line) => text(line, "store.address")),
    // Only an explicit null means not registered; a missing number must not stop tax being charged.
    gst_hst_number: store.gst_hst_number === null ? null : text(store.gst_hst_number, "store.gst_hst_number"),
    ...(qst != null && qst !== "" && { qst_number: text(qst, "store.qst_number") }),
    province,
    time_zone,
  };
}

// A bad code is left off the item, which is then found by SKU or title.
function parseCodes(raw: Record<string, unknown>): { isbn?: string; barcode?: string } {
  const codes: { isbn?: string; barcode?: string } = {};
  if (typeof raw.isbn === "string") {
    const isbn = normalizeIsbn(raw.isbn);
    if (isbn !== null) codes.isbn = isbn;
  }
  if (typeof raw.barcode === "string") {
    const scan = parseScan(raw.barcode);
    if (scan.kind === "ean") codes.barcode = scan.ean;
    else if (scan.kind === "isbn") codes.isbn ??= scan.isbn;
  }
  return codes;
}

// Never fails: an item held for review must not stop the catalogue loading.
function parseHeld(raw: Record<string, unknown>): NeedsReviewItem {
  const string = (value: unknown) => (typeof value === "string" ? value : "");
  return { sku: string(raw.sku), title: string(raw.title), ...parseCodes(raw) };
}

function parseItem(value: unknown, index: number): CatalogueItem {
  const raw = record(value, `item ${index}`);
  const price = raw.price_cents;
  if (typeof price !== "number" || !Number.isSafeInteger(price) || price < 0 || price > MAX_UNIT_CENTS) {
    fail(`item ${index} price_cents`);
  }
  if (typeof raw.tax_class !== "string" || !TAX_CLASSES.includes(raw.tax_class)) {
    fail(`item ${index} tax_class`);
  }
  const item: CatalogueItem = {
    sku: text(raw.sku, `item ${index} sku`),
    title: text(raw.title, `item ${index} title`),
    price_cents: price,
    tax_class: raw.tax_class as TaxClass,
  };
  if (typeof raw.author === "string" && raw.author !== "") item.author = raw.author;
  return Object.assign(item, parseCodes(raw));
}

export function parseCatalogue(value: unknown): CatalogueSnapshot {
  const raw = record(value, "not an object");
  if (raw.schema !== CATALOGUE_SCHEMA) fail("unknown schema");
  if (!Array.isArray(raw.items)) fail("items");
  const items: CatalogueItem[] = [];
  // Already set aside when this snapshot has been parsed once, as it is again before storing.
  const held: NeedsReviewItem[] = Array.isArray(raw.needs_review)
    ? raw.needs_review.map((value: unknown, index) => parseHeld(record(value, `held item ${index}`)))
    : [];
  raw.items.forEach((value: unknown, index) => {
    const entry = record(value, `item ${index}`);
    if (entry.tax_class === "needs_review") held.push(parseHeld(entry));
    else items.push(parseItem(entry, index));
  });
  return {
    schema: CATALOGUE_SCHEMA,
    generated_at: text(raw.generated_at, "generated_at"),
    store: parseProfile(raw.store),
    items,
    ...(held.length > 0 && { needs_review: held }),
  };
}

/** Lower-case words without accents, for prefix search. */
export function searchWords(value: string): string[] {
  const plain = value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  return [...new Set(plain.split(/[^\p{L}\p{N}]+/u).filter((word) => word !== ""))];
}
