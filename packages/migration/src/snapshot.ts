import type { BookTaxClass } from "@endpaper/domain";
import { isValidIsbn13 } from "@endpaper/edi/isbn";
import { canonical, compare, sha256Hex } from "./canonical.ts";
import type { ImportKind } from "./finding.ts";
import type { CatalogueRecord, CustomerRecord } from "./records.ts";

export interface InventoryEntry {
  /** Catalogue key of the item. */
  item: string;
  location: string;
  on_hand: number;
  unit_cost_cents: number | null;
}

export interface CreditEntry {
  /** Customer source id. */
  customer: string;
  balance_cents: number;
}

export interface EntryOf {
  catalogue: CatalogueRecord;
  inventory: InventoryEntry;
  customers: CustomerRecord;
  store_credit: CreditEntry;
}

export type Snapshot = { [K in ImportKind]: EntryOf[K][] };

/** The identifiers a set of files can match on: no other stored record changes how they plan. */
export interface Wanted {
  items: string[];
  customers: string[];
  cards: string[];
}

/** Which stored records a snapshot needs. Inventory goes by the items kept, credit by the customers kept. */
export function wantedMatcher({ items, customers, cards }: Wanted) {
  const [ids, people, codes] = [new Set(items), new Set(customers), new Set(cards)];
  return {
    item: (i: { isbn13: string | null; sku: string | null }): boolean => (i.isbn13 !== null && ids.has(i.isbn13)) || (i.sku !== null && ids.has(i.sku)),
    customer: (c: { source_id: string; card_code: string | null }): boolean => people.has(c.source_id) || (c.card_code !== null && codes.has(c.card_code)),
    /** A customer id the files name, stored or not. */
    named: (id: string): boolean => people.has(id),
  };
}

export const emptySnapshot = (): Snapshot => ({ catalogue: [], inventory: [], customers: [], store_credit: [] });

export const catalogueKey = (item: { isbn13: string | null; sku: string | null }): string => item.isbn13 ?? `sku:${item.sku}`;

export const inventoryKey = (item: string, location: string): string => JSON.stringify([item, location]);

export const entryKey: { [K in ImportKind]: (entry: EntryOf[K]) => string } = {
  catalogue: catalogueKey,
  customers: (c) => c.source_id,
  inventory: (e) => inventoryKey(e.item, e.location),
  store_credit: (e) => e.customer,
};

export function indexSnapshot<K extends ImportKind>(snapshot: Snapshot, kind: K): Map<string, EntryOf[K]> {
  return new Map((snapshot[kind] as EntryOf[K][]).map((entry) => [entryKey[kind](entry), entry]));
}

/** Independent of the order entries are stored in. */
export function snapshotFingerprint(snapshot: Snapshot): Promise<string> {
  const lines = (entries: readonly unknown[]) => entries.map(canonical).sort(compare);
  return sha256Hex(
    canonical({
      catalogue: lines(snapshot.catalogue),
      customers: lines(snapshot.customers),
      inventory: lines(snapshot.inventory),
      store_credit: lines(snapshot.store_credit),
    }),
  );
}

const KEY_FIELDS: Record<ImportKind, Record<string, "string" | "number">> = {
  catalogue: { title: "string", price_cents: "number" },
  customers: { source_id: "string" },
  inventory: { item: "string", location: "string", on_hand: "number" },
  store_credit: { customer: "string", balance_cents: "number" },
};

// A record, so a new tax class cannot be left out here.
const TAX_CLASSES: Record<BookTaxClass, true> = { book: true, standard: true, zero: true, needs_review: true };

/** Checks untrusted JSON far enough that planning cannot silently misread it. */
export function parseSnapshot(value: unknown): Snapshot {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("a snapshot is a JSON object");
  const snapshot = emptySnapshot();
  for (const [kind, entries] of Object.entries(value)) {
    if (!Object.hasOwn(KEY_FIELDS, kind)) throw new TypeError(`unknown snapshot section: ${kind}`);
    const k = kind as ImportKind;
    if (!Array.isArray(entries)) throw new TypeError(`snapshot.${kind} must be an array`);
    const seen = new Set<string>();
    entries.forEach((value: unknown, i) => {
      const entry = (value ?? {}) as Record<string, unknown>;
      for (const [field, type] of Object.entries(KEY_FIELDS[k])) {
        if (typeof entry[field] !== type || (type === "number" && !Number.isSafeInteger(entry[field]))) {
          throw new TypeError(`snapshot.${kind}[${i}].${field} must be ${type === "number" ? "an integer" : "a string"}`);
        }
      }
      if (k === "catalogue") {
        const { isbn13 = null, sku, tax_class } = entry;
        if (isbn13 !== null && !(typeof isbn13 === "string" && isValidIsbn13(isbn13))) {
          throw new TypeError(`snapshot.catalogue[${i}].isbn13 must be 13 digits of a valid ISBN, or null`);
        }
        if (!isbn13 && !sku) throw new TypeError(`snapshot.catalogue[${i}] needs isbn13 or sku`);
        if (tax_class !== undefined && !(typeof tax_class === "string" && Object.hasOwn(TAX_CLASSES, tax_class))) {
          throw new TypeError(`snapshot.catalogue[${i}].tax_class must be one of: ${Object.keys(TAX_CLASSES).join(", ")}`);
        }
      }
      const key = entryKey[k](entry as never);
      if (seen.has(key)) throw new TypeError(`snapshot.${kind}[${i}] repeats an earlier entry`);
      seen.add(key);
    });
    (snapshot[k] as unknown[]) = (entries as Record<string, unknown>[]).map((entry) =>
      k === "catalogue"
        ? {
            isbn13: null, sku: null, contributors: null, publisher: null, format: null, product_type: null,
            tax_class: "needs_review", publication_date: null, ...entry,
          }
        : k === "customers"
          ? {
              card_code: null, name: null, email: null, phone: null, address: null, city: null,
              province: null, postal_code: null, marketing_consent: null, ...entry,
            }
          : k === "inventory"
            ? { unit_cost_cents: null, ...entry }
            : entry,
    );
  }
  return snapshot;
}
