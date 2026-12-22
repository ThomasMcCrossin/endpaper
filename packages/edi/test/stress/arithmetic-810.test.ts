import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { invoice810Arithmetic, parse810, type Edi810TaxDecision } from "../../src/index.ts";
import { check } from "./support/config.ts";
import { body810, type Bill, type BillLine } from "./support/documents.ts";
import { isbn13, looseTx } from "./support/gen.ts";

const dollars = (cents: bigint) => `${cents / 100n}.${String(cents % 100n).padStart(2, "0")}`;
const bill = (lines: BillLine[], total: bigint, over: Partial<Bill> = {}): Bill =>
  ({ number: "INV-1", po: "PO-1", lines, tax: "0.00", total: String(total), ...over });
const arithmetic = (b: Bill, decisions: Edi810TaxDecision[] = []) => invoice810Arithmetic(parse810(looseTx("810", body810(b))), decisions);
const codes = (a: ReturnType<typeof arithmetic>) => a.findings.map((f) => f.code);

const linesArb = (max: number) => fc.array(
  fc.record({ qty: fc.integer({ min: 1, max: 999 }), cents: fc.bigInt({ min: 1n, max: 999_999n }) }),
  { minLength: 1, maxLength: max },
);
const toLines = (lines: { qty: number; cents: bigint }[]) => lines.map((l, i) => ({ isbn: isbn13(i + 1), qty: l.qty, net: dollars(l.cents) }));
const goods = (lines: { qty: number; cents: bigint }[]) => lines.reduce((n, l) => n + l.cents * BigInt(l.qty), 0n);

describe("810 totals", () => {
  it("balances many lines plus tax exactly, and reports one cent either way", () => {
    check(fc.property(linesArb(200), fc.bigInt({ min: 0n, max: 10_000_000n }), (lines, tax) => {
      const total = goods(lines) + tax;
      const ok = arithmetic(bill(toLines(lines), total, { tax: dollars(tax) }));
      expect(ok).toMatchObject({ ready_for_review: true, calculated_cents: String(total), residual_cents: "0" });
      for (const off of [-1n, 1n]) {
        const wrong = arithmetic(bill(toLines(lines), total + off, { tax: dollars(tax) }));
        expect(wrong).toMatchObject({ ready_for_review: false, residual_cents: String(off) });
        expect(codes(wrong)).toContain("ROUNDING_RESIDUAL");
      }
    }), 50);
  });

  it("applies the list price and discount per line with no drift", () => {
    // 0.1 x 3 is not 0.3 in binary floating point; here it has to be.
    const lines = Array.from({ length: 2000 }, (_, i) => ({ isbn: isbn13(i + 1), qty: 3, net: "0.10", list: "0.20", multiplier: "0.5" }));
    expect(arithmetic(bill(lines, 2000n * 30n)).residual_cents).toBe("0");
  });

  it("rounds each extension half up, once, for prices finer than a cent", () => {
    const line = fc.record({ qty: fc.integer({ min: 1, max: 999 }), tenThousandths: fc.bigInt({ min: 1n, max: 9_999_999n }) });
    check(fc.property(fc.array(line, { minLength: 1, maxLength: 30 }), (lines) => {
      const total = lines.reduce((n, l) => n + (l.tenThousandths * BigInt(l.qty) + 50n) / 100n, 0n);
      const b = bill(lines.map((l, i) => ({
        isbn: isbn13(i + 1), qty: l.qty, net: `${l.tenThousandths / 10_000n}.${String(l.tenThousandths % 10_000n).padStart(4, "0")}`,
      })), total);
      expect(arithmetic(b)).toMatchObject({ calculated_cents: String(total), residual_cents: "0" });
    }));
  });

  it("stays exact past the floating point safe range", () => {
    const lines = Array.from({ length: 20 }, (_, i) => ({ isbn: isbn13(i + 1), qty: 9_999_999_999, net: "99999999999.99" }));
    const want = 20n * 9_999_999_999n * 9_999_999_999_999n;
    expect(arithmetic(bill(lines, 0n)).calculated_cents).toBe(String(want));
    const one = arithmetic(bill([{ isbn: isbn13(1), qty: 99, net: "99999999999.99" }], 989_999_999_999_901n));
    expect(one.residual_cents).toBe("0");
  });
});

describe("810 charges, allowances and credits", () => {
  const lines = [{ isbn: isbn13(1), qty: 2, net: "10.00" }];
  const freight = { amount: "1250", tax: "0.63" };

  it("adds freight and tax stated as additive or included", () => {
    const additive = arithmetic(bill(lines, 2000n + 100n + 1250n + 63n, { tax: "1.00", freight }), [{ sac_ordinal: 1, role: "additive", evidence_ref: "page 1" }]);
    expect(additive).toMatchObject({ ready_for_review: true, residual_cents: "0" });
    const included = arithmetic(bill(lines, 2000n + 163n + 1250n, { tax: "1.63", freight }),
      [{ sac_ordinal: 1, role: "included_breakdown", invoice_tax_ordinal: 1, evidence_ref: "page 1" }]);
    expect(included).toMatchObject({ ready_for_review: true, residual_cents: "0" });
  });

  it.each([["A", "C310"], ["C", "D240"], ["N", "G830"]])("holds SAC %s %s and never nets it off", (indicator, code) => {
    const b = body810(bill(lines, 1500n));
    b.splice(-1, 0, ["SAC", indicator, code, "", "", "500"]);
    const result = invoice810Arithmetic(parse810(looseTx("810", b)));
    expect(result).toMatchObject({ ready_for_review: false, calculated_cents: null, residual_cents: null });
    expect(codes(result)).toContain("SAC_TREATMENT");
  });

  it.each(["CR", "DR"])("never readies a %s memo, even when it adds up", (type) => {
    const invoice = parse810(looseTx("810", body810(bill(lines, 2000n, { type }))));
    expect(invoice.route).toBe("paper_evidence");
    expect(invoice810Arithmetic(invoice).ready_for_review).toBe(false);
  });

  it.each(["-2000", "20.00", "1000000000000000"])("rejects a total of %s", (total) => {
    const result = arithmetic({ ...bill(lines, 0n), total });
    expect(result).toMatchObject({ ready_for_review: false, declared_cents: null });
    expect(codes(result)).toContain("TDS");
  });
});
