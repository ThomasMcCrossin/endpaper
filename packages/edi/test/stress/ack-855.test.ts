import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CBISAC_ACK_CODES, CBISAC_DRAFT_ACK_CODES, parse855, summarize855 } from "../../src/index.ts";
import { check } from "./support/config.ts";
import { body855, type AckSpec, type PoaLine } from "./support/documents.ts";
import { isbn13, looseTx } from "./support/gen.ts";

const ISBN = isbn13(1);
const OTHER = isbn13(2);
const summary = (line: Partial<PoaLine> & { acks: AckSpec[] }) => {
  const ordered = line.ordered ?? line.acks.reduce((n, a) => n + a.qty, 0);
  return summarize855(parse855(looseTx("855", body855("PO-1", [{ isbn: ISBN, ...line, ordered }]))));
};
const buckets = (s: ReturnType<typeof summary>) => ({
  shipping: s.counts.shipping, backordered: s.counts.backordered, cancelled: s.counts.cancelled, separate: s.counts.separate,
});
const NONE = { shipping: 0, backordered: 0, cancelled: 0, separate: 0 };
const SUBSTITUTIONS = ["IS", "AN", "BC"];

/** What the code's family means in CBISAC, stated here apart from the table under test. */
function family(code: string): keyof typeof NONE {
  if (code === "WI") return "separate";
  if (code === "IB" || code.startsWith("B")) return "backordered";
  if (code === "IR" || code === "OP" || /^[CK]/.test(code)) return "cancelled";
  return "shipping";
}
const status = (code: string) => (family(code) === "cancelled" ? "IR" : "IA");

describe("every CBISAC status code", () => {
  it.each([...CBISAC_ACK_CODES.keys()])("%s lands in its own bucket", (code) => {
    const s = summary({ acks: [{ code, qty: 3, status: status(code) }] });
    const bucket = SUBSTITUTIONS.includes(code) ? "cancelled" : family(code);
    expect(buckets(s)).toEqual({ ...NONE, [bucket]: 3 });
    expect(s.counts.substituted).toBe(SUBSTITUTIONS.includes(code) ? 3 : 0);
    expect(s.lines[0]!.statuses[0]).toMatchObject({ known: true, unknown: false, draft: false });
    expect(s.issues.map((i) => i.code)).not.toContain("ACK_CONFLICT");
    expect(s.held).toBe(false);
  });
});

describe("several statuses on one line", () => {
  const codes = [...CBISAC_ACK_CODES.keys()].filter((c) => !SUBSTITUTIONS.includes(c));
  const acksArb = fc.array(fc.record({ code: fc.constantFrom(...codes), qty: fc.integer({ min: 1, max: 500 }) }), { minLength: 1, maxLength: 8 });

  it("sums by effect against the ordered quantity and reports any difference", () => {
    check(fc.property(acksArb, fc.integer({ min: -3, max: 3 }), (acks, gap) => {
      const total = acks.reduce((n, a) => n + a.qty, 0);
      const ordered = Math.max(0, total + gap);
      const s = summary({ ordered, acks: acks.map((a) => ({ ...a, status: status(a.code) })) });
      const want = { ...NONE };
      for (const a of acks) want[family(a.code)] += a.qty;
      expect(buckets(s)).toEqual(want);
      expect(s.issues.some((i) => i.code === "ACK_SUM")).toBe(total < ordered);
      expect(s.hold_codes.includes("ACK_EXCEEDS")).toBe(total > ordered);
    }), 200);
  });

  it("reads part shipped, part backordered, part cancelled", () => {
    const s = summary({ ordered: 10, acks: [{ code: "AC", qty: 4 }, { code: "BO", qty: 5, date: "20260301" }, { code: "OP", qty: 1, status: "IR" }] });
    expect(buckets(s)).toEqual({ shipping: 4, backordered: 5, cancelled: 1, separate: 0 });
    expect(s.lines[0]!.dates).toEqual([{ source: "ACK", kind: "ship", date: "2026-03-01", qty: 5, code: "BO" }]);
  });

  it("keeps a schedule date without counting its copies again", () => {
    const s = summary({ acks: [{ code: "BO", qty: 5 }], extra: [["SCH", "5", "UN", "", "WH1", "067", "20260315"]] });
    expect(buckets(s)).toEqual({ ...NONE, backordered: 5 });
    expect(s.lines[0]!.dates).toEqual([{ source: "SCH", kind: "delivery", date: "2026-03-15", qty: 5, code: "WH1" }]);
  });
});

describe("changes to what was ordered", () => {
  it.each([["RR", OTHER], ["AI", "0000000027"], ["SR", `0${OTHER}`]])("counts a %s substitute as not coming under the ordered ISBN", (qualifier, id) => {
    const s = summary({ acks: [{ code: "AC", qty: 2, substitute: [qualifier, id] }, { code: "AC", qty: 1 }] });
    expect(buckets(s)).toEqual({ ...NONE, shipping: 1, cancelled: 2 });
    expect(s.counts.substituted).toBe(2);
    expect(s.lines[0]!.substitute_isbns).toHaveLength(1);
  });

  it("does not call the ordered book a substitute for itself", () => {
    const s = summary({ acks: [{ code: "AC", qty: 2, substitute: ["RR", ISBN] }] });
    expect(buckets(s)).toEqual({ ...NONE, shipping: 2 });
  });

  it("reports a smaller quantity than ordered", () => {
    const s = summary({ ordered: 10, acks: [{ code: "AC", qty: 7 }] });
    expect(buckets(s)).toEqual({ ...NONE, shipping: 7 });
    expect(s.issues.map((i) => i.code)).toContain("ACK_SUM");
  });

  it("uses the current price from CTP and says it changed", () => {
    const s = summary({ acks: [{ code: "AC", qty: 1 }], extra: [["CTP", "", "SLP", "24.00", "", "", "DIS", ".5"]] });
    expect(s.lines[0]).toMatchObject({ original_net_cents: 1000, current_net_cents: 1200, unit_cost_cents: 1200 });
    expect(s.issues.map((i) => i.code)).toContain("PRICE_CHANGED");
  });
});

describe("codes the list does not have", () => {
  const unknown = fc.string({ unit: fc.constantFrom(..."ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'"), minLength: 1, maxLength: 4 })
    .filter((c) => !CBISAC_ACK_CODES.has(c) && !CBISAC_DRAFT_ACK_CODES.has(c));

  it("never counts as accepted, is reported once and holds", () => {
    check(fc.property(unknown, fc.constantFrom("IA", "IR"), fc.integer({ min: 1, max: 4 }), (code, ack01, repeats) => {
      const s = summary({ acks: Array.from({ length: repeats }, () => ({ code, qty: 2, status: ack01 })) });
      // A rejected item (IR) is cancelled even so; nothing else is applied.
      expect(buckets(s)).toEqual(ack01 === "IR" ? { ...NONE, cancelled: 2 * repeats } : NONE);
      expect(s.held).toBe(true);
      expect(s.hold_codes).toContain("UNKNOWN_ACK29");
      expect(s.lines[0]!.statuses.every((x) => x.unknown && x.effect === (ack01 === "IR" ? "cancelled" : null))).toBe(true);
      expect(s.issues.filter((i) => i.code === "UNKNOWN_ACK29")).toHaveLength(repeats);
    }));
  });

  it.each([...CBISAC_DRAFT_ACK_CODES.keys()])("holds draft code %s without an effect", (code) => {
    const s = summary({ acks: [{ code, qty: 2 }] });
    expect(buckets(s)).toEqual(NONE);
    expect(s.held).toBe(true);
  });
});
