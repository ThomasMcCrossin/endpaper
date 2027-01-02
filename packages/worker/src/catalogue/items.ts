// The catalogue and its stock. The importer, the till and the online store all go through here, so the
// search index, the listed count and the on-hand total cannot drift from the items they describe.
import type { CatalogueRecord, InventoryEntry } from "@endpaper/migration";
import type { TenantContext } from "../context.ts";
import type { Sql } from "../db/sql.ts";
import { type PageRequest, pageLimit, takeNumbers } from "../db/store.ts";
import { AppError, conflict, notFound } from "../errors.ts";

interface ItemRow extends Omit<CatalogueRecord, "contributors"> { id: number; key: string; contributors: string | null; on_hand: number | null; held: number }
export interface CatalogueItem extends CatalogueRecord {
  id: number;
  key: string;
  /** Null when the item's stock has never been counted. */
  on_hand: number | null;
  /** Copies currently held for open or ready online orders. */
  held: number;
  /** Copies free to sell online: `max(0, on_hand - held)`, or null when uncounted. */
  free: number | null;
}

const COLUMNS = "id, key, isbn13, sku, title, contributors, publisher, format, product_type, price_cents, tax_class, publication_date, on_hand, held";
/** What shoppers can see. Written exactly as in the partial index, or SQLite will not use it. */
export const LISTED = "isbn13 IS NOT NULL AND tax_class <> 'needs_review'";
const LISTED_COUNT = "catalogue:listed";
const isListed = (item: CatalogueRecord): boolean => item.isbn13 !== null && item.tax_class !== "needs_review";

const freeStock = (onHand: number | null, held: number): number | null =>
  onHand === null ? null : Math.max(0, onHand - held);

const toItem = (row: ItemRow): CatalogueItem => ({
  ...row,
  contributors: row.contributors === null ? null : JSON.parse(row.contributors) as string[],
  free: freeStock(row.on_hand, row.held),
});
/** Run a query that ends in `FROM catalogue_items …`; `tail` is everything after the table name. */
export const selectItems = (sql: Sql, tail: string, ...bindings: (string | number)[]): CatalogueItem[] =>
  sql.all<ItemRow>(`SELECT ${COLUMNS} FROM catalogue_items ${tail}`, ...bindings).map(toItem);
export const getItem = (sql: Sql, key: string): CatalogueItem | null => selectItems(sql, "WHERE key = ?", key)[0] ?? null;

const PAGE = 2_000;
/** Every item in id order, a page at a time. Reads the whole catalogue: for full snapshots and the till's copy only. */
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
  const { id: _id, key: _key, on_hand: _onHand, held: _held, free: _free, ...record } = item;
  return record;
}

/** Create or replace one item. Call inside a transaction. */
export function putItem(sql: Sql, key: string, record: CatalogueRecord, createdAt: string | null = null): void {
  const before = getItem(sql, key);
  const values = [
    record.isbn13, record.sku, record.title, record.contributors === null ? null : JSON.stringify(record.contributors), record.publisher,
    record.format, record.product_type, record.price_cents, record.tax_class, record.publication_date,
  ];
  const { id } = sql.get<{ id: number }>(
    `INSERT INTO catalogue_items (key, isbn13, sku, title, contributors, publisher, format, product_type, price_cents, tax_class, publication_date, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET isbn13 = excluded.isbn13, sku = excluded.sku, title = excluded.title, contributors = excluded.contributors,
       publisher = excluded.publisher, format = excluded.format, product_type = excluded.product_type, price_cents = excluded.price_cents,
       tax_class = excluded.tax_class, publication_date = excluded.publication_date RETURNING id`,
    key, ...values, createdAt,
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
 * Items with an ISBN whose SKU is this barcode, or it without its leading zero. Two are enough to know
 * it is shared. The expression and condition are written exactly as in the index, or SQLite will not use it.
 */
export function isbnItemsBySku(sql: Sql, ean: string): CatalogueItem[] {
  return selectItems(
    sql, "INDEXED BY catalogue_isbn_bare_sku WHERE isbn13 IS NOT NULL AND sku IS NOT NULL AND replace(replace(upper(sku), '-', ''), ' ', '') IN (?, ?) LIMIT 2",
    ean, ean.replace(/^0/, ""),
  );
}
/** Only a 13-digit 978 ISBN has a ten-digit form. */
function isbn10Of(isbn13: string): string | null {
  if (!/^978\d{10}$/.test(isbn13)) return null;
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

/**
 * Recompute shortage counts for active online holds on one item after its shelf stock or holds change.
 * Oldest holds are covered first; newer holds exceeding `max(0, on_hand)` are marked short and their
 * orders flagged. If shelf stock recovers, shortages and flags clear automatically.
 */
export function syncHoldShortages(sql: Sql, key: string, now?: string): void {
  const item = sql.get<{ on_hand: number | null; held: number }>("SELECT on_hand, held FROM catalogue_items WHERE key = ?", key);
  if (!item) return;
  const holds = sql.all<{ order_id: string; quantity: number; short_qty: number }>(
    "SELECT order_id, quantity, short_qty FROM shop_order_holds WHERE item_key = ? ORDER BY created_at ASC, order_id ASC",
    key,
  );
  if (!holds.length) return;
  // Nothing is known to be missing from an uncounted shelf.
  let available = item.on_hand === null ? Infinity : Math.max(0, item.on_hand);
  const touched = new Set<string>();
  for (const hold of holds) {
    const covered = Math.min(available, hold.quantity);
    available -= covered;
    const shortQty = hold.quantity - covered;
    if (shortQty !== hold.short_qty) {
      sql.run("UPDATE shop_order_holds SET short_qty = ? WHERE order_id = ? AND item_key = ?", shortQty, hold.order_id, key);
      touched.add(hold.order_id);
    }
  }
  if (!touched.size) return;
  const at = now ?? new Date().toISOString();
  for (const orderId of touched) {
    const stillShort = sql.get<{ n: number }>("SELECT 1 AS n FROM shop_order_holds WHERE order_id = ? AND short_qty > 0 LIMIT 1", orderId) !== null;
    if (stillShort) {
      sql.run("UPDATE shop_orders SET stock_short_at = coalesce(stock_short_at, ?) WHERE id = ?", at, orderId);
    } else {
      sql.run("UPDATE shop_orders SET stock_short_at = NULL WHERE id = ?", orderId);
    }
  }
}

/** Set the count at one location. Call inside a transaction. */
export function putStock(sql: Sql, entry: InventoryEntry, now?: string): void {
  sql.run(
    "INSERT INTO inventory (item, location, on_hand, unit_cost_cents) VALUES (?, ?, ?, ?) ON CONFLICT (item, location) DO UPDATE SET on_hand = excluded.on_hand, unit_cost_cents = excluded.unit_cost_cents",
    entry.item, entry.location, entry.on_hand, entry.unit_cost_cents,
  );
  // No item by that key: an import previewed before a count gave the item its ISBN.
  const updated = sql.get<{ id: number; held: number }>(
    "UPDATE catalogue_items SET on_hand = (SELECT sum(on_hand) FROM inventory WHERE item = ?) WHERE key = ? RETURNING id, held",
    entry.item, entry.item,
  );
  if (!updated) throw conflict("import_conflict", "The store's data changed while the import ran. Preview the import again.");
  if (updated.held > 0) syncHoldShortages(sql, entry.item, now);
}

/**
 * Take sold copies off the shelf, fullest location first. What is left over goes negative there: the copies
 * were sold, so the count was wrong. An item that was never counted stays uncounted. Call inside a transaction.
 */
export function takeStock(sql: Sql, key: string, quantity: number, now?: string): void {
  const shelves = sql.all<InventoryEntry>("SELECT item, location, on_hand, unit_cost_cents FROM inventory WHERE item = ? ORDER BY on_hand DESC, location", key);
  let left = quantity;
  shelves.forEach((shelf) => {
    const taken = Math.min(left, Math.max(0, shelf.on_hand));
    shelf.on_hand -= taken;
    left -= taken;
    if (taken > 0) putStock(sql, shelf, now);
  });
  if (left > 0 && shelves[0]) putStock(sql, { ...shelves[0], on_hand: shelves[0].on_hand - left }, now);
}

/**
 * Put delivered copies with the fullest location, keeping its unit cost. An item that was never counted
 * starts at the default location, "". Call inside a transaction.
 */
export function addStock(sql: Sql, key: string, quantity: number, now?: string): void {
  const shelf = sql.get<InventoryEntry>("SELECT item, location, on_hand, unit_cost_cents FROM inventory WHERE item = ? ORDER BY on_hand DESC, location LIMIT 1", key)
    ?? { item: key, location: "", on_hand: 0, unit_cost_cents: null };
  putStock(sql, { ...shelf, on_hand: shelf.on_hand + quantity }, now);
}

/**
 * Put returned copies back on the fullest shelf. An item that was never counted stays uncounted,
 * as a sale leaves it. Call inside a transaction.
 */
export function returnStock(sql: Sql, key: string, quantity: number, now?: string): void {
  if (quantity <= 0) return;
  const shelf = sql.get<InventoryEntry>("SELECT item, location, on_hand, unit_cost_cents FROM inventory WHERE item = ? ORDER BY on_hand DESC, location LIMIT 1", key);
  if (shelf) putStock(sql, { ...shelf, on_hand: shelf.on_hand + quantity }, now);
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
