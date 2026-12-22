// What a province charges today on a sample sale, so the owner can check it before confirming.
import type { TaxPreview, TaxPreviewComponent } from "@endpaper/admin";
import { computeCartTax, type CartTax, type Province, type TaxClass } from "@endpaper/domain";

const SAMPLE_CENTS = 2_000;

export function taxPreview(province: Province, date: string): TaxPreview {
  const sample = (tax_class: TaxClass): CartTax =>
    computeCartTax({ destination: { province }, date, lines: [{ id: tax_class, amount_cents: SAMPLE_CENTS, tax_class }] });
  const components = (cart: CartTax): TaxPreviewComponent[] => cart.components.map((c) => ({
    kind: c.kind, jurisdiction: c.jurisdiction, rate_percent: String(c.rate_tenths_bp / 1000), collected_cents: c.collected_cents,
  }));
  const book = sample("book");
  const merchandise = sample("standard");
  return {
    province,
    date,
    book: { price_cents: SAMPLE_CENTS, tax_cents: book.tax_cents, rebate_cents: book.rebate_cents, components: components(book) },
    merchandise: { price_cents: SAMPLE_CENTS, tax_cents: merchandise.tax_cents, components: components(merchandise) },
  };
}

/** YYYY-MM-DD as the calendar reads in the store's timezone. */
export function localDate(at: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}
