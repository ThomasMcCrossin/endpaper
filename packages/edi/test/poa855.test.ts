import { describe, expect, it } from "vitest";
import {
  bytesToLatin1,
  CBISAC_ACK_CODES,
  CBISAC_DRAFT_ACK_CODES,
  CREDIT_HOLD_CODES,
  check855Envelope,
  check855Parties,
  parse855,
  parseX12,
  renderX12,
  summarize855,
  type Edi855,
  type Edi855Summary,
  type X12Finding,
  type X12Interchange,
  type X12Transaction,
} from "../src/index.ts";

const DATE = "20260115";
const PO = "PO-1001";
const ISBN_A = "9780000000019";
const ISBN_B = "9780000000026";
const ISBN_C = "9780000000033";
const ISBN10_B = "0000000027";
const BUYER_SAN = "1000012";
const BUYER_MAILBOX = "S1000012";
const VENDOR_SAN = "2000024";
const VENDOR_MAILBOX = "S2000024";

interface AckSpec {
  code?: string;
  status?: string;
  qty?: string;
  uom?: string;
  dateQual?: string;
  date?: string;
  sub?: { wire: string; id: string };
  list?: [string, string];
}

function ackRow(spec: AckSpec = {}): string[] {
  const { code = "AC", status = "IA", qty = "1", uom = "UN", dateQual = "", date = "", sub, list = ["BI", "ACK"] } = spec;
  const row = new Array<string>(30).fill("");
  row[0] = "ACK";
  row[1] = status;
  row[2] = qty;
  row[3] = uom;
  row[4] = dateQual;
  row[5] = date;
  if (sub) {
    row[7] = sub.wire;
    row[8] = sub.id;
  }
  row[27] = list[0];
  row[28] = list[1];
  row[29] = code;
  return row;
}

function header(): string[][] {
  return [
    ["BAK", "00", "AC", PO, DATE, "", "REF-1", "", "DOC-1", DATE],
    ["CUR", "BY", "CAD"],
    ["N1", "BT", "Northern Leaf Books", "15", BUYER_SAN],
    ["N1", "ST", "Northern Leaf Books", "15", BUYER_SAN],
    ["N1", "VN", "Maple Book Distribution", "15", VENDOR_SAN],
  ];
}

function po1Row(lineNo = 1, qty = 1, uom = "UN", price = "10.00", qualifier = "NT", isbn = ISBN_A): string[] {
  return ["PO1", String(lineNo), String(qty), uom, price, qualifier, "EN", isbn];
}

function oneLineRows(): string[][] {
  return [...header(), po1Row(), ackRow({ code: "AC", status: "IA", qty: "1" }), ["CTT", "1", "1"]];
}

function renderRows(rows: string[][], env: { usage?: "T" | "P"; functional_id?: string; sender_id?: string; receiver_id?: string } = {}): string {
  return renderX12({
    sender_id: env.sender_id ?? VENDOR_MAILBOX,
    receiver_id: env.receiver_id ?? BUYER_MAILBOX,
    isa13: 1001,
    gs06: 1001,
    usage: env.usage ?? "T",
    date: DATE,
    time: "1030",
    functional_id: env.functional_id ?? "PR",
    transaction: { st01: "855", st02: "0001", body: rows },
  });
}

function txFromRows(rows: string[][]): X12Transaction {
  const parsed = parseX12(renderRows(rows));
  expect(parsed.ok, JSON.stringify(parsed.findings)).toBe(true);
  const tx = parsed.interchanges[0]!.groups[0]!.transactions[0]!;
  return tx;
}

function poaFromRows(rows: string[][]): Edi855 {
  return parse855(txFromRows(rows));
}

function summaryFromRows(rows: string[][]): Edi855Summary {
  return summarize855(poaFromRows(rows));
}

function findingCodes(findings: X12Finding[]): string[] {
  return findings.map((finding) => finding.code);
}

function issueCodes(summary: Edi855Summary): string[] {
  return summary.issues.map((issue) => issue.code);
}

function envelope(env: { usage?: "T" | "P"; functional_id?: string; sender_id?: string; receiver_id?: string } = {}): X12Interchange {
  const parsed = parseX12(renderRows(oneLineRows(), env));
  expect(parsed.ok, JSON.stringify(parsed.findings)).toBe(true);
  return parsed.interchanges[0]!;
}

function latin1Utf8(value: string): string {
  return bytesToLatin1(new TextEncoder().encode(value));
}

describe("CBISAC ACK code catalog", () => {
  it("holds 54 v3.5 codes with representative effects across all four outcomes", () => {
    expect(CBISAC_ACK_CODES.size).toBe(54);

    expect(CBISAC_ACK_CODES.get("AC")).toMatchObject({ effect: "shipping", meaning: "Will ship" });
    expect(CBISAC_ACK_CODES.get("AN")).toMatchObject({ effect: "shipping", simple: "AC" });
    expect(CBISAC_ACK_CODES.get("AX")).toMatchObject({ effect: "shipping", simple: "AC" });

    expect(CBISAC_ACK_CODES.get("BA")).toMatchObject({ effect: "backordered" });
    expect(CBISAC_ACK_CODES.get("BO")).toMatchObject({ effect: "backordered", simple: "BO" });
    expect(CBISAC_ACK_CODES.get("BR")).toMatchObject({ effect: "backordered" });

    expect(CBISAC_ACK_CODES.get("CA")).toMatchObject({ effect: "cancelled" });
    expect(CBISAC_ACK_CODES.get("IR")).toMatchObject({ effect: "cancelled" });
    expect(CBISAC_ACK_CODES.get("KP")).toMatchObject({ effect: "cancelled", simple: "OP" });

    expect(CBISAC_ACK_CODES.get("WI")).toMatchObject({ effect: "separate", meaning: "Sent on its own, and can't be returned" });
  });

  it("lists the three credit-hold codes and the two v3.6 draft codes separately", () => {
    expect([...CREDIT_HOLD_CODES]).toEqual(["AH", "BH", "KH"]);
    for (const code of CREDIT_HOLD_CODES) {
      expect(CBISAC_ACK_CODES.has(code), code).toBe(true);
    }

    expect([...CBISAC_DRAFT_ACK_CODES.keys()].sort()).toEqual(["MB", "MC"]);
    expect(CBISAC_DRAFT_ACK_CODES.get("MB")).toContain("v3.6 draft");
    expect(CBISAC_DRAFT_ACK_CODES.get("MC")).toContain("v3.6 draft");
    expect(CBISAC_ACK_CODES.has("MB")).toBe(false);
    expect(CBISAC_ACK_CODES.has("MC")).toBe(false);
  });
});

describe("parse855 and summarize855", () => {
  it("summarizes a clean multi-line acknowledgement with shipping, backorder and schedule dates", () => {
    const rows: string[][] = [
      ...header(),
      po1Row(1, 3, "UN", "12.85", "NT", ISBN_A),
      ackRow({ code: "AC", status: "IA", qty: "3", dateQual: "067", date: "20260201" }),
      ["SCH", "3", "UN", "", "WH1", "068", "20260205"],
      po1Row(2, 2, "UN", "9.99", "NT", ISBN_B),
      ackRow({ code: "BO", status: "IA", qty: "2", dateQual: "067", date: "20260210" }),
      po1Row(3, 1, "UN", "7.50", "NT", ISBN_C),
      ackRow({ code: "CA", status: "IR", qty: "1" }),
      ["CTT", "3", "6"],
    ];

    const poa = poaFromRows(rows);
    expect(poa.findings).toEqual([]);
    expect(poa.po_number).toBe(PO);
    expect(poa.purpose).toBe("00");
    expect(poa.ack_type).toBe("AC");
    expect(poa.currency).toBe("CAD");
    expect(poa.lines).toHaveLength(3);
    expect(poa.lines[0]!.isbn13).toBe(ISBN_A);
    expect(poa.lines[0]!.schedules[0]).toMatchObject({ qty: 3, uom: "UN", ship_from: "WH1", date_qualifier: "068", date: "20260205" });

    const summary = summarize855(poa);
    expect(summary.held).toBe(false);
    expect(summary.hold_codes).toEqual([]);
    expect(summary.counts).toEqual({ ordered: 6, shipping: 3, backordered: 2, cancelled: 1, separate: 0, substituted: 0 });
    expect(summary.lines[0]!.qty_shipping).toBe(3);
    expect(summary.lines[1]!.qty_backordered).toBe(2);
    expect(summary.lines[2]!.qty_cancelled).toBe(1);
    expect(summary.lines[0]!.dates).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "ACK", kind: "delivery", date: "2026-02-01", qty: 3, code: "AC" }),
      expect.objectContaining({ source: "SCH", kind: "ship", date: "2026-02-05", qty: 3 }),
    ]));
    expect(summary.lines[0]!.unit_cost_cents).toBe(1285);
    expect(issueCodes(summary)).toContain("STATUS");
  });

  it("normalizes CBISAC substitute qualifiers and excludes substitutes from shipping", () => {
    const rows: string[][] = [
      ...header(),
      po1Row(1, 1, "UN", "12.85", "NT", ISBN_A),
      ackRow({ code: "IS", status: "IA", qty: "1", sub: { wire: "AI", id: ISBN10_B } }),
      po1Row(2, 1, "UN", "12.85", "NT", ISBN_B),
      ackRow({ code: "AN", status: "IA", qty: "1", sub: { wire: "RR", id: ISBN_C } }),
      po1Row(3, 1, "UN", "12.85", "NT", ISBN_C),
      ackRow({ code: "BC", status: "IA", qty: "1", sub: { wire: "SR", id: `0${ISBN_B}` } }),
      ["CTT", "3", "3"],
    ];

    const poa = poaFromRows(rows);
    expect(poa.findings).toEqual([]);
    expect(poa.lines[0]!.acks[0]!.substitutes[0]).toEqual({ qualifier: "IB", wire: "AI", id: ISBN10_B });
    expect(poa.lines[1]!.acks[0]!.substitutes[0]).toEqual({ qualifier: "EN", wire: "RR", id: ISBN_C });
    expect(poa.lines[2]!.acks[0]!.substitutes[0]).toEqual({ qualifier: "UK", wire: "SR", id: `0${ISBN_B}` });

    const summary = summarize855(poa);
    expect(summary.held).toBe(false);
    expect(summary.counts).toEqual({ ordered: 3, shipping: 0, backordered: 0, cancelled: 3, separate: 0, substituted: 3 });
    for (const [index, isbn, code] of [[0, ISBN_B, "IS"], [1, ISBN_C, "AN"], [2, ISBN_B, "BC"]] as const) {
      expect(summary.lines[index]!.qty_shipping).toBe(0);
      expect(summary.lines[index]!.qty_backordered).toBe(0);
      expect(summary.lines[index]!.qty_substituted).toBe(1);
      expect(summary.lines[index]!.qty_cancelled).toBe(1);
      expect(summary.lines[index]!.substitute_isbns).toEqual([isbn]);
      expect(summary.lines[index]!.substitution_codes).toEqual([code]);
    }
    expect(summary.issues.filter((issue) => issue.code === "SUBSTITUTION")).toHaveLength(3);
  });

  it("prefers the CTP current price with exact half-up rounding over PO1 net", () => {
    const rows: string[][] = [
      ...header(),
      po1Row(1, 1, "UN", "10.00", "NT", ISBN_A),
      ["CTP", "", "SLP", "12.85", "", "", "DIS", "0.7"],
      ackRow({ code: "AC", status: "IA", qty: "1" }),
      ["CTT", "1", "1"],
    ];

    const summary = summaryFromRows(rows);
    expect(summary.held).toBe(false);
    const line = summary.lines[0]!;
    expect(line.original_net_cents).toBe(1000);
    expect(line.list_cents).toBe(1285);
    expect(line.current_net_cents).toBe(900);
    expect(line.unit_cost_cents).toBe(900);
    expect(line.discount_percent).toBe(30);
    expect(line.price_unreadable).toBe(false);
    expect(issueCodes(summary)).toContain("PRICE_CHANGED");
  });

  it("holds with PRICE_UNREADABLE when CTP is incomplete or unreadable and never falls back to PO1 net", () => {
    const incomplete = summaryFromRows([
      ...header(),
      po1Row(1, 1, "UN", "10.00", "NT", ISBN_A),
      ["CTP", "", "SLP", "12.85"],
      ackRow({ code: "AC", status: "IA", qty: "1" }),
      ["CTT", "1", "1"],
    ]);
    expect(incomplete.held).toBe(true);
    expect(incomplete.hold_codes).toContain("PRICE_UNREADABLE");
    expect(incomplete.lines[0]!.price_unreadable).toBe(true);
    expect(incomplete.lines[0]!.original_net_cents).toBe(1000);
    expect(incomplete.lines[0]!.list_cents).toBeNull();
    expect(incomplete.lines[0]!.current_net_cents).toBeNull();
    expect(incomplete.lines[0]!.unit_cost_cents).toBeNull();

    const unreadable = summaryFromRows([
      ...header(),
      po1Row(1, 1, "UN", "10.00", "NT", ISBN_A),
      ["CTP", "", "SLP", "12.855", "", "", "DIS", "0.7"],
      ackRow({ code: "AC", status: "IA", qty: "1" }),
      ["CTT", "1", "1"],
    ]);
    expect(unreadable.held).toBe(true);
    expect(unreadable.hold_codes).toContain("PRICE_UNREADABLE");
    expect(unreadable.lines[0]!.price_unreadable).toBe(true);
    expect(unreadable.lines[0]!.unit_cost_cents).toBeNull();
    expect(issueCodes(unreadable)).toContain("PRICE_UNREADABLE");
  });

  it("costs an all-free AX line at $0.00 and raises a FREE warning", () => {
    const rows: string[][] = [
      ...header(),
      po1Row(1, 1, "UN", "10.00", "NT", ISBN_A),
      ackRow({ code: "AX", status: "IA", qty: "1" }),
      ["CTT", "1", "1"],
    ];

    const summary = summaryFromRows(rows);
    expect(summary.held).toBe(false);
    const line = summary.lines[0]!;
    expect(line.free).toBe(true);
    expect(line.free_qty).toBe(1);
    expect(line.unit_cost_cents).toBe(0);
    expect(line.current_net_cents).toBeNull();
    expect(issueCodes(summary)).toContain("FREE");
  });

  it("flags credit-hold codes AH, BH and KH with credit_hold and CREDIT_HOLD", () => {
    const rows: string[][] = [
      ...header(),
      po1Row(1, 1, "UN", "10.00", "NT", ISBN_A),
      ackRow({ code: "AH", status: "IA", qty: "1" }),
      po1Row(2, 1, "UN", "10.00", "NT", ISBN_B),
      ackRow({ code: "BH", status: "IA", qty: "1" }),
      po1Row(3, 1, "UN", "10.00", "NT", ISBN_C),
      ackRow({ code: "KH", status: "IR", qty: "1" }),
      ["CTT", "3", "3"],
    ];

    const summary = summaryFromRows(rows);
    expect(summary.held).toBe(false);
    expect(summary.counts).toMatchObject({ shipping: 1, backordered: 1, cancelled: 1 });
    for (const [index, code] of ["AH", "BH", "KH"].entries()) {
      expect(summary.lines[index]!.credit_hold).toBe(true);
      expect(summary.lines[index]!.credit_hold_codes).toEqual([code]);
    }
    const creditIssues = summary.issues.filter((issue) => issue.code === "CREDIT_HOLD");
    expect(creditIssues).toHaveLength(3);
    expect(creditIssues[0]!.message).toContain("credit hold");
  });

  it("holds an unknown ACK29 code instead of guessing an effect", () => {
    const poa = poaFromRows([
      ...header(),
      po1Row(),
      ackRow({ code: "ZZ", status: "IA", qty: "1" }),
      ["CTT", "1", "1"],
    ]);
    expect(findingCodes(poa.findings)).toContain("UNKNOWN_ACK29");
    expect(poa.lines[0]!.acks[0]).toMatchObject({ code: "ZZ", meaning: null, effect: null });

    const summary = summarize855(poa);
    expect(summary.held).toBe(true);
    expect(summary.hold_codes).toContain("UNKNOWN_ACK29");
    expect(summary.counts).toMatchObject({ ordered: 1, shipping: 0, backordered: 0, cancelled: 0 });
    expect(summary.lines[0]!.statuses[0]).toMatchObject({ known: false, draft: false, unknown: true, effect: null, meaning: null });
  });

  it.each(["MB", "MC"])("holds the v3.6 draft ACK29 code %s", (code) => {
    const poa = poaFromRows([
      ...header(),
      po1Row(),
      ackRow({ code, status: "IA", qty: "1" }),
      ["CTT", "1", "1"],
    ]);
    expect(poa.lines[0]!.acks[0]).toMatchObject({ code, cbisac: true, effect: null, meaning: CBISAC_DRAFT_ACK_CODES.get(code) ?? null });

    const summary = summarize855(poa);
    expect(summary.held).toBe(true);
    expect(summary.hold_codes).toContain("UNKNOWN_ACK29");
    expect(summary.lines[0]!.statuses[0]).toMatchObject({ known: false, draft: true, unknown: false, effect: null });
    const draftIssue = summary.issues.find((issue) => issue.code === "UNKNOWN_ACK29");
    expect(draftIssue?.message).toContain("v3.6 draft");
  });

  it("holds a known code sent under a non-BI/ACK list without applying its CBISAC meaning", () => {
    const poa = poaFromRows([
      ...header(),
      po1Row(),
      ackRow({ code: "AC", status: "IA", qty: "1", list: ["PO", "850"] }),
      ["CTT", "1", "1"],
    ]);
    expect(findingCodes(poa.findings)).toContain("ACK_LIST");
    expect(poa.lines[0]!.acks[0]).toMatchObject({ code: "AC", cbisac: false, list: "PO/850", meaning: null, effect: null });

    const summary = summarize855(poa);
    expect(summary.held).toBe(true);
    expect(summary.hold_codes).toContain("ACK_LIST");
    expect(summary.counts).toMatchObject({ ordered: 1, shipping: 0 });
    expect(summary.lines[0]!.statuses[0]).toMatchObject({ cbisac: false, list: "PO/850", effect: null, meaning: null });
  });

  it.each([
    { purpose: "04", ackType: "AC", label: "change purpose BAK01=04" },
    { purpose: "00", ackType: "AE", label: "exception BAK02=AE" },
  ])("holds a follow-up or exception acknowledgement ($label)", ({ purpose, ackType }) => {
    const rows = oneLineRows();
    rows[0] = ["BAK", purpose, ackType, PO, DATE, "", "REF-1", "", "DOC-1", DATE];
    const summary = summaryFromRows(rows);
    expect(summary.purpose).toBe(purpose);
    expect(summary.ack_type).toBe(ackType);
    expect(summary.held).toBe(true);
    expect(summary.hold_codes).toContain("CHANGE_855");
    expect(issueCodes(summary)).toContain("CHANGE_855");
  });

  describe("structural guards", () => {
    it("holds repeated BAK, CUR, N1, CTP and CTT segments", () => {
      const repeatedBak = poaFromRows([
        ...header(),
        ["BAK", "00", "AC", "PO-2002", DATE],
        po1Row(),
        ackRow(),
        ["CTT", "1", "1"],
      ]);
      expect(findingCodes(repeatedBak.findings)).toContain("BAK_REPEATED");
      expect(summarize855(repeatedBak).held).toBe(true);

      const repeatedCur = poaFromRows([
        ...header(),
        ["CUR", "BY", "USD"],
        po1Row(),
        ackRow(),
        ["CTT", "1", "1"],
      ]);
      expect(findingCodes(repeatedCur.findings)).toContain("CUR_REPEATED");
      expect(summarize855(repeatedCur).held).toBe(true);

      const repeatedN1 = poaFromRows([
        ...header(),
        ["N1", "BT", "Second Name", "15", VENDOR_SAN],
        po1Row(),
        ackRow(),
        ["CTT", "1", "1"],
      ]);
      expect(findingCodes(repeatedN1.findings)).toContain("N1_REPEATED");
      expect(summarize855(repeatedN1).held).toBe(true);

      const repeatedCtp = poaFromRows([
        ...header(),
        po1Row(),
        ["CTP", "", "SLP", "12.85", "", "", "DIS", "0.7"],
        ["CTP", "", "SLP", "13.00", "", "", "DIS", "0.7"],
        ackRow(),
        ["CTT", "1", "1"],
      ]);
      expect(findingCodes(repeatedCtp.findings)).toContain("CTP_REPEATED");
      expect(summarize855(repeatedCtp).held).toBe(true);

      const repeatedCtt = poaFromRows([
        ...header(),
        po1Row(),
        ackRow(),
        ["CTT", "1", "1"],
        ["CTT", "1", "1"],
      ]);
      expect(findingCodes(repeatedCtt.findings)).toContain("CTT_REPEATED");
      expect(summarize855(repeatedCtt).held).toBe(true);
    });

    it("holds missing BAK, CTT or purchase order number", () => {
      const noBakRows = oneLineRows();
      noBakRows.shift();
      const noBak = poaFromRows(noBakRows);
      expect(findingCodes(noBak.findings)).toContain("NO_BAK");
      expect(summarize855(noBak).held).toBe(true);

      const noCtt = poaFromRows([...header(), po1Row(), ackRow()]);
      expect(findingCodes(noCtt.findings)).toContain("NO_CTT");
      expect(summarize855(noCtt).held).toBe(true);

      const noPoRows = oneLineRows();
      noPoRows[0] = ["BAK", "00", "AC", "", DATE, "", "REF-1", "", "DOC-1", DATE];
      const noPo = poaFromRows(noPoRows);
      expect(findingCodes(noPo.findings)).toContain("NO_PO");
      const noPoSummary = summarize855(noPo);
      expect(noPoSummary.held).toBe(true);
      expect(noPoSummary.hold_codes).toContain("NO_PO");
    });

    it("holds an invalid unit of measure on PO1, ACK or SCH", () => {
      const badPo1 = poaFromRows([
        ...header(),
        po1Row(1, 1, "BX"),
        ackRow(),
        ["CTT", "1", "1"],
      ]);
      expect(findingCodes(badPo1.findings)).toContain("UNIT");
      expect(summarize855(badPo1).held).toBe(true);

      const badAck = poaFromRows([
        ...header(),
        po1Row(),
        ackRow({ uom: "BX" }),
        ["CTT", "1", "1"],
      ]);
      expect(findingCodes(badAck.findings)).toContain("UNIT");
      expect(summarize855(badAck).held).toBe(true);

      const badSch = poaFromRows([
        ...header(),
        po1Row(),
        ackRow(),
        ["SCH", "1", "BX", "", "WH1", "068", "20260205"],
        ["CTT", "1", "1"],
      ]);
      expect(findingCodes(badSch.findings)).toContain("UNIT");
      expect(summarize855(badSch).held).toBe(true);
    });

    it("holds conflicting ISBNs on one PO1 line", () => {
      const rows: string[][] = [
        ...header(),
        ["PO1", "1", "1", "UN", "10.00", "NT", "EN", ISBN_A, "EN", ISBN_B],
        ackRow(),
        ["CTT", "1", "1"],
      ];
      const poa = poaFromRows(rows);
      expect(findingCodes(poa.findings)).toContain("ID_CONFLICT");
      expect(poa.lines[0]!.isbn13).toBeNull();
      expect(summarize855(poa).held).toBe(true);
    });
  });

  it("decodes UTF-8 PID and N1 text without warnings", () => {
    const ascii = renderRows([
      ...header().map((row) => row[1] === "BT" || row[1] === "ST" ? ["N1", row[1], "XNAME", "15", row[4]!] : row),
      po1Row(),
      ["PID", "F", "", "", "", "XTITLE"],
      ackRow(),
      ["CTT", "1", "1"],
    ]);
    const raw = ascii.replaceAll("XNAME", latin1Utf8("LIBRAIRIE CAFÉ")).replace("XTITLE", latin1Utf8("CAFÉ DU NORD"));
    const parsed = parseX12(Uint8Array.from(raw, (c) => c.charCodeAt(0)));
    expect(parsed.ok, JSON.stringify(parsed.findings)).toBe(true);
    const poa = parse855(parsed.interchanges[0]!.groups[0]!.transactions[0]!);
    expect(findingCodes(poa.findings)).not.toContain("TEXT_ENCODING");
    expect(poa.parties.BT!.name).toBe("LIBRAIRIE CAFÉ");
    expect(poa.parties.ST!.name).toBe("LIBRAIRIE CAFÉ");
    expect(poa.lines[0]!.description).toBe("CAFÉ DU NORD");
    expect(poa.lines[0]!.segments.some((segment) => segment.includes("CAFÉ DU NORD"))).toBe(true);
    expect(summarize855(poa).held).toBe(false);
  });

  it("raises TEXT_ENCODING for invalid UTF-8 without shifting segment byte offsets", () => {
    const ascii = renderRows([
      ...header(),
      po1Row(),
      ["PID", "F", "", "", "", "XTITLE"],
      ackRow(),
      ["CTT", "1", "1"],
    ]);
    const badBytes = new Uint8Array([0x43, 0x41, 0x46, 0xc3, 0x28]);
    const raw = ascii.replace("XTITLE", bytesToLatin1(badBytes));
    const wireBytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
    const parsed = parseX12(wireBytes);
    expect(parsed.ok, JSON.stringify(parsed.findings)).toBe(true);
    const tx = parsed.interchanges[0]!.groups[0]!.transactions[0]!;
    expect(tx.segments.find((seg) => seg.id === "PID")!.start).toBe(raw.indexOf("PID*"));
    expect(tx.segments.find((seg) => seg.id === "ACK")!.start).toBe(raw.indexOf("ACK*"));
    expect(tx.segments.find((seg) => seg.id === "CTT")!.start).toBe(raw.indexOf("CTT*"));
    expect(tx.segments.find((seg) => seg.id === "SE")!.start).toBe(raw.indexOf("SE*"));

    const poa = parse855(tx);
    const encoding = poa.findings.find((finding) => finding.code === "TEXT_ENCODING");
    expect(encoding).toMatchObject({ severity: "warning", offset: null });
    expect(poa.lines[0]!.description).toBe(bytesToLatin1(badBytes));
    expect(poa.lines[0]!.description).not.toContain("\ufffd");
    expect(issueCodes(summarize855(poa))).toContain("TEXT_ENCODING");
  });
});

describe("check855Envelope", () => {
  it("accepts sandbox T and P, and production P but not T", () => {
    expect(check855Envelope(envelope({ usage: "T" }), { mailbox_id: BUYER_MAILBOX, environment: "sandbox" })).toEqual([]);
    expect(check855Envelope(envelope({ usage: "P" }), { mailbox_id: BUYER_MAILBOX, environment: "sandbox" })).toEqual([]);
    expect(check855Envelope(envelope({ usage: "P" }), { mailbox_id: BUYER_MAILBOX, environment: "production" })).toEqual([]);

    const prodTest = check855Envelope(envelope({ usage: "T" }), { mailbox_id: BUYER_MAILBOX, environment: "production" });
    expect(prodTest.some((message) => message.includes("ISA15 is T, not P"))).toBe(true);
  });

  it("rejects a wrong mailbox, wrong GS01, own mailbox as sender and multiple groups", () => {
    const wrongMailbox = check855Envelope(envelope({ receiver_id: "S3000030" }), { mailbox_id: BUYER_MAILBOX, environment: "sandbox" });
    expect(wrongMailbox.some((message) => message.includes(`addressed to S3000030, not our mailbox ${BUYER_MAILBOX}`))).toBe(true);

    const wrongGs01 = check855Envelope(envelope({ functional_id: "PO" }), { mailbox_id: BUYER_MAILBOX, environment: "sandbox" });
    expect(wrongGs01.some((message) => message.includes("GS01 is PO, not PR"))).toBe(true);

    const ownSender = check855Envelope(
      envelope({ sender_id: BUYER_MAILBOX, receiver_id: BUYER_MAILBOX }),
      { mailbox_id: BUYER_MAILBOX, environment: "sandbox" },
    );
    expect(ownSender).toContain("sent from our own mailbox");

    const ic = envelope();
    const multiple = check855Envelope({ ...ic, groups: [ic.groups[0]!, ic.groups[0]!] }, { mailbox_id: BUYER_MAILBOX, environment: "sandbox" });
    expect(multiple.some((message) => message.includes("carries 2 groups, not one"))).toBe(true);
  });
});

describe("check855Envelope qualifiers", () => {
  const expected = { mailbox_id: BUYER_MAILBOX, environment: "sandbox" as const };

  it("takes the sender's own qualifier, ZZ unless told otherwise", () => {
    const ic = { ...envelope(), sender_qualifier: "01" };
    expect(check855Envelope(ic, { ...expected, qualifier: "01" })).toEqual([]);
    expect(check855Envelope(ic, expected)).toEqual([expect.stringContaining("01/ZZ, not ZZ/ZZ")]);
    expect(check855Envelope(envelope(), { ...expected, qualifier: "01" })).toEqual([expect.stringContaining("not 01/ZZ")]);
    // Ours stays ZZ: that is how the store sends.
    expect(check855Envelope({ ...ic, receiver_qualifier: "01" }, { ...expected, qualifier: "01" })).toHaveLength(1);
  });
});

describe("check855Parties", () => {
  it("accepts BT and ST as our SAN and VN as a different valid vendor SAN", () => {
    const poa = poaFromRows(oneLineRows());
    expect(check855Parties(poa, { san: BUYER_SAN })).toEqual([]);
  });

  it("rejects missing roles, wrong SANs and an invalid or own vendor SAN", () => {
    const poa = poaFromRows(oneLineRows());
    const expectParties = (parties: Edi855["parties"], expected: string) => {
      const errors = check855Parties({ ...poa, parties }, { san: BUYER_SAN });
      expect(errors.some((message) => message.includes(expected)), JSON.stringify(errors)).toBe(true);
    };

    const withoutBt = { ...poa.parties };
    delete withoutBt.BT;
    expectParties(withoutBt, "no N1 BT");

    const withoutVn = { ...poa.parties };
    delete withoutVn.VN;
    expectParties(withoutVn, "no N1 VN (vendor)");

    expectParties({ ...poa.parties, BT: { ...poa.parties.BT!, id: VENDOR_SAN } }, `not our SAN ${BUYER_SAN}`);
    expectParties({ ...poa.parties, VN: { ...poa.parties.VN!, id: "2000025" } }, "not a vendor SAN");
    expectParties({ ...poa.parties, VN: { ...poa.parties.VN!, id: BUYER_SAN } }, "N1 VN names our own SAN");
  });
});
