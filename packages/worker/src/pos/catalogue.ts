// What the till downloads, and how a sold line finds its way back to the item it came from.
import type { StoreProfile, TaxSettings } from "@endpaper/admin";
import { CATALOGUE_SCHEMA, type CatalogueItem, type CatalogueSnapshot } from "@endpaper/pos/catalogue";
import { MAX_UNIT_CENTS } from "@endpaper/pos/sale";
import { parseScan } from "@endpaper/pos/scan";
import { allItems, getItem, selectItems } from "../catalogue/items.ts";
import { nowIso, type TenantContext } from "../context.ts";
import type { Sql } from "../db/sql.ts";
import { readSetting } from "../db/store.ts";
import { conflict } from "../errors.ts";

/** Longer than any real title, and what a sale may carry. */
export const MAX_TITLE = 1_000;
/** The till's code for an item whose own SKU it could not use. */
const GENERATED = /^ITEM\.(\d+)$/i;

export function posCatalogue(ctx: TenantContext): CatalogueSnapshot {
  const profile = readSetting<StoreProfile>(ctx.sql, "setup.profile");
  if (!profile) throw conflict("store_not_set_up", "Set up the store profile before using the till.");
  const tax = readSetting<TaxSettings>(ctx.sql, "setup.tax");
  const gst_hst_number = tax?.gst_hst_number;
  if (!gst_hst_number) throw conflict("tax_number_missing", "Add your GST/HST number in store setup. The till prints it on every receipt.");

  const { street, city, province, postal_code } = profile;
  const locality = [[city, province].filter(Boolean).join(", "), postal_code].filter(Boolean).join("  ");

  const used = new Set<string>();
  const items: CatalogueItem[] = [];
  for (const item of allItems(ctx.sql)) {
    if (item.tax_class === "needs_review" || item.price_cents < 0 || item.price_cents > MAX_UNIT_CENTS) continue;
    const scan = item.sku === null ? null : parseScan(item.sku);
    const own = scan?.kind === "sku" && scan.sku === item.sku && !GENERATED.test(scan.sku) && !used.has(scan.sku);
    const sku = own ? item.sku! : `ITEM.${item.id}`;
    used.add(sku);
    // An ISBN-10, or one with hyphens or an add-on, may have been imported as the SKU.
    const isbn = item.isbn13 ?? (scan?.kind === "isbn" ? scan.isbn : null);
    items.push({
      sku,
      title: item.title.slice(0, MAX_TITLE) || sku,
      ...(item.contributors?.length ? { author: item.contributors.join(", ") } : {}),
      ...(isbn ? { isbn } : {}),
      ...(scan?.kind === "ean" ? { barcode: item.sku! } : {}),
      price_cents: item.price_cents,
      tax_class: item.tax_class,
    });
  }

  return {
    schema: CATALOGUE_SCHEMA,
    generated_at: nowIso(ctx),
    store: {
      name: profile.store_name,
      address: street || city ? [street, locality].filter((line): line is string => !!line) : [],
      gst_hst_number,
      // Only in Quebec is the provincial number a QST number; elsewhere it is for PST or RST.
      ...(province === "QC" && tax?.provincial_tax_number ? { qst_number: tax.provincial_tax_number } : {}),
      province: province as CatalogueSnapshot["store"]["province"],
      time_zone: profile.timezone,
    },
    items,
  };
}

/**
 * The catalogue key of a sold line, or null when it is not in the catalogue. A line typed by hand has no
 * SKU, but keeps the ISBN of a book that was scanned before the till had heard of it.
 */
export function resolveLine(sql: Sql, line: { sku: string | null; isbn: string | null; barcode: string | null }): string | null {
  const id = GENERATED.exec(line.sku ?? "")?.[1];
  if (id !== undefined) return selectItems(sql, "WHERE id = ?", Number(id))[0]?.key ?? null;
  if (line.isbn !== null && getItem(sql, line.isbn)) return line.isbn;
  return line.sku === null ? null : getItem(sql, `sku:${line.sku}`)?.key ?? null;
}
