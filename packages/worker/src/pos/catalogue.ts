// What the till downloads, and how a sold line finds its way back to the item it came from.
import type { StoreProfile, TaxSettings } from "@endpaper/admin";
import { normalizeIsbn } from "@endpaper/edi";
import { CATALOGUE_SCHEMA, type CatalogueItem, type CatalogueSnapshot, type NeedsReviewItem } from "@endpaper/pos/catalogue";
import { MAX_UNIT_CENTS } from "@endpaper/pos/sale";
import { parseScan } from "@endpaper/pos/scan";
import { allItems, bareSkuItems, getItem, isbnItemsBySku, selectItems } from "../catalogue/items.ts";
import { nowIso, type TenantContext } from "../context.ts";
import type { Sql } from "../db/sql.ts";
import { readSetting } from "../db/store.ts";
import { conflict } from "../errors.ts";
import { gstRegistered } from "../setup/steps.ts";

/** Longer than any real title, and what a sale may carry. */
export const MAX_TITLE = 1_000;
/** The till's code for an item whose own SKU it could not use. */
const GENERATED = /^ITEM\.(\d+)$/i;

/** The codes the till has for an item. An ISBN-10, or one with hyphens or an add-on, may have been imported as the SKU. */
function codesOf(item: { isbn13: string | null; sku: string | null }): { isbn: string | null; barcode: string | null } {
  const scan = item.sku === null ? null : parseScan(item.sku);
  return { isbn: item.isbn13 ?? (scan?.kind === "isbn" ? scan.isbn : null), barcode: scan?.kind === "ean" ? scan.ean : null };
}

export function posCatalogue(ctx: TenantContext): CatalogueSnapshot {
  const profile = readSetting<StoreProfile>(ctx.sql, "setup.profile");
  if (!profile) throw conflict("store_not_set_up", "Set up the store profile before using the till.");
  const tax = readSetting<TaxSettings>(ctx.sql, "setup.tax");
  const registered = gstRegistered(tax);
  // Null is sent only for a store that said it is not registered; the till then charges no GST or HST.
  const gst_hst_number = registered === false ? null : tax?.gst_hst_number;
  if (registered === null || (registered && !gst_hst_number)) {
    throw conflict("tax_number_missing", "Finish the Sales tax step in store setup: enter your GST/HST number, or say the store is not registered.");
  }

  const { street, city, province, postal_code } = profile;
  const locality = [[city, province].filter(Boolean).join(", "), postal_code].filter(Boolean).join("  ");

  const used = new Set<string>();
  const items: CatalogueItem[] = [];
  const needs_review: NeedsReviewItem[] = [];
  for (const item of allItems(ctx.sql)) {
    if (item.price_cents < 0 || item.price_cents > MAX_UNIT_CENTS) continue;
    const scan = item.sku === null ? null : parseScan(item.sku);
    const own = scan?.kind === "sku" && scan.sku === item.sku && !GENERATED.test(scan.sku) && !used.has(scan.sku);
    const sku = own ? item.sku! : `ITEM.${item.id}`;
    used.add(sku);
    const { isbn } = codesOf(item);
    const title = item.title.slice(0, MAX_TITLE) || sku;
    const codes = { ...(isbn ? { isbn } : {}), ...(scan?.kind === "ean" ? { barcode: item.sku! } : {}) };
    // Sent apart, so the till can say why it will not sell one instead of not knowing it.
    if (item.tax_class === "needs_review") {
      needs_review.push({ sku, title, ...codes });
      continue;
    }
    items.push({
      sku,
      title,
      ...(item.contributors?.length ? { author: item.contributors.join(", ") } : {}),
      ...codes,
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
      gst_hst_number: gst_hst_number ?? null,
      // Only in Quebec is the provincial number a QST number; elsewhere it is for PST or RST.
      ...(province === "QC" && tax?.provincial_tax_number ? { qst_number: tax.provincial_tax_number } : {}),
      province: province as CatalogueSnapshot["store"]["province"],
      time_zone: profile.timezone,
    },
    items,
    ...(needs_review.length ? { needs_review } : {}),
  };
}

/**
 * The one item whose SKU is this ISBN, in either length, or 13-digit barcode, which for most goods is a 12-digit one
 * with a zero in front. A barcode may also be the SKU of an item that has an ISBN.
 */
function byScan(sql: Sql, scanned: string, isBarcode: boolean): string | null {
  const found = [scanned, ...(scanned.startsWith("0") ? [scanned.slice(1)] : [])].flatMap((code) => bareSkuItems(sql, code));
  if (isBarcode) found.push(...isbnItemsBySku(sql, scanned));
  return found.length === 1 ? found[0]!.key : null;
}

/**
 * The catalogue key of a sold line, or null when it is not in the catalogue. A line typed by hand has no
 * SKU, but keeps the ISBN or barcode of what was scanned before the till had heard of it.
 */
export function resolveLine(sql: Sql, line: { sku: string | null; isbn: string | null; barcode: string | null }): string | null {
  const id = GENERATED.exec(line.sku ?? "")?.[1];
  if (id !== undefined) {
    const item = selectItems(sql, "WHERE id = ?", Number(id))[0];
    const codes = item && codesOf(item);
    // The till copied both codes from the item, so a missing one must be missing here too.
    if (codes && line.isbn === codes.isbn && line.barcode === codes.barcode) return item!.key;
    // A restore gave the number to another item, so only what the line itself says is left to go by.
    return resolveLine(sql, { ...line, sku: null });
  }
  if (line.isbn !== null && getItem(sql, line.isbn)) return line.isbn;
  if (line.sku === null) {
    const scanned = line.isbn ?? line.barcode;
    return scanned === null ? null : byScan(sql, scanned, line.isbn === null);
  }
  const own = getItem(sql, `sku:${line.sku}`);
  if (own) return own.key;
  // Sold under a SKU that was an ISBN, before a count re-keyed the item to it.
  const rekeyed = normalizeIsbn(line.sku);
  return rekeyed && getItem(sql, rekeyed)?.sku === line.sku ? rekeyed : null;
}
