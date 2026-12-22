import { describe, expect, it } from "vitest";
import {
  add810,
  decimal810,
  invoice810Arithmetic,
  multiply810,
  parse810,
  parseX12,
  renderX12,
  roundedCents810,
} from "../src/index.ts";
import type { Edi810, Edi810TaxDecision, X12Finding } from "../src/index.ts";

const DATE = "20260115";
const ISBN_A = "9780000000019";
const ISBN_B = "9780000000026";
const ISBN_C = "9780000000033";

function parties(): string[][] {
  return [
    ["N1", "BT", "Synthetic Bookshop", "ZZ", "S1000012"],
    ["N1", "ST", "Synthetic Store", "ZZ", "1000012"],
    ["N1", "VN", "Synthetic Distributor", "ZZ", "S2000024"],
  ];
}

function parse810Rows(rows: string[][]): Edi810 {
  const text = renderX12({
    sender_id: "S1000012",
    receiver_id: "S2000024",
    isa13: 1,
    gs06: 1,
    usage: "T",
    date: DATE,
    time: "1200",
    functional_id: "IN",
    transaction: { st01: "810", st02: "0001", body: rows },
  });
  const parsed = parseX12(text);
  expect(parsed.ok, JSON.stringify(parsed.findings)).toBe(true);
  const tx = parsed.interchanges[0]?.groups[0]?.transactions[0];
  if (!tx) throw new Error("Expected one framed 810 transaction.");
  return parse810(tx);
}

function codes(findings: X12Finding[]): string[] {
  return findings.map((finding) => finding.code);
}

function cleanRows(): string[][] {
  return [
    ["BIG", DATE, "INV-1001", "", "PO-1001"],
    ["CUR", "BY", "CAD"],
    ...parties(),
    ["ITD", "01", "3", "", "", "", "", "30"],
    ["DTM", "011", DATE],
    ["IT1", "1", "2", "EA", "20.00", "NT", "EN", ISBN_A],
    ["CTP", "", "SLP", "25.00", "", "", "DIS", "0.80"],
    ["IT1", "2", "1", "EA", "12.85", "NT", "EN", ISBN_B],
    ["CTP", "", "SLP", "25.70", "", "", "DIS", "0.50"],
    ["TDS", "5549"],
    ["TXI", "GS", "2.64"],
    ["CTT", "2", "3"],
  ];
}

function freightRows(invoiceTax: string, freightTax: string, total: string): string[][] {
  return [
    ["BIG", DATE, "INV-2002", "", "PO-2002"],
    ["CUR", "BY", "CAD"],
    ...parties(),
    ["ITD", "01", "3", "", "", "", "", "30"],
    ["DTM", "011", DATE],
    ["IT1", "1", "1", "EA", "40.00", "NT", "EN", ISBN_A],
    ["CTP", "", "SLP", "50.00", "", "", "DIS", "0.80"],
    ["TDS", total],
    ["TXI", "GS", invoiceTax],
    ["SAC", "C", "G830", "", "", "500", "", "", "", "", "", "", "06"],
    ["TXI", "GS", freightTax],
    ["CTT", "1", "1"],
  ];
}

describe("810 exact rational arithmetic", () => {
  it("adds decimals exactly without binary float drift", () => {
    const tenth = decimal810("0.1");
    const fifth = decimal810("0.2");
    expect(tenth).toEqual({ numerator: "1", denominator: "10" });
    expect(fifth).toEqual({ numerator: "1", denominator: "5" });
    expect(add810(tenth!, fifth!)).toEqual({ numerator: "3", denominator: "10" });
  });

  it("multiplies exactly and rounds half-up once, including negative values", () => {
    const product = multiply810(decimal810("12.85")!, decimal810("0.7")!);
    expect(product).toEqual({ numerator: "1799", denominator: "200" });
    expect(roundedCents810(product)).toBe("900");

    const negative = multiply810(decimal810("12.85")!, { numerator: "-7", denominator: "10" });
    expect(negative).toEqual({ numerator: "-1799", denominator: "200" });
    expect(roundedCents810(negative)).toBe("-900");
  });

  it("rejects malformed and over-length decimal strings", () => {
    for (const raw of ["", "-1", "+1", "1e3", " 1", "1 ", "1,2", "12.3.4", "NaN", "Infinity", "."]) {
      expect(decimal810(raw), raw).toBeNull();
    }
    expect(decimal810("12345678901234567")).not.toBeNull();
    expect(decimal810("123456789012345678")).toBeNull();
    expect(decimal810("1.23456789012345678", 17)).toBeNull();
  });
});

describe("parse810 and invoice810Arithmetic", () => {
  it("accepts a clean multi-line Canadian invoice", () => {
    const invoice = parse810Rows(cleanRows());
    expect(invoice.findings).toEqual([]);
    expect(invoice.route).toBe("invoice_review");
    expect(invoice.invoice_number).toBe("INV-1001");
    expect(invoice.currency).toBe("CAD");
    expect(invoice.lines).toHaveLength(2);
    expect(invoice.lines[0]!.isbn13).toBe(ISBN_A);
    expect(invoice.lines[1]!.isbn13).toBe(ISBN_B);
    expect(invoice.lines[0]!.rounded_extension_cents).toBe("4000");
    expect(invoice.lines[1]!.rounded_extension_cents).toBe("1285");
    expect(invoice.total_cents).toBe("5549");

    const arithmetic = invoice810Arithmetic(invoice);
    expect(arithmetic.findings).toEqual([]);
    expect(arithmetic.ready_for_review).toBe(true);
    expect(arithmetic.calculated_cents).toBe("5549");
    expect(arithmetic.declared_cents).toBe("5549");
    expect(arithmetic.residual_cents).toBe("0");
  });

  it("holds freight SAC tax until an explicit sourced decision resolves coverage", () => {
    const invoice = parse810Rows(freightRows("2.25", "0.25", "4725"));
    expect(invoice.findings).toEqual([]);
    expect(invoice.sacs).toHaveLength(1);
    expect(invoice.sacs[0]!.treatment).toBe("additive_freight");
    expect(invoice.sacs[0]!.amount_cents).toBe("500");

    const unresolved = invoice810Arithmetic(invoice);
    expect(unresolved.ready_for_review).toBe(false);
    expect(codes(unresolved.findings)).toContain("TAX_COVERAGE");
    expect(unresolved.residual_cents).toBeNull();

    const included: Edi810TaxDecision = {
      sac_ordinal: 1,
      role: "included_breakdown",
      invoice_tax_ordinal: 1,
      evidence_ref: "synthetic-evidence-note-1",
    };
    const breakdown = invoice810Arithmetic(invoice, [included]);
    expect(breakdown.findings).toEqual([]);
    expect(breakdown.ready_for_review).toBe(true);
    expect(breakdown.calculated_cents).toBe("4725");
    expect(breakdown.residual_cents).toBe("0");

    const additiveInvoice = parse810Rows(freightRows("2.00", "0.25", "4725"));
    const additive: Edi810TaxDecision = {
      sac_ordinal: 1,
      role: "additive",
      evidence_ref: "synthetic-evidence-note-2",
    };
    const summed = invoice810Arithmetic(additiveInvoice, [additive]);
    expect(summed.findings).toEqual([]);
    expect(summed.ready_for_review).toBe(true);
    expect(summed.calculated_cents).toBe("4725");
    expect(summed.residual_cents).toBe("0");
  });

  it("flags TAX_OVERLAP when included breakdowns exceed parent invoice tax", () => {
    const invoice = parse810Rows(freightRows("0.20", "0.25", "4520"));
    const arithmetic = invoice810Arithmetic(invoice, [
      {
        sac_ordinal: 1,
        role: "included_breakdown",
        invoice_tax_ordinal: 1,
        evidence_ref: "synthetic-evidence-note-3",
      },
    ]);
    expect(codes(arithmetic.findings)).toContain("TAX_OVERLAP");
    expect(arithmetic.ready_for_review).toBe(false);
    expect(arithmetic.residual_cents).toBeNull();
  });

  it("reports ROUNDING_RESIDUAL with the exact signed cent difference", () => {
    const rows = cleanRows();
    rows[rows.findIndex((row) => row[0] === "TDS")] = ["TDS", "5550"];
    const invoice = parse810Rows(rows);
    expect(invoice.findings).toEqual([]);

    const arithmetic = invoice810Arithmetic(invoice);
    expect(codes(arithmetic.findings)).toContain("ROUNDING_RESIDUAL");
    expect(arithmetic.ready_for_review).toBe(false);
    expect(arithmetic.calculated_cents).toBe("5549");
    expect(arithmetic.declared_cents).toBe("5550");
    expect(arithmetic.residual_cents).toBe("1");
  });

  it("keeps fractional CTP prices exact and rounds once at the line extension", () => {
    const invoice = parse810Rows([
      ["BIG", DATE, "INV-3003", "", "PO-3003"],
      ["CUR", "BY", "CAD"],
      ...parties(),
      ["ITD", "01", "3", "", "", "", "", "30"],
      ["DTM", "011", DATE],
      ["IT1", "1", "3", "EA", "11.5942", "NT", "EN", ISBN_A],
      ["CTP", "", "SLP", "19.99", "", "", "DIS", "0.58"],
      ["TDS", "3652"],
      ["TXI", "GS", "1.74"],
      ["CTT", "1", "3"],
    ]);
    expect(invoice.findings).toEqual([]);
    const line = invoice.lines[0]!;
    expect(line.extension).toEqual({ numerator: "173913", denominator: "5000" });
    expect(line.rounded_extension_cents).toBe("3478");

    const arithmetic = invoice810Arithmetic(invoice);
    expect(arithmetic.findings).toEqual([]);
    expect(arithmetic.ready_for_review).toBe(true);
    expect(arithmetic.exact_line_total).toEqual({ numerator: "173913", denominator: "5000" });
    expect(arithmetic.calculated_cents).toBe("3652");
    expect(arithmetic.residual_cents).toBe("0");
  });

  it("flags PRICE_CONFLICT when IT1 net disagrees with exact CTP list times multiplier", () => {
    const invoice = parse810Rows([
      ["BIG", DATE, "INV-4004", "", "PO-4004"],
      ["CUR", "BY", "CAD"],
      ...parties(),
      ["ITD", "01", "3", "", "", "", "", "30"],
      ["DTM", "011", DATE],
      ["IT1", "1", "1", "EA", "10.50", "NT", "EN", ISBN_C],
      ["CTP", "", "SLP", "20.00", "", "", "DIS", "0.50"],
      ["TDS", "1155"],
      ["TXI", "GS", "1.05"],
      ["CTT", "1", "1"],
    ]);
    expect(codes(invoice.findings)).toContain("PRICE_CONFLICT");

    const arithmetic = invoice810Arithmetic(invoice);
    expect(codes(arithmetic.findings)).toContain("PRICE_CONFLICT");
    expect(arithmetic.ready_for_review).toBe(false);
  });

  it.each(["CR", "DR"])("routes %s memos to paper evidence with PURPOSE held", (memoType) => {
    const rows = cleanRows();
    rows[0] = ["BIG", DATE, "INV-1001", "", "PO-1001", "", "", memoType];
    const invoice = parse810Rows(rows);
    expect(invoice.route).toBe("paper_evidence");
    expect(codes(invoice.findings)).toContain("PURPOSE");
    expect(invoice.findings.filter((finding) => finding.severity === "error")).not.toEqual([]);

    const arithmetic = invoice810Arithmetic(invoice);
    expect(arithmetic.ready_for_review).toBe(false);
  });

  it("requires the core segments", () => {
    const invoice = parse810Rows(cleanRows().filter((row) => row[0] !== "CUR"));
    expect(codes(invoice.findings)).toContain("REQUIRED");
    expect(invoice810Arithmetic(invoice).ready_for_review).toBe(false);
  });

  it.each(["BT", "ST", "VN"])("requires the %s party role", (role) => {
    const rows = cleanRows().filter((row) => !(row[0] === "N1" && row[1] === role));
    const invoice = parse810Rows(rows);
    const finding = invoice.findings.find((item) => item.code === "PARTY_MISSING");
    expect(finding?.message).toContain(role);
    expect(invoice810Arithmetic(invoice).ready_for_review).toBe(false);
  });

  it("requires stated invoice GST", () => {
    const rows = cleanRows().filter((row) => row[0] !== "TXI");
    const invoice = parse810Rows(rows);
    expect(codes(invoice.findings)).toContain("TAX_MISSING");
    expect(codes(invoice810Arithmetic(invoice).findings)).toContain("TAX_MISSING");
    expect(invoice810Arithmetic(invoice).ready_for_review).toBe(false);
  });

  it("requires freight SAC to carry its own stated tax evidence", () => {
    const rows = [
      ["BIG", DATE, "INV-5005", "", "PO-5005"],
      ["CUR", "BY", "CAD"],
      ...parties(),
      ["ITD", "01", "3", "", "", "", "", "30"],
      ["DTM", "011", DATE],
      ["IT1", "1", "1", "EA", "40.00", "NT", "EN", ISBN_A],
      ["CTP", "", "SLP", "50.00", "", "", "DIS", "0.80"],
      ["TDS", "4725"],
      ["TXI", "GS", "2.25"],
      ["SAC", "C", "G830", "", "", "500", "", "", "", "", "", "", "06"],
      ["CTT", "1", "1"],
    ];
    const invoice = parse810Rows(rows);
    expect(codes(invoice.findings)).toContain("FREIGHT_TAX_MISSING");
    expect(invoice810Arithmetic(invoice).ready_for_review).toBe(false);
  });

  it("flags unsupported SAC treatment codes and extended SAC terms", () => {
    const unsupportedCode = cleanRows();
    unsupportedCode.splice(1, 0, ["SAC", "A", "D240", "", "", "100"]);
    const codeInvoice = parse810Rows(unsupportedCode);
    expect(codes(codeInvoice.findings)).toContain("SAC_TREATMENT");

    const extendedTerms = freightRows("2.25", "0.25", "4725");
    const sac = extendedTerms.find((row) => row[0] === "SAC")!;
    sac.push("EXTRA");
    const extendedInvoice = parse810Rows(extendedTerms);
    expect(codes(extendedInvoice.findings)).toContain("SAC_TREATMENT");
  });

  it("flags populated elements outside the supported map", () => {
    const rows = cleanRows();
    const firstParty = rows.findIndex((row) => row[0] === "N1");
    rows[firstParty] = ["N1", "BT", "Synthetic Bookshop", "ZZ", "S1000012", "EXTRA"];
    const invoice = parse810Rows(rows);
    expect(codes(invoice.findings)).toContain("UNMAPPED_ELEMENT");
    expect(invoice810Arithmetic(invoice).ready_for_review).toBe(false);
  });

  it("flags mismatched CTT declared line and unit totals", () => {
    const rows = cleanRows();
    rows[rows.findIndex((row) => row[0] === "CTT")] = ["CTT", "1", "3"];
    const invoice = parse810Rows(rows);
    expect(codes(invoice.findings)).toContain("CTT");
    expect(invoice810Arithmetic(invoice).ready_for_review).toBe(false);
  });
});
