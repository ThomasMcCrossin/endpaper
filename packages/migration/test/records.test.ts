import { describe, expect, it } from "vitest";
import { mapColumns, parseDate, parseFile, parseIdentifier, parseMoney, parseQuantity, PROFILE_NAMES, writeCsv, type ImportKind } from "../src/index.ts";
import { fixtureFiles, isbn, random } from "./helpers.ts";

const parse = <K extends ImportKind>(kind: K, data: string, options = {}) => parseFile(kind, { data }, options);
const value = (r: { ok: boolean }) => (r as { value?: unknown; code?: string }).value ?? (r as { code?: string }).code;

describe("column mapping", () => {
  it.each(PROFILE_NAMES)("reads every %s fixture without errors", (profile) => {
    for (const [kind, input] of Object.entries(fixtureFiles(profile))) {
      const file = parseFile(kind as ImportKind, input, { profile });
      expect(file.findings.filter((f) => f.severity === "error"), kind).toEqual([]);
      expect(file.rows.length, kind).toBe(file.row_count);
    }
  });

  it("ignores case, spacing, punctuation and accents, and lists unmapped columns", () => {
    const m = mapColumns("catalogue", [" I.S.B.N ", "TÍTLE", "list_price", "Colour", "#"]);
    expect(m.ok).toBe(true);
    expect(m.columns).toEqual({ isbn: 0, title: 1, price: 2 });
    expect(m.unmapped).toEqual(["Colour", "#"]);
  });

  it("refuses two columns for one field until the caller chooses", () => {
    const headers = ["ISBN", "Title", "Price", "List Price"];
    expect(mapColumns("catalogue", headers).findings).toMatchObject([{ code: "duplicate_column", fatal: true }]);
    const chosen = mapColumns("catalogue", headers, "generic", { price: "list price" });
    expect(chosen.ok).toBe(true);
    expect(chosen.columns.price).toBe(3);
    expect(chosen.unmapped).toEqual(["Price"]);
  });

  it("rejects a bad override", () => {
    const code = (override: Record<string, string>) => mapColumns("catalogue", ["ISBN", "Title", "Price"], "generic", override).findings[0]!.code;
    expect(code({ prcie: "Price" })).toBe("unknown_field");
    expect(code({ price: "Nope" })).toBe("override_column_missing");
  });

  it("stops a file that lacks a required column", () => {
    const file = parse("catalogue", `ISBN,Title\n${isbn(1)},A\n`);
    expect(file.rows).toEqual([]);
    expect(file.findings).toMatchObject([{ code: "missing_column", fatal: true }]);
    expect(file.findings[0]!.message).toContain("price");
  });
});

describe("money and quantity", () => {
  it.each([
    ["1,234.56", "en-CA", 123456],
    ["1 234,56", "fr-CA", 123456],
    ["1\u00a0234,56 $", "fr-CA", 123456],
    ["$1,234", "en-CA", 123400],
    ["1,234", "fr-CA", "too_many_decimals"],
    ["1234", undefined, 123400],
    ["12.5", undefined, 1250],
    ["12,50", undefined, 1250],
    [".99", undefined, 99],
    ["0.10", undefined, 10],
    ["(3.00)", undefined, -300],
    ["-$3", undefined, -300],
    ["1,234.567", "en-CA", "too_many_decimals"],
    ["1.234", undefined, "too_many_decimals"],
    ["12,34.00", "en-CA", "not_a_number"],
    ["1.234,56", undefined, "not_a_number"],
    ["", undefined, "not_a_number"],
    ["99999999999999999", undefined, "number_too_large"],
  ] as const)("parses %j (%s)", (text, locale, expected) => {
    expect(value(parseMoney(text, locale))).toBe(expected);
  });

  it("names both readings of an ambiguous value", () => {
    const r = parseMoney("1,234");
    expect(r).toMatchObject({ ok: false, code: "ambiguous_number" });
    expect((r as { message: string }).message).toContain("1234 (en-CA)");
    expect((r as { message: string }).message).toContain("1.234 (fr-CA)");
  });

  it("allows lossless trailing zeros only when asked", () => {
    expect(value(parseMoney("12.5000", undefined, true))).toBe(1250);
    expect(value(parseMoney("12.5000"))).toBe("too_many_decimals");
  });

  it("takes whole quantities", () => {
    expect(value(parseQuantity("-2"))).toBe(-2);
    expect(value(parseQuantity("3.00"))).toBe(3);
    expect(value(parseQuantity("1.5"))).toBe("not_a_whole_number");
    expect(value(parseQuantity("$3"))).toBe("not_a_whole_number");
    expect(value(parseQuantity("1,000"))).toBe("ambiguous_number");
    expect(value(parseQuantity("1,000", "en-CA"))).toBe(1000);
  });
});

describe("identifiers and dates", () => {
  it("converts ISBN-10 and keeps other codes as SKUs", () => {
    expect(value(parseIdentifier("0-000-00001-X"))).toBe("isbn_checksum");
    expect(value(parseIdentifier("0000000019"))).toEqual({ isbn13: "9780000000019", sku: null });
    expect(value(parseIdentifier("NLB-9"))).toEqual({ isbn13: null, sku: "NLB-9" });
  });

  it.each(["9.78E+12", "9.78000000001e12", "9,78E+12"])("never repairs %s", (text) => {
    expect(value(parseIdentifier(text))).toBe("scientific_notation");
  });

  it("explains a lost leading zero, a decimal identifier and a bad check digit", () => {
    const lost = parseIdentifier("000000019");
    expect(lost).toMatchObject({ ok: false, code: "isbn_lost_leading_zero" });
    expect((lost as { fix: string }).fix).toContain("0000000019");
    expect(value(parseIdentifier("9780000000019.0"))).toBe("isbn_as_decimal");
    expect(value(parseIdentifier("9780000000018"))).toBe("isbn_checksum");
  });

  it.each([
    ["2024-02-29", undefined, "2024-02-29"],
    ["2025-02-29", undefined, "date_invalid"],
    ["03/04/2025", undefined, "date_ambiguous"],
    ["03/04/2025", "mdy", "2025-03-04"],
    ["03/04/2025", "dmy", "2025-04-03"],
    ["13/04/2025", undefined, "2025-04-13"],
    ["04/13/2025", undefined, "2025-04-13"],
    ["13/04/2025", "mdy", "date_invalid"],
    ["05/05/2025", undefined, "2025-05-05"],
    ["3/4/25", "mdy", "date_invalid"],
  ] as const)("reads date %s (%s)", (text, order, expected) => {
    expect(value(parseDate(text, order))).toBe(expected);
  });
});

describe("partial dates and wrapped ISBNs", () => {
  it.each(["2019", "2019-03", "03/2019", "March 2019", "2019-00-00", "2019-03-00", "00/00/2019"])("imports %j as no date, with a warning", (date) => {
    const file = parse("catalogue", `ISBN,Title,Price,Pub Date\n${isbn(1)},A,1.00,${date}\n`);
    expect(file.rows.map((r) => r.record.publication_date)).toEqual([null]);
    expect(file.findings.filter((f) => f.code === "date_partial")).toMatchObject([{ severity: "warning", line: 2 }]);
  });

  it.each([
    `ISBN ${isbn(1)}`,
    `ISBN-13: ${isbn(1)}`,
    `isbn13 ${isbn(1)}`,
    `="${isbn(1)}"`,
    `${isbn(1).slice(0, 3)}\u2013${isbn(1).slice(3, 12)}\u2011${isbn(1).slice(12)}`,
    `${isbn(1).slice(0, 3)}\u2212${isbn(1).slice(3)}`,
  ])("reads %j as an ISBN", (text) => {
    expect(value(parseIdentifier(text))).toEqual({ isbn13: isbn(1), sku: null });
  });

  it.each([`ISBN 13 ${isbn(1)}`, `ISBN-13-978-${isbn(1).slice(3, 4)}-${isbn(1).slice(4, 12)}-${isbn(1).slice(12)}`, "ISBN 10 0000000019"])(
    "reads %j, a 10 or 13 label before a whole ISBN",
    (text) => {
      expect(value(parseIdentifier(text))).toMatchObject({ sku: null, isbn13: expect.stringMatching(/^978\d{10}$/) });
    },
  );

  it("does not take the digits a number begins with for a label", () => {
    expect(parseIdentifier("ISBN 1012345678")).toEqual(parseIdentifier("1012345678"));
    expect(value(parseIdentifier("ISBN 1300000000000"))).toEqual({ isbn13: null, sku: "ISBN 1300000000000" });
  });

  it("keeps a SKU's own characters", () => {
    for (const sku of ["12\u201334", "ISBN 12345"]) {
      expect(value(parseIdentifier(sku))).toEqual({ isbn13: null, sku });
    }
  });

  it("leaves a SKU that only resembles a label or has its own dash", () => {
    for (const sku of ["ISBN-X1", "AB\u20131"]) expect(value(parseIdentifier(sku))).toEqual({ isbn13: null, sku });
  });
});

describe("records", () => {
  it("classifies tax and warns rather than guessing", () => {
    const file = parse("catalogue", `ISBN,Title,Price,Format\n${isbn(1)},A,1.00,Paperback\n${isbn(2)},B,1.00,\n`);
    expect(file.rows.map((r) => r.record.tax_class)).toEqual(["book", "needs_review"]);
    expect(file.findings).toMatchObject([{ code: "tax_needs_review", severity: "warning", line: 3 }]);
  });

  it("rejects a negative price and keeps negative stock with a warning", () => {
    expect(parse("catalogue", `ISBN,Title,Price\n${isbn(1)},A,-1.00\n`).findings[0]).toMatchObject({ code: "negative_amount", column: "Price" });
    const inventory = parse("inventory", `ISBN,Qty\n${isbn(1)},-4\n`);
    expect(inventory.rows[0]!.record.on_hand).toBe(-4);
    expect(inventory.findings[0]).toMatchObject({ code: "negative_on_hand", severity: "warning" });
  });

  it("rejects negative and over-precise store credit", () => {
    const file = parse("store_credit", "Customer ID,Balance\nC-1,-5.00\nC-2,1.005\nC-3,\n");
    expect(file.rows).toEqual([]);
    expect(file.rejected.map((r) => r.codes)).toEqual([["negative_amount"], ["too_many_decimals"], ["balance_missing"]]);
  });

  it.each(["yes", "Y", " TRUE ", "1", "Oui"])("accepts %j as consent", (answer) => {
    expect(parse("customers", `ID,Name,Newsletter\nC-1,A B,${answer}\n`).rows[0]!.record.marketing_consent).toBe(true);
  });

  it.each(["", "no", "maybe", "subscribed", "x"])("never treats %j as consent", (answer) => {
    expect(parse("customers", `ID,Name,Newsletter\nC-1,A B,${answer}\n`).rows[0]!.record.marketing_consent).toBe(false);
  });

  it("drops an unusable email and province without quoting them", () => {
    const file = parse("customers", "ID,Name,Email,Province\nC-1,Pat Placeholder,pat at example,pat@example.com\n");
    expect(file.rows[0]!.record).toMatchObject({ email: null, province: null });
    expect(file.findings.map((f) => f.code)).toEqual(["email_invalid", "province_unrecognized"]);
    expect(JSON.stringify(file.findings)).not.toContain("example");
  });

  it("totals the source cells, including rows rejected for another reason", () => {
    const file = parse("inventory", `ISBN,Qty,Cost\n9.78E+12,5,2.00\n${isbn(1)},3,1.50\n${isbn(2)},2,\n${isbn(3)},lots,1.00\n`);
    expect(file.totals).toEqual({ units_on_hand: 10, stock_value_cents: 1450, rows_without_cost: 1, store_credit_cents: 0, rows_not_counted: 1 });
  });

  it("reads back seeded random records from written CSV", () => {
    for (let seed = 1; seed <= 50; seed++) {
      const next = random(seed);
      const expected = Array.from({ length: 20 }, (_, i) => ({
        isbn13: isbn(i),
        sku: null,
        on_hand: Math.floor(next() * 200) - 20,
        location: ["", "floor", "back, left", 'the "nook"', "line\nbreak"][Math.floor(next() * 5)]!,
        unit_cost_cents: Math.floor(next() * 100_000),
      }));
      const csv = writeCsv([
        ["ISBN", "Qty", "Location", "Cost"],
        ...expected.map((r) => [r.isbn13, String(r.on_hand), r.location, (r.unit_cost_cents / 100).toFixed(2)]),
      ]);
      expect(parse("inventory", csv).rows.map((r) => r.record), `seed ${seed}`).toEqual(expected);
    }
  });
});
