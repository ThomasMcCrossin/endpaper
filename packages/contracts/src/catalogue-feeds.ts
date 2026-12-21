// Catalogue and sales-data feed contracts: ISBNs, feed config, records, and exports.
import { z } from "zod";
import { CurrencyCode, Identifier, IsoDate, IsoTimestamp, NonNegativeCents } from "./common.ts";

export const CATALOGUE_FEED_KINDS = [
  "biblioshare",
  "catalist",
  "onix",
  "bnc_salesdata",
  "mock",
] as const;
export const CatalogueFeedKind = z.enum(CATALOGUE_FEED_KINDS);
export type CatalogueFeedKind = z.infer<typeof CatalogueFeedKind>;

export const ONIX_VERSIONS = ["2.1", "3.0"] as const;
export const OnixVersion = z.enum(ONIX_VERSIONS);
export type OnixVersion = z.infer<typeof OnixVersion>;

export const RetailerSan = z.string().regex(/^\d{7}$/, "expected a 7-digit retailer SAN");
export type RetailerSan = z.infer<typeof RetailerSan>;

function isbn13CheckDigit(first12: string): string {
  let sum = 0;
  for (let i = 0; i < 12; i += 1) {
    const digit = Number(first12[i]);
    sum += digit * (i % 2 === 0 ? 1 : 3);
  }
  return String((10 - (sum % 10)) % 10);
}

/** Accepts ISBN-10 or ISBN-13 with spaces/hyphens; returns a 978/979 ISBN-13 or null. */
export function normalizeIsbn13(input: string): string | null {
  const compact = input.replace(/[\s-]+/g, "").toUpperCase();
  if (/^(?:978|979)\d{10}$/.test(compact)) {
    return isbn13CheckDigit(compact.slice(0, 12)) === compact[12] ? compact : null;
  }
  if (/^\d{9}[\dX]$/.test(compact)) {
    let sum = 0;
    for (let i = 0; i < 10; i += 1) {
      const value = compact[i] === "X" ? 10 : Number(compact[i]);
      sum += value * (10 - i);
    }
    if (sum % 11 !== 0) return null;
    const base = `978${compact.slice(0, 9)}`;
    return `${base}${isbn13CheckDigit(base)}`;
  }
  return null;
}

export const Isbn13 = z
  .string()
  .regex(/^(?:978|979)\d{10}$/, "expected a 13-digit ISBN starting with 978 or 979")
  .refine((value) => normalizeIsbn13(value) === value, "invalid ISBN-13 check digit");
export type Isbn13 = z.infer<typeof Isbn13>;

const HttpsUrl = z.url({ protocol: /^https$/ });

// Credentials and endpoints live only in config; providers never hardcode a URL, host, or path.
export const BiblioshareFeedConfig = z.strictObject({
  kind: z.literal("biblioshare"),
  base_url: HttpsUrl,
  token: z.string().min(1),
});
export const CatalistFeedConfig = z.strictObject({
  kind: z.literal("catalist"),
  base_url: HttpsUrl,
  api_key: z.string().min(1).optional(),
});
export const OnixFeedConfig = z.strictObject({
  kind: z.literal("onix"),
  source_label: Identifier,
  onix_version: OnixVersion,
});
export const BncSalesDataFeedConfig = z.strictObject({
  kind: z.literal("bnc_salesdata"),
  retailer_san: RetailerSan,
  location_ids: z.array(Identifier).min(1).optional(),
});
export const MockCatalogueFeedConfig = z.strictObject({
  kind: z.literal("mock"),
});
export const CatalogueFeedConfig = z.discriminatedUnion("kind", [
  BiblioshareFeedConfig,
  CatalistFeedConfig,
  OnixFeedConfig,
  BncSalesDataFeedConfig,
  MockCatalogueFeedConfig,
]);
export type CatalogueFeedConfig = z.infer<typeof CatalogueFeedConfig>;

export const CatalogueContributor = z.strictObject({
  name: z.string().trim().min(1).max(255),
  role_code: z
    .string()
    .regex(/^[A-Z][0-9]{2}$/, "expected an ONIX contributor role code such as A01"),
});
export type CatalogueContributor = z.infer<typeof CatalogueContributor>;

export const CatalogueSubject = z.strictObject({
  scheme: z.enum(["bisac", "thema", "other"]),
  code: z.string().trim().min(1).max(64),
});
export type CatalogueSubject = z.infer<typeof CatalogueSubject>;

export const CataloguePrice = z.strictObject({
  amount_cents: NonNegativeCents,
  currency: CurrencyCode,
  price_type: z.enum(["recommended", "fixed", "other"]),
  tax_included: z.boolean(),
  territory: z.string().trim().min(1).max(64).optional(),
});
export type CataloguePrice = z.infer<typeof CataloguePrice>;

export const CatalogueRecordSource = z.strictObject({
  feed: CatalogueFeedKind,
  onix_version: OnixVersion.optional(),
  record_reference: Identifier,
  updated_at: IsoTimestamp.optional(),
});
export type CatalogueRecordSource = z.infer<typeof CatalogueRecordSource>;

/** ONIX dates are often only a year or a month: YYYY, YYYY-MM, or YYYY-MM-DD. */
export const PublicationDate = z.union([
  z.string().regex(/^\d{4}$/),
  z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/),
  IsoDate,
]);

// Feeds routinely omit everything but the identifier and title, so absence is representable.
export const CatalogueRecord = z.strictObject({
  isbn13: Isbn13,
  title: z.string().trim().min(1).max(1000),
  subtitle: z.string().trim().min(1).max(1000).optional(),
  contributors: z.array(CatalogueContributor),
  publisher: z.string().trim().min(1).max(255).optional(),
  imprint: z.string().trim().min(1).max(255).optional(),
  publication_date: PublicationDate.optional(),
  format_code: z.string().trim().min(1).max(16).optional(),
  languages: z.array(z.string().trim().min(1).max(32)),
  subjects: z.array(CatalogueSubject),
  prices: z.array(CataloguePrice),
  availability_code: z.string().trim().min(1).max(32).optional(),
  description: z.string().trim().min(1).max(20000).optional(),
  cover_url: z.url().optional(),
  source: CatalogueRecordSource,
});
export type CatalogueRecord = z.infer<typeof CatalogueRecord>;

export const CatalogueLookupResult = z.strictObject({
  isbn13: Isbn13,
  record: CatalogueRecord.nullable(),
});
export type CatalogueLookupResult = z.infer<typeof CatalogueLookupResult>;

export const CatalogueFeedCapabilities = z.strictObject({
  lookup: z.boolean(),
  search: z.boolean(),
  incremental: z.boolean(),
  covers: z.boolean(),
});
export type CatalogueFeedCapabilities = z.infer<typeof CatalogueFeedCapabilities>;

export const CatalogueFeedPullRequest = z.strictObject({
  cursor: z.string().min(1).nullable(),
  limit: z.number().int().positive(),
});
export type CatalogueFeedPullRequest = z.infer<typeof CatalogueFeedPullRequest>;

export const CatalogueRejectedRecord = z.strictObject({
  record_reference: Identifier,
  reason: z.string().min(1).max(1000),
});
export type CatalogueRejectedRecord = z.infer<typeof CatalogueRejectedRecord>;

export const CatalogueFeedPullResult = z.strictObject({
  records: z.array(CatalogueRecord),
  rejected: z.array(CatalogueRejectedRecord),
  next_cursor: z.string().min(1).nullable(),
});
export type CatalogueFeedPullResult = z.infer<typeof CatalogueFeedPullResult>;

export interface CatalogueFeedProvider {
  readonly kind: CatalogueFeedKind;
  readonly capabilities: CatalogueFeedCapabilities;
  /** Returns one entry per requested ISBN, in request order, with record null when absent. */
  lookup(isbns: readonly string[]): Promise<CatalogueLookupResult[]>;
  search?(query: string): Promise<CatalogueRecord[]>;
  pull(request: CatalogueFeedPullRequest): Promise<CatalogueFeedPullResult>;
}

export const SalesDataLine = z.strictObject({
  isbn13: Isbn13,
  quantity_sold: z.number().int().nonnegative(),
  quantity_returned: z.number().int().nonnegative(),
  on_hand: z.number().int().optional(),
  on_order: z.number().int().nonnegative().optional(),
  average_price_cents: NonNegativeCents.optional(),
});
export type SalesDataLine = z.infer<typeof SalesDataLine>;

export const SalesDataReport = z
  .strictObject({
    report_id: Identifier,
    retailer_san: RetailerSan,
    location_id: Identifier.optional(),
    period_start: IsoDate,
    period_end: IsoDate,
    generated_at: IsoTimestamp,
    currency: CurrencyCode,
    lines: z.array(SalesDataLine),
  })
  .superRefine((report, ctx) => {
    if (report.period_end < report.period_start) {
      ctx.addIssue({
        code: "custom",
        path: ["period_end"],
        message: "period_end must not be before period_start",
      });
    }
    const seen = new Set<string>();
    report.lines.forEach((line, index) => {
      if (seen.has(line.isbn13)) {
        ctx.addIssue({
          code: "custom",
          path: ["lines", index, "isbn13"],
          message: "duplicate ISBN-13 in report",
        });
      }
      seen.add(line.isbn13);
    });
  });
export type SalesDataReport = z.infer<typeof SalesDataReport>;

// The actual file layout is the adapter's responsibility; this contract carries the report and rendered bytes.
export interface SalesDataExporter {
  render(report: SalesDataReport): { filename: string; content_type: string; body: Uint8Array };
}
