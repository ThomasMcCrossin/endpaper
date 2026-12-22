import { describe, expect, it } from "vitest";
import { MAX_X12_BYTES, parseX12, renderX12Group, type X12Delimiters } from "@endpaper/edi";
import { inspectX12 } from "../src/edi/inspector.ts";

const order = (st02: string) => ({
  st01: "850",
  st02,
  body: [
    ["BEG", "00", "SA", `PO-${st02}`, "", "20261221", "", "AC"],
    ["CUR", "SE", "CAD"],
    ["CSH", "Y"],
    ["N1", "BT", "", "15", "1000012"],
    ["N1", "ST", "", "15", "1000012"],
    ["N1", "VN", "", "15", "2000024"],
    ["PO1", "1", "2", "UN", "25.00", "SR", "EN", "9780000000019"],
    ["CTT", "1", "2"],
  ],
});

function file(delimiters?: X12Delimiters, count = 1): string {
  return renderX12Group({
    sender_id: "S1000012", receiver_id: "S2000024", isa13: 7, gs06: 3, usage: "T", date: "20261221", time: "1500",
    functional_id: "PO", delimiters,
    transactions: Array.from({ length: count }, (_, i) => order(String(1001 + i).padStart(4, "0"))),
  });
}
const bytes = (text: string) => new TextEncoder().encode(text);

describe("inspectX12", () => {
  it("lists every segment in order with refs, labels and depth", () => {
    const view = inspectX12(bytes(file()));
    expect(view.ok).toBe(true);
    expect(view.raw_preview).toBeNull();
    expect(view.segments.map((s) => s.id)).toEqual(["ISA", "GS", "ST", "BEG", "CUR", "CSH", "N1", "N1", "N1", "PO1", "CTT", "SE", "GE", "IEA"]);
    expect(view.segments.map((s) => s.depth)).toEqual([0, 1, 2, 3, 3, 3, 3, 3, 3, 3, 3, 2, 1, 0]);
    expect(view.segments.map((s) => s.index)).toEqual(view.segments.map((_, i) => i + 1));
    expect(view.segments[0]!.elements.map((e) => e.ref)).toContain("ISA16");
    expect(view.segments[0]!.elements).toHaveLength(16);
    expect(view.segments[0]!.elements[5]).toEqual({ ref: "ISA06", value: "S1000012       " });
    expect(view.segments[3]!.label).toBe("Purchase order header");
    expect(view.segments[3]!.elements[2]).toEqual({ ref: "BEG03", value: "PO-1001" });
    expect(view.envelopes).toEqual([{
      sender: "S1000012", receiver: "S2000024", isa13: "000000007", usage: "T", created: "2026-12-21 15:00",
      delimiters: { element: "*", component: ">", segment: "\n" },
      groups: [{ gs01: "PO", gs06: "3", gs08: "004010", transactions: [{ st01: "850", st02: "1001", first_segment: 3, segment_count: 10, ok: true }] }],
    }]);
    expect(view.file_findings).toEqual([]);
  });

  it.each([
    { element: "*", component: ">", segment: "\n" },
    { element: "|", component: ":", segment: "~" },
    { element: "*", component: ">", segment: "\r" },
  ])("agrees with the parser's offsets for delimiters $element $segment", (delimiters) => {
    let text = file(delimiters, 3);
    if (delimiters.segment === "~") text = text.replaceAll("~", "~\r\n");
    if (delimiters.segment === "\r") text = text.replaceAll("\r", "\r\n");
    text = `  ${text}\r\n${text.replace("000000007", "000000008").replace(/000000007/, "000000008")}`;
    const parsed = parseX12(bytes(text));
    expect(parsed.ok).toBe(true);
    const view = inspectX12(bytes(text), { limit: 500 });
    const byStart = new Map(view.segments.map((s) => [s.start, s]));
    for (const interchange of parsed.interchanges) {
      expect(byStart.get(interchange.start)!.id).toBe("ISA");
      for (const group of interchange.groups) for (const tx of group.transactions) for (const segment of tx.segments) {
        const shown = byStart.get(segment.start)!;
        expect([shown.id, shown.end, shown.elements.map((e) => e.value)]).toEqual([segment.id, segment.end, segment.elements]);
      }
    }
    expect(view.envelopes).toHaveLength(2);
  });

  it("puts each finding once on the segment that holds it, including document findings", () => {
    const text = file().replace("SE*10*", "SE*99*").replace("9780000000019", "9780000000018");
    const view = inspectX12(bytes(text));
    expect(view.ok).toBe(false);
    const all = [...view.segments.flatMap((s) => s.findings.map((f) => ({ id: s.id, code: f.code }))), ...view.file_findings];
    expect(all).toContainEqual({ id: "SE", code: "SE01" });
    expect(all).toContainEqual({ id: "PO1", code: "ID_INVALID" });
    expect(all.filter((f) => f.code === "SE01")).toHaveLength(1);
    expect(view.envelopes[0]!.groups[0]!.transactions[0]!.ok).toBe(false);
    expect(view.segments.find((s) => s.id === "PO1")!.elements.at(-1)!.value).toBe("9780000000018");
  });

  it("shows junk between envelopes and after a fault the parser stops at", () => {
    const view = inspectX12(bytes(`${file()}hello*world\n${file()}`), { limit: 500 });
    expect(view.ok).toBe(false);
    const junk = view.segments.find((s) => s.id === "hello")!;
    expect(junk).toMatchObject({ depth: 0, label: null });
    expect(junk.findings.map((f) => f.code)).toContain("NO_ISA");
    expect(view.segment_total).toBe(29);
    expect(view.envelopes).toHaveLength(2);
  });

  it("keeps an unfinished transaction not ok and reports file-level findings separately", () => {
    const view = inspectX12(bytes(file().split("CTT")[0]!));
    expect(view.ok).toBe(false);
    expect(view.envelopes[0]!.groups[0]!.transactions[0]!.ok).toBe(false);
    const whitespace = inspectX12(bytes(`\n${file()}`));
    expect(whitespace.ok).toBe(true);
    expect(whitespace.file_findings.map((f) => f.code)).toEqual(["LEADING_WHITESPACE"]);
  });

  it("pages by segment and ends with a null next_offset", () => {
    const data = bytes(file());
    const first = inspectX12(data, { limit: 5 });
    expect(first).toMatchObject({ segment_total: 14, offset: 0, next_offset: 5 });
    const last = inspectX12(data, { offset: 10, limit: 5 });
    expect(last.segments.map((s) => s.index)).toEqual([11, 12, 13, 14]);
    expect(last.next_offset).toBeNull();
    expect(inspectX12(data, { offset: 100 }).segments).toEqual([]);
  });

  it("refuses bad paging", () => {
    for (const options of [{ limit: 501 }, { limit: 0 }, { offset: -1 }, { offset: 1.5 }])
      expect(() => inspectX12(bytes(file()), options)).toThrowError(expect.objectContaining({ status: 400 }));
  });

  it("previews bytes that cannot be framed, with control characters visible", () => {
    const view = inspectX12(bytes(`not\tx12\r\n${"a".repeat(3000)}`));
    expect(view).toMatchObject({ ok: false, segments: [], envelopes: [], segment_total: 0, next_offset: null });
    expect(view.raw_preview).toHaveLength(2000);
    expect(view.raw_preview!.startsWith("not␉x12␍␊aaa")).toBe(true);
    expect(view.file_findings.map((f) => f.code)).toContain("NO_ISA");
    expect(inspectX12(new Uint8Array(0))).toMatchObject({ ok: false, raw_preview: "" });
    expect(inspectX12(new Uint8Array(MAX_X12_BYTES + 1)).file_findings.map((f) => f.code)).toEqual(["TOO_LARGE"]);
  });

  it("handles an 8 MB file quickly", () => {
    const head = file().split("BEG")[0]!;
    const big = bytes(head + "REF*ZZ*x\n".repeat(880_000));
    const started = performance.now();
    const view = inspectX12(big, { offset: 100_000, limit: 500 });
    expect(view.segments).toHaveLength(500);
    expect(view.file_findings.map((f) => f.code)).toContain("VIEW_TRUNCATED");
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
