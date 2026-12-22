import { describe, expect, it } from "vitest";
import { parse855, summarize855, type X12Segment, type X12Transaction } from "../src/index.ts";

const ISBN = "9780000000019";
const OTHER = "9780000000026";

interface Ack { code?: string; status?: string; qty?: number; sub?: [string, string]; sub2?: [string, string]; list?: [string, string] }

function ack({ code = "", status = "IA", qty = 5, sub, sub2, list = ["BI", "ACK"] }: Ack): string[] {
  const row = new Array<string>(30).fill("");
  row.splice(0, 4, "ACK", status, String(qty), "UN");
  if (sub) row.splice(7, 2, ...sub);
  if (sub2) row.splice(9, 2, ...sub2);
  row.splice(27, 3, ...list, code);
  return row;
}

function summary(acks: Ack[], { ordered = 5, ctt = ["1", String(ordered)] } = {}) {
  const rows = [
    ["ST", "855", "0001"],
    ["BAK", "00", "AC", "PO-1", "20260115", "", "REF-1", "", "DOC-1", "20260115"],
    ["CUR", "BY", "CAD"],
    ["PO1", "1", String(ordered), "UN", "10.00", "NT", "EN", ISBN],
    ...acks.map(ack),
    ["CTT", ...ctt],
    ["SE", "0", "0001"],
  ];
  const segments: X12Segment[] = rows.map(([id = "", ...elements], i) => ({ id, elements, start: i * 10, end: i * 10 + 5 }));
  const tx: X12Transaction = { st01: "855", st02: "0001", segments, start: 0, end: segments.length * 10 };
  return summarize855(parse855(tx));
}

const codes = (s: ReturnType<typeof summary>) => s.issues.map((i) => i.code);
const buckets = (s: ReturnType<typeof summary>) => {
  const { shipping, backordered, cancelled, separate, substituted } = s.counts;
  return { shipping, backordered, cancelled, separate, substituted };
};
const NONE = { shipping: 0, backordered: 0, cancelled: 0, separate: 0, substituted: 0 };

describe("a cancelled line that names another edition", () => {
  it.each<Ack>([{ code: "CJ", status: "IR" }, { status: "IR" }])("is cancelled, not substituted (%o)", (a) => {
    const s = summary([{ ...a, sub: ["RR", OTHER] }]);
    expect(buckets(s)).toEqual({ ...NONE, cancelled: 5 });
    expect(s.lines[0]).toMatchObject({
      qty_cancelled: 5, qty_substituted: 0, substitute_isbns: [], substitution_codes: [], suggested_isbns: [OTHER],
    });
    expect(codes(s)).not.toContain("SUBSTITUTION");
    const said = a.code ? "5 (CJ)" : "5";
    expect(s.issues.find((i) => i.code === "SUGGESTION")).toEqual({
      severity: "warning", line: 1, code: "SUGGESTION",
      message: `Line 1 (${ISBN}): ${said} cancelled, so nothing is coming. The supplier suggests ISBN ${OTHER}; order it separately if wanted.`,
    });
    expect(s.held).toBe(false);
  });

  it("suggests nothing when the named book is the ordered one", () => {
    const s = summary([{ code: "CJ", status: "IR", sub: ["RR", ISBN] }]);
    expect(s.lines[0]?.suggested_isbns).toEqual([]);
    expect(codes(s)).not.toContain("SUGGESTION");
  });

  it("leaves a backordered substitute as a substitute", () => {
    const s = summary([{ code: "BO", sub: ["RR", OTHER] }]);
    expect(s.lines[0]).toMatchObject({ qty_cancelled: 5, qty_substituted: 5, substitute_isbns: [OTHER], suggested_isbns: [] });
  });
});

describe("ACK01 without a detailed status", () => {
  it.each([["IA", "shipping"], ["IB", "backordered"], ["IR", "cancelled"]] as const)("%s means %s", (status, bucket) => {
    const s = summary([{ status }]);
    expect(buckets(s)).toEqual({ ...NONE, [bucket]: 5 });
    expect(s.lines[0]?.statuses[0]?.effect).toBe(bucket);
    expect(codes(s)).not.toContain("ACK01");
    expect(codes(s)).not.toContain("ACK_CONFLICT");
    expect(s.held).toBe(false);
  });

  it("holds an unknown ACK01, saying so once", () => {
    const s = summary([{ status: "ZZ" }]);
    expect(buckets(s)).toEqual(NONE);
    expect(s.hold_codes).toEqual(["NO_EFFECT"]);
    expect(codes(s).filter((c) => ["NO_EFFECT", "ACK01", "NO_ACK29"].includes(c))).toEqual(["NO_EFFECT"]);
  });

  it.each<[Ack, string]>([
    [{ code: "ZZ" }, "UNKNOWN_ACK29"],
    [{ code: "MB" }, "UNKNOWN_ACK29"],
    [{ code: "AC", list: ["PO", "850"] }, "ACK_LIST"],
  ])("never stands in for a status code that can't be applied (%o)", (a, hold) => {
    const s = summary([a]);
    expect(buckets(s)).toEqual(NONE);
    expect(s.hold_codes).toEqual([hold]);
    expect(codes(s)).not.toContain("NO_EFFECT");
  });

  it.each([["AC", true], ["WI", true], ["CA", true], ["BO", false]] as const)("IB against %s conflicts: %s", (code, conflict) => {
    const found = codes(summary([{ code, status: "IB" }]));
    expect(found.includes("ACK_CONFLICT")).toBe(conflict);
    expect(found).not.toContain("ACK01");
  });
});

describe("contradictions hold the acknowledgement", () => {
  it("holds more acknowledged than ordered", () => {
    const s = summary([{ code: "AC", qty: 4 }, { code: "BO", qty: 3 }]);
    expect(s.hold_codes).toEqual(["ACK_EXCEEDS"]);
    expect(codes(s)).not.toContain("ACK_SUM");
    expect(s.issues.find((i) => i.code === "ACK_EXCEEDS")?.message)
      .toBe("Line 1: statuses cover 7 but only 5 were ordered. The acknowledgement is held.");
  });

  it("only warns about less acknowledged than ordered", () => {
    const s = summary([{ code: "AC", qty: 3 }]);
    expect(s.held).toBe(false);
    expect(s.issues.find((i) => i.code === "ACK_SUM")?.severity).toBe("warning");
  });

  it.each([[["2", "5"], "CTT01"], [["1", "6"], "CTT02"]] as const)("holds totals %o that disagree with the lines", (ctt, code) => {
    const s = summary([{ code: "AC" }], { ctt: [...ctt] });
    expect(s.hold_codes).toEqual([code]);
    expect(s.issues.find((i) => i.code === code)?.severity).toBe("error");
  });

  it("holds a line with no ACK", () => {
    const s = summary([]);
    expect(s.hold_codes).toEqual(["NO_ACK"]);
    expect(s.issues.find((i) => i.code === "NO_ACK")?.severity).toBe("error");
  });
});

describe("a rejected item whose status code cannot be applied", () => {
  it.each<[Ack, string]>([
    [{ code: "ZZ" }, "UNKNOWN_ACK29"],
    [{ code: "MB" }, "UNKNOWN_ACK29"],
    [{ code: "AC", list: ["PO", "850"] }, "ACK_LIST"],
  ])("is cancelled and still held (%o)", (a, hold) => {
    const s = summary([{ ...a, status: "IR", sub: ["RR", OTHER] }]);
    expect(buckets(s)).toEqual({ ...NONE, cancelled: 5 });
    expect(s.lines[0]).toMatchObject({ qty_substituted: 0, suggested_isbns: [OTHER] });
    expect(codes(s)).not.toContain("SUBSTITUTION");
    expect(codes(s)).not.toContain("ACK_CONFLICT");
    expect(s.hold_codes).toEqual([hold]);
  });

  it("is cancelled without a substitute too", () => {
    const s = summary([{ code: "ZZ", status: "IR" }]);
    expect(buckets(s)).toEqual({ ...NONE, cancelled: 5 });
    expect(s.hold_codes).toEqual(["UNKNOWN_ACK29"]);
  });

  it.each(["IA", "IB"])("leaves %s without an effect", (status) => {
    expect(buckets(summary([{ code: "ZZ", status }]))).toEqual(NONE);
  });
});

describe("a supplier item number", () => {
  it("is not another book", () => {
    const s = summary([{ code: "AC", sub: ["VN", "SKU-123"] }]);
    expect(buckets(s)).toEqual({ ...NONE, shipping: 5 });
    expect(codes(s)).not.toContain("SUBSTITUTION");
    expect(s.issues.filter((i) => i.code === "ITEM_NUMBER")).toEqual([{
      severity: "warning", line: 1, code: "ITEM_NUMBER",
      message: `Line 1 (${ISBN}): 5 (AC) also named VN SKU-123, the supplier's own item number, so the copies are not counted as a substitution.`,
    }]);
    expect(s.held).toBe(false);
  });

  it.each<Ack>([{ code: "CJ", status: "IR" }, { status: "IR" }])("is not suggested on cancelled copies (%o)", (a) => {
    const s = summary([{ ...a, sub: ["VN", "SKU-123"] }]);
    expect(buckets(s)).toEqual({ ...NONE, cancelled: 5 });
    expect(codes(s)).not.toContain("SUGGESTION");
    expect(codes(s)).toContain("ITEM_NUMBER");
  });

  it.each<Ack>([{ code: "AN", sub: ["VN", "SKU-123"] }, { code: "AC", sub: ["RR", "unreadable"] }])("leaves a substitution as it was (%o)", (a) => {
    const s = summary([a]);
    expect(s.counts.substituted).toBe(5);
    expect(codes(s)).not.toContain("ITEM_NUMBER");
  });

  it.each([[["VN", "SKU-123"], ["RR", OTHER]], [["RR", OTHER], ["VN", "SKU-123"]]])("sent beside another book is still a substitution (%o)", (first, second) => {
    const s = summary([{ code: "AC", sub: first as [string, string], sub2: second as [string, string] }]);
    expect(s.counts.substituted).toBe(5);
    expect(s.lines[0]?.substitute_isbns).toEqual([OTHER]);
    expect(codes(s)).not.toContain("ITEM_NUMBER");
  });

  it("that is another book's ISBN-13 is pointed out, and not counted", () => {
    for (const a of [{ code: "AC", sub: ["VN", OTHER] }, { code: "AC", sub: ["RR", ISBN], sub2: ["VN", OTHER] }] satisfies Ack[]) {
      const s = summary([a]);
      expect(buckets(s)).toEqual({ ...NONE, shipping: 5 });
      expect(s.lines[0]?.substitute_isbns).toEqual([]);
      expect(s.issues.find((i) => i.code === "ITEM_NUMBER")?.message).toContain("another book's ISBN; ask the supplier which book is coming.");
    }
  });

  it("that is the ordered ISBN-13 is not called another book", () => {
    const s = summary([{ code: "AC", sub: ["VN", ISBN] }]);
    expect(buckets(s)).toEqual({ ...NONE, shipping: 5 });
    expect(s.issues.find((i) => i.code === "ITEM_NUMBER")?.message).not.toContain("another book");
  });
});
