import { renderX12Group } from "@endpaper/edi";
import { describe, expect, it } from "vitest";
import { inspectX12 } from "../src/edi/inspector.ts";

const file = () => renderX12Group({
  sender_id: "S1000012", receiver_id: "S2000024", isa13: 7, gs06: 3, usage: "T", date: "20261221", time: "1500", functional_id: "PO",
  transactions: [{ st01: "850", st02: "1001", body: [
    ["BEG", "00", "SA", "PO-1001", "", "20261221", "", "AC"],
    ["CUR", "SE", "CAD"],
    ["N1", "BT", "", "15", "1000012"],
    ["N1", "ST", "", "15", "1000012"],
    ["N1", "VN", "", "15", "2000024"],
    ["PO1", "1", "2", "UN", "25.00", "SR", "EN", "9780000000019"],
    ["CTT", "1", "2"],
  ] }],
});
const bytes = (text: string) => new TextEncoder().encode(text);

describe("the file inspector", () => {
  it("pages by segment and refuses paging outside its limits", () => {
    const data = bytes(file());
    expect(inspectX12(data, { limit: 4 })).toMatchObject({ segment_total: 13, offset: 0, next_offset: 4 });
    const last = inspectX12(data, { offset: 11, limit: 4 });
    expect(last.segments.map((s) => s.id)).toEqual(["GE", "IEA"]);
    expect(last.next_offset).toBeNull();
    for (const limit of [0, 501]) expect(() => inspectX12(data, { limit })).toThrow(expect.objectContaining({ status: 400, code: "bad_limit" }));
    for (const offset of [-1, 1.5]) expect(() => inspectX12(data, { offset })).toThrow(expect.objectContaining({ status: 400, code: "bad_offset" }));
  });

  it("puts each finding on the segment that holds it", () => {
    const view = inspectX12(bytes(file().replace("SE*9*", "SE*99*")));
    expect(view.ok).toBe(false);
    expect(view.segments.filter((s) => s.findings.length).map((s) => [s.id, s.findings.map((f) => f.code)])).toEqual([["SE", ["SE01"]]]);
  });

  it("previews bytes that cannot be framed, with control characters visible", () => {
    const view = inspectX12(bytes(`not\tx12\r\n${"a".repeat(3000)}`));
    expect(view).toMatchObject({ ok: false, segments: [], segment_total: 0, next_offset: null });
    expect(view.raw_preview).toHaveLength(2000);
    expect(view.raw_preview!.startsWith("not␉x12␍␊aaa")).toBe(true);
  });
});
