import { describe, expect, it } from "vitest";
import {
  EXPORT_RULES,
  PROVINCES,
  TAX_RULES,
  computeLineTax,
  isProvince,
  resolveJurisdiction,
  taxRuleFor,
} from "../src/tax.ts";
import type { LineTax, Province } from "../src/tax.ts";

interface RateCase {
  province: Province;
  book: LineTax;
  standard: LineTax;
}

const RATE_CASES: readonly RateCase[] = [
  {
    province: "AB",
    book: {
      tax_class: "book",
      base_cents: 2000,
      gross_cents: 100,
      rebate_cents: 0,
      collected_cents: 100,
      components: [
        {
          kind: "GST",
          jurisdiction: "CA",
          rate_tenths_bp: 5000,
          base_cents: 2000,
          gross_cents: 100,
          rebate_cents: 0,
          collected_cents: 100,
        },
      ],
    },
    standard: {
      tax_class: "standard",
      base_cents: 2000,
      gross_cents: 100,
      rebate_cents: 0,
      collected_cents: 100,
      components: [
        {
          kind: "GST",
          jurisdiction: "CA",
          rate_tenths_bp: 5000,
          base_cents: 2000,
          gross_cents: 100,
          rebate_cents: 0,
          collected_cents: 100,
        },
      ],
    },
  },
  {
    province: "BC",
    book: {
      tax_class: "book",
      base_cents: 2000,
      gross_cents: 100,
      rebate_cents: 0,
      collected_cents: 100,
      components: [
        {
          kind: "GST",
          jurisdiction: "CA",
          rate_tenths_bp: 5000,
          base_cents: 2000,
          gross_cents: 100,
          rebate_cents: 0,
          collected_cents: 100,
        },
      ],
    },
    standard: {
      tax_class: "standard",
      base_cents: 2000,
      gross_cents: 240,
      rebate_cents: 0,
      collected_cents: 240,
      components: [
        {
          kind: "GST",
          jurisdiction: "CA",
          rate_tenths_bp: 5000,
          base_cents: 2000,
          gross_cents: 100,
          rebate_cents: 0,
          collected_cents: 100,
        },
        {
          kind: "PST",
          jurisdiction: "BC",
          rate_tenths_bp: 7000,
          base_cents: 2000,
          gross_cents: 140,
          rebate_cents: 0,
          collected_cents: 140,
        },
      ],
    },
  },
  {
    province: "MB",
    book: {
      tax_class: "book",
      base_cents: 2000,
      gross_cents: 100,
      rebate_cents: 0,
      collected_cents: 100,
      components: [
        {
          kind: "GST",
          jurisdiction: "CA",
          rate_tenths_bp: 5000,
          base_cents: 2000,
          gross_cents: 100,
          rebate_cents: 0,
          collected_cents: 100,
        },
      ],
    },
    standard: {
      tax_class: "standard",
      base_cents: 2000,
      gross_cents: 240,
      rebate_cents: 0,
      collected_cents: 240,
      components: [
        {
          kind: "GST",
          jurisdiction: "CA",
          rate_tenths_bp: 5000,
          base_cents: 2000,
          gross_cents: 100,
          rebate_cents: 0,
          collected_cents: 100,
        },
        {
          kind: "RST",
          jurisdiction: "MB",
          rate_tenths_bp: 7000,
          base_cents: 2000,
          gross_cents: 140,
          rebate_cents: 0,
          collected_cents: 140,
        },
      ],
    },
  },
  {
    province: "NB",
    book: {
      tax_class: "book",
      base_cents: 2000,
      gross_cents: 300,
      rebate_cents: 200,
      collected_cents: 100,
      components: [
        {
          kind: "HST",
          jurisdiction: "NB",
          rate_tenths_bp: 15000,
          base_cents: 2000,
          gross_cents: 300,
          rebate_cents: 200,
          collected_cents: 100,
        },
      ],
    },
    standard: {
      tax_class: "standard",
      base_cents: 2000,
      gross_cents: 300,
      rebate_cents: 0,
      collected_cents: 300,
      components: [
        {
          kind: "HST",
          jurisdiction: "NB",
          rate_tenths_bp: 15000,
          base_cents: 2000,
          gross_cents: 300,
          rebate_cents: 0,
          collected_cents: 300,
        },
      ],
    },
  },
  {
    province: "NL",
    book: {
      tax_class: "book",
      base_cents: 2000,
      gross_cents: 300,
      rebate_cents: 200,
      collected_cents: 100,
      components: [
        {
          kind: "HST",
          jurisdiction: "NL",
          rate_tenths_bp: 15000,
          base_cents: 2000,
          gross_cents: 300,
          rebate_cents: 200,
          collected_cents: 100,
        },
      ],
    },
    standard: {
      tax_class: "standard",
      base_cents: 2000,
      gross_cents: 300,
      rebate_cents: 0,
      collected_cents: 300,
      components: [
        {
          kind: "HST",
          jurisdiction: "NL",
          rate_tenths_bp: 15000,
          base_cents: 2000,
          gross_cents: 300,
          rebate_cents: 0,
          collected_cents: 300,
        },
      ],
    },
  },
  {
    province: "NS",
    book: {
      tax_class: "book",
      base_cents: 2000,
      gross_cents: 280,
      rebate_cents: 180,
      collected_cents: 100,
      components: [
        {
          kind: "HST",
          jurisdiction: "NS",
          rate_tenths_bp: 14000,
          base_cents: 2000,
          gross_cents: 280,
          rebate_cents: 180,
          collected_cents: 100,
        },
      ],
    },
    standard: {
      tax_class: "standard",
      base_cents: 2000,
      gross_cents: 280,
      rebate_cents: 0,
      collected_cents: 280,
      components: [
        {
          kind: "HST",
          jurisdiction: "NS",
          rate_tenths_bp: 14000,
          base_cents: 2000,
          gross_cents: 280,
          rebate_cents: 0,
          collected_cents: 280,
        },
      ],
    },
  },
  {
    province: "NT",
    book: {
      tax_class: "book",
      base_cents: 2000,
      gross_cents: 100,
      rebate_cents: 0,
      collected_cents: 100,
      components: [
        {
          kind: "GST",
          jurisdiction: "CA",
          rate_tenths_bp: 5000,
          base_cents: 2000,
          gross_cents: 100,
          rebate_cents: 0,
          collected_cents: 100,
        },
      ],
    },
    standard: {
      tax_class: "standard",
      base_cents: 2000,
      gross_cents: 100,
      rebate_cents: 0,
      collected_cents: 100,
      components: [
        {
          kind: "GST",
          jurisdiction: "CA",
          rate_tenths_bp: 5000,
          base_cents: 2000,
          gross_cents: 100,
          rebate_cents: 0,
          collected_cents: 100,
        },
      ],
    },
  },
  {
    province: "NU",
    book: {
      tax_class: "book",
      base_cents: 2000,
      gross_cents: 100,
      rebate_cents: 0,
      collected_cents: 100,
      components: [
        {
          kind: "GST",
          jurisdiction: "CA",
          rate_tenths_bp: 5000,
          base_cents: 2000,
          gross_cents: 100,
          rebate_cents: 0,
          collected_cents: 100,
        },
      ],
    },
    standard: {
      tax_class: "standard",
      base_cents: 2000,
      gross_cents: 100,
      rebate_cents: 0,
      collected_cents: 100,
      components: [
        {
          kind: "GST",
          jurisdiction: "CA",
          rate_tenths_bp: 5000,
          base_cents: 2000,
          gross_cents: 100,
          rebate_cents: 0,
          collected_cents: 100,
        },
      ],
    },
  },
  {
    province: "ON",
    book: {
      tax_class: "book",
      base_cents: 2000,
      gross_cents: 260,
      rebate_cents: 160,
      collected_cents: 100,
      components: [
        {
          kind: "HST",
          jurisdiction: "ON",
          rate_tenths_bp: 13000,
          base_cents: 2000,
          gross_cents: 260,
          rebate_cents: 160,
          collected_cents: 100,
        },
      ],
    },
    standard: {
      tax_class: "standard",
      base_cents: 2000,
      gross_cents: 260,
      rebate_cents: 0,
      collected_cents: 260,
      components: [
        {
          kind: "HST",
          jurisdiction: "ON",
          rate_tenths_bp: 13000,
          base_cents: 2000,
          gross_cents: 260,
          rebate_cents: 0,
          collected_cents: 260,
        },
      ],
    },
  },
  {
    province: "PE",
    book: {
      tax_class: "book",
      base_cents: 2000,
      gross_cents: 300,
      rebate_cents: 200,
      collected_cents: 100,
      components: [
        {
          kind: "HST",
          jurisdiction: "PE",
          rate_tenths_bp: 15000,
          base_cents: 2000,
          gross_cents: 300,
          rebate_cents: 200,
          collected_cents: 100,
        },
      ],
    },
    standard: {
      tax_class: "standard",
      base_cents: 2000,
      gross_cents: 300,
      rebate_cents: 0,
      collected_cents: 300,
      components: [
        {
          kind: "HST",
          jurisdiction: "PE",
          rate_tenths_bp: 15000,
          base_cents: 2000,
          gross_cents: 300,
          rebate_cents: 0,
          collected_cents: 300,
        },
      ],
    },
  },
  {
    province: "QC",
    book: {
      tax_class: "book",
      base_cents: 2000,
      gross_cents: 100,
      rebate_cents: 0,
      collected_cents: 100,
      components: [
        {
          kind: "GST",
          jurisdiction: "CA",
          rate_tenths_bp: 5000,
          base_cents: 2000,
          gross_cents: 100,
          rebate_cents: 0,
          collected_cents: 100,
        },
      ],
    },
    standard: {
      tax_class: "standard",
      base_cents: 2000,
      gross_cents: 300,
      rebate_cents: 0,
      collected_cents: 300,
      components: [
        {
          kind: "GST",
          jurisdiction: "CA",
          rate_tenths_bp: 5000,
          base_cents: 2000,
          gross_cents: 100,
          rebate_cents: 0,
          collected_cents: 100,
        },
        {
          kind: "QST",
          jurisdiction: "QC",
          rate_tenths_bp: 9975,
          base_cents: 2000,
          gross_cents: 200,
          rebate_cents: 0,
          collected_cents: 200,
        },
      ],
    },
  },
  {
    province: "SK",
    book: {
      tax_class: "book",
      base_cents: 2000,
      gross_cents: 100,
      rebate_cents: 0,
      collected_cents: 100,
      components: [
        {
          kind: "GST",
          jurisdiction: "CA",
          rate_tenths_bp: 5000,
          base_cents: 2000,
          gross_cents: 100,
          rebate_cents: 0,
          collected_cents: 100,
        },
      ],
    },
    standard: {
      tax_class: "standard",
      base_cents: 2000,
      gross_cents: 220,
      rebate_cents: 0,
      collected_cents: 220,
      components: [
        {
          kind: "GST",
          jurisdiction: "CA",
          rate_tenths_bp: 5000,
          base_cents: 2000,
          gross_cents: 100,
          rebate_cents: 0,
          collected_cents: 100,
        },
        {
          kind: "PST",
          jurisdiction: "SK",
          rate_tenths_bp: 6000,
          base_cents: 2000,
          gross_cents: 120,
          rebate_cents: 0,
          collected_cents: 120,
        },
      ],
    },
  },
  {
    province: "YT",
    book: {
      tax_class: "book",
      base_cents: 2000,
      gross_cents: 100,
      rebate_cents: 0,
      collected_cents: 100,
      components: [
        {
          kind: "GST",
          jurisdiction: "CA",
          rate_tenths_bp: 5000,
          base_cents: 2000,
          gross_cents: 100,
          rebate_cents: 0,
          collected_cents: 100,
        },
      ],
    },
    standard: {
      tax_class: "standard",
      base_cents: 2000,
      gross_cents: 100,
      rebate_cents: 0,
      collected_cents: 100,
      components: [
        {
          kind: "GST",
          jurisdiction: "CA",
          rate_tenths_bp: 5000,
          base_cents: 2000,
          gross_cents: 100,
          rebate_cents: 0,
          collected_cents: 100,
        },
      ],
    },
  },
];

describe("tax rates by province", () => {
  it("lists all 13 provinces", () => {
    expect(PROVINCES).toEqual([
      "AB",
      "BC",
      "MB",
      "NB",
      "NL",
      "NS",
      "NT",
      "NU",
      "ON",
      "PE",
      "QC",
      "SK",
      "YT",
    ]);
    expect(RATE_CASES.map((entry) => entry.province)).toEqual([...PROVINCES]);
  });

  for (const test_case of RATE_CASES) {
    it(`${test_case.province} $20 book and standard on 2025-06-01`, () => {
      const rule = taxRuleFor(test_case.province, "2025-06-01");
      expect(
        computeLineTax({ amount_cents: 2000, tax_class: "book", rule }),
      ).toEqual(test_case.book);
      expect(
        computeLineTax({ amount_cents: 2000, tax_class: "standard", rule }),
      ).toEqual(test_case.standard);
    });
  }
});

describe("Nova Scotia rate change", () => {
  it("uses 15% with a 10% book rebate on 2025-03-31", () => {
    const rule = taxRuleFor("NS", "2025-03-31");
    expect(rule.effective_from).toBe("2010-07-01");
    expect(rule.effective_to).toBe("2025-03-31");
    expect(
      computeLineTax({ amount_cents: 2000, tax_class: "book", rule }),
    ).toEqual({
      tax_class: "book",
      base_cents: 2000,
      gross_cents: 300,
      rebate_cents: 200,
      collected_cents: 100,
      components: [
        {
          kind: "HST",
          jurisdiction: "NS",
          rate_tenths_bp: 15000,
          base_cents: 2000,
          gross_cents: 300,
          rebate_cents: 200,
          collected_cents: 100,
        },
      ],
    });
    expect(
      computeLineTax({ amount_cents: 2000, tax_class: "standard", rule }),
    ).toEqual({
      tax_class: "standard",
      base_cents: 2000,
      gross_cents: 300,
      rebate_cents: 0,
      collected_cents: 300,
      components: [
        {
          kind: "HST",
          jurisdiction: "NS",
          rate_tenths_bp: 15000,
          base_cents: 2000,
          gross_cents: 300,
          rebate_cents: 0,
          collected_cents: 300,
        },
      ],
    });
  });

  it("uses 14% with a 9% book rebate on 2025-04-01", () => {
    const rule = taxRuleFor("NS", "2025-04-01");
    expect(rule.effective_from).toBe("2025-04-01");
    expect(rule.effective_to).toBeNull();
    expect(
      computeLineTax({ amount_cents: 2000, tax_class: "book", rule }),
    ).toEqual({
      tax_class: "book",
      base_cents: 2000,
      gross_cents: 280,
      rebate_cents: 180,
      collected_cents: 100,
      components: [
        {
          kind: "HST",
          jurisdiction: "NS",
          rate_tenths_bp: 14000,
          base_cents: 2000,
          gross_cents: 280,
          rebate_cents: 180,
          collected_cents: 100,
        },
      ],
    });
    expect(
      computeLineTax({ amount_cents: 2000, tax_class: "standard", rule }),
    ).toEqual({
      tax_class: "standard",
      base_cents: 2000,
      gross_cents: 280,
      rebate_cents: 0,
      collected_cents: 280,
      components: [
        {
          kind: "HST",
          jurisdiction: "NS",
          rate_tenths_bp: 14000,
          base_cents: 2000,
          gross_cents: 280,
          rebate_cents: 0,
          collected_cents: 280,
        },
      ],
    });
  });
});

describe("tax rule tables", () => {
  function nextDay(date: string): string {
    const parts = date.split("-").map(Number);
    const year = parts[0] as number;
    const month = parts[1] as number;
    const day = parts[2] as number;
    const next = new Date(Date.UTC(year, month - 1, day + 1));
    return next.toISOString().slice(0, 10);
  }

  it("every province has contiguous non-overlapping rules and one open-ended final rule", () => {
    for (const province of PROVINCES) {
      const rules = TAX_RULES[province];
      expect(rules.length).toBeGreaterThan(0);
      const sorted = [...rules].sort((a, b) =>
        a.effective_from.localeCompare(b.effective_from),
      );
      for (const rule of sorted) {
        if (rule.effective_to !== null) {
          expect(rule.effective_from <= rule.effective_to).toBe(true);
        }
      }
      for (let i = 0; i + 1 < sorted.length; i += 1) {
        const current = sorted[i]!;
        const following = sorted[i + 1]!;
        expect(current.effective_to).not.toBeNull();
        expect(following.effective_from).toBe(nextDay(current.effective_to!));
      }
      expect(sorted[sorted.length - 1]!.effective_to).toBeNull();
      expect(taxRuleFor(province, sorted[0]!.effective_from)).toBe(sorted[0]);
    }
  });

  it("exports have one open-ended rule with no components", () => {
    expect(EXPORT_RULES).toHaveLength(1);
    expect(EXPORT_RULES[0]!.effective_to).toBeNull();
    expect(EXPORT_RULES[0]!.components).toEqual([]);
    expect(taxRuleFor("EXPORT", "2025-06-01")).toBe(EXPORT_RULES[0]);
  });
});

describe("taxRuleFor", () => {
  const beforeFirstRule: readonly (readonly [Province, string])[] = [
    ["AB", "2007-12-31"],
    ["BC", "2013-03-31"],
    ["MB", "2019-06-30"],
    ["NB", "2016-06-30"],
    ["NL", "2017-12-31"],
    ["NS", "2010-06-30"],
    ["NT", "2007-12-31"],
    ["NU", "2007-12-31"],
    ["ON", "2010-06-30"],
    ["PE", "2016-09-30"],
    ["QC", "2012-12-31"],
    ["SK", "2017-03-22"],
    ["YT", "2007-12-31"],
  ];

  it("throws naming the jurisdiction and date before the first rule", () => {
    for (const [province, date] of beforeFirstRule) {
      expect(() => taxRuleFor(province, date)).toThrowError(RangeError);
      expect(() => taxRuleFor(province, date)).toThrowError(
        `No tax rule for ${province} on ${date}`,
      );
    }
  });

  it("rejects malformed and impossible dates", () => {
    const badDates = [
      "2025-02-30",
      "2025-02-29",
      "2024-02-30",
      "2025-13-01",
      "2025-00-10",
      "2025-01-00",
      "2025-04-31",
      "2025-1-01",
      "20250101",
      "",
      "not-a-date",
    ];
    for (const date of badDates) {
      expect(() => taxRuleFor("ON", date)).toThrowError(RangeError);
    }
  });

  it("accepts leap day in a leap year", () => {
    expect(taxRuleFor("ON", "2024-02-29").effective_from).toBe("2010-07-01");
  });
});

describe("resolveJurisdiction", () => {
  it("normalises province codes", () => {
    expect(resolveJurisdiction({ province: "ON" })).toBe("ON");
    expect(resolveJurisdiction({ province: "on" })).toBe("ON");
    expect(resolveJurisdiction({ province: "  bc " })).toBe("BC");
    expect(resolveJurisdiction({ home_province: " ab " })).toBe("AB");
    expect(resolveJurisdiction({ province: "pe" })).toBe("PE");
  });

  it("allows country CA and then uses the province", () => {
    expect(resolveJurisdiction({ country: "CA", province: "qc" })).toBe("QC");
    expect(resolveJurisdiction({ country: " ca ", home_province: "mb" })).toBe(
      "MB",
    );
  });

  it("resolves other two-letter countries to EXPORT", () => {
    expect(resolveJurisdiction({ country: "US", province: "ON" })).toBe(
      "EXPORT",
    );
    expect(resolveJurisdiction({ country: " us ", province: "BC" })).toBe(
      "EXPORT",
    );
    expect(resolveJurisdiction({ country: "gb", province: "SK" })).toBe(
      "EXPORT",
    );
  });

  it("rejects countries that are not two-letter codes instead of exporting", () => {
    expect(() =>
      resolveJurisdiction({ country: "Canada", province: "ON" }),
    ).toThrowError(RangeError);
    expect(() =>
      resolveJurisdiction({ country: "CAN", province: "ON" }),
    ).toThrowError(RangeError);
    expect(() =>
      resolveJurisdiction({ country: "C", province: "ON" }),
    ).toThrowError(RangeError);
    expect(() =>
      resolveJurisdiction({ country: "", province: "ON" }),
    ).toThrowError(RangeError);
    expect(() =>
      resolveJurisdiction({ country: "   ", province: "ON" }),
    ).toThrowError(RangeError);
    expect(() =>
      resolveJurisdiction({ country: "USA", province: "ON" }),
    ).toThrowError(RangeError);
  });

  it("rejects two-letter codes that are not countries instead of exporting", () => {
    for (const country of ["ON", "BC", "QC", "AB", "MB", "NB", "NS", "NT", "XX", "ZZ", "UK"]) {
      expect(() => resolveJurisdiction({ country, province: "BC" })).toThrow(RangeError);
    }
  });

  it("rejects a province code repeated in the country field", () => {
    for (const code of ["NL", "NU", "PE", "SK", "YT"]) {
      expect(() => resolveJurisdiction({ country: code, province: code })).toThrow(RangeError);
      expect(resolveJurisdiction({ country: code })).toBe("EXPORT");
    }
  });

  it("rejects a book rebate outside 0 to the tax rate", () => {
    for (const book_rebate_tenths_bp of [-1000, 13001, Number.NaN]) {
      expect(() =>
        computeLineTax({
          amount_cents: 2000,
          tax_class: "book",
          rule: {
            effective_from: "2025-01-01",
            effective_to: null,
            components: [
              {
                kind: "HST",
                jurisdiction: "ON",
                rate_tenths_bp: 13000,
                book_rebate_tenths_bp,
                books_exempt: false,
              },
            ],
          },
        }),
      ).toThrow(RangeError);
    }
  });

  it("never lets an unknown or blank province fall through to home_province", () => {
    expect(() =>
      resolveJurisdiction({ province: "XX", home_province: "ON" }),
    ).toThrowError(RangeError);
    expect(() =>
      resolveJurisdiction({ province: "", home_province: "ON" }),
    ).toThrowError(RangeError);
    expect(() =>
      resolveJurisdiction({ province: "   ", home_province: "ON" }),
    ).toThrowError(RangeError);
    expect(() =>
      resolveJurisdiction({ home_province: "ZZ" }),
    ).toThrowError(RangeError);
    expect(() => resolveJurisdiction({ home_province: "" })).toThrowError(
      RangeError,
    );
  });

  it("requires a province or home_province when no export applies", () => {
    expect(() => resolveJurisdiction({})).toThrowError(
      "a province or home_province is required",
    );
    expect(() => resolveJurisdiction({ country: "CA" })).toThrowError(
      "a province or home_province is required",
    );
    expect(() => resolveJurisdiction({ country: "ca" })).toThrowError(
      "a province or home_province is required",
    );
  });

  it("isProvince matches exact province codes", () => {
    for (const province of PROVINCES) {
      expect(isProvince(province)).toBe(true);
    }
    expect(isProvince("on")).toBe(false);
    expect(isProvince("XX")).toBe(false);
    expect(isProvince("")).toBe(false);
    expect(isProvince("EXPORT")).toBe(false);
  });
});
