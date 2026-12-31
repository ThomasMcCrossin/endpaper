import type { CartTax, Province, TaxClass } from "@endpaper/domain";

export type Locale = "en-CA" | "fr-CA";

/** Store-written copy; French falls back to English. */
export interface LocalizedText {
  "en-CA": string;
  "fr-CA"?: string;
}

export interface ImageRef {
  /** https URL or same-origin path; anything else is not rendered. */
  url: string;
  width: number;
  height: number;
}

export type Weekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

export interface OpeningHours {
  day: Weekday;
  /** 24-hour "HH:MM". */
  opens: string;
  closes: string;
}

export interface StoreProfile {
  name: string;
  tagline: LocalizedText;
  description: LocalizedText;
  address: { street: string; city: string; province: Province; postal_code: string };
  phone: string;
  email: string;
  hours: readonly OpeningHours[];
  /** IANA name; decides the tax date and event times. */
  timezone: string;
  /** Canonical origin without a trailing slash, e.g. "https://books.example.com". */
  origin: string;
  default_locale: Locale;
  locales: readonly Locale[];
  brand: { accent: string; logo?: ImageRef };
  features: { gift_cards: boolean; events: boolean; shipping: boolean };
  /** false: the store is not registered for GST/HST and charges neither. Missing means registered. */
  gst_hst_registered?: boolean;
  /** false: a Quebec store registered for neither GST nor QST, which charges no QST either. */
  qst_registered?: boolean;
  gift_card_denominations_cents: readonly number[];
  shipping_rate_cents: number;
}

export type Availability =
  | { status: "in_stock"; quantity: number }
  | { status: "on_order" }
  | { status: "special_order" }
  | { status: "unavailable" };

export type BookFormat = "hardcover" | "paperback" | "board_book" | "audiobook" | "other";

export interface Contributor {
  name: string;
  role: "author" | "illustrator" | "translator" | "editor";
}

export interface Title {
  isbn13: string;
  title: string;
  subtitle?: string;
  contributors: readonly Contributor[];
  format: BookFormat;
  publisher?: string;
  /** "YYYY-MM-DD". */
  publication_date?: string;
  /** Plain text; blank lines separate paragraphs. */
  description?: string;
  price_cents: number;
  tax_class: TaxClass;
  availability: Availability;
  /** Language of the book, "en" or "fr" or another BCP 47 tag. */
  language: string;
  cover?: ImageRef;
  /** Category slugs. */
  categories: readonly string[];
}

export interface Category {
  slug: string;
  name: LocalizedText;
}

export interface StoreEvent {
  slug: string;
  title: string;
  /** Plain text; blank lines separate paragraphs. */
  description: string;
  /** ISO 8601 with offset. */
  starts_at: string;
  ends_at?: string;
  /** Language the title and description are written in. */
  language: Locale;
}

export interface SearchQuery {
  /** Empty string means everything, in the source's preferred order. */
  query: string;
  /** 1-based. */
  page: number;
  page_size: number;
  category?: string;
}

/** Read side of one tenant's catalogue. */
export interface StorefrontSource {
  /** The store's public profile and settings. */
  getStore(): Promise<StoreProfile>;
  /** One page of matching titles plus the total match count. */
  searchTitles(query: SearchQuery): Promise<{ items: readonly Title[]; total: number }>;
  /** One title, or null when the store does not list it. */
  getTitle(isbn13: string): Promise<Title | null>;
  /** The listed titles among these ISBNs, in any order. */
  getTitles(isbn13: readonly string[]): Promise<readonly Title[]>;
  /** Events starting at or after `from` (ISO 8601), soonest first. */
  listEvents(input: { from: string }): Promise<readonly StoreEvent[]>;
  /** One event by slug, past or future, or null. */
  getEvent(slug: string): Promise<StoreEvent | null>;
  /** All browsing categories. */
  listCategories(): Promise<readonly Category[]>;
  /** At most `limit` ISBNs and `limit` event slugs to list in the sitemap. */
  listSitemapEntries(input: {
    limit: number;
  }): Promise<{ isbn13: readonly string[]; event_slugs: readonly string[] }>;
}

export type OrderLine =
  | {
      kind: "book";
      isbn13: string;
      title: string;
      quantity: number;
      unit_price_cents: number;
      amount_cents: number;
      tax_class: TaxClass;
      /** True when shown to the shopper as a special order (none free on the shelf). */
      special_order?: boolean;
    }
  | {
      kind: "gift_card";
      denomination_cents: number;
      quantity: number;
      amount_cents: number;
      tax_class: "zero";
    };

export interface ShippingAddress {
  street: string;
  city: string;
  province: Province;
  postal_code: string;
}

export interface OrderSubmission {
  idempotency_key: string;
  locale: Locale;
  customer: { name: string; email: string; phone?: string };
  fulfilment: { method: "pickup" } | { method: "shipping"; address: ShippingAddress };
  lines: readonly OrderLine[];
  /** Tax and totals as shown to the shopper. */
  tax: CartTax;
  total_cents: number;
}

export type RejectionReason =
  | "out_of_stock"
  | "price_changed"
  | "address_not_serviceable"
  | "payment_unavailable"
  | "other";

export type OrderResult =
  | { status: "accepted"; reference: string }
  /** Hosted payment page; must be https. */
  | { status: "redirect"; url: string }
  /** The idempotency key already has an order that differs or is closed; `reference` is that first order. */
  | { status: "already_placed"; reference: string }
  | { status: "rejected"; reason: RejectionReason };

export interface OrderPort {
  /**
   * Takes a server-priced order. Repeating an idempotency key must not create a second order: return
   * the first result for the same order, and `already_placed` if the order differs from the first or
   * the first is already closed.
   * "Differs" means what the shopper submitted: customer, fulfilment, and each line's item and
   * quantity. Never compare the tax date, or waiting past midnight would look like a change.
   * A `rejected` answer must not use up the key: the storefront sends it again with the next try.
   */
  submit(order: OrderSubmission): Promise<OrderResult>;
  /**
   * Optional replay check before re-rendering a changed checkout: if this key already placed an order
   * (for example, the shopper's own first submit held the last copy), return that result so a retry
   * redirects to the existing order instead of saying the book sold out.
   */
  lookup?(order: OrderSubmission): Promise<Extract<OrderResult, { status: "accepted" | "already_placed" }> | null>;
}

export interface StorefrontOptions {
  source: StorefrontSource;
  orders: OrderPort;
  now: () => Date;
}

export interface Storefront {
  fetch(request: Request): Promise<Response>;
}
