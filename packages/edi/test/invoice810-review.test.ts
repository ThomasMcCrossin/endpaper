import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { invoice810Arithmetic, parse810, type Edi810, type Edi810TaxDecision } from "../src/index.ts";
import { check, elapsed } from "../tests/stress/support/config.ts";
import { body810, type Bill } from "../tests/stress/support/documents.ts";
import { isbn13, looseTx } from "../tests/stress/support/gen.ts";

const bill = (over: Partial<Bill> = {}): Bill =>
  ({ number: "INV-1", po: "PO-1", lines: [{ isbn: isbn13(1), qty: 1, net: "10.00" }], tax: "0.00", total: "1000", ...over });
const read = (body: string[][]) => parse810(looseTx("810", body));
const codes = (v: { findings: { code: string }[] }) => v.findings.map((f) => f.code);

describe("IT104 against CTP list times multiplier", () => {
  const priced = (net: string, list: string, multiplier: string) =>
    read(body810(bill({ lines: [{ isbn: isbn13(1), qty: 3, net, list, multiplier }] })));

  it.each([
    ["11.99", "19.99", ".6"],
    ["11.994", "19.99", ".6"],
    ["12", "19.99", ".6002"],
    ["12.0", "19.99", ".6002"],
    ["5.01", "10.01", ".5"],
    ["11.5942", "19.99", ".58"],
  ])("accepts %s for %s x %s", (net, list, multiplier) => {
    expect(codes(priced(net, list, multiplier))).toEqual([]);
  });

  it.each([
    ["11.98", "19.99", ".6"],
    ["12.00", "19.99", ".6"],
    ["11.990", "19.99", ".6"],
    ["5.00", "10.01", ".5"],
    ["12", "19.99", ".59"],
  ])("still holds %s for %s x %s", (net, list, multiplier) => {
    expect(codes(priced(net, list, multiplier))).toEqual(["PRICE_CONFLICT"]);
  });

  it("extends IT104 as sent", () => {
    expect(priced("11.99", "19.99", ".6").lines[0]?.rounded_extension_cents).toBe("3597");
  });
});

describe("BIG07 and BIG08", () => {
  const coded = (big07: string, big08: string) => {
    const body = body810(bill());
    body[0] = ["BIG", "20260115", "INV-1", "", "PO-1", "", "", big07, big08];
    return read(body);
  };

  it.each([["CN", ""], ["CR", ""], ["DI", ""], ["XX", ""], ["", "01"], ["PR", "CN"], ["", "CR"]])("sends %j / %j to paper evidence", (a, b) => {
    expect(coded(a, b).route).toBe("paper_evidence");
    expect(codes(coded(a, b))).toContain("PURPOSE");
  });

  it.each([["PR", ""], ["", "00"], ["PR", "00"]])("keeps %j / %j in review, still held", (a, b) => {
    expect(coded(a, b).route).toBe("invoice_review");
    expect(codes(coded(a, b))).toContain("PURPOSE");
  });
});

describe("invoice and shipped dates", () => {
  it("reports each impossible date once", () => {
    const body = body810(bill());
    body[0] = ["BIG", "20261301", "INV-1", "", "PO-1"];
    const result = read(body.map((r) => (r[0] === "DTM" ? ["DTM", "011", "20260230"] : r)));
    expect(codes(result)).toEqual(["DATE", "DATE"]);
  });
});

/** `count` freight charges, each followed by its own tax. */
function manyCharges(count: number): string[][] {
  const body = body810(bill());
  const pair = [["SAC", "C", "G830", "", "", "1", "", "", "", "", "", "", "06"], ["TXI", "GS", "0.01"]];
  return [...body.slice(0, -1), ...Array.from({ length: count }, () => pair).flat(), ...body.slice(-1)];
}

describe("bounded work and findings", () => {
  it("caps the findings and keeps the invoice held", () => {
    const invoice = read(manyCharges(500));
    expect(invoice.findings).toHaveLength(200);
    expect(invoice.findings[199]).toMatchObject({ severity: "error", code: "TOO_MANY_ISSUES" });
    expect(codes(invoice).filter((c) => c === "TOO_MANY_ISSUES")).toHaveLength(1);
    const result = invoice810Arithmetic(invoice);
    expect(result.findings).toHaveLength(200);
    expect(result.findings[199]?.code).toBe("TOO_MANY_ISSUES");
    expect(result.ready_for_review).toBe(false);
  });

  it("caps findings raised by the arithmetic alone", () => {
    const invoice = read(manyCharges(1));
    const charge = invoice.taxes[1];
    if (!charge) throw new Error("Expected a charge tax.");
    invoice.findings.length = 0;
    invoice.taxes.push(...Array.from({ length: 300 }, () => ({ ...charge })));
    const result = invoice810Arithmetic(invoice);
    expect(result.findings).toHaveLength(200);
    expect(result.findings[199]?.code).toBe("TOO_MANY_ISSUES");
    expect(result.ready_for_review).toBe(false);
  });

  it("handles 40,000 charge and tax pairs in seconds", () => {
    const body = manyCharges(40_000);
    const decisions: Edi810TaxDecision[] = Array.from({ length: 40_000 }, (_, i) =>
      ({ sac_ordinal: i + 1, role: "included_breakdown", invoice_tax_ordinal: 1, evidence_ref: "page 1" }));
    let invoice: Edi810 | undefined;
    expect(elapsed(() => {
      invoice = read(body);
      invoice810Arithmetic(invoice, decisions);
      invoice810Arithmetic(invoice);
    })).toBeLessThan(5_000);
    expect(invoice?.sacs).toHaveLength(40_000);
  }, 60_000);
});

/** The same tax coverage rules written as plain scans, to check the indexed version against. */
function scanned(invoice: Edi810, decisions: Edi810TaxDecision[]): { codes: string[]; added: bigint } {
  const found: string[] = [];
  const parents = new Map<number, bigint>();
  let added = 0n;
  for (const t of invoice.taxes.filter((t) => t.coverage === "unresolved_sac_tax")) {
    const choices = decisions.filter((d) => d.sac_ordinal === t.sac_ordinal);
    const d = choices[0];
    if (choices.length !== 1 || !d?.evidence_ref.trim() || t.amount_cents === null) { found.push("TAX_COVERAGE"); continue; }
    if (d.role === "additive") { added += BigInt(t.amount_cents); continue; }
    const p = invoice.taxes.find((p) => p.ordinal === d.invoice_tax_ordinal && p.coverage === "invoice_total" && p.type === t.type && p.amount_cents !== null);
    if (!p) { found.push("TAX_PARENT"); continue; }
    const sum = (parents.get(p.ordinal) ?? 0n) + BigInt(t.amount_cents);
    parents.set(p.ordinal, sum);
    if (sum > BigInt(p.amount_cents ?? "0")) found.push("TAX_OVERLAP");
  }
  if (decisions.some((d) => !invoice.taxes.some((t) => t.sac_ordinal === d.sac_ordinal))) found.push("TAX_DECISION");
  return { codes: found, added };
}

describe("indexed tax coverage", () => {
  const amount = fc.constantFrom("0.01", "0.50", "2.00", "x");
  const type = fc.constantFrom("GS", "SP");
  const invoiceTaxes = fc.array(fc.record({ type, amount }), { maxLength: 3 });
  const charges = fc.array(fc.record({ type, amount }), { maxLength: 6 });
  const decision: fc.Arbitrary<Edi810TaxDecision> = fc.record({
    sac_ordinal: fc.integer({ min: 1, max: 7 }),
    role: fc.constantFrom("included_breakdown" as const, "additive" as const),
    invoice_tax_ordinal: fc.integer({ min: 1, max: 4 }),
    evidence_ref: fc.constantFrom("page 1", " "),
  });

  it("gives the same findings, in the same order, and the same total as plain scans", () => {
    check(fc.property(invoiceTaxes, charges, fc.array(decision, { maxLength: 8 }), (stated, sacs, decisions) => {
      const body = body810(bill());
      const rows = [
        ...stated.map((t) => ["TXI", t.type, t.amount]),
        ...sacs.flatMap((t) => [["SAC", "C", "G830", "", "", "100", "", "", "", "", "", "", "06"], ["TXI", t.type, t.amount]]),
      ];
      const invoice = read([...body.filter((r) => r[0] !== "TXI" && r[0] !== "CTT"), ...rows, ...body.slice(-1)]);
      const result = invoice810Arithmetic(invoice, decisions);
      const expected = scanned(invoice, decisions);
      expect(codes(result).slice(invoice.findings.length).filter((c) => c !== "ROUNDING_RESIDUAL")).toEqual(expected.codes);
      if (result.calculated_cents !== null) {
        const fixed = 1000n + 100n * BigInt(sacs.length)
          + invoice.taxes.filter((t) => t.coverage === "invoice_total").reduce((n, t) => n + BigInt(t.amount_cents ?? "0"), 0n);
        expect(BigInt(result.calculated_cents)).toBe(fixed + expected.added);
      }
    }), 300);
  });
});
