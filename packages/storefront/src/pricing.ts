import { computeCartTax, taxRuleFor, type CartTax, type Province, type TaxKind } from "@endpaper/domain";
import { MAX_QUANTITY, type Cart } from "./cart.ts";
import type { OrderLine, StoreProfile, StorefrontSource, Title } from "./types.ts";

export type Fulfilment = "pickup" | "shipping";

export function maxQuantity(title: Title): number {
  const { availability } = title;
  if (availability.status === "unavailable") return 0;
  if (availability.status !== "in_stock") return MAX_QUANTITY;
  return Math.max(0, Math.min(MAX_QUANTITY, availability.quantity));
}

export type PricedLine =
  | { key: string; kind: "book"; title: Title; quantity: number; amount_cents: number }
  | { key: string; kind: "gift_card"; denomination_cents: number; quantity: number; amount_cents: number };

export interface PricedCart {
  lines: PricedLine[];
  /** The cookie contents after dropping and capping what cannot be sold. */
  cart: Cart;
  capped: boolean;
  dropped: boolean;
}

export async function priceCart(
  source: StorefrontSource,
  store: StoreProfile,
  cart: Cart,
): Promise<PricedCart> {
  const isbns = [...cart.keys()].filter((key) => !key.startsWith("g"));
  const titles = new Map(
    (isbns.length > 0 ? await source.getTitles(isbns) : []).map((title) => [title.isbn13, title]),
  );
  const result: PricedCart = { lines: [], cart: new Map(), capped: false, dropped: false };
  for (const [key, wanted] of cart) {
    if (key.startsWith("g")) {
      const denomination = Number(key.slice(1));
      if (!store.features.gift_cards || !store.gift_card_denominations_cents.includes(denomination)) {
        result.dropped = true;
        continue;
      }
      result.cart.set(key, wanted);
      result.lines.push({
        key,
        kind: "gift_card",
        denomination_cents: denomination,
        quantity: wanted,
        amount_cents: denomination * wanted,
      });
      continue;
    }
    const title = titles.get(key);
    const quantity = title ? Math.min(wanted, maxQuantity(title)) : 0;
    if (!title || quantity === 0) {
      result.dropped = true;
      continue;
    }
    if (quantity < wanted) result.capped = true;
    result.cart.set(key, quantity);
    result.lines.push({
      key,
      kind: "book",
      title,
      quantity,
      amount_cents: title.price_cents * quantity,
    });
  }
  return result;
}

/** A book with none on the shelf. The last copy may sell in the shop while someone is checking out. */
export const isSpecialOrder = (line: PricedLine): boolean => line.kind === "book" && line.title.availability.status === "special_order";

/** What the shopper was shown, so checkout can tell when the order is no longer the one on screen. */
export function cartSnapshot(lines: readonly PricedLine[]): string {
  return lines.map((line) => `${line.key}:${line.quantity}:${line.amount_cents}${isSpecialOrder(line) ? ":s" : ""}`).join(".");
}

/** A snapshot without which books were special orders. */
export const withoutMarks = (snapshot: string): string => snapshot.replaceAll(":s", "");

export interface TaxRow {
  kind: TaxKind;
  /** Rate the shopper actually pays. */
  rate_tenths_bp: number;
  /** Set when a point-of-sale book rebate lowered the rate. */
  rebate?: { full_tenths_bp: number; rebate_tenths_bp: number };
  cents: number;
}

export interface Totals {
  tax: CartTax;
  rows: TaxRow[];
}

/** The calendar date at the store, "YYYY-MM-DD". */
export function storeDate(now: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** The taxes this store does not charge. */
export function notCollected(store: StoreProfile): TaxKind[] {
  if (store.gst_hst_registered !== false) return [];
  return store.qst_registered === false ? ["GST", "HST", "QST"] : ["GST", "HST"];
}

export function computeTotals(input: {
  lines: readonly PricedLine[];
  store: StoreProfile;
  fulfilment: Fulfilment;
  province: Province;
  now: Date;
}): Totals {
  const { lines, store, fulfilment } = input;
  const date = storeDate(input.now, store.timezone);
  const province = fulfilment === "shipping" ? input.province : store.address.province;
  const tax = computeCartTax({
    destination: { country: "CA", province },
    date,
    lines: lines.map((line) => ({
      id: line.key,
      amount_cents: line.amount_cents,
      tax_class: line.kind === "book" ? line.title.tax_class : "zero",
      ...(line.kind === "gift_card" ? { gift_card: true } : {}),
    })),
    shipping_cents: fulfilment === "shipping" ? store.shipping_rate_cents : 0,
    shipping_treatment: "proportional_to_goods",
    not_collected: notCollected(store),
  });

  const rule = taxRuleFor(tax.jurisdiction, date);
  const rows = new Map<string, TaxRow>();
  for (const line of [...tax.lines, ...tax.shipping]) {
    for (const component of line.components) {
      const rebate =
        line.tax_class === "book"
          ? (rule.components.find((c) => c.kind === component.kind)?.book_rebate_tenths_bp ?? 0)
          : 0;
      const rate = component.rate_tenths_bp - rebate;
      const key = `${component.kind}|${rate}|${rebate}`;
      const row = rows.get(key);
      if (row) row.cents += component.collected_cents;
      else {
        rows.set(key, {
          kind: component.kind,
          rate_tenths_bp: rate,
          ...(rebate > 0
            ? { rebate: { full_tenths_bp: component.rate_tenths_bp, rebate_tenths_bp: rebate } }
            : {}),
          cents: component.collected_cents,
        });
      }
    }
  }
  return { tax, rows: [...rows.values()] };
}

export function orderLines(lines: readonly PricedLine[]): OrderLine[] {
  return lines.map((line) =>
    line.kind === "book"
      ? {
          kind: "book",
          isbn13: line.title.isbn13,
          title: line.title.title,
          quantity: line.quantity,
          unit_price_cents: line.title.price_cents,
          amount_cents: line.amount_cents,
          tax_class: line.title.tax_class,
          special_order: isSpecialOrder(line),
        }
      : {
          kind: "gift_card",
          denomination_cents: line.denomination_cents,
          quantity: line.quantity,
          amount_cents: line.amount_cents,
          tax_class: "zero",
        },
  );
}
