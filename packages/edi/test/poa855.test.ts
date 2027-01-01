import { describe, expect, it } from "vitest";
import {
  check855Envelope,
  check855Parties,
  parse855,
  parseX12,
  renderX12,
  summarize855,
  type X12Interchange,
} from "../src/index.ts";
import { CBISAC_ACK_CODES } from "../src/ack-codes.ts";

const BOOK = "9780000000019";
const OTHER = "9780000000026";
const THIRD = "9780000000033";
const FOURTH = "9780000000040";
const OUR_SAN = "1000012";
const VENDOR_SAN = "2000024";
const OUR_MAILBOX = "S1000012";

const HEADER = [
  ["BAK", "00", "AC", "PO-1001", "20260115", "", "REF-1", "", "DOC-1", "20260115"],
  ["CUR", "BY", "CAD"],
  ["N1", "BT", "Northern Leaf Books", "15", OUR_SAN],
  ["N1", "ST", "Northern Leaf Books", "15", OUR_SAN],
  ["N1", "VN", "Maple Book Distribution", "15", VENDOR_SAN],
];

const po1 = (qty: number, isbn = BOOK) => ["PO1", "1", String(qty), "UN", "10.00", "NT", "EN", isbn];

interface Ack { status?: string; qty?: number; sub?: [string, string]; list?: [string, string]; date?: string }

function ack(code: string, { status = "IA", qty = 1, sub, list = ["BI", "ACK"], date }: Ack = {}): string[] {
  const row = new Array<string>(30).fill("");
  row.splice(0, 4, "ACK", status, String(qty), "UN");
  if (date) row.splice(4, 2, "068", date);
  if (sub) row.splice(7, 2, ...sub);
  row.splice(27, 3, ...list, code);
  return row;
}

function interchange(body: string[][], { usage = "T" as "T" | "P", functionalId = "PR" } = {}): X12Interchange {
  const parsed = parseX12(renderX12({
    sender_id: "S2000024",
    receiver_id: OUR_MAILBOX,
    isa13: 1,
    gs06: 1,
    usage,
    date: "20260115",
    time: "1030",
    functional_id: functionalId,
    transaction: { st01: "855", st02: "0001", body },
  }));
  return parsed.interchanges[0]!;
}

const parse = (body: string[][]) => parse855(interchange(body).groups[0]!.transactions[0]!);
const summarize = (body: string[][]) => summarize855(parse(body));
/** One ordered line followed by its own segments and matching totals. */
const oneLine = (ordered: number, ...rest: string[][]) =>
  summarize([...HEADER, po1(ordered), ...rest, ["CTT", "1", String(ordered)]]);
const codes = (summary: ReturnType<typeof summarize>) => summary.issues.map((issue) => issue.code);

describe("855 quantities", () => {
  it("sums a clean acknowledgement into each of the four effects with its schedule dates", () => {
    const summary = summarize([
      ...HEADER,
      po1(3, BOOK),
      ack("AC", { qty: 3 }),
      ["SCH", "3", "UN", "", "WH1", "067", "20260205"],
      po1(2, OTHER),
      ack("BO", { qty: 2 }),
      po1(1, THIRD),
      ack("CA", { status: "IR" }),
      po1(4, FOURTH),
      ack("WI", { qty: 4 }),
      ["CTT", "4", "10"],
    ]);

    expect(summary.held).toBe(false);
    expect(summary.po_number).toBe("PO-1001");
    expect(summary.counts).toEqual({
      ordered: 10, shipping: 3, backordered: 2, cancelled: 1, separate: 4, substituted: 0,
    });
    expect(summary.lines.map((line) => line.isbn13)).toEqual([BOOK, OTHER, THIRD, FOURTH]);
    expect(summary.lines[0]!.dates).toEqual([
      { source: "SCH", kind: "delivery", date: "2026-02-05", qty: 3, code: "WH1" },
    ]);
  });

  it("counts every status code the way its description tells the store", () => {
    for (const { code, meaning } of CBISAC_ACK_CODES.values()) {
      if (["AN", "BC", "IS"].includes(code)) continue; // These name another book; see substitutes.
      const counts = oneLine(1, ack(code)).counts;
      expect(counts.cancelled, code).toBe(meaning.startsWith("Not coming") ? 1 : 0);
      expect(counts.backordered, code).toBe(/owed/i.test(meaning) ? 1 : 0);
    }
  });

  it("splits one line into part shipped, part backordered and part cancelled", () => {
    const summary = oneLine(10, ack("AC", { qty: 3 }), ack("BO", { qty: 5, date: "20260301" }),
      ack("OP", { status: "IR", qty: 1 }), ack("AS"));

    expect(summary.lines[0]).toMatchObject({ qty_shipping: 4, qty_backordered: 5, qty_cancelled: 1 });
    expect(summary.lines[0]!.dates).toEqual([
      { source: "ACK", kind: "ship", date: "2026-03-01", qty: 5, code: "BO" },
    ]);
  });

  it.each([
    ["an unknown code", ack("ZZ", { qty: 2 }), "UNKNOWN_ACK29"],
    ["a draft code", ack("MB", { qty: 2 }), "UNKNOWN_ACK29"],
    ["a known code from another code list", ack("AC", { qty: 2, list: ["PO", "850"] }), "ACK_LIST"],
  ])("holds %s and counts nothing as accepted", (_name, row, hold) => {
    const summary = oneLine(2, row);

    expect(summary.hold_codes).toEqual([hold]);
    expect(summary.counts).toMatchObject({ shipping: 0, backordered: 0, cancelled: 0, separate: 0 });
  });

  it("falls back to ACK01 without a detailed status and holds an unrecognised one", () => {
    for (const [status, bucket] of [["IA", "shipping"], ["IB", "backordered"], ["IR", "cancelled"]] as const) {
      expect(oneLine(2, ack("", { status, qty: 2 })).counts[bucket]).toBe(2);
    }
    expect(oneLine(1, ack("", { status: "ZZ" })).hold_codes).toEqual(["NO_EFFECT"]);
  });

  it("uses the detailed status and warns when ACK01 contradicts it", () => {
    const summary = oneLine(1, ack("BO", { status: "IR" }));

    expect(summary.counts).toMatchObject({ backordered: 1, cancelled: 0 });
    expect(codes(summary)).toContain("ACK_CONFLICT");
  });
});

describe("855 substitutes", () => {
  it("does not count a substitute edition as the ordered book coming", () => {
    const summary = oneLine(2, ack("AC", { qty: 2, sub: ["RR", OTHER] }));

    expect(summary.lines[0]).toMatchObject({
      qty_shipping: 0, qty_cancelled: 2, qty_substituted: 2, substitute_isbns: [OTHER],
    });
  });

  it("does not count a new edition as the ordered book coming when the supplier gives no ISBN for it", () => {
    for (const code of ["AN", "BC", "IS"])
      expect(oneLine(2, ack(code, { qty: 2 })).lines[0], code).toMatchObject({ qty_shipping: 0, qty_backordered: 0, qty_substituted: 2 });
  });

  it("does not take the supplier's own item number for another book", () => {
    expect(oneLine(2, ack("AC", { qty: 2, sub: ["VN", "MB-4471"] })).lines[0]).toMatchObject({ qty_shipping: 2, qty_cancelled: 0 });
  });

  it("does not call the ordered book a substitute when sent under a substitute qualifier", () => {
    const summary = oneLine(2, ack("AC", { qty: 2, sub: ["AI", "0000000019"] }));

    expect(summary.lines[0]).toMatchObject({ qty_shipping: 2, qty_substituted: 0 });
  });

  it("counts a cancelled line naming another edition as cancelled with a suggestion", () => {
    const summary = oneLine(2, ack("CJ", { status: "IR", qty: 2, sub: ["RR", OTHER] }));

    expect(summary.lines[0]).toMatchObject({
      qty_cancelled: 2, qty_substituted: 0, substitute_isbns: [], suggested_isbns: [OTHER],
    });
  });
});

describe("855 price", () => {
  it("costs the line at the CTP current price rounded half up, and says it differs from the PO1 price", () => {
    const summary = oneLine(1, ["CTP", "", "SLP", "12.85", "", "", "DIS", "0.7"], ack("AC"));

    expect(summary.lines[0]!.unit_cost_cents).toBe(900);
    expect(codes(summary)).toEqual(["PRICE_CHANGED"]);
  });

  it("holds an unreadable CTP and leaves the cost blank", () => {
    const summary = oneLine(1, ["CTP", "", "SLP", "12.85"], ack("AC"));

    expect(summary.hold_codes).toEqual(["PRICE_UNREADABLE"]);
    expect(summary.lines[0]!.unit_cost_cents).toBeNull();
  });

  it("costs free copies at zero", () => {
    expect(oneLine(1, ack("AX")).lines[0]!.unit_cost_cents).toBe(0);
  });
});

describe("855 holds", () => {
  it("flags every credit-hold status", () => {
    for (const [code, status] of [["AH", "IA"], ["BH", "IB"], ["KH", "IR"]] as const) {
      const summary = oneLine(1, ack(code, { status }));

      expect(summary.lines[0]!.credit_hold).toBe(true);
      expect(codes(summary)).toContain("CREDIT_HOLD");
    }
  });

  it("holds quantities and totals that do not add up", () => {
    const totals = (...ctt: string[]) => summarize([...HEADER, po1(1), ack("AC"), ["CTT", ...ctt]]).hold_codes;

    expect(oneLine(5, ack("AC", { qty: 4 }), ack("BO", { qty: 2 })).hold_codes).toEqual(["ACK_EXCEEDS"]);
    expect(oneLine(1).hold_codes).toEqual(["NO_ACK"]);
    expect(totals("2", "1")).toEqual(["CTT01"]);
    expect(totals("1", "2")).toEqual(["CTT02"]);
  });

  it("warns when the currency is not CAD or USD", () => {
    const rows = [...HEADER.filter((row) => row[0] !== "CUR"), po1(1), ack("AC"), ["CTT", "1", "1"]];
    expect(codes(summarize(rows))).toEqual(["CUR"]);
  });

  it("holds a missing BAK or CTT, and a second order number, currency, party or price", () => {
    const rest = [po1(1), ack("AC"), ["CTT", "1", "1"]];
    const price = (list: string) => ["CTP", "", "SLP", list, "", "", "DIS", "0.6"];

    expect(summarize([...HEADER.slice(1), ...rest]).hold_codes).toContain("NO_BAK");
    expect(summarize([...HEADER, ...rest.slice(0, 2)]).hold_codes).toEqual(["NO_CTT"]);
    for (const row of [["BAK", "00", "AC", "PO-2002"], ["CUR", "BY", "USD"], ["N1", "ST", "Elsewhere", "15", VENDOR_SAN]])
      expect(summarize([...HEADER, row, ...rest]).hold_codes).toEqual([`${row[0]}_REPEATED`]);
    expect(oneLine(1, price("20.00"), price("30.00"), ack("AC")).hold_codes).toEqual(["CTP_REPEATED"]);
  });

  it("holds a follow-up acknowledgement so restated quantities are not added twice", () => {
    for (const kind of [["04", "AC"], ["00", "AE"]]) {
      const bak = ["BAK", ...kind, "PO-1001", "20260115"];
      expect(summarize([bak, ...HEADER.slice(1), po1(1), ack("AC"), ["CTT", "1", "1"]]).hold_codes).toEqual(["CHANGE_855"]);
    }
  });

  it("holds a line for another order, naming two books or not counted in single copies", () => {
    const hold = (line: string[]) => summarize([...HEADER, line, ack("AC"), ["CTT", "1", "1"]]).hold_codes;

    expect(hold([...po1(1), "PO", "PO-2002"])).toEqual(["MULTI_PO"]);
    expect(hold([...po1(1), "EN", OTHER])).toEqual(["ID_CONFLICT"]);
    expect(hold(["PO1", "1", "1", "BX", "10.00", "NT", "EN", BOOK])).toEqual(["UNIT"]);
    expect(oneLine(1, ack("AC").map((v) => (v === "UN" ? "BX" : v))).hold_codes).toEqual(["UNIT"]);
  });

  it("accepts 2,000 lines and stops at 2,000 on line 2,001 with TOO_MANY_LINES", () => {
    const isbn = (n: number) => {
      const body = `978${String(n).padStart(9, "0")}`;
      const sum = [...body].reduce((acc, ch, i) => acc + Number(ch) * (i % 2 === 0 ? 1 : 3), 0);
      return `${body}${(10 - (sum % 10)) % 10}`;
    };
    const makeLines = (count: number) =>
      Array.from({ length: count }, (_, i) => [
        ["PO1", String(i + 1), "1", "UN", "10.00", "NT", "EN", isbn(i + 1)],
        ack("AC"),
      ]).flat();

    const exactPoa = parse([...HEADER, ...makeLines(2000), ["CTT", "2000", "2000"]]);
    expect(exactPoa.lines).toHaveLength(2000);
    expect(exactPoa.findings).toEqual([]);
    const exactSummary = summarize855(exactPoa);
    expect(exactSummary.held).toBe(false);
    expect(exactSummary.counts.shipping).toBe(2000);

    const extraLine = ["PO1", "2001", "1", "BX", "10.00", "NT", "EN", "invalid"];
    const overPoa = parse([...HEADER, ...makeLines(2000), extraLine, ack("AC"), ["CTT", "2001", "2001"]]);
    expect(overPoa.po_number).toBe("PO-1001");
    expect(overPoa.lines).toHaveLength(2000);
    expect(overPoa.ctt_lines).toBeNull();
    expect(overPoa.ctt_units).toBeNull();
    expect(overPoa.findings.map((f) => [f.severity, f.code])).toEqual([["error", "TOO_MANY_LINES"]]);
    expect(overPoa.findings[0]!.offset).not.toBeNull();

    const overSummary = summarize855(overPoa);
    expect(overSummary.held).toBe(true);
    expect(overSummary.hold_codes).toEqual(["TOO_MANY_LINES"]);
    expect(overSummary.issues[0]!.message).toContain("lines after 2000 were not read");
    expect(overSummary.lines).toHaveLength(2000);
    expect(overSummary.declared_lines).toBeNull();
    expect(overSummary.declared_units).toBeNull();

    const badLines = Array.from({ length: 2000 }, (_, i) => [
      ["PO1", String(i + 1), "1", "BX", "10.00", "NT", "EN", isbn(i + 1)],
      ack("AC"),
    ]).flat();
    const floodedSummary = summarize855(parse([...HEADER, ...badLines, extraLine, ack("AC"), ["CTT", "2001", "2001"]]));
    expect(floodedSummary.held).toBe(true);
    expect(floodedSummary.issues).toHaveLength(200);
    expect(floodedSummary.issues.at(-1)).toMatchObject({ severity: "error", code: "TOO_MANY_ISSUES" });
    expect(floodedSummary.hold_codes).toContain("TOO_MANY_LINES");
  });
});

describe("855 addressing", () => {
  const body = [...HEADER, po1(1), ack("AC"), ["CTT", "1", "1"]];
  const expected = { mailbox_id: OUR_MAILBOX, environment: "sandbox" as const };

  it("accepts only our mailbox, the agreed sender qualifier and an acknowledgement group", () => {
    const ic = interchange(body);

    expect(check855Envelope(ic, expected)).toEqual([]);
    expect(check855Envelope(ic, { ...expected, mailbox_id: "S3000030" }))
      .toContain("addressed to S1000012, not our mailbox S3000030");
    expect(check855Envelope({ ...ic, sender_qualifier: "01" }, expected)).toHaveLength(1);
    expect(check855Envelope({ ...ic, sender_qualifier: "01" }, { ...expected, qualifier: "01" })).toEqual([]);
    expect(check855Envelope(interchange(body, { functionalId: "PO" }), expected)).toHaveLength(1);
    expect(check855Envelope({ ...ic, sender_id: "S3000030" }, expected)).toHaveLength(1);
    expect(check855Envelope({ ...ic, groups: [] }, expected)).toHaveLength(1);
  });

  it("takes test and live files in the sandbox and only live files in production", () => {
    const test = interchange(body);
    const live = interchange(body, { usage: "P" });
    const production = { ...expected, environment: "production" as const };

    expect(check855Envelope(test, expected)).toEqual([]);
    expect(check855Envelope(live, expected)).toEqual([]);
    expect(check855Envelope(live, production)).toEqual([]);
    expect(check855Envelope(test, production)).toEqual(["ISA15 is T, not P"]);
  });

  it("requires our SAN as buyer and a different valid SAN as vendor", () => {
    const poa = parse(body);
    const check = (role: string, id: string) =>
      check855Parties({ ...poa, parties: { ...poa.parties, [role]: { ...poa.parties[role]!, id } } }, { san: OUR_SAN });

    expect(check855Parties(poa, { san: OUR_SAN })).toEqual([]);
    expect(check("BT", VENDOR_SAN)).toHaveLength(1);
    expect(check("ST", VENDOR_SAN)).toHaveLength(1);
    expect(check("VN", OUR_SAN)).toHaveLength(1);
    expect(check("VN", "2000025")).toHaveLength(1);
  });
});
