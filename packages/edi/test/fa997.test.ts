import { describe, expect, it } from "vitest";
import { build997Body, parse997, parseX12, render997, type FunctionalAckBody, type X12Transaction } from "../src/index.ts";

const ENVELOPE = {
  sender_id: "S2000024", receiver_id: "S1000012", isa13: 1, gs06: 1, usage: "T" as const,
  date: "20260115", time: "1030", st02: "0001",
};

function parseBody(body: string[][]) {
  const rows = [["ST", "997", "0001"], ...body, ["SE", String(body.length + 2), "0001"]];
  const segments = rows.map((row, i) => ({ id: row[0]!, elements: row.slice(1), start: i, end: i + 1 }));
  const tx: X12Transaction = { st01: "997", st02: "0001", segments, start: 0, end: rows.length };
  return parse997(tx).findings.map((finding) => finding.code);
}

const AK1 = ["AK1", "PO", "1"];
const AK2 = ["AK2", "850", "0001"];
const segmentError = {
  segment: "PO1", position: "3", loop: "PO1", code: "8",
  elements: [
    { position: "1>2", reference: "107", code: "5", data: "bad" },
    { position: "4", reference: "212", code: "6", data: "1.0.0" },
  ],
};

describe("the 997", () => {
  it.each<[string, FunctionalAckBody]>([
    ["partial", {
      group_code: "PO", group_control: "1", result: "P", counts: { included: 3, received: 3, accepted: 2 },
      transactions: [
        { st01: "850", st02: "0001", result: "A", syntax_errors: [], segments: [] },
        { st01: "850", st02: "0002", result: "E", syntax_errors: ["5"], segments: [segmentError] },
        { st01: "850", st02: "0003", result: "R", syntax_errors: ["4", "5"], segments: [segmentError] },
      ],
    }],
    ["rejected", {
      group_code: "PO", group_control: "1", result: "R", counts: { included: 2, received: 1, accepted: 0 },
      syntax_errors: ["4", "5"],
    }],
  ])("reads back every detail of a %s answer it wrote", (status, body) => {
    const wire = render997(ENVELOPE, body);
    const parsed = parseX12(wire);
    expect(parsed.findings).toEqual([]);
    expect(parse997(parsed.interchanges[0]!.groups[0]!.transactions[0]!)).toEqual({
      syntax_errors: [], transactions: [], ...body, status, findings: [],
    });
    if (status === "partial") expect(wire).toContain("\nAK4*1>2*107*5*bad\n");
  });

  it("refuses an AK5 that accepts a transaction with errors", () => {
    const withSegment = [AK1, AK2, ["AK3", "PO1", "1", "", "8"], ["AK5", "A"], ["AK9", "A", "1", "1", "1"]];
    const withCode = [AK1, AK2, ["AK5", "A", "5"], ["AK9", "A", "1", "1", "1"]];
    expect(parseBody(withSegment)).toEqual(["AK5_CONTRADICTION"]);
    expect(parseBody(withCode)).toEqual(["AK5_CONTRADICTION"]);
    expect(() => build997Body({
      group_code: "PO", group_control: "1", result: "A", counts: { included: 1, received: 1, accepted: 1 },
      transactions: [{ st01: "850", st02: "0001", result: "A", syntax_errors: ["5"], segments: [] }],
    })).toThrow("AK5_CONTRADICTION");
  });

  it("refuses an AK9 that contradicts its own counts or transactions", () => {
    const refused: [string, string[][]][] = [
      ["AK9_CONTRADICTION", [["AK9", "A", "2", "2", "1"]]],
      ["AK9_CONTRADICTION", [["AK9", "P", "2", "2", "0"]]],
      ["AK9_CONTRADICTION", [["AK9", "P", "2", "2", "2"]]],
      ["AK9_CONTRADICTION", [["AK9", "R", "2", "2", "1"]]],
      ["AK9_COUNT", [["AK9", "P", "3", "1", "2"]]],
      ["AK9_CONTRADICTION", [AK2, ["AK5", "E", "5"], ["AK9", "A", "1", "1", "1"]]],
      ["DETAIL_COUNT", [AK2, ["AK5", "A"], ["AK9", "R", "1", "1", "0"]]],
      ["DETAIL_COUNT", [AK2, ["AK5", "R"], ["AK9", "A", "1", "1", "1"]]],
    ];
    for (const [code, body] of refused) expect(parseBody([AK1, ...body])).toContain(code);
    expect(() => build997Body({
      group_code: "PO", group_control: "1", result: "A", counts: { included: 2, received: 2, accepted: 1 },
    })).toThrow("AK9_CONTRADICTION");
  });

  it("reports a missing AK1, AK5 or AK9 and a repeated AK2", () => {
    const AK5 = ["AK5", "A"];
    expect(parseBody([["AK9", "A", "1", "1", "1"]])).toContain("NO_AK1");
    expect(parseBody([AK1])).toEqual(["NO_AK9"]);
    expect(parseBody([AK1, AK2, ["AK9", "A", "1", "1", "1"]])).toContain("NO_AK5");
    expect(parseBody([AK1, AK2, AK5, AK2, AK5, ["AK9", "A", "2", "2", "2"]])).toEqual(["DUPLICATE_AK2"]);
  });
});
