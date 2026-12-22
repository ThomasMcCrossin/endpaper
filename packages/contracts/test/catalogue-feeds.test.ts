import { describe, expect, it } from "vitest";
import {
  CatalogueFeedConfig,
  CatalogueFeedPullResult,
  CatalogueRecord,
  Isbn13,
  SalesDataReport,
  normalizeIsbn13,
} from "../src/catalogue-feeds.ts";
import type { CatalogueFeedProvider, SalesDataExporter } from "../src/catalogue-feeds.ts";

describe("normalizeIsbn13", () => {
  it.each([
    ["9780306406157", "9780306406157"],
    ["978-0-306-40615-7", "9780306406157"],
    [" 978 0 306 40615 7 ", "9780306406157"],
    ["0-306-40615-2", "9780306406157"],
    ["0306406152", "9780306406157"],
    ["0-8044-2957-X", "9780804429573"],
    ["080442957x", "9780804429573"],
    ["9791000000008", "9791000000008"],
    ["979-8-0000-0000-7", "9798000000007"],
  ])("normalizes %j to %j", (input, expected) => {
    expect(normalizeIsbn13(input)).toBe(expected);
  });

  it.each([
    "9780306406158",
    "9770306406157",
    "9790000000000",
    // Correct check digits, but 979-0 is printed music.
    "9790000000018",
    "979-0-0000-0001-8",
    "0-306-40615-3",
    "030640615",
    "0306406152X",
    "978030640615A",
    "ISBN 9780306406157",
    "978-0-306-40615-7-1",
    "",
  ])("returns null for %j", (input) => {
    expect(normalizeIsbn13(input)).toBeNull();
  });
});

describe("Isbn13", () => {
  it("accepts normalized ISBN-13 values and rejects other forms", () => {
    expect(Isbn13.parse("9780306406157")).toBe("9780306406157");
    expect(Isbn13.safeParse("978-0-306-40615-7").success).toBe(false);
    expect(Isbn13.safeParse("9780306406158").success).toBe(false);
    expect(Isbn13.safeParse("0-306-40615-2").success).toBe(false);
    expect(Isbn13.safeParse("9770306406157").success).toBe(false);
    expect(Isbn13.parse("9791000000008")).toBe("9791000000008");
    expect(Isbn13.parse("9798000000007")).toBe("9798000000007");
    expect(Isbn13.safeParse("9790000000018").success).toBe(false);
    expect(Isbn13.safeParse("979-0-0000-0001-8").success).toBe(false);
  });
});

describe("CatalogueFeedConfig", () => {
  it("parses each feed configuration variant", () => {
    expect(
      CatalogueFeedConfig.parse({
        kind: "biblioshare",
        base_url: "https://catalogue.example.com/api",
        token: "token-1",
      }),
    ).toEqual({
      kind: "biblioshare",
      base_url: "https://catalogue.example.com/api",
      token: "token-1",
    });
    expect(
      CatalogueFeedConfig.parse({
        kind: "catalist",
        base_url: "https://feeds.example.com/catalist",
      }),
    ).toEqual({ kind: "catalist", base_url: "https://feeds.example.com/catalist" });
    expect(
      CatalogueFeedConfig.parse({
        kind: "catalist",
        base_url: "https://feeds.example.com/catalist",
        api_key: "key-1",
      }),
    ).toEqual({
      kind: "catalist",
      base_url: "https://feeds.example.com/catalist",
      api_key: "key-1",
    });
    expect(
      CatalogueFeedConfig.parse({
        kind: "onix",
        source_label: "Example ONIX",
        onix_version: "2.1",
      }),
    ).toEqual({ kind: "onix", source_label: "Example ONIX", onix_version: "2.1" });
    expect(
      CatalogueFeedConfig.parse({
        kind: "bnc_salesdata",
        retailer_san: "1234567",
        location_ids: ["store-1", "store-2"],
      }),
    ).toEqual({
      kind: "bnc_salesdata",
      retailer_san: "1234567",
      location_ids: ["store-1", "store-2"],
    });
    expect(CatalogueFeedConfig.parse({ kind: "mock" })).toEqual({ kind: "mock" });
  });

  it.each([
    ["non-https base url", { kind: "biblioshare", base_url: "http://example.com", token: "t" }],
    ["missing token", { kind: "biblioshare", base_url: "https://example.com" }],
    ["invalid base url", { kind: "catalist", base_url: "not a url" }],
    ["bad ONIX version", { kind: "onix", source_label: "Example", onix_version: "3.1" }],
    ["short retailer SAN", { kind: "bnc_salesdata", retailer_san: "123456" }],
    ["non-numeric retailer SAN", { kind: "bnc_salesdata", retailer_san: "12345AB" }],
    ["empty location ids", { kind: "bnc_salesdata", retailer_san: "1234567", location_ids: [] }],
    ["extra field", { kind: "mock", token: "secret" }],
    ["unknown kind", { kind: "other" }],
  ])("rejects config with %s", (_label, input) => {
    expect(CatalogueFeedConfig.safeParse(input).success).toBe(false);
  });
});

const sampleRecord = {
  isbn13: "9780306406157",
  title: "Example Title",
  subtitle: "An Example Subtitle",
  contributors: [{ name: "Example Author", role_code: "A01" }],
  publisher: "Example Press",
  imprint: "Example Imprint",
  publication_date: "2024-05-15",
  format_code: "BC",
  languages: ["eng"],
  subjects: [{ scheme: "bisac", code: "FIC000000" }],
  prices: [
    {
      amount_cents: 2499,
      currency: "CAD",
      price_type: "recommended",
      tax_included: false,
      territory: "CA",
    },
  ],
  availability_code: "20",
  description: "An example description.",
  cover_url: "https://example.com/covers/9780306406157.jpg",
  source: {
    feed: "onix",
    onix_version: "3.0",
    record_reference: "ref-1",
    updated_at: "2026-01-15T10:00:00Z",
  },
};

describe("CatalogueRecord", () => {
  it("parses a complete record", () => {
    expect(CatalogueRecord.parse(sampleRecord)).toEqual(sampleRecord);
  });

  it("accepts a minimal record without optional fields", () => {
    const { subtitle: _subtitle, ...minimal } = sampleRecord;
    const parsed = CatalogueRecord.parse({
      ...minimal,
      prices: [{ ...minimal.prices[0]!, territory: undefined }],
      source: { ...minimal.source, onix_version: undefined },
    });
    expect(parsed.subtitle).toBeUndefined();
    expect(parsed.prices[0]!.territory).toBeUndefined();
    expect(parsed.source.onix_version).toBeUndefined();
  });

  it.each([
    ["un-normalized isbn13", { ...sampleRecord, isbn13: "978-0-306-40615-7" }],
    ["bad isbn13 check digit", { ...sampleRecord, isbn13: "9780306406158" }],
    ["a 979-0 (printed music) isbn13", { ...sampleRecord, isbn13: "9790000000018" }],
    ["bad contributor role", { ...sampleRecord, contributors: [{ name: "A", role_code: "A1" }] }],
    ["bad subject scheme", { ...sampleRecord, subjects: [{ scheme: "bic", code: "FIC" }] }],
    ["bad price type", { ...sampleRecord, prices: [{ ...sampleRecord.prices[0]!, price_type: "list" }] }],
    ["lower-case currency", { ...sampleRecord, prices: [{ ...sampleRecord.prices[0]!, currency: "cad" }] }],
    ["bad cover url", { ...sampleRecord, cover_url: "not a url" }],
    ["bad source feed", { ...sampleRecord, source: { ...sampleRecord.source, feed: "unknown" } }],
    ["bad updated_at", { ...sampleRecord, source: { ...sampleRecord.source, updated_at: "yesterday" } }],
    ["extra field", { ...sampleRecord, weight_grams: 500 }],
  ])("rejects a record with %s", (_label, input) => {
    expect(CatalogueRecord.safeParse(input).success).toBe(false);
  });
});

const reportInput = {
  report_id: "report-2026-01",
  retailer_san: "1234567",
  location_id: "store-1",
  period_start: "2026-01-01",
  period_end: "2026-01-31",
  generated_at: "2026-02-01T08:00:00Z",
  currency: "CAD",
  lines: [
    {
      isbn13: "9780306406157",
      quantity_sold: 12,
      quantity_returned: 1,
      on_hand: 5,
      on_order: 10,
      average_price_cents: 2499,
    },
    {
      isbn13: "9780804429573",
      quantity_sold: 0,
      quantity_returned: 0,
    },
  ],
};

describe("SalesDataReport", () => {
  it("parses a valid report and accepts a single-day period without optional fields", () => {
    expect(SalesDataReport.parse(reportInput)).toEqual(reportInput);
    const { location_id: _location, ...withoutLocation } = reportInput;
    const singleDay = SalesDataReport.parse({
      ...withoutLocation,
      period_start: "2026-01-15",
      period_end: "2026-01-15",
      lines: [{ isbn13: "9780306406157", quantity_sold: 0, quantity_returned: 0 }],
    });
    expect(singleDay.location_id).toBeUndefined();
    expect(singleDay.period_end).toBe("2026-01-15");
  });

  it.each([
    ["period end before start", { ...reportInput, period_end: "2025-12-31" }],
    ["invalid period start", { ...reportInput, period_start: "2026-02-30" }],
    [
      "duplicate isbn13 lines",
      { ...reportInput, lines: [reportInput.lines[0]!, { ...reportInput.lines[1]!, isbn13: "9780306406157" }] },
    ],
    [
      "un-normalized line isbn13",
      { ...reportInput, lines: [{ ...reportInput.lines[0]!, isbn13: "978-0-306-40615-7" }] },
    ],
    [
      "bad line isbn13 check digit",
      { ...reportInput, lines: [{ ...reportInput.lines[0]!, isbn13: "9780306406158" }] },
    ],
    [
      "negative quantity sold",
      { ...reportInput, lines: [{ ...reportInput.lines[0]!, quantity_sold: -1 }] },
    ],
    [
      "fractional quantity returned",
      { ...reportInput, lines: [{ ...reportInput.lines[0]!, quantity_returned: 1.5 }] },
    ],
    [
      "negative on order",
      { ...reportInput, lines: [{ ...reportInput.lines[0]!, on_order: -1 }] },
    ],
    [
      "negative average price",
      { ...reportInput, lines: [{ ...reportInput.lines[0]!, average_price_cents: -1 }] },
    ],
    ["bad retailer SAN", { ...reportInput, retailer_san: "12345678" }],
    ["empty location id", { ...reportInput, location_id: "" }],
    ["bad currency", { ...reportInput, currency: "cad" }],
    ["extra field", { ...reportInput, api_key: "secret" }],
  ])("rejects a report with %s", (_label, input) => {
    expect(SalesDataReport.safeParse(input).success).toBe(false);
  });
});

describe("feed provider and sales exporter interfaces", () => {
  it("composes with lookup, pull and render contracts", async () => {
    const record = CatalogueRecord.parse({ ...sampleRecord, title: "Example Title" });
    const provider: CatalogueFeedProvider = {
      kind: "mock",
      capabilities: { lookup: true, search: false, incremental: true, covers: true },
      async lookup(isbns) {
        return isbns.map((input) => {
          const isbn13 = normalizeIsbn13(input);
          if (isbn13 === null) throw new Error("invalid request ISBN");
          return { isbn13, record: isbn13 === record.isbn13 ? record : null };
        });
      },
      async pull(request) {
        return {
          records: request.cursor === null ? [record] : [],
          rejected: [],
          next_cursor: request.cursor === null ? "cursor-2" : null,
        };
      },
    };

    const looked = await provider.lookup(["0-306-40615-2", "9780804429573"]);
    expect(Array.isArray(looked)).toBe(true);
    expect(looked).toEqual([
      { isbn13: "9780306406157", record },
      { isbn13: "9780804429573", record: null },
    ]);

    const pulled = await provider.pull({ cursor: null, limit: 10 });
    expect(pulled).toEqual({ records: [record], rejected: [], next_cursor: "cursor-2" });
    expect(CatalogueFeedPullResult.parse(pulled)).toEqual(pulled);
    expect(
      CatalogueFeedPullResult.safeParse({
        records: [],
        rejected: [{ record_reference: "ref-1", reason: "" }],
        next_cursor: null,
      }).success,
    ).toBe(false);

    const exporter: SalesDataExporter = {
      render(report) {
        return {
          filename: `${report.report_id}.csv`,
          content_type: "text/csv",
          body: new TextEncoder().encode("isbn13\n"),
        };
      },
    };
    const rendered = exporter.render(SalesDataReport.parse(reportInput));
    expect(rendered.filename).toBe("report-2026-01.csv");
    expect(rendered.content_type).toBe("text/csv");
    expect(Array.from(rendered.body)).toEqual([105, 115, 98, 110, 49, 51, 10]);
  });
});
