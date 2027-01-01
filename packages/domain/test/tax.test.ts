import { describe, expect, it } from "vitest";
import { computeCartTax, computeLineTax, computeReturnTax, resolveJurisdiction, taxRuleFor } from "../src/tax.ts";
import type { CartTaxInput, LineTax, Province, TaxClass, TaxKind } from "../src/tax.ts";

const DATE = "2025-06-01";

const cart = (province: Province, lines: [TaxClass, number][], extra: Partial<CartTaxInput> = {}) =>
  computeCartTax({
    destination: { province },
    date: DATE,
    lines: lines.map(([tax_class, amount_cents], index) => ({ id: `line-${index}`, tax_class, amount_cents })),
    ...extra,
  });

const collected = (list: LineTax["components"]) =>
  list.map((part) => `${part.kind} ${part.jurisdiction} ${part.collected_cents}`).join(", ");

const amounts = ({ gross_cents, rebate_cents, collected_cents }: LineTax) =>
  [gross_cents, rebate_cents, collected_cents];

describe("sales tax rates", () => {
  it.each<[Province, string, string]>([
    ["AB", "GST CA 100", "GST CA 100"],
    ["BC", "GST CA 100", "GST CA 100, PST BC 140"],
    ["MB", "GST CA 100", "GST CA 100, RST MB 140"],
    ["NB", "HST NB 100", "HST NB 300"],
    ["NL", "HST NL 100", "HST NL 300"],
    ["NS", "HST NS 100", "HST NS 280"],
    ["NT", "GST CA 100", "GST CA 100"],
    ["NU", "GST CA 100", "GST CA 100"],
    ["ON", "HST ON 100", "HST ON 260"],
    ["PE", "HST PE 100", "HST PE 300"],
    ["QC", "GST CA 100", "GST CA 100, QST QC 200"],
    ["SK", "GST CA 100", "GST CA 100, PST SK 120"],
    ["YT", "GST CA 100", "GST CA 100"],
  ])("%s taxes a book and another item at 20 dollars each", (province, book, other) => {
    const [bookLine, otherLine] = cart(province, [["book", 2000], ["standard", 2000]]).lines;

    expect(collected(bookLine!.components)).toBe(book);
    expect(collected(otherLine!.components)).toBe(other);
  });

  it("changes the Nova Scotia rate on 2025-04-01", () => {
    const on = (date: string, tax_class: TaxClass) =>
      amounts(computeLineTax({ amount_cents: 2000, tax_class, rule: taxRuleFor("NS", date) }));

    expect(on("2025-03-31", "book")).toEqual([300, 200, 100]);
    expect(on("2025-03-31", "standard")).toEqual([300, 0, 300]);
    expect(on("2025-04-01", "book")).toEqual([280, 180, 100]);
    expect(on("2025-04-01", "standard")).toEqual([280, 0, 280]);
  });

  it("refuses dates before the first rule and dates that do not exist", () => {
    expect(() => taxRuleFor("ON", "2010-06-30")).toThrow(RangeError);
    for (const date of ["2025-02-30", "2025-02-29", "2025-13-01", "2025-1-01", ""]) {
      expect(() => taxRuleFor("ON", date)).toThrow(RangeError);
    }
    expect(taxRuleFor("ON", "2024-02-29").effective_from).toBe("2010-07-01");
  });
});

describe("cart tax", () => {
  it("rounds GST and QST separately on each line", () => {
    const result = cart("QC", [["standard", 1010], ["standard", 1010]]);

    expect(collected(result.components)).toBe("GST CA 102, QST QC 202");
    expect(result.tax_cents).toBe(304);
  });

  it.each<[Province, string, number[]]>([
    ["BC", "GST CA 200, PST BC 175", [4000, 375, 0, 375, 4375]],
    ["ON", "HST ON 400", [4000, 520, 120, 400, 4400]],
    ["QC", "GST CA 200, QST QC 249", [4000, 449, 0, 449, 4449]],
  ])("totals a book and giftware cart in %s", (province, components, totals) => {
    const result = cart(province, [["book", 1500], ["standard", 2500]]);

    expect(collected(result.components)).toBe(components);
    const { goods_cents, gross_cents, rebate_cents, tax_cents, total_cents } = result;
    expect([goods_cents, gross_cents, rebate_cents, tax_cents, total_cents]).toEqual(totals);
  });

  it("keeps gross minus rebate equal to the tax collected down to one cent", () => {
    const { lines: [ten, eleven], components } = cart("NS", [["book", 10], ["book", 11]]);

    expect(amounts(ten!)).toEqual([1, 0, 1]);
    expect(amounts(eleven!)).toEqual([2, 1, 1]);
    expect(components).toMatchObject([{ base_cents: 21, gross_cents: 3, rebate_cents: 1, collected_cents: 2 }]);
  });

  it("adds repeated lines and shipping into components that match the cart totals", () => {
    const result = cart("BC", [["book", 1000], ["standard", 1000], ["book", 500]], { shipping_cents: 250 });

    expect(result.components).toMatchObject([
      { kind: "GST", base_cents: 2750, gross_cents: 138, rebate_cents: 0, collected_cents: 138 },
      { kind: "PST", base_cents: 1100, gross_cents: 77, rebate_cents: 0, collected_cents: 77 },
    ]);
    expect(result).toMatchObject({ goods_cents: 2500, shipping_cents: 250, tax_cents: 215, total_cents: 2965 });
  });

  it("reverses a sale exactly on a return cart", () => {
    const result = cart("NS", [["book", -2000], ["standard", -2000]]);

    expect(result.lines.map(amounts)).toEqual([[-280, -180, -100], [-280, 0, -280]]);
    expect(result).toMatchObject({ goods_cents: -4000, rebate_cents: -180, tax_cents: -380, total_cents: -4380 });
  });

  it("charges nothing on exports, or on zero-rated and exempt goods", () => {
    const exported = cart("ON", [["book", 1000], ["standard", 2000]], {
      destination: { country: "US", province: "ON" },
      shipping_cents: 500,
    });
    expect(exported).toMatchObject({ jurisdiction: "EXPORT", tax_cents: 0, total_cents: 3500, components: [] });

    const untaxed = cart("ON", [["zero", 3000], ["exempt", 4000]]);
    expect(untaxed).toMatchObject({ tax_cents: 0, total_cents: 7000, components: [] });
  });

  it("refuses an unknown tax class", () => {
    expect(() => cart("ON", [["bogus" as TaxClass, 1000]])).toThrow(RangeError);
  });

  it("throws rather than return totals beyond safe integers", () => {
    expect(() => cart("ON", [["standard", 9_007_199_254_740_990]])).toThrow(RangeError);
    expect(() => cart("AB", [["standard", 5_000_000_000_000_001], ["standard", 5_000_000_000_000_000]])).toThrow(
      RangeError,
    );
  });
});

describe("tax on shipping", () => {
  it("splits shipping across goods classes to the exact cent", () => {
    const result = cart("QC", [["book", 1000], ["standard", 2000]], { shipping_cents: 100 });

    expect(result.shipping.map((part) => [part.tax_class, part.base_cents, part.collected_cents])).toEqual([
      ["book", 33, 2],
      ["standard", 67, 10],
    ]);
    expect(result).toMatchObject({ shipping_cents: 100, tax_cents: 362, total_cents: 3462 });
  });

  it("leaves the shipping share of zero-rated and exempt goods untaxed", () => {
    const lines: [TaxClass, number][] = [["book", 1000], ["standard", 1000], ["zero", 1000], ["exempt", 1000]];
    const result = cart("BC", lines, { shipping_cents: 400 });

    expect(result.shipping.map((part) => part.collected_cents)).toEqual([5, 12, 0, 0]);
  });

  it("taxes standard_rated shipping in full even on books", () => {
    const result = cart("BC", [["book", 1000]], { shipping_cents: 500, shipping_treatment: "standard_rated" });

    expect(result.shipping).toMatchObject([{ tax_class: "standard", base_cents: 500, collected_cents: 60 }]);
  });

  it("taxes shipping as standard when there are no goods or they total zero", () => {
    const charge = [{ tax_class: "standard", base_cents: 1000, collected_cents: 130 }];

    expect(cart("ON", [], { shipping_cents: 1000 }).shipping).toMatchObject(charge);
    expect(cart("ON", [["book", 0]], { shipping_cents: 1000 }).shipping).toMatchObject(charge);
  });

  it("taxes a gift card's share of shipping but not the gift card", () => {
    const result = cart("ON", [], {
      lines: [
        { id: "book", amount_cents: 10000, tax_class: "book" },
        { id: "card", amount_cents: 2500, tax_class: "zero", gift_card: true },
      ],
      shipping_cents: 1000,
    });

    expect(result.lines[1]!.collected_cents).toBe(0);
    expect(result.shipping.map((part) => [part.base_cents, part.collected_cents])).toEqual([[800, 40], [200, 26]]);
  });

  it("refuses negative shipping, and shipping on a cart that mixes sales and returns", () => {
    const exchange: [TaxClass, number][] = [["book", 1000], ["standard", -500]];

    expect(() => cart("NS", [], { shipping_cents: -1 })).toThrow(RangeError);
    expect(() => cart("NS", exchange, { shipping_cents: 100 })).toThrow(RangeError);
    expect(cart("NS", exchange).tax_cents).toBe(-20);
  });
});

describe("taxes the store does not collect", () => {
  const mixed = (province: Province, not_collected: TaxKind[]) =>
    cart(province, [["book", 2000], ["standard", 1000]], { shipping_cents: 900, not_collected });

  it("drops GST/HST and its rebate for an unregistered store but keeps PST and QST", () => {
    expect(mixed("NS", ["GST", "HST"])).toMatchObject({ gross_cents: 0, rebate_cents: 0, tax_cents: 0 });
    expect(collected(mixed("BC", ["GST", "HST"]).components)).toBe("PST BC 91");
    expect(collected(mixed("QC", ["GST", "HST"]).components)).toBe("QST QC 130");
    expect(() => mixed("ON", ["VAT" as TaxKind])).toThrow(RangeError);
  });
});

describe("tax on partial returns", () => {
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

  const refunds = (province: Province, tax_class: TaxClass, amount_cents: number, returns: number[]) => {
    const rule = taxRuleFor(province, DATE);
    let returned_before_cents = 0;
    return returns.map((return_cents) => {
      const part = computeReturnTax({ amount_cents, returned_before_cents, return_cents, tax_class, rule });
      returned_before_cents += return_cents;
      return part;
    });
  };

  it("refunds exactly what was collected, however and in whatever order the line comes back", () => {
    for (const returns of [[1210, 1210, 1210, 1210, 1210], [2420, 1210, 1210, 1210]]) {
      const parts = refunds("QC", "standard", 6050, returns).flatMap((part) => part.components);
      const byKind = (kind: TaxKind) => sum(parts.filter((p) => p.kind === kind).map((p) => p.collected_cents));
      expect([byKind("GST"), byKind("QST")]).toEqual([-303, -603]);
    }
    for (const returns of [[1, 3333, 667, 994], [994, 667, 3333, 1]]) {
      const parts = refunds("NS", "book", 4995, returns).map(amounts);
      expect([0, 1, 2].map((field) => sum(parts.map((part) => part[field]!)))).toEqual([-699, -449, -250]);
    }
    const [half] = refunds("NS", "book", 2000, [1000]);
    expect(half).toMatchObject({ base_cents: -1000, components: [{ base_cents: -1000 }] });
  });

  it("does not refund a tax the store never collected", () => {
    const result = computeReturnTax({
      amount_cents: 1000,
      return_cents: 1000,
      tax_class: "standard",
      rule: taxRuleFor("QC", DATE),
      not_collected: ["GST"],
    });

    expect(collected(result.components)).toBe("QST QC -100");
    expect(result.collected_cents).toBe(-100);
  });

  it("refuses to return negative amounts, fractions of a cent or more than is left", () => {
    const attempt = (return_cents: number, returned_before_cents = 0) => () =>
      computeReturnTax({
        amount_cents: 1000,
        return_cents,
        returned_before_cents,
        tax_class: "standard",
        rule: taxRuleFor("ON", DATE),
      });

    expect(attempt(-1)).toThrow(RangeError);
    expect(attempt(1, -1)).toThrow(RangeError);
    expect(attempt(0.5)).toThrow(RangeError);
    expect(attempt(601, 400)).toThrow(RangeError);
  });

  it("rounds a partial return's rebate share half up", () => {
    const result = computeReturnTax({
      amount_cents: 100,
      return_cents: 50,
      tax_class: "book",
      rule: taxRuleFor("NS", DATE),
    });

    // Full: gross 14, rebate 9, collected 5. Kept (50c): rebate 9 * 50 / 100 = 4.5 -> 5, collected 3, gross 8.
    expect(amounts(result)).toEqual([-6, -4, -2]);
  });

  it("returns zero tax for a zero-dollar return line", () => {
    const result = computeReturnTax({
      amount_cents: 0,
      return_cents: 0,
      tax_class: "book",
      rule: taxRuleFor("NS", DATE),
    });

    expect(amounts(result)).toEqual([0, 0, 0]);
  });
});

describe("where a sale is taxed", () => {
  it("ignores case and spacing in country and province", () => {
    expect(resolveJurisdiction({ province: "  bc " })).toBe("BC");
    expect(resolveJurisdiction({ country: " ca ", province: "qc" })).toBe("QC");
    expect(resolveJurisdiction({ home_province: " ab " })).toBe("AB");
  });

  it("uses the home province only when no province is given", () => {
    expect(resolveJurisdiction({ province: "BC", home_province: "ON" })).toBe("BC");
    expect(resolveJurisdiction({ home_province: "ON" })).toBe("ON");
    expect(() => resolveJurisdiction({ country: "CA" })).toThrow("a province or home_province is required");
  });

  it("never replaces an unknown or blank province with the home province", () => {
    for (const province of ["XX", "", "   "]) {
      expect(() => resolveJurisdiction({ province, home_province: "ON" })).toThrow(RangeError);
    }
    expect(() => resolveJurisdiction({ home_province: "ZZ" })).toThrow(RangeError);
  });

  it("exports to another valid country", () => {
    expect(resolveJurisdiction({ country: " us ", province: "ON" })).toBe("EXPORT");
    expect(resolveJurisdiction({ country: "NL" })).toBe("EXPORT");
  });

  it("never treats an unknown country, or a province typed as the country, as an export", () => {
    for (const country of ["Canada", "CAN", "ON", "XX", ""]) {
      expect(() => resolveJurisdiction({ country, province: "BC" })).toThrow(RangeError);
    }
    expect(() => resolveJurisdiction({ country: "NL", province: "nl" })).toThrow(RangeError);
  });
});
