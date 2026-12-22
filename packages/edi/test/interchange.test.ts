import { describe, expect, it } from "vitest";
import {
  acknowledgeGroup,
  build850Body,
  build997Body,
  check855Envelope,
  computeSscc18,
  correlate997,
  FUNCTIONAL_IDS,
  parseX12,
  render997,
  renderX12Group,
  sentGroups,
  stageInterchanges,
  type AckSegmentError,
  type Edi850Order,
  type FunctionalAckBody,
  type StagedGroup,
  type StagedTransaction,
  type X12Delimiters,
  type X12Group,
} from "../src/index.ts";

const STORE = { name: "Northern Leaf Books", san: "1000012", mailbox: "S1000012" };
const DISTRIBUTOR = { name: "Maple Book Distribution", san: "2000024", mailbox: "S2000024" };
const ISBNS = ["9780000000019", "9780000000026", "9780000000033"] as const;
const DATE = "20260115";
const TIME = "1030";
const SSCC = computeSscc18("10000120000000001");

const bytes = (wire: string): Uint8Array => new TextEncoder().encode(wire);

function ackRow(): string[] {
  const row = new Array<string>(30).fill("");
  row[0] = "ACK";
  row[1] = "IA";
  row[2] = "1";
  row[3] = "UN";
  row[27] = "BI";
  row[28] = "ACK";
  row[29] = "AC";
  return row;
}

function body855(po: string, isbn: string = ISBNS[0]): string[][] {
  return [
    ["BAK", "00", "AC", po, DATE, "", "REF-1", "", "DOC-1", DATE],
    ["CUR", "BY", "CAD"],
    ["N1", "BT", STORE.name, "15", STORE.san],
    ["N1", "ST", STORE.name, "15", STORE.san],
    ["N1", "VN", DISTRIBUTOR.name, "15", DISTRIBUTOR.san],
    ["PO1", "1", "1", "UN", "10.00", "NT", "EN", isbn],
    ackRow(),
    ["CTT", "1", "1"],
  ];
}

function body856(po: string, isbn: string = ISBNS[0], ref = "SHIP-1001", itemPo?: string): string[][] {
  const lin = ["LIN", "1", "EN", isbn];
  if (itemPo) lin.push("PO", itemPo);
  return [
    ["BSN", "00", ref, DATE, TIME, "0001"],
    ["DTM", "011", DATE],
    ["HL", "1", "", "S"],
    ["N1", "ST", STORE.name],
    ["N1", "SF", DISTRIBUTOR.name],
    ["HL", "2", "1", "O"],
    ["PRF", po, "", "", "20260110"],
    ["HL", "3", "2", "P"],
    ["MAN", "GM", SSCC],
    ["HL", "4", "3", "I"],
    lin,
    ["SN1", "", "3", "UN"],
    ["CTT", "4", "3"],
  ];
}

function body810(invoice: string, po: string, isbn: string = ISBNS[0], linePo?: string): string[][] {
  const it1 = ["IT1", "1", "2", "EA", "20.00", "NT", "EN", isbn];
  if (linePo) it1.push("PO", linePo);
  return [
    ["BIG", DATE, invoice, "", po],
    ["CUR", "BY", "CAD"],
    ["N1", "BT", STORE.name, "ZZ", STORE.mailbox],
    ["N1", "ST", STORE.name, "ZZ", STORE.san],
    ["N1", "VN", DISTRIBUTOR.name, "ZZ", DISTRIBUTOR.mailbox],
    ["ITD", "01", "3", "", "", "", "", "30"],
    ["DTM", "011", DATE],
    it1,
    ["CTP", "", "SLP", "25.00", "", "", "DIS", "0.80"],
    ["TDS", "4200"],
    ["TXI", "GS", "2.00"],
    ["CTT", "1", "2"],
  ];
}

function order850(po: string, isbn: string = ISBNS[0]): Edi850Order {
  return {
    po_number: po,
    order_date: DATE,
    currency: "CAD",
    backorder: "O",
    bill_to_san: STORE.san,
    ship_to_san: STORE.san,
    vendor_san: DISTRIBUTOR.san,
    lines: [{ isbn13: isbn, qty: 1, price_basis: "NT", unit_price_cents: 1000 }],
  };
}

interface GroupInput {
  from?: string;
  to?: string;
  isa13?: number;
  gs06?: number;
  functional_id: string;
  transactions: { st01: string; st02: string; body: string[][] }[];
  gs_sender?: string;
  gs_receiver?: string;
  delimiters?: X12Delimiters;
}

function groupWire(input: GroupInput): string {
  return renderX12Group({
    sender_id: input.from ?? DISTRIBUTOR.mailbox,
    receiver_id: input.to ?? STORE.mailbox,
    isa13: input.isa13 ?? 1001,
    gs06: input.gs06 ?? 1001,
    usage: "T",
    date: DATE,
    time: TIME,
    functional_id: input.functional_id,
    transactions: input.transactions,
    gs_sender: input.gs_sender,
    gs_receiver: input.gs_receiver,
    delimiters: input.delimiters,
  });
}

function segmentsOf(wire: string): string[] {
  return wire.split("\n").filter((line) => line !== "");
}

function stageOne(wire: string): StagedGroup {
  const staged = stageInterchanges(bytes(wire));
  expect(staged.groups).toHaveLength(1);
  return staged.groups[0]!;
}

function stageAck(wire: string): { group: StagedGroup; transaction: StagedTransaction } {
  const staged = stageInterchanges(bytes(wire));
  expect(staged.ok, JSON.stringify(staged.findings)).toBe(true);
  const group = staged.groups[0]!;
  return { group, transaction: group.transactions[0]! };
}

function sentWire(gs06 = 1001, st02s: string[] = ["0001"]): string {
  return groupWire({
    from: STORE.mailbox,
    to: DISTRIBUTOR.mailbox,
    functional_id: "PO",
    gs06,
    transactions: st02s.map((st02) => ({ st01: "850", st02, body: build850Body(order850(`PO-${st02}`)) })),
  });
}

function ackEnvelope(overrides: Partial<{ from: string; to: string; isa13: number; gs06: number }> = {}) {
  return {
    sender_id: overrides.from ?? DISTRIBUTOR.mailbox,
    receiver_id: overrides.to ?? STORE.mailbox,
    isa13: overrides.isa13 ?? 2001,
    gs06: overrides.gs06 ?? 2001,
    usage: "T" as const,
    date: DATE,
    time: TIME,
    st02: "0001",
  };
}

function stageRenderedAck(ack: FunctionalAckBody, overrides: Parameters<typeof ackEnvelope>[0] = {}) {
  const wire = render997(ackEnvelope(overrides), ack);
  return stageAck(wire);
}

describe("FUNCTIONAL_IDS", () => {
  it("maps every document type to its GS01 functional id", () => {
    expect(FUNCTIONAL_IDS).toEqual({ "850": "PO", "855": "PR", "856": "SH", "810": "IN", "997": "FA" });
  });
});

describe("stageInterchanges multi-transaction groups", () => {
  it("stages single-ST and multi-ST 855 groups with stable distinct keys and PO references", () => {
    const single = groupWire({
      functional_id: "PR",
      transactions: [{ st01: "855", st02: "0001", body: body855("PO-4000") }],
    });
    const singleStaged = stageOne(single);
    expect(singleStaged.transactions).toHaveLength(1);
    expect(singleStaged.transactions[0]).toMatchObject({
      key: `${DISTRIBUTOR.mailbox}/${STORE.mailbox}/000001001/PR/1001/0001`,
      interchange_control: "000001001",
      group_control: "1001",
      st01: "855",
      st02: "0001",
      po_references: ["PO-4000"],
      syntax_errors: [],
    });
    expect(singleStaged.transactions[0]!.document.type).toBe("855");

    const multi = groupWire({
      functional_id: "PR",
      transactions: [
        { st01: "855", st02: "0001", body: body855("PO-4001", ISBNS[0]) },
        { st01: "855", st02: "0002", body: body855("PO-4002", ISBNS[1]) },
        { st01: "855", st02: "0003", body: body855("PO-4003", ISBNS[2]) },
      ],
    });
    const staged = stageInterchanges(bytes(multi));
    expect(staged.ok).toBe(true);
    expect(staged.findings).toEqual([]);
    expect(staged.transactions).toHaveLength(3);
    expect(staged.transactions.map((tx) => tx.key)).toEqual([
      `${DISTRIBUTOR.mailbox}/${STORE.mailbox}/000001001/PR/1001/0001`,
      `${DISTRIBUTOR.mailbox}/${STORE.mailbox}/000001001/PR/1001/0002`,
      `${DISTRIBUTOR.mailbox}/${STORE.mailbox}/000001001/PR/1001/0003`,
    ]);
    expect(new Set(staged.transactions.map((tx) => tx.key)).size).toBe(3);
    expect(staged.transactions.map((tx) => tx.po_references)).toEqual([
      ["PO-4001"], ["PO-4002"], ["PO-4003"],
    ]);
    expect(staged.transactions.map((tx) => tx.syntax_errors)).toEqual([[], [], []]);

    const again = stageInterchanges(bytes(multi));
    expect(again.transactions.map((tx) => tx.key)).toEqual(staged.transactions.map((tx) => tx.key));
  });

  it("stages multi-ST 856 groups and collects node and item PO references", () => {
    const wire = groupWire({
      functional_id: "SH",
      transactions: [
        { st01: "856", st02: "0001", body: body856("PO-5001", ISBNS[0], "SHIP-1001") },
        { st01: "856", st02: "0002", body: body856("PO-5002", ISBNS[1], "SHIP-1002", "PO-5003") },
      ],
    });
    const staged = stageOne(wire);
    expect(staged.transactions).toHaveLength(2);
    expect(staged.transactions.map((tx) => tx.document.type)).toEqual(["856", "856"]);
    expect(staged.transactions.map((tx) => tx.po_references)).toEqual([
      ["PO-5001"], ["PO-5002", "PO-5003"],
    ]);
    expect(staged.transactions.map((tx) => tx.syntax_errors)).toEqual([[], []]);
  });

  it("stages multi-ST 810 groups with default and line PO references", () => {
    const wire = groupWire({
      functional_id: "IN",
      transactions: [
        { st01: "810", st02: "0001", body: body810("INV-6001", "PO-6001", ISBNS[0]) },
        { st01: "810", st02: "0002", body: body810("INV-6002", "PO-6002", ISBNS[1], "PO-6003") },
      ],
    });
    const staged = stageOne(wire);
    expect(staged.transactions).toHaveLength(2);
    expect(staged.transactions.map((tx) => tx.po_references)).toEqual([
      ["PO-6001"], ["PO-6002", "PO-6003"],
    ]);
    expect(staged.transactions.every((tx) => tx.document.type === "810")).toBe(true);
  });

  it("passes each interchange's own element delimiter to the 855 body parser", () => {
    const delimiters = { element: "|", component: ":", segment: "~" };
    const wire = groupWire({
      functional_id: "PR",
      delimiters,
      transactions: [{ st01: "855", st02: "0001", body: body855("PO-4100") }],
    });
    const staged = stageOne(wire);
    const document = staged.transactions[0]!.document;
    expect(document.type).toBe("855");
    if (document.type !== "855") throw new Error("expected 855");
    expect(document.value.findings).toEqual([]);
    expect(document.value.po_number).toBe("PO-4100");
    expect(document.value.lines[0]!.raw).toContain("|");
  });

  it("stages all groups from two groups in one interchange", () => {
    const first = segmentsOf(groupWire({
      functional_id: "PR", gs06: 1001,
      transactions: [{ st01: "855", st02: "0001", body: body855("PO-4201") }],
    }));
    const second = segmentsOf(groupWire({
      functional_id: "IN", gs06: 1002,
      transactions: [{ st01: "810", st02: "0002", body: body810("INV-4202", "PO-4202") }],
    }));
    const isa13 = first[0]!.split("*")[13]!;
    const wire = [first[0]!, ...first.slice(1, -1), ...second.slice(1, -1), `IEA*2*${isa13}`].join("\n") + "\n";
    const staged = stageInterchanges(bytes(wire));
    expect(staged.ok).toBe(true);
    expect(staged.groups).toHaveLength(2);
    expect(staged.groups.map((group) => group.group.gs01)).toEqual(["PR", "IN"]);
    expect(staged.groups.map((group) => group.transactions.length)).toEqual([1, 1]);
    expect(staged.transactions.map((tx) => tx.document.type)).toEqual(["855", "810"]);
    expect(staged.transactions.map((tx) => tx.key)).toEqual([
      `${DISTRIBUTOR.mailbox}/${STORE.mailbox}/${isa13}/PR/1001/0001`,
      `${DISTRIBUTOR.mailbox}/${STORE.mailbox}/${isa13}/IN/1002/0002`,
    ]);
    expect(staged.groups[0]!.interchange).toBe(staged.groups[1]!.interchange);
  });

  it("stages two interchanges in one file and flags duplicate sender/ISA13 when repeated", () => {
    const first = groupWire({
      functional_id: "PR", isa13: 1001, gs06: 1001,
      transactions: [{ st01: "855", st02: "0001", body: body855("PO-4301") }],
    });
    const second = groupWire({
      functional_id: "IN", isa13: 1002, gs06: 1002,
      transactions: [{ st01: "810", st02: "0002", body: body810("INV-4302", "PO-4302") }],
    });
    const staged = stageInterchanges(bytes(first + second));
    expect(staged.ok).toBe(true);
    expect(staged.groups).toHaveLength(2);
    expect(staged.transactions.map((tx) => tx.document.type)).toEqual(["855", "810"]);

    const duplicate = stageInterchanges(bytes(first + first));
    expect(duplicate.ok).toBe(false);
    const duplicates = duplicate.findings.filter((finding) => finding.code === "DUPLICATE_ISA13");
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]).toMatchObject({ severity: "error", code: "DUPLICATE_ISA13", offset: first.length });
    expect(duplicate.groups).toHaveLength(2);
    expect(duplicate.transactions).toHaveLength(2);
    expect(duplicate.transactions[0]!.key).toBe(duplicate.transactions[1]!.key);
  });

  it("reports unsupported transaction types as AK5 code 1 with no document", () => {
    const wire = groupWire({
      functional_id: "PO",
      transactions: [{ st01: "999", st02: "0001", body: [["NTE", "HELLO"]] }],
    });
    const staged = stageOne(wire);
    const tx = staged.transactions[0]!;
    expect(tx.document).toEqual({ type: "unsupported", value: null });
    expect(tx.po_references).toEqual([]);
    expect(tx.syntax_errors).toEqual(["1"]);
    expect(staged.syntax_errors).toEqual([]);
  });

  it("reports ST01/GS01 mismatch as AK5 code 6 without leaking to siblings", () => {
    const wire = groupWire({
      functional_id: "PO",
      transactions: [{ st01: "855", st02: "0001", body: body855("PO-4401") }],
    });
    const staged = stageOne(wire);
    expect(staged.transactions[0]!.syntax_errors).toEqual(["6"]);
  });
});

describe("stageInterchanges framing attribution", () => {
  it("flags only the transaction with a bad SE01 and leaves siblings accepted", () => {
    const wire = groupWire({
      functional_id: "PR",
      transactions: [
        { st01: "855", st02: "0001", body: body855("PO-4501", ISBNS[0]) },
        { st01: "855", st02: "0002", body: body855("PO-4502", ISBNS[1]) },
        { st01: "855", st02: "0003", body: body855("PO-4503", ISBNS[2]) },
      ],
    });
    const broken = wire.replace(/SE\*\d+\*0002/, "SE*99*0002");
    const staged = stageInterchanges(bytes(broken));
    expect(staged.ok).toBe(false);
    expect(staged.findings.map((finding) => finding.code)).toEqual(["SE01"]);
    expect(staged.transactions.map((tx) => tx.syntax_errors)).toEqual([[], ["4"], []]);
    expect(staged.groups[0]!.syntax_errors).toEqual([]);
    expect(staged.transactions.map((tx) => tx.po_references)).toEqual([
      ["PO-4501"], ["PO-4502"], ["PO-4503"],
    ]);
  });

  it("attributes SE01 and SE02 without leaking to sibling transactions", () => {
    const two = groupWire({
      functional_id: "PR",
      transactions: [
        { st01: "855", st02: "0001", body: body855("PO-4511") },
        { st01: "855", st02: "0002", body: body855("PO-4512") },
      ],
    });
    const first = two.replace(/SE\*10\*0001/, "SE*99*9999");
    const staged = stageInterchanges(bytes(first));
    expect(staged.transactions.map((tx) => tx.syntax_errors)).toEqual([["3", "4"], []]);
    expect(staged.groups[0]!.syntax_errors).toEqual([]);
  });

  it("marks both transactions sharing a duplicate ST02 with AK5 code 23", () => {
    const two = groupWire({
      functional_id: "PR",
      transactions: [
        { st01: "855", st02: "0001", body: body855("PO-4601") },
        { st01: "855", st02: "0002", body: body855("PO-4602") },
      ],
    });
    const duplicate = two.replaceAll("*0002", "*0001");
    const staged = stageInterchanges(bytes(duplicate));
    expect(staged.ok).toBe(false);
    expect(staged.findings.map((finding) => finding.code)).toEqual(["DUPLICATE_ST02"]);
    expect(staged.transactions.map((tx) => tx.st02)).toEqual(["0001", "0001"]);
    expect(staged.transactions.map((tx) => tx.syntax_errors)).toEqual([["23"], ["23"]]);
    expect(staged.transactions[0]!.key).toBe(staged.transactions[1]!.key);
  });

  it("maps GE01 and GE02 to group AK9 codes 5 and 4", () => {
    const wire = groupWire({
      functional_id: "PR",
      transactions: [{ st01: "855", st02: "0001", body: body855("PO-4701") }],
    });
    const badGe02 = stageOne(wire.replace("GE*1*1001", "GE*1*9999"));
    expect(badGe02.syntax_errors).toEqual(["4"]);
    expect(badGe02.transactions[0]!.syntax_errors).toEqual([]);

    const badGe01 = stageOne(wire.replace("GE*1*1001", "GE*2*1001"));
    expect(badGe01.syntax_errors).toEqual(["5"]);
    expect(badGe01.transactions[0]!.syntax_errors).toEqual([]);

    const both = stageOne(wire.replace("GE*1*1001", "GE*2*9999"));
    expect(both.syntax_errors).toEqual(["4", "5"]);
  });

  it("stages only closed groups and keeps findings for truncated files", () => {
    const wire = groupWire({
      functional_id: "PR",
      transactions: [{ st01: "855", st02: "0001", body: body855("PO-4801") }],
    });
    const lines = segmentsOf(wire);
    const missingGe = lines.filter((line, index) => !(index === lines.length - 2 && line.startsWith("GE*"))).join("\n") + "\n";
    const noGe = stageInterchanges(bytes(missingGe));
    expect(noGe.ok).toBe(false);
    expect(noGe.findings.map((finding) => finding.code)).toContain("UNCLOSED_GS");
    expect(noGe.groups).toEqual([]);
    expect(noGe.transactions).toEqual([]);

    const missingIea = lines.slice(0, -1).join("\n") + "\n";
    const noIea = stageInterchanges(bytes(missingIea));
    expect(noIea.ok).toBe(false);
    expect(noIea.findings.map((finding) => finding.code)).toContain("NO_IEA");
    expect(noIea.groups).toHaveLength(1);
    expect(noIea.transactions).toHaveLength(1);
  });

  it("keeps content parser errors on the document and out of syntax_errors", () => {
    const badBody = body855("PO-4901").map((row) => row[0] === "BAK" ? ["BAK", "99", ...row.slice(2)] : row);
    const wire = groupWire({
      functional_id: "PR",
      transactions: [{ st01: "855", st02: "0001", body: badBody }],
    });
    const staged = stageOne(wire);
    const tx = staged.transactions[0]!;
    expect(tx.syntax_errors).toEqual([]);
    expect(staged.syntax_errors).toEqual([]);
    expect(tx.document.type).toBe("855");
    if (tx.document.type !== "855") throw new Error("expected 855");
    expect(tx.document.value.findings.some((finding) => finding.code === "BAK01" && finding.severity === "error")).toBe(true);
  });
});

describe("acknowledgeGroup", () => {
  it("returns null for FA groups and unreferenceable group ids", () => {
    const faWire = groupWire({
      functional_id: "FA",
      transactions: [{
        st01: "997", st02: "0001",
        body: build997Body({ group_code: "PO", group_control: "1001", result: "A", counts: { included: 1, received: 1, accepted: 1 } }),
      }],
    });
    expect(acknowledgeGroup(stageOne(faWire))).toBeNull();

    const wire = groupWire({
      functional_id: "PR",
      transactions: [{ st01: "855", st02: "0001", body: body855("PO-5001") }],
    });
    const badGs01 = stageOne(wire.replace("GS*PR*", "GS*P*"));
    expect(acknowledgeGroup(badGs01)).toBeNull();
    const badGs06 = stageOne(wire.replace("GS*PR*S2000024*S1000012*20260115*1030*1001*", "GS*PR*S2000024*S1000012*20260115*1030*A*"));
    expect(acknowledgeGroup(badGs06)).toBeNull();
  });

  it("builds an accepted body that build997Body accepts", () => {
    const wire = groupWire({
      functional_id: "PR",
      transactions: [
        { st01: "855", st02: "0001", body: body855("PO-5101") },
        { st01: "855", st02: "0002", body: body855("PO-5102") },
      ],
    });
    const body = acknowledgeGroup(stageOne(wire))!;
    expect(body).toEqual({
      group_code: "PR",
      group_control: "1001",
      result: "A",
      counts: { included: 2, received: 2, accepted: 2 },
      transactions: [
        { st01: "855", st02: "0001", result: "A", syntax_errors: [], segments: [] },
        { st01: "855", st02: "0002", result: "A", syntax_errors: [], segments: [] },
      ],
    });
    expect(() => build997Body(body)).not.toThrow();
  });

  it("rejects a group with syntax errors using NO AK2 loops and AK9 codes", () => {
    const wire = groupWire({
      functional_id: "PR",
      transactions: [{ st01: "855", st02: "0001", body: body855("PO-5201") }],
    });
    const body = acknowledgeGroup(stageOne(wire.replace("GE*1*1001", "GE*2*9999")))!;
    expect(body).toEqual({
      group_code: "PR",
      group_control: "1001",
      result: "R",
      counts: { included: 2, received: 1, accepted: 0 },
      syntax_errors: ["4", "5"],
    });
    expect(body.transactions).toBeUndefined();
    const rendered = render997(ackEnvelope(), body);
    expect(rendered).not.toContain("AK2");
    expect(stageAck(rendered).transaction.document.type).toBe("997");
  });

  it("applies caller rejections, keeps AK5 codes to five and preserves segment errors", () => {
    const wire = groupWire({
      functional_id: "PR",
      transactions: [
        { st01: "855", st02: "0001", body: body855("PO-5301") },
        { st01: "855", st02: "0002", body: body855("PO-5302") },
        { st01: "855", st02: "0003", body: body855("PO-5303") },
      ],
    });
    const staged = stageOne(wire);
    const body = acknowledgeGroup(staged, new Map([["0002", { syntax_errors: ["5", "8", "1", "2", "9", "7"] }]]))!;
    expect(body.result).toBe("P");
    expect(body.counts).toEqual({ included: 3, received: 3, accepted: 2 });
    expect(body.transactions!.map((tx) => [tx.st02, tx.result, tx.syntax_errors])).toEqual([
      ["0001", "A", []],
      ["0002", "R", ["5", "8", "1", "2", "9"]],
      ["0003", "A", []],
    ]);
    expect(() => build997Body(body)).not.toThrow();

    const segmentError: AckSegmentError = {
      segment: "PO1", position: "1", loop: "PO1", code: "1",
      elements: [{ position: "1>2", reference: "107", code: "5", data: "bad" }],
    };
    const withSegments = acknowledgeGroup(staged, new Map([["0002", { syntax_errors: [], segments: [segmentError] }]]))!;
    expect(withSegments.transactions![1]).toEqual({
      st01: "855", st02: "0002", result: "R", syntax_errors: [], segments: [segmentError],
    });
    const rendered = render997(ackEnvelope(), withSegments);
    expect(rendered).toContain("AK4*1>2*107*5*bad");
    expect(stageAck(rendered).transaction.document.type).toBe("997");
  });

  it("rejects invalid caller rejections", () => {
    const wire = groupWire({
      functional_id: "PR",
      transactions: [{ st01: "855", st02: "0001", body: body855("PO-5401") }],
    });
    const staged = stageOne(wire);
    expect(() => acknowledgeGroup(staged, new Map([["9999", { syntax_errors: ["4"] }]]))).toThrow(/not in group/);
    expect(() => acknowledgeGroup(staged, new Map([["0001", { syntax_errors: [] }]]))).toThrow(/no syntax errors/);
    expect(() => acknowledgeGroup(staged, new Map([["0001", { syntax_errors: [], segments: [] }]]))).toThrow(/no syntax errors/);
  });

  it("skips AK2 loops for an st02 that is not 4-9 digits but still counts it received", () => {
    const wire = groupWire({
      functional_id: "PR",
      transactions: [{ st01: "855", st02: "0001", body: body855("PO-5501") }],
    });
    const shortSt02 = stageOne(wire.replaceAll("*0001", "*12"));
    expect(shortSt02.transactions[0]!.syntax_errors).toEqual(["7"]);
    const body = acknowledgeGroup(shortSt02)!;
    expect(body.result).toBe("R");
    expect(body.counts).toEqual({ included: 1, received: 1, accepted: 0 });
    expect(body.transactions).toEqual([]);
    expect(() => build997Body(body)).not.toThrow();
  });
});

describe("check855Envelope", () => {
  const wire = (st01: string) => groupWire({
    functional_id: "PR",
    transactions: ["0001", "0002"].map((st02) => ({ st01, st02, body: body855("PO-9101") })),
  });
  const check = (text: string, multi_st?: boolean) =>
    check855Envelope(parseX12(text).interchanges[0]!, { mailbox_id: STORE.mailbox, environment: "sandbox", multi_st });

  it("accepts several 855s only when multi_st is set", () => {
    expect(check(wire("855"), true)).toEqual([]);
    expect(check(wire("855"))).toEqual(["the group does not carry exactly one 855"]);
    expect(check(wire("810"), true)).toEqual(["the group does not carry only 855s"]);
  });
});

describe("acknowledgeGroup edge cases", () => {
  it.each([["GE*2*", "GE*3*", 3], ["GE*2*", "GE*1*", 1], ["GE*2*", "GE*0*", 0], ["GE*2*", "GE*x*", 2]])(
    "reports the declared count when %s becomes %s", (from, to, included) => {
      const ack = acknowledgeGroup(stageOne(wire.replace(from, to)))!;
      expect(ack).toMatchObject({ result: "R", counts: { included, received: 2, accepted: 0 }, syntax_errors: ["5"] });
      expect(build997Body(ack).at(-1)).toEqual(["AK9", "R", String(included), "2", "0", "5"]);
    });

  it("rejects both groups that share a control number", () => {
    const [isa, ...rest] = segmentsOf(wire);
    const group = rest.slice(0, -1);
    const staged = stageInterchanges(bytes(`${[isa, ...group, ...group, "IEA*2*000001001"].join("\n")}\n`));
    expect(staged.groups.map((entry) => acknowledgeGroup(entry)?.result)).toEqual(["R", "R"]);
    expect(staged.groups.map((entry) => entry.syntax_errors)).toEqual([["6"], ["6"]]);
  });

  it("still names a usable transaction whose control number an unusable one also carries", () => {
    const ack = acknowledgeGroup(stageOne(wire.replace("ST*855*0001", "ST*8X5*0001").replaceAll("*0002\n", "*0001\n")))!;
    expect(ack.transactions).toMatchObject([{ st01: "855", st02: "0001", result: "R", syntax_errors: ["23", "6"] }]);
    expect(ack.counts.accepted).toBe(0);
  });

  it("collects PO numbers named on 855 lines", () => {
    const body = body855("PO-9001").map((segment) => segment[0] === "PO1" ? [...segment, "PO", "PO-9002"] : segment);
    const staged = stageOne(groupWire({ functional_id: "PR", transactions: [{ st01: "855", st02: "0001", body }] }));
    expect(staged.transactions[0]!.po_references).toEqual(["PO-9001", "PO-9002"]);
  });

  const wire = groupWire({
    functional_id: "PR",
    gs06: 9,
    transactions: ["0001", "0002"].map((st02) => ({ st01: "855", st02, body: body855("PO-9001") })),
  });

  it("returns null for a group with no transactions", () => {
    const empty = wire.replace(/ST\*[\s\S]*SE\*\d+\*0002\n/, "").replace("GE*2*", "GE*0*");
    const [group] = stageInterchanges(bytes(empty)).groups;
    expect(group.transactions).toEqual([]);
    expect(acknowledgeGroup(group)).toBeNull();
  });

  it("counts a transaction with an unusable ST01 as received and answers for the rest", () => {
    const [group] = stageInterchanges(bytes(wire.replace("ST*855*0002", "ST*8X5*0002"))).groups;
    const ack = acknowledgeGroup(group)!;
    expect(ack.result).toBe("P");
    expect(ack.counts).toEqual({ included: 2, received: 2, accepted: 1 });
    expect(ack.transactions!.map((tx) => tx.st02)).toEqual(["0001"]);
    expect(() => build997Body(ack)).not.toThrow();
  });
});

describe("acknowledgeGroup to correlate997 full loop", () => {
  it("acknowledges a three-ST group with a bad middle SE01 and correlates partial results", () => {
    const sent = groupWire({
      functional_id: "PR",
      gs06: 1001,
      transactions: [
        { st01: "855", st02: "0001", body: body855("PO-5601", ISBNS[0]) },
        { st01: "855", st02: "0002", body: body855("PO-5602", ISBNS[1]) },
        { st01: "855", st02: "0003", body: body855("PO-5603", ISBNS[2]) },
      ],
    });
    const received = groupWire({
      functional_id: "PR",
      gs06: 1001,
      transactions: [
        { st01: "855", st02: "0001", body: body855("PO-5601", ISBNS[0]) },
        { st01: "855", st02: "0002", body: body855("PO-5602", ISBNS[1]) },
        { st01: "855", st02: "0003", body: body855("PO-5603", ISBNS[2]) },
      ],
    }).replace(/SE\*\d+\*0002/, "SE*99*0002");
    const receivedStaged = stageInterchanges(bytes(received));
    expect(receivedStaged.ok).toBe(false);
    expect(receivedStaged.transactions.map((tx) => tx.syntax_errors)).toEqual([[], ["4"], []]);
    const group = receivedStaged.groups[0]!;
    const body = acknowledgeGroup(group)!;
    expect(body.result).toBe("P");
    expect(body.counts).toEqual({ included: 3, received: 3, accepted: 2 });
    expect(body.transactions).toEqual([
      { st01: "855", st02: "0001", result: "A", syntax_errors: [], segments: [] },
      { st01: "855", st02: "0002", result: "R", syntax_errors: ["4"], segments: [] },
      { st01: "855", st02: "0003", result: "A", syntax_errors: [], segments: [] },
    ]);

    const wire = render997(ackEnvelope({ from: STORE.mailbox, to: DISTRIBUTOR.mailbox }), body);
    const { group: ackGroup, transaction: ack } = stageAck(wire);
    const correlation = correlate997(ack, ackGroup.group, sentGroups(bytes(sent)));
    expect(correlation.matched).toEqual({
      sender_id: DISTRIBUTOR.mailbox,
      receiver_id: STORE.mailbox,
      gs01: "PR",
      gs06: "1001",
      transactions: [
        { st01: "855", st02: "0001" },
        { st01: "855", st02: "0002" },
        { st01: "855", st02: "0003" },
      ],
    });
    expect(correlation.status).toBe("partial");
    expect(correlation.issues).toEqual([]);
    expect(correlation.transactions).toEqual([
      { st01: "855", st02: "0001", status: "accepted", syntax_errors: [] },
      { st01: "855", st02: "0002", status: "rejected", syntax_errors: ["4"] },
      { st01: "855", st02: "0003", status: "accepted", syntax_errors: [] },
    ]);
  });
});

describe("sentGroups", () => {
  it("reads GS02/GS03 sender/receiver and transaction controls from the outbound file", () => {
    const wire = groupWire({
      from: STORE.mailbox,
      to: DISTRIBUTOR.mailbox,
      gs_sender: DISTRIBUTOR.mailbox,
      gs_receiver: STORE.mailbox,
      gs06: 77,
      functional_id: "PO",
      transactions: [
        { st01: "850", st02: "0001", body: build850Body(order850("PO-6001")) },
        { st01: "850", st02: "0002", body: build850Body(order850("PO-6002")) },
      ],
    });
    expect(sentGroups(bytes(wire))).toEqual([{
      sender_id: DISTRIBUTOR.mailbox,
      receiver_id: STORE.mailbox,
      gs01: "PO",
      gs06: "77",
      transactions: [
        { st01: "850", st02: "0001" },
        { st01: "850", st02: "0002" },
      ],
    }]);
  });

  it("throws when outbound framing is unsound", () => {
    const wire = sentWire();
    expect(() => sentGroups(bytes(wire.replace(/SE\*\d+\*0001/, "SE*99*0001")))).toThrow(/Invalid X12 framing/);
    expect(() => sentGroups(bytes(wire.slice(0, wire.lastIndexOf("IEA"))))).toThrow(/Invalid X12 framing/);
  });
});

describe("correlate997", () => {
  function correlate(wire: string, sent: string, overrides: { from?: string; to?: string } = {}) {
    const { group, transaction } = stageAck(wire);
    return correlate997(transaction, group.group, sentGroups(bytes(sent)));
  }

  it("correlates accepted detail, errors and rejected AK5 results", () => {
    const sent = sentWire(1001, ["0001", "0002", "0003"]);
    const { group, transaction } = stageAck(render997(ackEnvelope(), {
      group_code: "PO",
      group_control: "1001",
      result: "P",
      counts: { included: 3, received: 3, accepted: 2 },
      transactions: [
        { st01: "850", st02: "0001", result: "A", syntax_errors: [], segments: [] },
        { st01: "850", st02: "0002", result: "E", syntax_errors: ["5"], segments: [] },
        { st01: "850", st02: "0003", result: "M", syntax_errors: [], segments: [] },
      ],
    }));
    const correlation = correlate997(transaction, group.group, sentGroups(bytes(sent)));
    expect(correlation.matched?.gs06).toBe("1001");
    expect(correlation.status).toBe("partial");
    expect(correlation.issues).toEqual([]);
    expect(correlation.transactions).toEqual([
      { st01: "850", st02: "0001", status: "accepted", syntax_errors: [] },
      { st01: "850", st02: "0002", status: "errors", syntax_errors: ["5"] },
      { st01: "850", st02: "0003", status: "rejected", syntax_errors: [] },
    ]);
  });

  it("accepts all sent transactions without AK2 details when AK9 is A", () => {
    const sent = sentWire(1001, ["0001", "0002"]);
    const wire = render997(ackEnvelope(), {
      group_code: "PO",
      group_control: "1001",
      result: "A",
      counts: { included: 2, received: 2, accepted: 2 },
    });
    const result = correlate(wire, sent);
    expect(result.matched).not.toBeNull();
    expect(result.status).toBe("accepted");
    expect(result.issues).toEqual([]);
    expect(result.transactions).toEqual([
      { st01: "850", st02: "0001", status: "accepted", syntax_errors: [] },
      { st01: "850", st02: "0002", status: "accepted", syntax_errors: [] },
    ]);
  });

  it("treats a partial 997 without AK2 details as unreported", () => {
    const sent = sentWire(1001, ["0001", "0002"]);
    const wire = render997(ackEnvelope(), {
      group_code: "PO",
      group_control: "1001",
      result: "P",
      counts: { included: 2, received: 2, accepted: 1 },
    });
    const result = correlate(wire, sent);
    expect(result.status).toBe("partial");
    expect(result.issues).toEqual([]);
    expect(result.transactions.map((tx) => tx.status)).toEqual(["unreported", "unreported"]);
  });

  it("matches group controls numerically with leading zeros ignored", () => {
    const sent = sentWire(12, ["0001"]);
    const wire = render997(ackEnvelope(), {
      group_code: "PO",
      group_control: "0012",
      result: "A",
      counts: { included: 1, received: 1, accepted: 1 },
    });
    const result = correlate(wire, sent);
    expect(result.matched?.gs06).toBe("12");
    expect(result.status).toBe("accepted");
    expect(result.transactions).toEqual([
      { st01: "850", st02: "0001", status: "accepted", syntax_errors: [] },
    ]);
  });

  it("reports wrong direction, unknown group and multiple matches as unmatched issues", () => {
    const sent = sentWire(1001, ["0001"]);
    const ack: FunctionalAckBody = {
      group_code: "PO", group_control: "1001", result: "A",
      counts: { included: 1, received: 1, accepted: 1 },
    };
    const wrongDirection = correlate(
      render997(ackEnvelope({ from: STORE.mailbox, to: DISTRIBUTOR.mailbox }), ack),
      sent,
    );
    expect(wrongDirection.matched).toBeNull();
    expect(wrongDirection.status).toBe("accepted");
    expect(wrongDirection.transactions).toEqual([]);
    expect(wrongDirection.issues).toHaveLength(1);
    expect(wrongDirection.issues[0]).toContain("No sent group matches");

    const unknown = correlate(render997(ackEnvelope(), { ...ack, group_control: "9999" }), sent);
    expect(unknown.matched).toBeNull();
    expect(unknown.transactions).toEqual([]);
    expect(unknown.issues).toHaveLength(1);
    expect(unknown.issues[0]).toContain("No sent group matches");

    const duplicateSent = sent + sent;
    const multiple = correlate(render997(ackEnvelope(), ack), duplicateSent);
    expect(multiple.matched).toBeNull();
    expect(multiple.transactions).toEqual([]);
    expect(multiple.issues).toHaveLength(1);
    expect(multiple.issues[0]).toContain("2 sent groups match");
  });

  it("reports AK2 naming an unknown st02 or wrong st01 and changes no status", () => {
    const sent = sentWire(1001, ["0001", "0002"]);
    const wire = render997(ackEnvelope(), {
      group_code: "PO",
      group_control: "1001",
      result: "P",
      counts: { included: 2, received: 2, accepted: 1 },
      transactions: [
        { st01: "850", st02: "0003", result: "A", syntax_errors: [], segments: [] },
        { st01: "850", st02: "0002", result: "R", syntax_errors: [], segments: [] },
      ],
    });
    const result = correlate(wire, sent);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toContain("0003");
    expect(result.transactions).toEqual([
      { st01: "850", st02: "0001", status: "unreported", syntax_errors: [] },
      { st01: "850", st02: "0002", status: "rejected", syntax_errors: [] },
    ]);
  });

  it("reports AK2 naming an st01 that was not sent", () => {
    const sent = sentWire(1001, ["0001"]);
    const wire = render997(ackEnvelope(), {
      group_code: "PO",
      group_control: "1001",
      result: "A",
      counts: { included: 1, received: 1, accepted: 1 },
      transactions: [{ st01: "855", st02: "0001", result: "A", syntax_errors: [], segments: [] }],
    });
    const result = correlate(wire, sent);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toContain("855");
    expect(result.transactions).toEqual([
      { st01: "850", st02: "0001", status: "unreported", syntax_errors: [] },
    ]);
  });

  const detail = (st02: string, result: string, codes: string[] = []) => ({ st01: "850", st02, result, syntax_errors: codes, segments: [] });
  const groupAck = (result: string, counts: FunctionalAckBody["counts"], transactions: FunctionalAckBody["transactions"] = []) =>
    render997(ackEnvelope(), { group_code: "PO", group_control: "1001", result, counts, transactions });

  it.each([
    ["A naming a transaction that was not sent", "A", 2, 2, [detail("0001", "A"), detail("9999", "A")], ["accepted", "unreported"]],
    ["R counting fewer than were sent", "R", 1, 0, [detail("0001", "R", ["4"])], ["rejected", "unreported"]],
    ["R for the whole group", "R", 2, 0, [], ["rejected", "rejected"]],
    ["E naming the one with errors", "E", 2, 2, [detail("0002", "E", ["5"])], ["accepted", "errors"]],
    ["E with no detail", "E", 2, 2, [], ["errors", "errors"]],
    ["E naming only an accepted one", "E", 2, 2, [detail("0001", "A")], ["accepted", "errors"]],
  ] as const)("reads AK9 %s", (_label, result, count, accepted, transactions, statuses) => {
    const correlation = correlate(groupAck(result, { included: count, received: count, accepted }, [...transactions]), sentWire(1001, ["0001", "0002"]));
    expect(correlation.transactions.map((tx) => tx.status)).toEqual(statuses);
  });

  it("does not read a group result for all when more were received than sent", () => {
    const result = correlate(groupAck("R", { included: 2, received: 3, accepted: 0 }), sentWire(1001, ["0001", "0002"]));
    expect(result.transactions.map((tx) => tx.status)).toEqual(["unreported", "unreported"]);
    expect(result.issues).toHaveLength(1);
  });

  it("allows a partial 997 whose accepted count equals an understated GE01, but not one with nothing rejected", () => {
    const partial = (accepted: number) => groupAck("P", { included: 1, received: 2, accepted }, [detail("0001", "A")]);
    expect(correlate(partial(1), sentWire(1001, ["0001", "0002"])).status).toBe("partial");
    expect(() => partial(2)).toThrow(/AK9_CONTRADICTION/);
  });

  it("matches nothing when the 997 itself is badly framed", () => {
    const wire = groupAck("A", { included: 1, received: 1, accepted: 1 }).replace("GS*FA*", "GS*PO*");
    const staged = stageInterchanges(bytes(wire));
    expect(staged.ok).toBe(false);
    const result = correlate997(staged.transactions[0]!, staged.groups[0]!.group, sentGroups(bytes(sentWire())));
    expect(result.matched).toBeNull();
    expect(result.transactions).toEqual([]);
    expect(result.issues).toHaveLength(1);
  });

  it("reads a 997 whose AK902 is below AK903 because GE01 was wrong", () => {
    const result = correlate(groupAck("R", { included: 1, received: 2, accepted: 0 }), sentWire(1001, ["0001", "0002"]));
    expect(result.status).toBe("rejected");
    expect(result.transactions.map((tx) => tx.status)).toEqual(["unreported", "unreported"]);
  });

  it("reports counts.included differing from the number sent", () => {
    const sent = sentWire(1001, ["0001", "0002"]);
    const wire = render997(ackEnvelope(), {
      group_code: "PO",
      group_control: "1001",
      result: "P",
      counts: { included: 3, received: 2, accepted: 1 },
    });
    const result = correlate(wire, sent);
    expect(result.matched).not.toBeNull();
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toContain("included count 3");
    expect(result.issues[0]).toContain("2 sent transactions");
  });

  it("does not call an uncounted transaction accepted when AK9 is A for fewer than were sent", () => {
    const result = correlate(render997(ackEnvelope(), {
      group_code: "PO",
      group_control: "1001",
      result: "A",
      counts: { included: 1, received: 1, accepted: 1 },
      transactions: [{ st01: "850", st02: "0001", result: "A", syntax_errors: [], segments: [] }],
    }), sentWire(1001, ["0001", "0002"]));
    expect(result.transactions.map((tx) => tx.status)).toEqual(["accepted", "unreported"]);
    expect(result.issues).toHaveLength(1);
  });

  it("returns no statuses for a non-997 or a 997 with error findings", () => {
    const sent = sentWire(1001, ["0001"]);
    const not997 = stageOne(groupWire({
      functional_id: "PR",
      transactions: [{ st01: "855", st02: "0001", body: body855("PO-7001") }],
    }));
    const not997Result = correlate997(not997.transactions[0]!, not997.group, sentGroups(bytes(sent)));
    expect(not997Result.matched).toBeNull();
    expect(not997Result.status).toBeNull();
    expect(not997Result.transactions).toEqual([]);
    expect(not997Result.issues).toHaveLength(1);
    expect(not997Result.issues[0]).toContain("not a 997");

    const broken997 = groupWire({
      functional_id: "FA",
      transactions: [{ st01: "997", st02: "0001", body: [["AK1", "PO", "1001"], ["AK5", "A"]] }],
    });
    const broken = stageOne(broken997);
    const ack = broken.transactions[0]!;
    expect(ack.document.type).toBe("997");
    if (ack.document.type !== "997") throw new Error("expected 997");
    expect(ack.document.value.findings.length).toBeGreaterThan(0);
    const brokenResult = correlate997(ack, broken.group, sentGroups(bytes(sent)));
    expect(brokenResult.matched).toBeNull();
    expect(brokenResult.status).toBeNull();
    expect(brokenResult.transactions).toEqual([]);
    expect(brokenResult.issues).toHaveLength(1);
    expect(brokenResult.issues[0]).toContain("error findings");
  });
});

describe("correlate997 helper shape", () => {
  it("accepts only gs02/gs03 from the ack group", () => {
    const sent = sentWire(1001, ["0001"]);
    const wire = render997(ackEnvelope(), {
      group_code: "PO",
      group_control: "1001",
      result: "A",
      counts: { included: 1, received: 1, accepted: 1 },
    });
    const { transaction } = stageAck(wire);
    const ackGroup: Pick<X12Group, "gs02" | "gs03"> = { gs02: DISTRIBUTOR.mailbox, gs03: STORE.mailbox };
    const result = correlate997(transaction, ackGroup, sentGroups(bytes(sent)));
    expect(result.matched?.gs01).toBe("PO");
  });
});

describe("many transactions in one group", () => {
  const wire = (count: number, last = String(count).padStart(9, "0")) => {
    const numbers = Array.from({ length: count }, (_, i) => (i === count - 1 ? last : String(i + 1).padStart(9, "0")));
    return [
      "ISA*00*          *00*          *ZZ*S1000012       *ZZ*S2000024       *260115*1030*U*00401*000000001*0*T*>",
      "GS*PO*S1000012*S2000024*20260115*1030*1*X*004010",
      ...numbers.flatMap((st02) => [`ST*850*${st02}`, `SE*2*${st02}`]),
      `GE*${count}*1`, "IEA*1*000000001", "",
    ].join("\n");
  };
  it("still finds a repeated ST02 at the far end", () => {
    expect(parseX12(wire(500)).findings).toEqual([]);
    expect(parseX12(wire(500, "000000001")).findings.map((finding) => finding.code)).toContain("DUPLICATE_ST02");
  });
  it("takes time in proportion to the file, not to its square", () => {
    const time = (count: number) => { const text = wire(count), from = performance.now(); parseX12(text); return performance.now() - from; };
    time(5_000);
    expect(time(40_000)).toBeLessThan(1_500); // 3.2 s when every ST02 was compared with all before it
  });
});
