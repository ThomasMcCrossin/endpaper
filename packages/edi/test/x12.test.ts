import { describe, expect, it } from "vitest";
import {
  inboundUsageAccepted, MAX_X12_BYTES, MAX_X12_SEGMENT_BYTES, MAX_X12_SEGMENTS, parseX12, renderX12, renderX12Group,
  stageInterchanges, transactionText, X12RenderError, type X12Delimiters, type X12EnvelopeInput,
} from "../src/index.ts";

const ENVELOPE = {
  sender_id: "S1000012", receiver_id: "S2000024", isa13: 1001, gs06: 77, usage: "T" as const,
  date: "20260115", time: "1030", functional_id: "PO",
};
const TILDE: X12Delimiters = { element: "*", component: ">", segment: "~" };

const write = (over: Partial<X12EnvelopeInput> = {}) =>
  renderX12({ ...ENVELOPE, transaction: { st01: "850", st02: "0001", body: [["NTE", "HELLO"]] }, ...over });
const withBody = (body: string[][]) => write({ transaction: { st01: "850", st02: "0001", body } });
const three = () => renderX12Group({
  ...ENVELOPE,
  transactions: ["0001", "0002", "0003"].map((st02) => ({ st01: "850", st02, body: [["NTE", "HELLO"]] })),
});
const codes = (wire: string) => parseX12(wire).findings.map((f) => f.code);
const bytes = (wire: string) => Uint8Array.from(wire, (c) => c.charCodeAt(0));

describe("reading what was written", () => {
  it.each([["newline", "\n", ""], ["tilde and CRLF", "~", "\r\n"]])(
    "returns the envelope, controls, body and exact offsets with %s terminators", (_, segment, wrap) => {
      const wire = write({ delimiters: { ...TILDE, segment } }).replaceAll(segment, segment + wrap);
      const parsed = parseX12(wire);
      expect(parsed.findings).toEqual([]);
      const ic = parsed.interchanges[0]!;
      expect(ic).toMatchObject({
        delimiters: { element: "*", component: ">", segment }, sender_qualifier: "ZZ", sender_id: "S1000012",
        receiver_qualifier: "ZZ", receiver_id: "S2000024", isa09: "260115", isa10: "1030", isa12: "00401",
        isa13: "000001001", usage: "T",
      });
      const group = ic.groups[0]!;
      expect(group).toMatchObject({ gs01: "PO", gs02: "S1000012", gs03: "S2000024", gs06: "77", gs08: "004010" });
      const tx = group.transactions[0]!;
      expect(tx.segments.map((s) => [s.id, ...s.elements])).toEqual([["ST", "850", "0001"], ["NTE", "HELLO"], ["SE", "3", "0001"]]);
      expect(transactionText(wire, tx)).toBe(["ST*850*0001", "NTE*HELLO", "SE*3*0001"].join(segment + wrap) + segment);
      const nte = tx.segments[1]!;
      expect(wire.slice(nte.start, nte.end)).toBe(`NTE*HELLO${segment}`);
    });

  it("keeps high bytes in text and refuses text that is not bytes", () => {
    const wire = write().replace("HELLO", "CAF\xe9 \x80\xff");
    const parsed = parseX12(bytes(wire));
    expect(parsed.ok).toBe(true);
    const nte = parsed.interchanges[0]!.groups[0]!.transactions[0]!.segments[1]!;
    expect(nte.elements).toEqual(["CAF\xe9 \x80\xff"]);
    expect(wire.slice(nte.start, nte.end)).toBe("NTE*CAF\xe9 \x80\xff\n");
    expect(codes(write().replace("HELLO", "\u0100"))).toEqual(["NOT_BYTES"]);
  });
});

describe("refusing a damaged file", () => {
  it("never reports a file cut at any byte as sound", () => {
    const wire = write();
    for (let n = 0; n < wire.length; n++) expect(parseX12(wire.slice(0, n)).ok, `cut at ${n}`).toBe(false);
  });

  it("refuses non-X12, a short or malformed ISA and clashing delimiters", () => {
    const wire = write();
    expect(codes("")).toEqual(["NO_ISA"]);
    expect(codes("order,isbn,qty")).toEqual(["NO_ISA"]);
    expect(codes(wire.slice(0, 105))).toEqual(["SHORT_ISA"]);
    expect(codes(wire.slice(0, 21) + "*" + wire.slice(22))).toEqual(["BAD_ISA"]);
    expect(codes(wire.replace("*U*00401*", "*U0*0401*"))).toEqual(["BAD_ISA"]);
    expect(codes(write({ delimiters: TILDE }).replaceAll("~", "A"))).toEqual(["BAD_DELIMITERS"]);
    expect(codes(wire.replace(">\n", "\n\n"))).toEqual(["BAD_DELIMITERS"]);
  });

  it("reports each wrong trailer count and control number", () => {
    const damage = [
      ["SE*3*", "SE*4*", "SE01"],
      ["SE*3*0001", "SE*3*0009", "SE02"],
      ["GE*1*", "GE*2*", "GE01"],
      ["GE*1*77", "GE*1*78", "GE02"],
      ["IEA*1*", "IEA*2*", "IEA01"],
      ["IEA*1*000001001", "IEA*1*000001002", "IEA02"],
    ] as const;
    for (const [from, to, code] of damage) expect(codes(write().replace(from, to))).toEqual([code]);
  });

  it("reports an unclosed transaction, an unclosed group and a missing IEA", () => {
    expect(codes(write().replace("SE*3*0001\nGE*1*77\n", ""))).toEqual(["UNCLOSED_ST"]);
    expect(codes(write().replace("GE*1*77\n", ""))).toEqual(["UNCLOSED_GS"]);
    expect(codes(write().replace("IEA*1*000001001\n", ""))).toEqual(["NO_IEA"]);
  });

  it("reports a line that falls outside its transaction", () => {
    expect(codes(write().replace("GE*1*77\n", "PO1*1\nGE*1*77\n"))).toEqual(["OUTSIDE_ST"]);
  });

  it("damages only the transaction that has no SE", () => {
    const staged = stageInterchanges(bytes(three().replace("SE*3*0002\n", "")));
    expect(staged.ok).toBe(false);
    expect(staged.findings.map((f) => f.code)).toEqual(["MISSING_SE"]);
    expect(staged.transactions.map((t) => [t.st02, t.syntax_errors])).toEqual([["0001", []], ["0002", ["2"]], ["0003", []]]);
  });

  it("reports a repeated transaction or group control number", () => {
    const wire = write();
    expect(codes(three().replaceAll("0002", "0001"))).toEqual(["DUPLICATE_ST02"]);
    const group = wire.slice(wire.indexOf("GS*"), wire.indexOf("IEA*"));
    expect(codes(wire.replace(group, group + group).replace("IEA*1*", "IEA*2*"))).toEqual(["DUPLICATE_GS06"]);
  });

  it("refuses an interchange or group version other than 00401 and 004010", () => {
    for (const [from, to, code] of [["*U*00401*", "*U*00501*", "ISA12"], ["*X*004010", "*X*005010", "GS08"]] as const) {
      const staged = stageInterchanges(bytes(write().replace(from, to)));
      expect(staged.ok).toBe(false);
      expect(staged.findings.map((f) => f.code)).toEqual([code]);
      expect(staged.groups[0]!.syntax_errors).toEqual(["2"]);
    }
  });

  it("tolerates trailing filler and whitespace but not filler followed by data", () => {
    for (const tail of ["\r\n \t", "\0\0\r\n", "\x1a"]) expect(parseX12(write() + tail).ok).toBe(true);
    expect(codes(`${write()}\0X`)).toEqual(["NO_ISA"]);
    expect(codes(write() + "\x1a" + write())).toEqual(["NO_ISA"]);
  });

  it("limits file bytes, segment bytes and segment count", () => {
    const full = write() + " ".repeat(MAX_X12_BYTES - write().length);
    expect(parseX12(full).ok).toBe(true);
    expect(codes(full + " ")).toEqual(["TOO_LARGE"]);

    const segmentOf = (length: number) => write().replace("HELLO", "A".repeat(length - "NTE*".length));
    expect(parseX12(segmentOf(MAX_X12_SEGMENT_BYTES)).ok).toBe(true);
    expect(codes(segmentOf(MAX_X12_SEGMENT_BYTES + 1))).toEqual(["SEGMENT_TOO_LONG"]);

    // GS, ST, SE, GE and IEA are counted besides the body.
    const segments = (count: number) => withBody(Array.from({ length: count - 5 }, () => ["NTE", "1"]));
    expect(parseX12(segments(MAX_X12_SEGMENTS)).ok).toBe(true);
    expect(codes(segments(MAX_X12_SEGMENTS + 1))).toEqual(["TOO_MANY_SEGMENTS"]);
  });

  it("stops at the findings limit, fails the file and returns no group it could not check", () => {
    const wire = renderX12Group({
      ...ENVELOPE,
      transactions: Array.from({ length: 1_000 }, (_, i) => ({ st01: "850", st02: String(i + 1000), body: [] })),
    }).replaceAll("SE*2*", "SE*9*").replace("GE*1000*", "GE*7*");
    const parsed = parseX12(wire);
    expect(parsed.ok).toBe(false);
    expect(parsed.findings).toHaveLength(1_001);
    expect(parsed.findings.at(-1)!.code).toBe("TOO_MANY_ISSUES");
    expect(parsed.interchanges[0]!.groups).toEqual([]);
  });
});

describe("writing", () => {
  it("addresses the file under the partner's own qualifier", () => {
    expect(parseX12(write({ receiver_qualifier: "14" })).interchanges[0]!.receiver_qualifier).toBe("14");
  });

  it("leaves out empty elements at the end of a segment", () => {
    expect(withBody([["NTE", "", "HELLO", "", ""]])).toContain("\nNTE**HELLO\n");
  });

  it("refuses a value, delimiter or envelope segment that would corrupt the file", () => {
    for (const value of ["A*B", "A>B", "A\nB", "Caf\xe9"]) expect(() => withBody([["NTE", value]])).toThrow(X12RenderError);
    for (const delimiters of [{ ...TILDE, segment: "*" }, { ...TILDE, element: " " }, { ...TILDE, segment: "A" }])
      expect(() => write({ delimiters })).toThrow(X12RenderError);
    for (const id of ["ISA", "GS", "ST", "SE", "GE", "IEA"]) expect(() => withBody([[id, "1"]])).toThrow(X12RenderError);
  });
});

it("accepts only production files in production, and test or production files in sandbox", () => {
  expect(inboundUsageAccepted("production", "P")).toBe(true);
  expect(inboundUsageAccepted("production", "T")).toBe(false);
  expect(inboundUsageAccepted("sandbox", "T")).toBe(true);
  expect(inboundUsageAccepted("sandbox", "P")).toBe(true);
  expect(inboundUsageAccepted("sandbox", "X")).toBe(false);
});
