// The catalogue and its stock. The importer, the till and the online store all go through here, so the
// search index, the listed count and the on-hand total cannot drift from the items they describe.
import type { CatalogueRecord, InventoryEntry } from "@endpaper/migration";
import type { TenantContext } from "../context.ts";
import type { Sql } from "../db/sql.ts";
import { type PageRequest, pageLimit, takeNumbers } from "../db/store.ts";
import { AppError, conflict, notFound } from "../errors.ts";

interface ItemRow extends Omit<CatalogueRecord, "contributors"> { id: number; key: string; contributors: string | null; on_hand: number | null }
export interface CatalogueItem extends CatalogueRecord {
  id: number;
  key: string;
  /** Null when the item's stock has never been counted. */
  on_hand: number | null;
}

const COLUMNS = "id, key, isbn13, sku, title, contributors, publisher, format, product_type, price_cents, tax_class, publication_date, on_hand";
/** What shoppers can see. Written exactly as in the partial index, or SQLite will not use it. */
export const LISTED = "isbn13 IS NOT NULL AND tax_class <> 'needs_review'";
const LISTED_COUNT = "catalogue:listed";
const isListed = (item: CatalogueRecord): boolean => item.isbn13 !== null && item.tax_class !== "needs_review";

const toItem = (row: ItemRow): CatalogueItem => ({ ...row, contributors: row.contributors === null ? null : JSON.parse(row.contributors) as string[] });
/** Run a query that ends in `FROM catalogue_items …`; `tail` is everything after the table name. */
export const selectItems = (sql: Sql, tail: string, ...bindings: (string | number)[]): CatalogueItem[] =>
  sql.all<ItemRow>(`SELECT ${COLUMNS} FROM catalogue_items ${tail}`, ...bindings).map(toItem);
export const getItem = (sql: Sql, key: string): CatalogueItem | null => selectItems(sql, "WHERE key = ?", key)[0] ?? null;

const PAGE = 2_000;
/** Every item in id order, a page at a time. Reads the whole catalogue: for imports and the till's copy only. */
export function* allItems(sql: Sql): Generator<CatalogueItem> {
  for (let after = 0; ;) {
    const rows = selectItems(sql, "WHERE id > ? ORDER BY id LIMIT ?", after, PAGE);
    yield* rows;
    if (rows.length < PAGE) return;
    after = rows[rows.length - 1]!.id;
  }
}

/** Exactly what the importer planned, without this store's own columns. */
export function toRecord(item: CatalogueItem): CatalogueRecord {
  const { id: _id, key: _key, on_hand: _onHand, ...record } = item;
  return record;
}

/** Create or replace one item. Call inside a transaction. */
export function putItem(sql: Sql, key: string, record: CatalogueRecord): void {
  const before = getItem(sql, key);
  const values = [
    record.isbn13, record.sku, record.title, record.contributors === null ? null : JSON.stringify(record.contributors), record.publisher,
    record.format, record.product_type, record.price_cents, record.tax_class, record.publication_date,
  ];
  const { id } = sql.get<{ id: number }>(
    `INSERT INTO catalogue_items (key, isbn13, sku, title, contributors, publisher, format, product_type, price_cents, tax_class, publication_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET isbn13 = excluded.isbn13, sku = excluded.sku, title = excluded.title, contributors = excluded.contributors,
       publisher = excluded.publisher, format = excluded.format, product_type = excluded.product_type, price_cents = excluded.price_cents,
       tax_class = excluded.tax_class, publication_date = excluded.publication_date RETURNING id`,
    key, ...values,
  )!;
  const was = before !== null && isListed(before), is = isListed(record);
  if (was) sql.run("DELETE FROM catalogue_search WHERE rowid = ?", id);
  if (is) sql.run("INSERT INTO catalogue_search (rowid, title, contributors, publisher) VALUES (?, ?, ?, ?)", id, record.title, record.contributors?.join(", ") ?? "", record.publisher ?? "");
  if (was !== is) takeNumbers(sql, LISTED_COUNT, is ? 1 : -1);
}
export const listedCount = (sql: Sql): number => sql.get<{ value: number }>("SELECT value FROM counters WHERE name = ?", LISTED_COUNT)?.value ?? 0;

/**
 * Items without an ISBN whose SKU is this one, in either length and however punctuated. Two are enough to know
 * it is shared. The expression and condition are written exactly as in the index, or SQLite will not use it.
 */
export function bareSkuItems(sql: Sql, isbn13: string): CatalogueItem[] {
  return selectItems(
    sql, "INDEXED BY catalogue_bare_sku WHERE isbn13 IS NULL AND sku IS NOT NULL AND replace(replace(upper(sku), '-', ''), ' ', '') IN (?, ?) LIMIT 2",
    isbn13, isbn10Of(isbn13) ?? isbn13,
  );
}
/**
 * Items with an ISBN whose SKU is this barcode, or it without its leading zero. No index covers them, so this
 * reads the whole catalogue: ask only for a barcode typed in by hand.
 */
export function isbnItemsBySku(sql: Sql, ean: string): CatalogueItem[] {
  return selectItems(
    sql, "WHERE isbn13 IS NOT NULL AND replace(replace(upper(sku), '-', ''), ' ', '') IN (?, ?) LIMIT 2 /* every row */",
    ean, ean.replace(/^0/, ""),
  );
}
/** Only a 978 ISBN has a ten-digit form. */
function isbn10Of(isbn13: string): string | null {
  if (!isbn13.startsWith("978")) return null;
  const core = isbn13.slice(3, 12);
  const check = (11 - ([...core].reduce((sum, digit, at) => sum + Number(digit) * (10 - at), 0) % 11)) % 11;
  return core + (check === 10 ? "X" : check);
}

/** Give an item its ISBN and re-key it, stock and all. Its id, which the till's codes use, stays. Call inside a transaction. */
export function adoptIsbn(sql: Sql, item: CatalogueItem, isbn13: string): void {
  sql.run("UPDATE catalogue_items SET key = ? WHERE id = ?", isbn13, item.id);
  sql.run("UPDATE inventory SET item = ? WHERE item = ?", isbn13, item.key);
  putItem(sql, isbn13, { ...toRecord(item), isbn13 });
}

// --- Stock -------------------------------------------------------------------------------------

/** The setting holding when an import last wrote or confirmed stock. */
export const STOCK_IMPORTED = "stock.imported_at";

/** Set the count at one location. Call inside a transaction. */
export function putStock(sql: Sql, entry: InventoryEntry): void {
  sql.run(
    "INSERT INTO inventory (item, location, on_hand, unit_cost_cents) VALUES (?, ?, ?, ?) ON CONFLICT (item, location) DO UPDATE SET on_hand = excluded.on_hand, unit_cost_cents = excluded.unit_cost_cents",
    entry.item, entry.location, entry.on_hand, entry.unit_cost_cents,
  );
  // No item by that key: an import previewed before a count gave the item its ISBN.
  if (!sql.get("UPDATE catalogue_items SET on_hand = (SELECT sum(on_hand) FROM inventory WHERE item = ?) WHERE key = ? RETURNING id", entry.item, entry.item))
    throw conflict("import_conflict", "The store's data changed while the import ran. Preview the import again.");
}

/**
 * Take sold copies off the shelf, fullest location first. What is left over goes negative there: the copies
 * were sold, so the count was wrong. An item that was never counted stays uncounted. Call inside a transaction.
 */
export function takeStock(sql: Sql, key: string, quantity: number): void {
  const shelves = sql.all<InventoryEntry>("SELECT item, location, on_hand, unit_cost_cents FROM inventory WHERE item = ? ORDER BY on_hand DESC, location", key);
  let left = quantity;
  shelves.forEach((shelf) => {
    const taken = Math.min(left, Math.max(0, shelf.on_hand));
    shelf.on_hand -= taken;
    left -= taken;
    if (taken > 0) putStock(sql, shelf);
  });
  if (left > 0 && shelves[0]) putStock(sql, { ...shelves[0], on_hand: shelves[0].on_hand - left });
}

/**
 * Put delivered copies with the fullest location, keeping its unit cost. An item that was never counted
 * starts at the default location, "". Call inside a transaction.
 */
export function addStock(sql: Sql, key: string, quantity: number): void {
  const shelf = sql.get<InventoryEntry>("SELECT item, location, on_hand, unit_cost_cents FROM inventory WHERE item = ? ORDER BY on_hand DESC, location LIMIT 1", key)
    ?? { item: key, location: "", on_hand: 0, unit_cost_cents: null };
  putStock(sql, { ...shelf, on_hand: shelf.on_hand + quantity });
}

/**
 * Put returned copies back on the fullest shelf. An item that was never counted stays uncounted,
 * as a sale leaves it. Call inside a transaction.
 */
export function returnStock(sql: Sql, key: string, quantity: number): void {
  if (quantity <= 0) return;
  const shelf = sql.get<InventoryEntry>("SELECT item, location, on_hand, unit_cost_cents FROM inventory WHERE item = ? ORDER BY on_hand DESC, location LIMIT 1", key);
  if (shelf) putStock(sql, { ...shelf, on_hand: shelf.on_hand + quantity });
}

// --- Items whose tax class a person must settle -------------------------------------------------

const TAX_CLASSES = ["book", "standard", "zero"] as const;

/** Neither the till nor the online store offers these until someone decides. */
export function listNeedsReview(ctx: TenantContext, page: PageRequest = {}): { items: CatalogueItem[]; next_cursor: string | null } {
  const limit = pageLimit(page);
  if (page.cursor && !/^\d{1,15}$/.test(page.cursor)) throw new AppError(400, "bad_cursor", "This page of items could not be found. Start again from the first page.");
  const after = Number(page.cursor ?? 0);
  const rows = selectItems(ctx.sql, "WHERE tax_class = 'needs_review' AND id > ? ORDER BY id LIMIT ?", after, limit + 1);
  const items = rows.slice(0, limit);
  return { items, next_cursor: rows.length > limit ? String(items[items.length - 1]!.id) : null };
}

export function setTaxClass(ctx: TenantContext, input: { key?: unknown; tax_class?: unknown }): CatalogueItem {
  const tax_class = TAX_CLASSES.find((name) => name === input.tax_class);
  if (!tax_class) throw new AppError(422, "invalid", "Choose a tax class.", { tax_class: `Use one of: ${TAX_CLASSES.join(", ")}.` });
  return ctx.sql.tx(() => {
    const item = typeof input.key === "string" ? getItem(ctx.sql, input.key) : null;
    if (!item) throw notFound("The item");
    putItem(ctx.sql, item.key, { ...toRecord(item), tax_class });
    return getItem(ctx.sql, item.key)!;
  });
}
