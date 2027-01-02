// The online store's read side of one tenant: the profile from setup and the listed part of the catalogue.
import { type BrandSettings, shopClosedPage, type StoreProfile as Setup, type TaxSettings } from "@endpaper/admin";
import type { Province, TaxClass } from "@endpaper/domain";
import {
  type BookFormat, createStorefront as storefront, type Storefront, type StorefrontOptions, type StorefrontSource, type StoreProfile, type Title,
} from "@endpaper/storefront";
import { type CatalogueItem, LISTED, listedCount, selectItems } from "../catalogue/items.ts";
import type { TenantContext } from "../context.ts";
import { readSetting } from "../db/store.ts";
import { AppError } from "../errors.ts";
import { page } from "../http.ts";
import { gstRegistered, notCollected } from "../setup/steps.ts";

const DEFAULT_ACCENT = "#1f4e5f";
const MAX_TITLES = 100;
const MAX_WORDS = 8;
// Exactly the order of the catalogue_listed_available index.
const SHELF_ORDER = "ORDER BY available_in_stock DESC, publication_date DESC, id DESC";

/** Binding text is free-form in imports, so compare it without case, spaces, underscores or hyphens. */
function format(text: string | null): BookFormat {
  const name = (text ?? "").toLowerCase().replace(/[\s_-]/g, "");
  if (/^(hardcover|hardback|hc|hb|cloth|librarybinding)$/.test(name)) return "hardcover";
  if (/^(paperback|softcover|pb|tp|tpb|mmb|mmpb|tradepaper(back)?|massmarket.*)$/.test(name)) return "paperback";
  if (name === "boardbook") return "board_book";
  return /audio|cd|mp3/.test(name) ? "audiobook" : "other";
}

function toTitle(item: CatalogueItem): Title {
  const isbn13 = item.isbn13!;
  return {
    isbn13,
    title: item.title,
    contributors: (item.contributors ?? []).map((name) => ({ name, role: "author" })),
    format: format(item.format),
    ...(item.publisher ? { publisher: item.publisher } : {}),
    ...(item.publication_date ? { publication_date: item.publication_date } : {}),
    price_cents: item.price_cents,
    tax_class: item.tax_class as TaxClass, // listed items are never needs_review
    availability: item.free !== null && item.free > 0 ? { status: "in_stock", quantity: item.free } : { status: "special_order" },
    language: /^(9782|97910)/.test(isbn13) ? "fr" : "en",
    categories: [],
  };
}

/** The listed item with this ISBN, which is also its catalogue key. */
export const listedItem = (ctx: TenantContext, isbn13: string): CatalogueItem | null =>
  selectItems(ctx.sql, `WHERE key = ? AND ${LISTED}`, isbn13)[0] ?? null;

function profile(ctx: TenantContext, origin: string): StoreProfile {
  const setup = readSetting<Setup>(ctx.sql, "setup.profile");
  if (!setup) throw new AppError(409, "store_not_set_up", "Save the store profile before opening the online store.");
  const tax = readSetting<TaxSettings>(ctx.sql, "setup.tax");
  const registered = gstRegistered(tax);
  if (registered === null) {
    throw new AppError(409, "tax_not_set", "Our online store is closed for now. Please visit us in person. / Notre boutique en ligne est fermée pour le moment. Venez nous voir en magasin.");
  }
  const brand = readSetting<BrandSettings>(ctx.sql, "setup.brand");
  const name = brand?.display_name || setup.store_name;
  const tagline = brand?.tagline ?? "";
  return {
    name,
    tagline: { "en-CA": tagline },
    description: { "en-CA": tagline || name },
    address: { street: setup.street ?? "", city: setup.city ?? "", province: setup.province as Province, postal_code: setup.postal_code ?? "" },
    phone: setup.phone ?? "",
    email: setup.contact_email,
    hours: [],
    timezone: setup.timezone,
    origin,
    default_locale: setup.province === "QC" ? "fr-CA" : "en-CA",
    locales: ["en-CA", "fr-CA"],
    brand: { accent: brand?.accent ?? DEFAULT_ACCENT },
    features: { gift_cards: false, events: false, shipping: false },
    gst_hst_registered: registered,
    ...(notCollected(setup.province, tax).includes("QST") ? { qst_registered: false } : {}),
    gift_card_denominations_cents: [],
    shipping_rate_cents: 0,
  };
}

/**
 * Shopper text as an FTS5 query: quoted words only, so none of it can be read as query syntax. Words match by
 * prefix, except single characters, which would match most of the catalogue.
 */
const match = (query: string): string =>
  query
    .normalize("NFKC")
    .split(/[^\p{L}\p{N}\p{M}]+/u)
    .flatMap((word) => {
      const baseLength = [...word.replace(/\p{M}/gu, "")].length;
      return baseLength === 0 ? [] : [`"${word}"${baseLength > 1 ? "*" : ""}`];
    })
    .slice(0, MAX_WORDS)
    .join(" ");

export function storefrontSource(ctx: TenantContext, origin: string): StorefrontSource {
  const title = (isbn13: string): Title | null => {
    const item = listedItem(ctx, isbn13);
    return item && toTitle(item);
  };
  return {
    getStore: async () => profile(ctx, origin),

    async searchTitles({ query, page, page_size, category }) {
      const none = { items: [], total: 0 };
      if (category) return none;
      const safePage = Math.max(1, Math.trunc(page) || 1);
      const safeSize = Math.max(0, Math.trunc(page_size) || 0);
      const offset = (safePage - 1) * safeSize;
      if (!query.trim()) {
        const items = safeSize === 0 ? [] : selectItems(ctx.sql, `WHERE ${LISTED} ${SHELF_ORDER} LIMIT ? OFFSET ?`, safeSize, offset);
        return { items: items.map(toTitle), total: listedCount(ctx.sql) };
      }
      const words = match(query);
      if (!words) return none;
      const found = safeSize === 0
        ? []
        : ctx.sql.all<{ id: number }>("SELECT rowid AS id FROM catalogue_search WHERE catalogue_search MATCH ? ORDER BY rank LIMIT ? OFFSET ?", words, safeSize, offset);
      return {
        items: found.flatMap(({ id }) => selectItems(ctx.sql, "WHERE id = ?", id).map(toTitle)),
        // A page that is not full is the last one, which says how many there are without visiting them again.
        total: safeSize > 0 && found.length < safeSize && (found.length > 0 || offset === 0) ? offset + found.length
          : ctx.sql.get<{ n: number }>("SELECT count(*) AS n FROM catalogue_search WHERE catalogue_search MATCH ?", words)!.n,
      };
    },

    getTitle: async (isbn13) => title(isbn13),
    getTitles: async (isbns) => isbns.slice(0, MAX_TITLES).flatMap((isbn13) => title(isbn13) ?? []),
    listEvents: async () => [],
    getEvent: async () => null,
    listCategories: async () => [],
    listSitemapEntries: async ({ limit }) => {
      const safeLimit = Math.max(0, Math.trunc(limit) || 0);
      return {
        isbn13: safeLimit === 0
          ? []
          : ctx.sql.all<{ isbn13: string }>(`SELECT isbn13 FROM catalogue_items WHERE ${LISTED} ${SHELF_ORDER} LIMIT ?`, safeLimit).map((row) => row.isbn13),
        event_slugs: [],
      };
    },
  };
}

/**
 * What shoppers get while the sales tax question is open, in place of the admin's error page: the store's own
 * page, temporary to crawlers. Any other error is thrown on.
 */
export function closedForTax(ctx: TenantContext, path: string, error: unknown): Response {
  if (!(error instanceof AppError && error.code === "tax_not_set")) throw error;
  const setup = readSetting<Setup>(ctx.sql, "setup.profile")!; // read before the tax step was
  const prefix = /^\/(en|fr)(\/|$)/.exec(path)?.[1];
  const lang = (prefix ?? (setup.province === "QC" ? "fr" : "en")) === "fr" ? "fr-CA" : "en-CA";
  const response = page(shopClosedPage(readSetting<BrandSettings>(ctx.sql, "setup.brand")?.display_name || setup.store_name, lang), 503);
  response.headers.set("retry-after", "3600");
  response.headers.set("cache-control", "no-store");
  return response;
}

/**
 * The storefront answers its own failures with "try again". A store whose setup cannot price an order says so
 * instead, before any page quotes a tax.
 */
export function createStorefront(options: StorefrontOptions): Storefront {
  const shop = storefront(options);
  return {
    async fetch(request) {
      await options.source.getStore();
      return shop.fetch(request);
    },
  };
}
