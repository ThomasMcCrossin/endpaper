import { describe, expect, it } from "vitest";
import { invoice810Arithmetic, parse810, parseX12, renderX12, type Edi810TaxDecision } from "../src/index.ts";
import { roundedCents810 } from "../src/invoice810.ts";

const BOOK = "9780000000019";
const OTHER = "9780000000026";

const BIG = ["BIG", "20260115", "INV-1", "", "PO-1"];
const HEAD = [
  BIG,
  ["CUR", "BY", "CAD"],
  ["N1", "BT", "Northern Leaf Books", "15", "1000012"],
  ["N1", "ST", "Northern Leaf Books", "15", "1000012"],
  ["N1", "VN", "Maple Book Distribution", "15", "2000024"],
];
const line = (qty: string, net: string, list: string, multiplier: string, isbn = BOOK) =>
  [["IT1", "1", qty, "EA", net, "NT", "EN", isbn], ["CTP", "", "SLP", list, "", "", "DIS", multiplier]];
// 2 x 20.00 (25.00 less 20%) + 1 x 12.85 (25.70 less 50%) = 52.85, plus 2.64 GST.
const LINES = [...line("2", "20.00", "25.00", "0.80"), ...line("1", "12.85", "25.70", "0.50", OTHER)];
const CLEAN = [...HEAD, ...LINES, ["TDS", "5549"], ["TXI", "GS", "2.64"], ["CTT", "2", "3"]];

/** One 40.00 book plus 5.00 freight that states its own GST. */
const freight = (invoiceTax: string, freightTax: string, total: string) => [
  ...HEAD,
  ...line("1", "40.00", "50.00", "0.80"),
  ["TDS", total],
  ["TXI", "GS", invoiceTax],
  ["SAC", "C", "G830", "", "", "500", "", "", "", "", "", "", "06"],
  ["TXI", "GS", freightTax],
  ["CTT", "1", "1"],
];

function read(body: string[][]) {
  const parsed = parseX12(renderX12({
    sender_id: "S2000024",
    receiver_id: "S1000012",
    isa13: 1,
    gs06: 1,
    usage: "T",
    date: "20260115",
    time: "1200",
    functional_id: "IN",
    transaction: { st01: "810", st02: "0001", body },
  }));
  return parse810(parsed.interchanges[0]!.groups[0]!.transactions[0]!);
}

const check = (body: string[][], decisions: Edi810TaxDecision[] = []) => invoice810Arithmetic(read(body), decisions);
const codes = (result: { findings: { code: string }[] }) => result.findings.map((finding) => finding.code);
const replace = (id: string, row: string[]) => CLEAN.map((r) => (r[0] === id ? row : r));
const included: Edi810TaxDecision =
  { sac_ordinal: 1, role: "included_breakdown", invoice_tax_ordinal: 1, evidence_ref: "page 1" };

describe("810 totals", () => {
  it("readies a clean Canadian invoice only when lines, discounts and GST give the exact total", () => {
    const clean = check(CLEAN);
    expect(clean).toMatchObject({ ready_for_review: true, calculated_cents: "5549", residual_cents: "0" });
    expect(clean.findings).toEqual([]);

    for (const [total, residual] of [["5550", "1"], ["5548", "-1"]] as const) {
      const off = check(replace("TDS", ["TDS", total]));

      expect(off).toMatchObject({ ready_for_review: false, residual_cents: residual });
      expect(codes(off)).toEqual(["ROUNDING_RESIDUAL"]);
    }
  });

  it("rounds each line half up once, after multiplying the fractional price", () => {
    const invoice = read([
      ...HEAD,
      ...line("3", "11.5942", "19.99", "0.58"),
      ...line("3", "1.235", "2.47", "0.5", OTHER),
      ["TDS", "3849"],
      ["TXI", "GS", "0.00"],
      ["CTT", "2", "6"],
    ]);

    expect(invoice.findings).toEqual([]);
    expect(invoice.lines.map((l) => l.rounded_extension_cents)).toEqual(["3478", "371"]);
    expect(invoice810Arithmetic(invoice).residual_cents).toBe("0");
  });

  it("rounds negative half-cent amounts away from zero", () => {
    expect(roundedCents810({ numerator: "-3", denominator: "200" })).toBe("-2");
  });

  it("agrees when the IT1 net price is list times multiplier rounded half up", () => {
    // 2.47 x 0.5 = 1.235 -> 1.24 half up.
    const result = check([...HEAD, ...line("1", "1.24", "2.47", "0.5"), ["TDS", "124"], ["TXI", "GS", "0.00"], ["CTT", "1", "1"]]);

    expect(result).toMatchObject({ ready_for_review: true, findings: [] });
  });

  it("holds an invoice with a discount multiplier greater than 1", () => {
    const result = check([...HEAD, ...line("1", "24.00", "20.00", "1.20"), ["TDS", "2400"], ["TXI", "GS", "0.00"], ["CTT", "1", "1"]]);

    expect(result.ready_for_review).toBe(false);
    expect(codes(result)).toContain("CTP");
  });

  it("flags a net price that disagrees with list price times multiplier, but not one rounded to the cent", () => {
    // 19.99 x 0.60 is 11.994.
    expect(check([...HEAD, ...line("1", "11.99", "19.99", "0.60"), ["TDS", "1199"], ["TXI", "GS", "0.00"], ["CTT", "1", "1"]]))
      .toMatchObject({ ready_for_review: true, findings: [] });
    const result = check([...HEAD, ...line("1", "10.50", "20.00", "0.50"), ["TDS", "1050"], ["TXI", "GS", "0.00"],
      ["CTT", "1", "1"]]);

    expect(result.ready_for_review).toBe(false);
    expect(codes(result)).toEqual(["PRICE_CONFLICT"]);
  });

  it("keeps amounts exact past the floating-point range", () => {
    const result = check([...HEAD, ...line("9999999999", "99999999999.99", "99999999999.99", "1"), ["TDS", "0"],
      ["TXI", "GS", "0.00"], ["CTT", "1", "9999999999"]]);

    expect(result.calculated_cents).toBe("99999999989990000000001");
  });
});

describe("810 freight tax", () => {
  it("holds freight tax until someone says whether it is additive or included", () => {
    const result = check(freight("2.25", "0.25", "4725"));

    expect(result).toMatchObject({ ready_for_review: false, residual_cents: null });
    expect(codes(result)).toEqual(["TAX_COVERAGE"]);
    const unsourced = { ...included, evidence_ref: " " };
    expect(codes(check(freight("2.25", "0.25", "4725"), [unsourced]))).toEqual(["TAX_COVERAGE"]);
  });

  it("balances freight tax that is included in the invoice tax or added to it", () => {
    const additive: Edi810TaxDecision = { sac_ordinal: 1, role: "additive", evidence_ref: "page 1" };

    expect(check(freight("2.25", "0.25", "4725"), [included]))
      .toMatchObject({ ready_for_review: true, calculated_cents: "4725" });
    expect(check(freight("2.00", "0.25", "4725"), [additive]))
      .toMatchObject({ ready_for_review: true, calculated_cents: "4725" });
  });

  it("flags included freight tax larger than the invoice tax", () => {
    const result = check(freight("0.20", "0.25", "4520"), [included]);

    expect(result.ready_for_review).toBe(false);
    expect(codes(result)).toEqual(["TAX_OVERLAP"]);
  });

  it("holds provincial freight tax that no invoice tax can include", () => {
    const body = freight("2.25", "0.25", "4725");
    const result = check([...body.slice(0, -1), ["TXI", "SP", "0.35"], ...body.slice(-1)], [included]);

    expect(result.ready_for_review).toBe(false);
    expect(codes(result)).toEqual(["TAX_PARENT"]);
  });

  it("holds freight that states no tax of its own", () => {
    const body = freight("2.25", "0.25", "4725").filter((row) => !(row[0] === "TXI" && row[2] === "0.25"));

    expect(codes(check(body))).toContain("FREIGHT_TAX_MISSING");
  });
});

describe("810 holds", () => {
  it("holds an unsupported allowance or charge and never nets it off", () => {
    for (const [kind, code] of [["A", "C310"], ["C", "D240"]] as const) {
      const result = check([...CLEAN.slice(0, -1), ["SAC", kind, code, "", "", "500"], ...CLEAN.slice(-1)]);

      expect(result).toMatchObject({ ready_for_review: false, calculated_cents: null });
      expect(codes(result)).toContain("SAC_TREATMENT");
    }
  });

  it("never readies a credit or debit memo, even one that adds up", () => {
    for (const type of ["CR", "DR"]) {
      const invoice = read(replace("BIG", [...BIG, "", "", type]));

      expect(invoice.route).toBe("paper_evidence");
      expect(invoice810Arithmetic(invoice)).toMatchObject({ ready_for_review: false, residual_cents: "0" });
    }
  });

  it.each([
    ["no GST", CLEAN.filter((row) => row[0] !== "TXI"), "TAX_MISSING"],
    ["the GST stated and charged twice", replace("TDS", ["TDS", "5813"]).flatMap((r) => (r[0] === "TXI" ? [r, r] : [r])), "TAX_REPEATED"],
    ["two totals", CLEAN.flatMap((r) => (r[0] === "TDS" ? [r, r] : [r])), "TDS_REPEATED"],
    ["an exchange rate", replace("CUR", ["CUR", "BY", "CAD", "1.35"]), "UNMAPPED_ELEMENT"],
    ["no vendor party", CLEAN.filter((row) => row[1] !== "VN"), "PARTY_MISSING"],
    ["no currency segment", CLEAN.filter((row) => row[0] !== "CUR"), "REQUIRED"],
    ["wrong CTT totals", replace("CTT", ["CTT", "2", "4"]), "CTT"],
    ["an impossible date", replace("BIG", ["BIG", "20260230", "INV-1", "", "PO-1"]), "DATE"],
    ["a foreign currency", replace("CUR", ["CUR", "BY", "EUR"]), "CURRENCY"],
    ["a unit that is not single copies", CLEAN.map((r) => r.map((v) => (v === "EA" ? "BX" : v))), "UOM"],
    ["a total that is not whole cents", replace("TDS", ["TDS", "55.49"]), "TDS"],
  ])("holds an invoice with %s", (_name, body, code) => {
    const result = check(body);

    expect(result.ready_for_review).toBe(false);
    expect(codes(result)).toContain(code);
  });

  it("caps the findings and keeps the invoice held", () => {
    const extra = Array.from({ length: 300 }, () => ["ZZZ"]);
    const result = check([...CLEAN.slice(0, -1), ...extra, ...CLEAN.slice(-1)]);

    expect(result.findings).toHaveLength(200);
    expect(result.findings[199]).toMatchObject({ severity: "error", code: "TOO_MANY_ISSUES" });
    expect(result.ready_for_review).toBe(false);
  });
});
