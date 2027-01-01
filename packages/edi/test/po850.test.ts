import { describe, expect, it } from "vitest";
import {
  build850Body, centsToX12, MAX_850_LINES, parse850, parseX12, render850, renderX12, X12RenderError, x12ToCents,
  type Edi850Line, type Edi850Order,
} from "../src/index.ts";

const ENVELOPE = {
  sender_id: "S1000012", receiver_id: "S2000024", isa13: 1, gs06: 1, usage: "T" as const,
  date: "20260115", time: "1030",
};
const LINE: Edi850Line = { isbn13: "9780000000019", qty: 3, price_basis: "SR", unit_price_cents: 2495 };

const order = (over: Partial<Edi850Order> = {}): Edi850Order => ({
  po_number: "PO-12345", order_date: "20260115", currency: "CAD", backorder: "O",
  bill_to_san: "1000012", ship_to_san: "2000024", vendor_san: "3000036",
  promo_code: "SPRING-26", cancel_after: "20260215",
  lines: [
    { ...LINE, description: "Caf\xe9 * Sp\xe9cial > 2026" },
    { isbn13: "9780000000026", qty: 2, net_unit_cents: 900 },
  ],
  ...over,
});

const BODY = [
  ["BEG", "00", "SA", "PO-12345", "", "20260115", "", "AC"],
  ["CUR", "SE", "CAD"],
  ["REF", "PD", "SPRING-26"],
  ["CSH", "O"],
  ["DTM", "001", "20260215"],
  ["N1", "BT", "", "15", "1000012"],
  ["N1", "ST", "", "15", "2000024"],
  ["N1", "VN", "", "15", "3000036"],
  ["PO1", "1", "3", "UN", "24.95", "SR", "EN", "9780000000019"],
  ["PID", "F", "", "", "", "CAFE SPECIAL 2026"],
  ["PO1", "2", "2", "UN", "9.00", "NT", "EN", "9780000000026"],
  ["CTT", "2", "5"],
];

function read(wire: string) {
  return parse850(parseX12(wire).interchanges[0]!.groups[0]!.transactions[0]!);
}
const readBody = (body: string[][]) =>
  read(renderX12({ ...ENVELOPE, functional_id: "PO", transaction: { st01: "850", st02: "0001", body } }));
const codes = (body: string[][]) => readBody(body).findings.map((f) => f.code);
/** BODY with one element of the first segment of that id changed. */
const changed = (id: string, element: number, value: string) => {
  const at = BODY.findIndex((row) => row[0] === id);
  return BODY.map((row, i) => (i === at ? Object.assign([...row], { [element]: value }) : row));
};

function refuses(over: Partial<Edi850Order>, reason: RegExp) {
  expect(() => build850Body(order(over))).toThrow(X12RenderError);
  expect(() => build850Body(order(over))).toThrow(reason);
}

describe("writing an 850", () => {
  it("builds these segments for an order and reads back the same order", () => {
    expect(build850Body(order())).toEqual(BODY);
    const parsed = read(render850({ ...ENVELOPE, st02: "0001" }, order()));
    expect(parsed.findings).toEqual([]);
    expect(parsed).toMatchObject({
      purpose: "00", po_number: "PO-12345", order_date: "20260115", currency: "CAD", backorder: "O",
      bill_to_san: "1000012", ship_to_san: "2000024", vendor_san: "3000036",
      promo_code: "SPRING-26", cancel_after: "20260215",
      lines: [
        { isbn13: "9780000000019", qty: 3, price_basis: "SR", unit_price_cents: 2495, description: "CAFE SPECIAL 2026" },
        { isbn13: "9780000000026", qty: 2, price_basis: "NT", unit_price_cents: 900 },
      ],
    });
  });

  it("converts cents to X12 decimals exactly and refuses fractions of a cent", () => {
    expect([5, 900, 2495, 100_000].map(centsToX12)).toEqual(["0.05", "9.00", "24.95", "1000.00"]);
    expect(() => centsToX12(100.5)).toThrow(X12RenderError);
    expect(["24.95", "9", "0.5", "12.340"].map(x12ToCents)).toEqual([2495, 900, 50, 1234]);
    expect(x12ToCents("12.345")).toBeNull();
    expect(x12ToCents("-1.00")).toBeNull();
  });

  it("refuses an empty order, a repeated or bad ISBN and a bad SAN", () => {
    refuses({ lines: [] }, /at least one line/);
    refuses({ lines: [LINE, LINE] }, /already on this order/);
    refuses({ lines: [{ ...LINE, isbn13: "9780000000018" }] }, /not a valid ISBN-13/);
    for (const field of ["bill_to_san", "ship_to_san", "vendor_san"]) refuses({ [field]: "1000013" }, /valid SAN/);
  });

  it("refuses a line without a positive whole quantity, price and price basis", () => {
    for (const qty of [0, -1, 1.5]) refuses({ lines: [{ ...LINE, qty }] }, /quantity/);
    for (const unit_price_cents of [0, -1, 100.5, null])
      refuses({ lines: [{ ...LINE, unit_price_cents } as Edi850Line] }, /positive known list unit price/);
    refuses({ lines: [{ isbn13: LINE.isbn13, qty: 1, net_unit_cents: 0 }] }, /positive known net unit cost/);
    refuses({ lines: [{ isbn13: LINE.isbn13, qty: 1, unit_price_cents: 100 } as Edi850Line] }, /price basis/);
    refuses({ lines: [{ ...LINE, net_unit_cents: 100 } as unknown as Edi850Line] }, /price basis/);
  });

  it("refuses an over-long PO number and impossible or out-of-order dates", () => {
    refuses({ po_number: "1".repeat(23) }, /PO number/);
    refuses({ po_number: "1".repeat(14), max_po_length: 13 }, /PO number/);
    refuses({ order_date: "20260230" }, /Order date/);
    refuses({ cancel_after: "20260231" }, /Cancel date must be a real date/);
    refuses({ cancel_after: "20260114" }, /before the order date/);
  });

  it("writes and reads each backorder rule", () => {
    for (const backorder of ["O", "B", "Y", "N"] as const) {
      const body = build850Body(order({ backorder }));
      expect(body).toContainEqual(["CSH", backorder]);
      expect(readBody(body)).toMatchObject({ backorder, findings: [] });
    }
    expect(codes(changed("CSH", 1, "Z"))).toEqual(["CSH"]);
  });

  it("folds a description to plain ASCII and caps it at 80 characters", () => {
    const pid = (description: string) =>
      build850Body(order({ lines: [{ ...LINE, description }] })).find((row) => row[0] === "PID")![5];
    expect(pid("S\u0153ur \u0141\xf3d\u017a \u2019*~^|> \u201cNord\u201d")).toBe("SOEUR LODZ ' \"NORD\"");
    expect(pid("x".repeat(100))).toBe("X".repeat(80));
  });
});

describe("reading an 850", () => {
  it("reports a cancellation instead of reading a clean order", () => {
    const parsed = readBody(changed("BEG", 1, "01"));
    expect(parsed.purpose).toBe("01");
    expect(parsed.findings.map((f) => [f.severity, f.code])).toEqual([["error", "BEG01"]]);
  });

  it("reports a missing BEG, party, currency or totals segment and wrong totals", () => {
    const without = (id: string, first?: string) => BODY.filter((row) => row[0] !== id || (first && row[1] !== first));
    expect(codes(without("BEG"))).toEqual(["NO_BEG"]);
    expect(codes(without("CUR"))).toEqual(["NO_CUR"]);
    expect(codes(without("CTT"))).toEqual(["NO_CTT"]);
    for (const party of ["BT", "ST", "VN"]) expect(codes(without("N1", party))).toEqual(["PARTY_MISSING"]);
    expect(codes(changed("CTT", 1, "3"))).toEqual(["CTT_COUNT"]);
    expect(codes([...BODY, ["PID", "F", "", "", "", "Late"]])).toEqual(["AFTER_CTT"]);
    expect(codes(changed("CTT", 2, "9"))).toEqual(["CTT_UNITS"]);
    expect(codes([...BODY.filter((row) => !["PO1", "PID", "CTT"].includes(row[0]!)), ["CTT", "0", "0"]])).toEqual(["NO_LINES"]);
  });

  it("reports a second order number, currency, cancel date or address", () => {
    for (const row of [["BEG", "00", "SA", "PO-2", "", "20260115"], ["CUR", "SE", "USD"], ["DTM", "001", "20260301"], ["N1", "ST", "", "15", "1000012"]])
      expect(codes([...BODY.slice(0, 8), row, ...BODY.slice(8)])).toEqual([`${row[0]}_REPEATED`]);
  });

  it("reports a currency, SAN or SAN qualifier it cannot rely on", () => {
    expect(codes(changed("CUR", 2, "EUR"))).toEqual(["CURRENCY"]);
    expect(codes(changed("N1", 4, "1000013"))).toEqual(["N1_SAN"]);
    expect(codes(changed("N1", 3, "92"))).toEqual(["N1_QUALIFIER"]);
  });

  it("reports two identifiers that name different books and takes neither", () => {
    const parsed = readBody(BODY.map((row) => (row[1] === "1" && row[0] === "PO1" ? [...row, "IB", "0000000027"] : row)));
    expect(parsed.findings.map((f) => f.code)).toEqual(["ID_CONFLICT"]);
    expect(parsed.lines[0]!.isbn13).toBeNull();
  });

  it("reports a line with no ISBN, or a malformed quantity, unit, price or price basis", () => {
    expect(codes(changed("PO1", 6, "VN"))).toEqual(["NO_ISBN"]);
    expect(codes(changed("PO1", 5, "XX"))).toEqual(["PO105"]);
    expect(codes(changed("PO1", 2, "1.5"))).toEqual(["PO102", "CTT_UNITS"]);
    expect(codes(changed("PO1", 3, "CS"))).toEqual(["PO103"]);
    expect(codes(changed("PO1", 4, "12.345"))).toEqual(["PO104"]);
    expect(codes(changed("PO1", 4, "0.00"))).toEqual(["PO104"]);
  });

  it("accepts 2,000 PO1 lines and stops at 2,000 on line 2,001 with TOO_MANY_LINES", () => {
    const isbn = (n: number) => {
      const body = `978${String(n).padStart(9, "0")}`;
      const sum = [...body].reduce((acc, ch, i) => acc + Number(ch) * (i % 2 === 0 ? 1 : 3), 0);
      return `${body}${(10 - (sum % 10)) % 10}`;
    };
    const header = BODY.slice(0, 8);
    const makeLines = (count: number) =>
      Array.from({ length: count }, (_, i) => ["PO1", String(i + 1), "1", "UN", "10.00", "NT", "EN", isbn(i + 1)]);

    const exact = readBody([...header, ...makeLines(MAX_850_LINES), ["CTT", String(MAX_850_LINES), String(MAX_850_LINES)]]);
    expect(exact.lines).toHaveLength(MAX_850_LINES);
    expect(exact.ctt_lines).toBe(MAX_850_LINES);
    expect(exact.ctt_units).toBe(MAX_850_LINES);
    expect(exact.findings).toEqual([]);

    const extraLine = ["PO1", String(MAX_850_LINES + 1), "1", "CS", "10.00", "NT", "EN", "invalid"];
    const over = readBody([...header, ...makeLines(MAX_850_LINES), extraLine, ["CTT", String(MAX_850_LINES + 1), String(MAX_850_LINES + 1)]]);
    expect(over.po_number).toBe("PO-12345");
    expect(over.lines).toHaveLength(MAX_850_LINES);
    expect(over.ctt_lines).toBeNull();
    expect(over.ctt_units).toBeNull();
    expect(over.findings.map((f) => [f.severity, f.code])).toEqual([["error", "TOO_MANY_LINES"]]);
    expect(over.findings[0]!.offset).not.toBeNull();

    const badLines = Array.from({ length: MAX_850_LINES }, (_, i) => ["PO1", String(i + 1), "0", "CS", "0.00", "NT", "EN", isbn(i + 1)]);
    const flooded = readBody([...header, ...badLines, extraLine, ["CTT", String(MAX_850_LINES + 1), "0"]]);
    expect(flooded.lines).toHaveLength(MAX_850_LINES);
    expect(flooded.findings).toHaveLength(200);
    expect(flooded.findings.at(-1)).toMatchObject({ severity: "error", code: "TOO_MANY_ISSUES" });
    expect(flooded.findings.some((f) => f.code === "TOO_MANY_LINES")).toBe(true);
  });
});
