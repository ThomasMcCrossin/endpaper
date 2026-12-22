import { describe, expect, it } from "vitest";
import {
  build997Body,
  functionalAckStatus,
  parse997,
  parseX12,
  render997,
  type FunctionalAckBody,
  type X12Segment,
  type X12Transaction,
} from "../src/index.ts";

const ENVELOPE = {
  sender_id: "S1000012",
  receiver_id: "S2000024",
  isa13: 1001,
  gs06: 1001,
  usage: "T" as const,
  date: "20260115",
  time: "1030",
  st02: "0001",
};

function makeTx(
  body: string[][],
  options: { st01?: string; st02?: string; st?: string[]; se?: string[] } = {},
): X12Transaction {
  const st01 = options.st01 ?? "997";
  const st02 = options.st02 ?? "0001";
  const st = options.st ?? ["ST", st01, st02];
  const se = options.se ?? ["SE", String(body.length + 2), st02];
  const rows = [st, ...body, se];
  const segments: X12Segment[] = rows.map((row, index) => ({
    id: row[0]!,
    elements: row.slice(1),
    start: index * 10,
    end: index * 10 + 5,
  }));
  return { st01, st02, segments, start: 0, end: segments.length * 10 };
}

function codes(tx: X12Transaction): string[] {
  return parse997(tx).findings.map((finding) => finding.code);
}

function renderAndParse(ack: FunctionalAckBody) {
  const wire = render997(ENVELOPE, ack);
  const parsedWire = parseX12(wire);
  expect(parsedWire.ok).toBe(true);
  expect(parsedWire.findings.filter((finding) => finding.severity === "error")).toEqual([]);
  const group = parsedWire.interchanges[0]!.groups[0]!;
  const transaction = group.transactions[0]!;
  return { wire, group, transaction, ack: parse997(transaction) };
}

it("uses the partner's interchange qualifier, or ZZ", () => {
  const ack: FunctionalAckBody = { group_code: "PR", group_control: "7", result: "A", counts: { included: 1, received: 1, accepted: 1 } };
  const isa = (qualifier?: string) => render997({ ...ENVELOPE, ...(qualifier ? { qualifier } : {}) }, ack).split("\n")[0]!.split("*");
  expect([isa("14")[5], isa("14")[7]]).toEqual(["ZZ", "14"]);
  expect([isa()[5], isa()[7]]).toEqual(["ZZ", "ZZ"]);
});

const SEGMENT_ERROR = {
  segment: "PO1",
  position: "1",
  loop: "PO1",
  code: "1",
  elements: [
    { position: "1>2", reference: "107", code: "5", data: "bad" },
  ],
};

describe("functionalAckStatus", () => {
  it("maps every 4010 functional acknowledgement code family", () => {
    expect(functionalAckStatus("A")).toBe("accepted");
    expect(functionalAckStatus("E")).toBe("errors");
    expect(functionalAckStatus("P")).toBe("partial");
    expect(functionalAckStatus("R")).toBe("rejected");
    expect(functionalAckStatus("M")).toBe("rejected");
    expect(functionalAckStatus("W")).toBe("rejected");
    expect(functionalAckStatus("X")).toBe("rejected");
    expect(functionalAckStatus("Z")).toBeNull();
    expect(functionalAckStatus("")).toBeNull();
  });
});

describe("render997 / parseX12 / parse997 round-trip", () => {
  it("round-trips an accepted group without transaction details", () => {
    const { ack } = renderAndParse({
      group_code: "PO",
      group_control: "1",
      result: "A",
      counts: { included: 1, received: 1, accepted: 1 },
    });

    expect(ack.findings).toEqual([]);
    expect(ack.result).toBe("A");
    expect(ack.status).toBe("accepted");
    expect(ack.counts).toEqual({ included: 1, received: 1, accepted: 1 });
    expect(ack.transactions).toEqual([]);
  });

  it("round-trips an accepted group with transaction details", () => {
    const { ack } = renderAndParse({
      group_code: "PO",
      group_control: "1",
      result: "A",
      counts: { included: 1, received: 1, accepted: 1 },
      transactions: [
        { st01: "850", st02: "0001", result: "A", syntax_errors: [], segments: [] },
      ],
    });

    expect(ack.findings).toEqual([]);
    expect(ack.status).toBe("accepted");
    expect(ack.transactions).toHaveLength(1);
    expect(ack.transactions[0]).toMatchObject({ st01: "850", st02: "0001", result: "A" });
  });

  it("round-trips a rejected group with AK3 errors and the AK4 composite position", () => {
    const { wire, ack } = renderAndParse({
      group_code: "PO",
      group_control: "1",
      result: "R",
      counts: { included: 1, received: 1, accepted: 0 },
      transactions: [
        {
          st01: "850",
          st02: "0001",
          result: "R",
          syntax_errors: [],
          segments: [SEGMENT_ERROR],
        },
      ],
    });

    expect(wire).toContain("AK4*1>2*107*5*bad");
    expect(ack.findings).toEqual([]);
    expect(ack.status).toBe("rejected");
    expect(ack.transactions[0]!.segments[0]).toMatchObject({
      segment: "PO1",
      position: "1",
      loop: "PO1",
      code: "1",
    });
    expect(ack.transactions[0]!.segments[0]!.elements[0]).toEqual({
      position: "1>2",
      reference: "107",
      code: "5",
      data: "bad",
    });
  });

  it("round-trips an accepted-with-errors group carrying AK3/AK4 details", () => {
    const { wire, ack } = renderAndParse({
      group_code: "PO",
      group_control: "1",
      result: "E",
      counts: { included: 1, received: 1, accepted: 1 },
      transactions: [
        {
          st01: "850",
          st02: "0001",
          result: "E",
          syntax_errors: ["5"],
          segments: [SEGMENT_ERROR],
        },
      ],
    });

    expect(wire).toContain("AK4*1>2*107*5*bad");
    expect(ack.findings).toEqual([]);
    expect(ack.status).toBe("errors");
    expect(ack.transactions[0]!.result).toBe("E");
    expect(ack.transactions[0]!.syntax_errors).toEqual(["5"]);
    expect(ack.transactions[0]!.segments[0]!.elements[0]!.position).toBe("1>2");
  });

  it("round-trips a partial group with one accepted and one rejected transaction", () => {
    const { ack } = renderAndParse({
      group_code: "PO",
      group_control: "1",
      result: "P",
      counts: { included: 2, received: 2, accepted: 1 },
      transactions: [
        { st01: "850", st02: "0001", result: "A", syntax_errors: [], segments: [] },
        {
          st01: "850",
          st02: "0002",
          result: "R",
          syntax_errors: [],
          segments: [SEGMENT_ERROR],
        },
      ],
    });

    expect(ack.findings).toEqual([]);
    expect(ack.status).toBe("partial");
    expect(ack.counts).toEqual({ included: 2, received: 2, accepted: 1 });
    expect(ack.transactions.map((transaction) => transaction.result)).toEqual(["A", "R"]);
  });
});

describe("parse997 structural validation", () => {
  it("detects AK5_CONTRADICTION when A carries segment errors", () => {
    const result = parse997(makeTx([
      ["AK1", "PO", "1"],
      ["AK2", "850", "0001"],
      ["AK3", "PO1", "1", "PO1", "1"],
      ["AK5", "A"],
      ["AK9", "A", "1", "1", "1"],
    ]));
    expect(result.findings.map((finding) => finding.code)).toContain("AK5_CONTRADICTION");
  });

  it("detects AK9_CONTRADICTION for accepted and partial count mismatches", () => {
    expect(codes(makeTx([
      ["AK1", "PO", "1"],
      ["AK9", "A", "2", "2", "1"],
    ]))).toContain("AK9_CONTRADICTION");

    expect(codes(makeTx([
      ["AK1", "PO", "1"],
      ["AK9", "P", "1", "1", "0"],
    ]))).toContain("AK9_CONTRADICTION");

    expect(codes(makeTx([
      ["AK1", "PO", "1"],
      ["AK9", "P", "1", "1", "1"],
    ]))).toContain("AK9_CONTRADICTION");

    expect(codes(makeTx([
      ["AK1", "PO", "1"],
      ["AK9", "R", "1", "1", "1"],
    ]))).toContain("AK9_CONTRADICTION");
  });

  it("detects DETAIL_COUNT when transactions exceed AK9 accepted or rejected buckets", () => {
    expect(codes(makeTx([
      ["AK1", "PO", "1"],
      ["AK2", "850", "0001"],
      ["AK5", "A"],
      ["AK9", "R", "1", "1", "0"],
    ]))).toContain("DETAIL_COUNT");

    expect(codes(makeTx([
      ["AK1", "PO", "1"],
      ["AK2", "850", "0001"],
      ["AK5", "R"],
      ["AK9", "A", "1", "1", "1"],
    ]))).toContain("DETAIL_COUNT");
  });

  it("detects DUPLICATE_AK2", () => {
    const result = parse997(makeTx([
      ["AK1", "PO", "1"],
      ["AK2", "850", "0001"],
      ["AK5", "A"],
      ["AK2", "850", "0001"],
      ["AK5", "A"],
      ["AK9", "A", "2", "2", "2"],
    ]));
    expect(result.findings.map((finding) => finding.code)).toContain("DUPLICATE_AK2");
  });

  it("detects BEFORE_AK1 and AFTER_AK9", () => {
    expect(codes(makeTx([
      ["AK2", "850", "0001"],
      ["AK5", "A"],
      ["AK1", "PO", "1"],
      ["AK9", "A", "1", "1", "1"],
    ]))).toContain("BEFORE_AK1");

    expect(codes(makeTx([
      ["AK1", "PO", "1"],
      ["AK9", "A", "1", "1", "1"],
      ["AK2", "850", "0001"],
    ]))).toContain("AFTER_AK9");
  });

  it("detects NO_AK1, NO_AK9, and NO_AK5", () => {
    expect(codes(makeTx([
      ["AK9", "A", "1", "1", "1"],
    ]))).toContain("NO_AK1");

    expect(codes(makeTx([
      ["AK1", "PO", "1"],
    ]))).toContain("NO_AK9");

    expect(codes(makeTx([
      ["AK1", "PO", "1"],
      ["AK2", "850", "0001"],
    ]))).toContain("NO_AK5");
  });

  it("detects a bad SE segment count", () => {
    const result = parse997(makeTx([
      ["AK1", "PO", "1"],
      ["AK9", "A", "1", "1", "1"],
    ], { se: ["SE", "99", "0001"] }));
    expect(result.findings.map((finding) => finding.code)).toContain("SE_COUNT_OR_CONTROL");
  });
});

describe("build997Body validation", () => {
  it("rejects AK5_CONTRADICTION in an outbound body", () => {
    expect(() => build997Body({
      group_code: "PO",
      group_control: "1",
      result: "A",
      counts: { included: 1, received: 1, accepted: 1 },
      transactions: [
        {
          st01: "850",
          st02: "0001",
          result: "A",
          syntax_errors: [],
          segments: [
            { segment: "PO1", position: "1", loop: "PO1", code: "1", elements: [] },
          ],
        },
      ],
    })).toThrow(/AK5_CONTRADICTION/);
  });

  it("rejects AK9_CONTRADICTION in an outbound body", () => {
    expect(() => build997Body({
      group_code: "PO",
      group_control: "1",
      result: "A",
      counts: { included: 2, received: 2, accepted: 1 },
    })).toThrow(/AK9_CONTRADICTION/);

    expect(() => build997Body({
      group_code: "PO",
      group_control: "1",
      result: "P",
      counts: { included: 1, received: 1, accepted: 0 },
    })).toThrow(/AK9_CONTRADICTION/);
  });

  it("rejects DETAIL_COUNT in an outbound body", () => {
    expect(() => build997Body({
      group_code: "PO",
      group_control: "1",
      result: "R",
      counts: { included: 1, received: 1, accepted: 0 },
      transactions: [
        { st01: "850", st02: "0001", result: "A", syntax_errors: [], segments: [] },
      ],
    })).toThrow(/DETAIL_COUNT/);
  });

  it("builds a valid body retaining the AK4 composite position", () => {
    const body = build997Body({
      group_code: "PO",
      group_control: "1",
      result: "R",
      counts: { included: 1, received: 1, accepted: 0 },
      transactions: [
        {
          st01: "850",
          st02: "0001",
          result: "R",
          syntax_errors: [],
          segments: [SEGMENT_ERROR],
        },
      ],
    });
    expect(body).toContainEqual(["AK4", "1>2", "107", "5", "bad"]);
  });
});
