import { describe, expect, it } from "vitest";
import {
  build850Body, normalizeIsbn, parse850, parseX12, renderX12, X12RenderError,
  type Edi850Order, type Edi850Parsed,
} from "../src/index.ts";

const ISBN = "9780306406157";

function order(over: Partial<Edi850Order> = {}): Edi850Order {
  return {
    po_number: "PO-1", order_date: "20260115", currency: "CAD", backorder: "O",
    bill_to_san: "1000012", ship_to_san: "2000024", vendor_san: "3000036",
    lines: [{ isbn13: ISBN, qty: 2, net_unit_cents: 900 }],
    ...over,
  };
}

function parse(body: string[][]): Edi850Parsed {
  const framed = parseX12(renderX12({
    sender_id: "S1000012", receiver_id: "S2000024", isa13: 1, gs06: 1, usage: "T", date: "20260115", time: "1200",
    functional_id: "PO", transaction: { st01: "850", st02: "0001", body },
  }));
  const tx = framed.interchanges[0]?.groups[0]?.transactions[0];
  if (!tx) throw new Error("Expected one framed 850.");
  return parse850(tx);
}

const codes = (p: Edi850Parsed) => p.findings.map((f) => f.code);
const replace = (body: string[][], id: string, row: string[]) => body.map((r) => (r[0] === id ? row : r));
const without = (body: string[][], id: string) => body.filter((r) => r[0] !== id);
const beg = (purpose: string, po = "PO-1", date = "20260115") => ["BEG", purpose, "SA", po, "", date, "", "AC"];

describe("build850Body dates", () => {
  it.each(["20260230", "20261301", "20250229"])("refuses the order date %s", (order_date) => {
    expect(() => build850Body(order({ order_date }))).toThrow(X12RenderError);
    expect(() => build850Body(order({ order_date }))).toThrow(/Order date/);
  });

  it("refuses a cancel date that is not real or is before the order date", () => {
    expect(() => build850Body(order({ cancel_after: "20260231" }))).toThrow(/Cancel date must be a real date/);
    expect(() => build850Body(order({ cancel_after: "20260114" }))).toThrow(/before the order date/);
  });

  it("accepts a cancel date on the order date", () => {
    expect(build850Body(order({ cancel_after: "20260115" }))).toContainEqual(["DTM", "001", "20260115"]);
  });
});

describe("parse850 refuses to read a damaged or cancelling order as a clean one", () => {
  const valid = build850Body(order({ cancel_after: "20260215", promo_code: "SPRING" }));

  it("reports a cancellation and keeps BEG01 as sent", () => {
    const parsed = parse(replace(valid, "BEG", beg("01")));
    expect(codes(parsed)).toEqual(["BEG01"]);
    expect(parsed.findings[0]?.message).toContain("cancellation");
    expect(parsed.purpose).toBe("01");
  });

  it("keeps the first BEG and the first CUR", () => {
    const parsed = parse([...valid.slice(0, 2), beg("01", "PO-2", "20260301"), ["CUR", "SE", "USD"], ...valid.slice(2)]);
    expect(codes(parsed)).toEqual(["BEG_REPEATED", "CUR_REPEATED"]);
    expect(parsed).toMatchObject({ purpose: "00", po_number: "PO-1", order_date: "20260115", currency: "CAD" });
  });

  it("keeps the first cancel date and the first of each party", () => {
    const at = valid.findIndex((r) => r[0] === "PO1");
    const parsed = parse([...valid.slice(0, at), ["DTM", "001", "20270601"], ["N1", "ST", "", "15", "1000012"], ...valid.slice(at)]);
    expect(codes(parsed)).toEqual(["DTM_REPEATED", "N1_REPEATED"]);
    expect(parsed).toMatchObject({ cancel_after: "20260215", ship_to_san: "2000024" });
  });

  it("reports anything after the totals", () => {
    const parsed = parse([...valid, ["PO1", "2", "50", "UN", "9.00", "NT", "EN", "9791000000008"], ["CTT", "2", "52"]]);
    expect(codes(parsed)).toEqual(["AFTER_CTT", "AFTER_CTT"]);
    expect(parsed.lines.map((l) => l.qty)).toEqual([2]);
  });

  it("requires CUR and CTT", () => {
    expect(codes(parse(without(valid, "CUR")))).toEqual(["NO_CUR"]);
    expect(codes(parse(without(valid, "CTT")))).toEqual(["NO_CTT"]);
  });

  it("checks BEG05 and DTM dates against the calendar", () => {
    expect(codes(parse(replace(valid, "BEG", beg("00", "PO-1", "20260230"))))).toEqual(["BEG05"]);
    expect(codes(parse(replace(valid, "DTM", ["DTM", "001", "20261301"])))).toEqual(["DTM"]);
    expect(codes(parse(replace(valid, "DTM", ["DTM", "002", "20260231"])))).toEqual(["DTM"]);
  });

  it("drops a quantity over the writer's limit", () => {
    const body = replace(replace(valid, "PO1", ["PO1", "1", "1000000000", "UN", "9.00", "NT", "EN", ISBN]), "CTT", ["CTT", "1"]);
    const parsed = parse(body);
    expect(codes(parsed)).toEqual(["PO102"]);
    expect(parsed.lines[0]?.qty).toBeNull();
  });

  it.each([
    ["the smallest order", order()],
    ["every option", order({
      po_number: "A".repeat(22), currency: "USD", backorder: "B", promo_code: "P".repeat(30),
      order_date: "20280229", cancel_after: "20280229",
      lines: [
        { isbn13: ISBN, qty: 999_999_999, price_basis: "SR", unit_price_cents: 1, description: "Œuvres * > ~ ^ |" },
        { isbn13: "9791000000008", qty: 1, price_basis: "NT", unit_price_cents: 123_456_789, description: "" },
      ],
    })],
  ])("reads back %s with no findings", (_, built) => {
    const parsed = parse(build850Body(built));
    expect(parsed.findings).toEqual([]);
    expect(parsed.purpose).toBe("00");
    expect(parsed.lines.map((l) => l.qty)).toEqual(built.lines.map((l) => l.qty));
  });
});

describe("PID text", () => {
  it.each([
    ["Sœur Œuvre", "SOEUR OEUVRE"],
    ["Ægis encyclopædia", "AEGIS ENCYCLOPAEDIA"],
    ["Straße Øre Đorđe Łódź", "STRASSE ORE DORDE LODZ"],
    ["\u2018L\u2019\u00e9t\u00e9\u2019 \u201cNord\u201d \u2013 Sud\u2014Est", "'L'ETE' \"NORD\" - SUD-EST"],
  ])("folds %s", (description, printed) => {
    const body = build850Body(order({ lines: [{ isbn13: ISBN, qty: 1, net_unit_cents: 900, description }] }));
    expect(body).toContainEqual(["PID", "F", "", "", "", printed]);
  });
});

describe("normalizeIsbn takes only a label, spaces and dashes out", () => {
  it.each(["$0,306,406,152", "0.306.40615.2", "#9780306406157", "9780306406157.", "0306406152 USD", "ISBN ISBN 0306406152", "EAN 9780306406157"])(
    "returns null for %s", (text) => { expect(normalizeIsbn(text)).toBeNull(); });

  it.each([
    "ISBN 0-306-40615-2", "isbn: 9780306406157", "ISBN-10: 0306406152", "ISBN-13 978-0-306-40615-7", "ISBN-13:9780306406157",
    "ISBN9780306406157", "978\u20100\u2011306\u201240615\u20137", "978\u20140\u2015306\u221240615\u00ad7", "ISBN 9780306406157 51700",
    "\u200e978-0306406157", "\u200bISBN 0306406152\u200f",
  ])("reads %s", (text) => { expect(normalizeIsbn(text)).toBe(ISBN); });

  it.each([
    ["ISBN13 9783001821379", "9783001821379"], ["ISBN 13: 9783001821379", "9783001821379"],
    ["ISBN10 3001979755", "9783001979759"], ["ISBN 10 3001979755", "9783001979759"],
    ["ISBN139783001821379", null], ["ISBN-139783001821379", null], ["ISBN103001979755", null], ["ISBN 0306406152 51700", null],
  ])("never reads the digits of the label in %s as part of the number", (text, isbn) => { expect(normalizeIsbn(text)).toBe(isbn); });

  it("still takes a scanned add-on off an unlabelled ISBN-10", () => {
    expect(normalizeIsbn("0306406152 51700")).toBe(ISBN);
  });
});
