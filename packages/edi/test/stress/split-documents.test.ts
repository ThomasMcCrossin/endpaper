// The package reads each document on its own; these check that what it reports can be added up.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { computeSscc18, stageInterchanges, summarize855, type StagedTransaction } from "../../src/index.ts";
import { check } from "./support/config.ts";
import { body810, body855, body856, type Carton } from "./support/documents.ts";
import { group, isbn13, latin1 } from "./support/gen.ts";

type Totals = Map<string, number>;
const add = (totals: Totals, po: string, isbn: string, qty: number) => totals.set(`${po}/${isbn}`, (totals.get(`${po}/${isbn}`) ?? 0) + qty);
const sorted = (totals: Totals) => [...totals].sort();

/** Totals by PO and ISBN, counting a redelivered transaction once. */
function aggregate(staged: StagedTransaction[]) {
  const shipped: Totals = new Map(), billed: Totals = new Map(), backordered: Totals = new Map(), confirmed: Totals = new Map();
  const seen = new Set<string>();
  for (const t of staged) {
    if (seen.has(t.key)) continue;
    seen.add(t.key);
    if (t.document.type === "855") {
      for (const line of summarize855(t.document.value).lines) {
        add(confirmed, t.document.value.po_number, line.isbn13!, line.qty_shipping);
        add(backordered, t.document.value.po_number, line.isbn13!, line.qty_backordered);
      }
    } else if (t.document.type === "856") {
      for (const item of t.document.value.items) add(shipped, item.po_number!, item.isbn13!, item.announced_qty!);
    } else if (t.document.type === "810") {
      for (const line of t.document.value.lines) add(billed, line.po_references[0]!, line.isbn13!, Number(line.quantity));
    }
  }
  return { shipped, billed, backordered, confirmed };
}

let control = 0;
const stage = (fid: string, type: string, bodies: string[][][]) => {
  const staged = stageInterchanges(latin1(group(fid, type, bodies, { isa13: ++control, gs06: control })));
  expect(staged.ok).toBe(true);
  for (const t of staged.transactions) {
    if (t.document.type !== "unsupported") expect(t.document.value.findings.filter((f) => f.severity === "error")).toEqual([]);
  }
  return staged.transactions;
};

/** Per line: copies in each of three shipments, and copies still owed. */
const lineArb = fc.record({ parts: fc.tuple(fc.nat(4), fc.nat(4), fc.nat(4)), owed: fc.nat(3) })
  .filter((l) => l.parts[0] + l.parts[1] + l.parts[2] + l.owed > 0);
const ordersArb = fc.array(fc.array(lineArb, { minLength: 1, maxLength: 4 }), { minLength: 1, maxLength: 3 })
  .filter((orders) => orders.flat().some((l) => l.parts.some((q) => q > 0)));

describe("one order, several acknowledgements, shipments and invoices", () => {
  it("adds up by PO and line, one 856 or 810 covering several orders", () => {
    check(fc.property(ordersArb, fc.integer({ min: 1, max: 3 }), (orders, cartonCount) => {
      const po = (i: number) => `PO-${i + 1}`;
      // The same ISBN appears on every order, so only the PO keeps them apart.
      const isbn = (j: number) => isbn13(j + 1);
      const want = { shipped: new Map() as Totals, owed: new Map() as Totals };
      const transactions: StagedTransaction[] = [];
      orders.forEach((lines, i) => {
        transactions.push(...stage("PR", "855", [body855(po(i), lines.map((l, j) => {
          const now = l.parts[0] + l.parts[1] + l.parts[2];
          add(want.owed, po(i), isbn(j), l.owed);
          add(want.shipped, po(i), isbn(j), now);
          return {
            isbn: isbn(j), ordered: now + l.owed,
            acks: [...(now ? [{ code: "AC", qty: now }] : []), ...(l.owed ? [{ code: "BO", qty: l.owed }] : [])],
          };
        }))]));
      });

      for (const part of [0, 1, 2]) {
        const due = orders.flatMap((lines, i) => lines.map((l, j) => ({ po: po(i), isbn: isbn(j), qty: l.parts[part]! }))).filter((x) => x.qty > 0);
        if (!due.length) continue;
        // Each line is dealt out over the cartons, so one line can sit in several.
        const cartons: Carton[] = [];
        for (let c = 0; c < cartonCount; c++) {
          for (const order of new Set(due.map((d) => d.po))) {
            const items = due.filter((d) => d.po === order)
              .map((d) => ({ isbn: d.isbn, qty: Math.floor(d.qty / cartonCount) + (c < d.qty % cartonCount ? 1 : 0) }))
              .filter((x) => x.qty > 0);
            if (items.length) cartons.push({ po: order, sscc: computeSscc18(String(part * 100 + cartons.length + 1).padStart(17, "0")), items });
          }
        }
        transactions.push(...stage("SH", "856", [body856(`SHIP-${part}`, cartons)]));
        const units = due.reduce((n, d) => n + d.qty, 0);
        transactions.push(...stage("IN", "810", [body810({
          number: `INV-${part}`, po: due[0]!.po, tax: "0.00", total: String(units * 1000),
          lines: due.map((d) => ({ isbn: d.isbn, qty: d.qty, net: "10.00", po: d.po })),
        })]));
      }

      const nonZero = (totals: Totals) => sorted(totals).filter(([, q]) => q > 0);
      // Every file delivered twice changes nothing.
      const got = aggregate([...transactions, ...transactions]);
      expect(nonZero(got.shipped)).toEqual(nonZero(want.shipped));
      expect(nonZero(got.billed)).toEqual(nonZero(want.shipped));
      expect(nonZero(got.confirmed)).toEqual(nonZero(want.shipped));
      expect(nonZero(got.backordered)).toEqual(nonZero(want.owed));
    }), 60);
  });

  it("adds up separate 855s that each cover part of a line, and says each is partial", () => {
    const line = (qty: number, code: string) => body855("PO-1", [{ isbn: isbn13(1), ordered: 10, acks: [{ code, qty }] }]);
    const parts = [...stage("PR", "855", [line(4, "AC")]), ...stage("PR", "855", [line(6, "BO")])];
    const got = aggregate(parts);
    expect(sorted(got.confirmed)).toEqual([[`PO-1/${isbn13(1)}`, 4]]);
    expect(sorted(got.backordered)).toEqual([[`PO-1/${isbn13(1)}`, 6]]);
    for (const t of parts) {
      expect(t.document.type === "855" && t.document.value.findings.map((f) => f.code)).toContain("ACK_SUM");
    }
  });

  it("holds a follow-up 855, so a restated backorder is not added without review", () => {
    const t = stage("PR", "855", [body855("PO-1", [{ isbn: isbn13(1), ordered: 6, acks: [{ code: "AC", qty: 6 }] }], "04")])[0]!;
    expect(t.document.type === "855" && summarize855(t.document.value).hold_codes).toContain("CHANGE_855");
  });
});
