import { describe, expect, it } from "vitest";
import {
  acknowledgeGroup, correlate997, MAX_X12_FINDINGS, parseX12, render997, renderX12Group, sentGroups, stageInterchanges,
  transactionText, X12RenderError, type AckTransaction, type X12GroupInput,
} from "../src/index.ts";

const bytes = (wire: string) => new TextEncoder().encode(wire);
const STORE = "S1000012";
const SUPPLIER = "S2000024";

function input(count: number, overrides: Partial<X12GroupInput> = {}): X12GroupInput {
  return {
    sender_id: STORE, receiver_id: SUPPLIER, isa13: 1, gs06: 1, usage: "T", date: "20260115", time: "1030", functional_id: "PO",
    transactions: Array.from({ length: count }, (_, i) => ({ st01: "850", st02: String(i + 1).padStart(4, "0"), body: [["NTE", `N${i + 1}`]] })),
    ...overrides,
  };
}
const wire = (count: number, overrides: Partial<X12GroupInput> = {}) => renderX12Group(input(count, overrides));
const codes = (text: string) => parseX12(text).findings.map((f) => f.code);

describe("qualifiers", () => {
  const qualifiers = (overrides: Partial<X12GroupInput>) => {
    const [ic] = parseX12(wire(1, overrides)).interchanges;
    return [ic?.sender_qualifier, ic?.receiver_qualifier];
  };

  it("puts each on its own side", () => {
    expect(qualifiers({})).toEqual(["ZZ", "ZZ"]);
    expect(qualifiers({ qualifier: "01" })).toEqual(["ZZ", "01"]);
    expect(qualifiers({ sender_qualifier: "12", receiver_qualifier: "14", qualifier: "01" })).toEqual(["12", "14"]);
  });

  it.each(["sender_qualifier", "receiver_qualifier", "qualifier"] as const)("refuses a malformed %s", (field) => {
    for (const value of ["Z", "ZZZ", "zz", "Z "]) expect(() => wire(1, { [field]: value })).toThrow(X12RenderError);
  });
});

describe("writer values", () => {
  it.each<Partial<X12GroupInput>>([
    { date: "20260230" }, { date: "20261301" }, { time: "2400" }, { time: "1260" },
    { gs_sender: "A" }, { gs_receiver: "A".repeat(16) }, { gs_sender: "store" }, { gs_receiver: "  " },
    { gs_sender: "AB*CD" }, { gs_receiver: "AB>CD" }, { gs_sender: "AB_CD" },
  ])("refuses %j", (overrides) => {
    expect(() => wire(1, overrides)).toThrow(X12RenderError);
  });

  it("keeps a legitimate GS02 and GS03", () => {
    const [ic] = parseX12(wire(1, { gs_sender: "STORE-01", gs_receiver: "SUP 2" })).interchanges;
    expect([ic?.groups[0]?.gs02, ic?.groups[0]?.gs03]).toEqual(["STORE-01", "SUP 2"]);
  });
});

describe("a transaction with no SE", () => {
  it.each([[2], [3]])("damages only transaction %i of three", (target) => {
    const text = wire(3).replace(`SE*3*000${target}\n`, "");
    const staged = stageInterchanges(bytes(text));
    expect(staged.ok).toBe(false);
    expect(staged.findings.map((f) => f.code)).toEqual(["MISSING_SE"]);
    expect(staged.groups).toHaveLength(1);
    expect(staged.transactions.map((t) => t.syntax_errors)).toEqual([1, 2, 3].map((n) => (n === target ? ["2"] : [])));
    const damaged = staged.transactions[target - 1]!;
    expect(transactionText(text, damaged.transaction)).toBe(`ST*850*000${target}\nNTE*N${target}\n`);
    expect(staged.findings[0]?.offset).toBe(damaged.transaction.start);
    const answer = acknowledgeGroup(staged.groups[0]!)!;
    expect(answer.result).toBe("P");
    expect(answer.counts).toEqual({ included: 3, received: 3, accepted: 2 });
    expect(answer.transactions?.filter((t) => t.result === "R").map((t) => [t.st02, t.syntax_errors])).toEqual([[`000${target}`, ["2"]]]);
  });

  it("still stops at a GS, ISA or IEA inside a transaction", () => {
    expect(codes(wire(1).replace("SE*3*0001\nGE*1*1\n", ""))).toEqual(["UNCLOSED_ST"]);
  });
});

describe("filler and whitespace", () => {
  it.each(["\0", "\x1a", "\r\n\x1a", "\0\0 \r\n\t\0"])("ignores trailing %j with one warning", (tail) => {
    const parsed = parseX12(wire(1) + tail);
    expect(parsed.ok).toBe(true);
    expect(parsed.findings.map((f) => [f.severity, f.code])).toEqual([["warning", "TRAILING_BYTES"]]);
    expect(parsed.interchanges).toHaveLength(1);
  });

  it("still refuses filler followed by data, or in the middle", () => {
    expect(codes(`${wire(1)}\0X`)).toEqual(["NO_ISA"]);
    expect(codes(wire(1) + "\0" + wire(1, { isa13: 2 }))).toEqual(["NO_ISA"]);
    expect(codes(wire(1).replace("\nST*", "\n\0ST*"))).toEqual(["BAD_SEGMENT_ID"]);
    expect(codes(wire(1).replace("\nST*", "\n\x1aST*"))).toEqual(["BAD_SEGMENT_ID"]);
  });

  it.each([["\n", "\n \t\r\n"], ["~", "\r\n\r\n  "]])("skips whitespace runs after the %j terminator, keeping offsets", (segment, gap) => {
    const text = wire(2, { delimiters: { element: "*", component: ">", segment } }).split(segment).join(segment + gap);
    const parsed = parseX12(text);
    expect(parsed.findings).toEqual([]);
    const all = parsed.interchanges[0]!.groups[0]!.transactions.flatMap((t) => t.segments);
    expect(all.map((s) => text.slice(s.start, s.end))).toEqual(all.map((s) => [s.id, ...s.elements].join("*") + segment));
    expect(all).toHaveLength(6);
  });
});

describe("versions", () => {
  it.each([
    ["ISA12", "*U*00401*", "*U*00501*"],
    ["GS08", "*X*004010\n", "*X*005010\n"],
  ] as const)("rejects a wrong %s in any document type", (code, from, to) => {
    const types = [wire(1), wire(1, { functional_id: "PR", transactions: [{ st01: "855", st02: "0001", body: [] }] })];
    for (const text of types) {
      const damaged = text.replace(from, to);
      const staged = stageInterchanges(bytes(damaged));
      expect(staged.ok).toBe(false);
      expect(staged.findings.map((f) => [f.severity, f.code, f.offset]))
        .toEqual([["error", code, code === "ISA12" ? 0 : damaged.indexOf("GS*")]]);
      expect(staged.groups[0]?.syntax_errors).toEqual(["2"]);
      const answer = acknowledgeGroup(staged.groups[0]!)!;
      expect(answer.result).toBe("R");
      expect(answer.counts.accepted).toBe(0);
      expect(answer.syntax_errors).toEqual(["2"]);
    }
  });
});

describe("partial 997 naming only rejects", () => {
  const statuses = (received: number, accepted: number, rejected: string[]) => {
    const transactions: AckTransaction[] = rejected.map((st02) => ({ st01: "850", st02, result: "R", syntax_errors: ["5"], segments: [] }));
    const ack = render997(
      { sender_id: SUPPLIER, receiver_id: STORE, isa13: 2, gs06: 2, usage: "T", date: "20260115", time: "1030", st02: "0001" },
      { group_code: "PO", group_control: "1", result: "P", counts: { included: 3, received, accepted }, transactions },
    );
    const staged = stageInterchanges(bytes(ack));
    return correlate997(staged.transactions[0]!, staged.groups[0]!.group, sentGroups(bytes(wire(3)))).transactions.map((t) => t.status);
  };

  it("accepts the unnamed when the counts prove it", () => {
    expect(statuses(3, 2, ["0002"])).toEqual(["accepted", "rejected", "accepted"]);
  });

  it("leaves them unreported when the named rejects do not add up or not all arrived", () => {
    expect(statuses(3, 1, ["0002"])).toEqual(["unreported", "rejected", "unreported"]);
    expect(statuses(2, 1, ["0002"])).toEqual(["unreported", "rejected", "unreported"]);
  });
});

describe("findings limit", () => {
  const badCounts = (n: number) => wire(n).replace(/SE\*3\*/g, "SE*9*");

  it("stops reading, returns no open group and fails", () => {
    const text = bytes(badCounts(20_000));
    const started = performance.now();
    const staged = stageInterchanges(text);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(staged.findings).toHaveLength(MAX_X12_FINDINGS + 1);
    expect(staged.findings.at(-1)?.code).toBe("TOO_MANY_ISSUES");
    expect(staged.ok).toBe(false);
    expect(staged.groups).toEqual([]);
  });

  it("keeps every finding at exactly the limit", () => {
    const staged = stageInterchanges(bytes(badCounts(MAX_X12_FINDINGS)));
    expect(staged.findings).toHaveLength(MAX_X12_FINDINGS);
    expect(staged.groups).toHaveLength(1);
  });

  it("does not return a group whose own trailer finding was the one over the limit", () => {
    const staged = stageInterchanges(bytes(badCounts(MAX_X12_FINDINGS).replace(`GE*${MAX_X12_FINDINGS}*`, "GE*7*")));
    expect(staged.findings.at(-1)?.code).toBe("TOO_MANY_ISSUES");
    expect(staged.groups).toEqual([]);
  });

  it("caps staging findings without clearing any transaction code", () => {
    const n = MAX_X12_FINDINGS + 5;
    const staged = stageInterchanges(bytes(wire(n).replace("GS*PO*", "GS*PR*")));
    expect(staged.findings).toHaveLength(MAX_X12_FINDINGS + 1);
    expect(staged.findings.at(-1)?.code).toBe("TOO_MANY_ISSUES");
    expect(staged.ok).toBe(false);
    expect(staged.transactions.every((t) => t.syntax_errors.includes("6"))).toBe(true);
    expect(acknowledgeGroup(staged.groups[0]!)?.counts).toEqual({ included: n, received: n, accepted: 0 });
  });
});

it("cuts a finding's text short when it quotes a very long element", () => {
  const long = wire(1).replace("SE*3*0001", `SE*3*${"9".repeat(4_000)}`);
  expect(parseX12(long).findings.map((f) => [f.code, f.message.length])).toEqual([["SE02", 300]]);
});
