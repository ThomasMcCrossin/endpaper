import { CATALOGUE_SCHEMA, type CatalogueSnapshot } from "../../src/catalogue.ts";

/** Structurally valid, invented ISBN-13. */
export function fakeIsbn(n: number): string {
  const core = `978199999${String(n).padStart(3, "0")}`;
  const sum = [...core].reduce((total, d, i) => total + Number(d) * (i % 2 ? 3 : 1), 0);
  return core + ((10 - (sum % 10)) % 10);
}

const BOOKS = [
  ["The Lantern Keeper's Almanac", "Odalys Fernweather", 2499],
  ["Tides of the Paper Sea", "Brannoc Quillfeather", 2199],
  ["A Field Guide to Imaginary Mosses", "Perpetua Vantongeren", 3495],
  ["Winter at Cinder Point", "Ambrose Tallowick", 1899],
  ["Les jardins du phare oublié", "Éloïse Marchevent", 2295],
  ["The Clockmaker's Second Daughter", "Isaura Penhallow", 2699],
] as const;

export function syntheticCatalogue(store: Partial<CatalogueSnapshot["store"]> = {}): CatalogueSnapshot {
  return {
    schema: CATALOGUE_SCHEMA,
    generated_at: "2026-01-15T12:00:00.000Z",
    store: {
      name: "Northern Leaf Books",
      address: ["12 Example Lane", "Sampleton", "555-0100"],
      gst_hst_number: "000000000 RT0000",
      province: "ON",
      time_zone: "America/Toronto",
      ...store,
    },
    items: [
      ...BOOKS.map(([title, author, price_cents], i) => ({
        sku: `NL-${1001 + i}`,
        title,
        author,
        isbn: fakeIsbn(i + 1),
        price_cents,
        tax_class: "book" as const,
      })),
      { sku: "NL-2001", title: "Canvas tote bag", barcode: "036000291452", price_cents: 1650, tax_class: "standard" },
      { sku: "NL-2002", title: "Ruled notebook", barcode: "4006381333931", price_cents: 899, tax_class: "standard" },
      { sku: "NL-3001", title: "Gift wrapping", price_cents: 300, tax_class: "standard" },
    ],
  };
}
