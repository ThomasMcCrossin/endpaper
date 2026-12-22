import { describe, expect, it } from "vitest";
import { parseCatalogue, type CatalogueSnapshot } from "../src/catalogue.ts";
import { parseScan } from "../src/scan.ts";
import { fakeIsbn, syntheticCatalogue } from "./support/catalogue.ts";
import { newTill } from "./support/till.ts";

const flagged = {
  sku: "NL-9001",
  title: "Unsettled atlas",
  isbn: fakeIsbn(90),
  price_cents: 1999,
  tax_class: "needs_review",
};

/** The synthetic catalogue as the server sends it, with extra items up front. */
function download(...extra: object[]): CatalogueSnapshot {
  const good = syntheticCatalogue();
  return { ...good, items: [...extra, ...good.items] } as CatalogueSnapshot;
}

describe("store QST number", () => {
  const parse = (qst_number: unknown) => {
    const good = syntheticCatalogue({ province: "QC" });
    return parseCatalogue({ ...good, store: { ...good.store, qst_number } }).store;
  };

  it("keeps the number", () => {
    expect(parse("0000000000 TQ0000").qst_number).toBe("0000000000 TQ0000");
  });

  it.each([undefined, null, ""])("leaves the key out for %j", (value) => {
    expect(parse(value)).not.toHaveProperty("qst_number");
  });

  it("leaves the key out of a catalogue that never had it", () => {
    expect(parseCatalogue(syntheticCatalogue()).store).not.toHaveProperty("qst_number");
  });

  it.each([5, false, {}])("rejects %j", (value) => {
    expect(() => parse(value)).toThrow(/store\.qst_number/);
  });
});

describe("items needing tax review", () => {
  // Parsed, since codes are normalised on the way in.
  const good = parseCatalogue(syntheticCatalogue()).items;

  it("lists them apart and loads the rest", () => {
    const parsed = parseCatalogue(download(flagged));
    expect(parsed.items).toEqual(good);
    expect(parsed.needs_review).toEqual([{ sku: "NL-9001", title: "Unsettled atlas", isbn: fakeIsbn(90) }]);
  });

  it("never fails on what is wrong with one", () => {
    const parsed = parseCatalogue(download({ tax_class: "needs_review", price_cents: null }));
    expect(parsed.items).toEqual(good);
    expect(parsed.needs_review).toEqual([{ sku: "", title: "" }]);
  });

  it("leaves the key out when there are none", () => {
    expect(parseCatalogue(download())).not.toHaveProperty("needs_review");
  });

  it("still rejects an unknown tax class", () => {
    expect(() => parseCatalogue(download({ ...flagged, tax_class: "luxury" }))).toThrow(/item 0 tax_class/);
  });

  it("stores the others and does not find the flagged one by code", async () => {
    const { store } = await newTill();
    await store.replaceCatalogue(download(flagged));
    expect(await store.findByCode(parseScan(flagged.sku))).toEqual([]);
    expect(await store.findByCode(parseScan(flagged.isbn))).toEqual([]);
    for (const { sku } of good) expect(await store.findByCode(parseScan(sku))).toHaveLength(1);
  });
});
