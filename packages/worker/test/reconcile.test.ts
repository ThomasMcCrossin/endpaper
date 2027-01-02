import type { OrderStatus } from "@endpaper/admin";
import { describe, expect, it } from "vitest";
import {
  type LineProgress, type OrderFact, reconcile, type ReconcileLine, refreshInvoiceMatch, substitutesToCome,
  supplierCancelledOpen,
} from "../src/edi/reconcile.ts";
import { testTenant } from "./support/tenant.ts";

const [A, B, C] = ["9780000000019", "9780000000026", "9780000000033"] as const;
const order = { status: "sent" as OrderStatus, currency: "CAD", ack_result: null as string | null };
const line = (line_no: number, isbn13: string, qty: number, extra: Partial<ReconcileLine> = {}): ReconcileLine =>
  ({ line_no, isbn13, qty, price_basis: "SR", unit_price_cents: 2000, ...extra });
const fact = (
  transaction_id: string, st01: string, isbn13: string | null, extra: Partial<OrderFact> = {},
): OrderFact => ({
  transaction_id, ordinal: 0, st01, isbn13, shipping: 0, backordered: 0, cancelled: 0, substituted: 0, shipped: 0,
  invoiced: 0,
  net_numerator: null, net_denominator: null, list_numerator: null, list_denominator: null, currency: null,
  residual_cents: st01 === "810" ? 0 : null, ...extra,
});
const counted = (...counts: [string, number][]) => new Map(counts);
const codes = (result: ReturnType<typeof reconcile>) => result.exceptions.map((e) => e.code);

describe("reconcile", () => {
  it("completes an order only when what was ordered is counted and billed right", () => {
    const lines = [line(1, A, 2)];
    const facts = [
      fact("t1", "855", A, { shipping: 2 }), fact("t2", "856", A, { shipped: 2 }),
      fact("t3", "810", A, { invoiced: 2 }),
    ];
    expect(reconcile(
      { order, lines, facts, received: counted([A, 2]) },
    )).toMatchObject({ status: "complete", exceptions: [] });
    expect(reconcile({ order, lines, facts, received: counted([A, 1]) }).status).toBe("invoiced");
    expect(reconcile(
      { order, lines, facts: [fact("t2", "856", A, { shipped: 2 })] },
    )).toMatchObject({ status: "shipping", exceptions: [] });
  });

  it("flags an invoice for more copies than were counted", () => {
    const facts = [fact("t1", "856", A, { shipped: 3 }), fact("t2", "810", A, { invoiced: 3 })];
    const result = reconcile({ order, lines: [line(1, A, 2)], facts, received: counted([A, 2]) });
    expect(result.status).toBe("invoiced");
    expect(result.exceptions).toContainEqual(expect.objectContaining(
      { code: "INVOICED_OVER_SHIPPED", transaction_id: "t2", isbn13: A },
    ));
  });

  it("flags a billed line with none counted once receiving has begun, and clears split deliveries once counted", () => {
    const lines = [line(1, A, 2), line(2, B, 2)];
    const singleShipment = [
      fact("t1", "856", A, { shipped: 2 }), fact("t1", "856", B, { ordinal: 1, shipped: 2 }),
      fact("t2", "810", A, { invoiced: 2 }), fact("t2", "810", B, { ordinal: 1, invoiced: 2 }),
    ];
    // Before any count, the shipping notice matches the bill.
    expect(reconcile({ order, lines, facts: singleShipment })).toMatchObject({ status: "invoiced", exceptions: [] });
    // Once A is counted, uncounted B must be flagged against the invoice rather than matching.
    const missingB = reconcile({ order, lines, facts: singleShipment, received: counted([A, 2]) });
    expect(missingB.status).toBe("invoiced");
    expect(missingB.exceptions).toEqual([
      expect.objectContaining({ code: "INVOICED_OVER_SHIPPED", transaction_id: "t2", isbn13: B }),
    ]);
    expect(missingB.exceptions[0]!.message).toMatch(/none have been counted/i);
    expect(missingB.exceptions[0]!.message).toMatch(/do not pay/i);

    // Split delivery: invoice 1 covers A and matches once A is counted; invoice 2 for B holds until B arrives.
    const firstBox = [fact("t1", "856", A, { shipped: 2 }), fact("t2", "810", A, { invoiced: 2 })];
    expect(reconcile({ order, lines, facts: firstBox, received: counted([A, 2]) })).toMatchObject({
      status: "invoiced", exceptions: [],
    });
    const secondBilled = [...firstBox, fact("t3", "856", B, { shipped: 2 }), fact("t4", "810", B, { invoiced: 2 })];
    const waitingForB = reconcile({ order, lines, facts: secondBilled, received: counted([A, 2]) });
    expect(waitingForB.exceptions).toEqual([
      expect.objectContaining({ code: "INVOICED_OVER_SHIPPED", transaction_id: "t4", isbn13: B }),
    ]);
    expect(reconcile({ order, lines, facts: secondBilled, received: counted([A, 2], [B, 2]) })).toMatchObject({
      status: "complete", exceptions: [],
    });
  });

  it("accepts counted substitutes billed under the ordered ISBN, but no more than were counted or substituted", () => {
    const lines = [line(1, A, 3), line(2, B, 1)];
    const facts = [
      fact("t1", "855", A, { shipping: 1, substituted: 2 }), fact("t1", "855", B, { ordinal: 1, shipping: 1 }),
      fact("t2", "810", A, { invoiced: 3 }), fact("t2", "810", B, { ordinal: 1, invoiced: 1 }),
    ];
    const at = (...counts: [string, number][]) => reconcile({ order, lines, facts, received: counted(...counts) });
    const held = (result: ReturnType<typeof reconcile>) =>
      result.exceptions.filter((e) => e.code === "INVOICED_OVER_SHIPPED").map((e) => e.isbn13);
    const paid = at([A, 1], [B, 1], [C, 2]);
    expect([held(paid), paid.status]).toEqual([[], "complete"]);
    expect(held(at([A, 1], [B, 1]))).toEqual([A]);
    expect(held(at([A, 1], [B, 1], [C, 1]))).toEqual([A]);
    // Extra replacement copies cover neither an unsubstituted copy of A nor the missing B.
    expect(held(at([C, 5]))).toEqual([A, B]);
  });

  it("lets only a named replacement stand in for the line that names it", () => {
    const lines = [line(1, A, 2)];
    const facts = [fact("t1", "855", A, { shipping: 1, substituted: 1, substitute_isbns: C }), fact("t2", "810", A, { invoiced: 2 })];
    const at = (...counts: [string, number][]) => reconcile({ order, lines, facts, received: counted(...counts) });
    const extra = at([A, 1], [B, 1]);
    expect([codes(extra), extra.status, extra.counted]).toEqual([["SUBSTITUTED", "INVOICED_OVER_SHIPPED"], "invoiced", false]);
    const named = at([A, 1], [C, 1]);
    expect([codes(named), named.status]).toEqual([["SUBSTITUTED"], "complete"]);
  });

  it("accepts surplus of an ordered book as the substitute, once", () => {
    const lines = [line(1, A, 2), line(2, B, 2)];
    const facts = [
      fact("t1", "855", A, { shipping: 1, substituted: 1 }), fact("t1", "855", B, { ordinal: 1, shipping: 2 }),
      fact("t2", "810", A, { invoiced: 2 }), fact("t2", "810", B, { ordinal: 1, invoiced: 2 }),
    ];
    const at = (bills: OrderFact[], b: number) => reconcile({ order, lines, facts: bills, received: counted([A, 1], [B, b]) });
    expect(at(facts, 3)).toMatchObject({ status: "complete" });
    expect(codes(at(facts, 3))).toEqual(["SUBSTITUTED"]);
    // Billed for a third copy of B as well, the one spare copy cannot cover both bills.
    const billedTwice = [...facts.slice(0, 3), fact("t2", "810", B, { ordinal: 1, invoiced: 3 })];
    expect(at(billedTwice, 3).exceptions).toContainEqual(expect.objectContaining({ code: "INVOICED_OVER_SHIPPED", isbn13: B }));
  });

  it("totals an ordered book on two lines", () => {
    const lines = [line(1, A, 1), line(2, A, 1)];
    const facts = [fact("t1", "855", A, { shipping: 1, substituted: 1 }), fact("t2", "810", A, { invoiced: 2 })];
    const full = reconcile({ order, lines, facts, received: counted([A, 1], [C, 1]) });
    expect([codes(full), full.status]).toEqual([["SUBSTITUTED"], "complete"]);
    // Half of an order for two lines of one book is not all of it.
    expect(reconcile({ order, lines, facts: [], received: counted([A, 1]) }).counted).toBe(false);
  });

  it("keeps a closed substitute that arrives anyway, and a reopened one, in step with the bill", () => {
    const lines = [line(1, A, 5)];
    const facts = [fact("t1", "855", A, { shipping: 4, substituted: 1, substitute_isbns: C }), fact("t2", "810", A, { invoiced: 5 })];
    const at = (closed: number, ...counts: [string, number][]) => {
      const result = reconcile({ order, lines, facts, received: counted(...counts), closed: new Map([[A, closed]]) });
      return [codes(result).filter((code) => code !== "SUBSTITUTED"), result.status];
    };
    // Closed: no longer awaited, but still not to be paid for unless the named replacement turns up.
    expect(at(1, [A, 4])).toEqual([["INVOICED_OVER_SHIPPED"], "invoiced"]);
    expect(at(1, [A, 4], [B, 1])).toEqual([["INVOICED_OVER_SHIPPED"], "invoiced"]);
    expect(at(1, [A, 4], [C, 1])).toEqual([[], "complete"]);
    // Reopened: awaited again.
    expect(at(0, [A, 4])).toEqual([["INVOICED_OVER_SHIPPED"], "invoiced"]);
    expect(at(0, [A, 4], [C, 1])).toEqual([[], "complete"]);
    // A closed copy of the book itself is still pointed out, and the counted replacement is not.
    const mixed = reconcile({ order, lines, facts, received: counted([A, 3], [C, 1]), closed: new Map([[A, 1]]) });
    expect(mixed.exceptions.find((e) => e.code === "INVOICED_CLOSED")?.message).toBe(
      `Line 1 (${A}): billed for 5 copies, including 1 closed copy that was never received. Ask the supplier for a credit.`);
  });

  it("moves a book's own copy to the line that names it when the book has its named replacement instead", () => {
    const lines = [line(1, A, 2), line(2, B, 2)];
    const facts = [
      fact("t1", "855", A, { shipping: 1, substituted: 1, substitute_isbns: B }),
      fact("t1", "855", B, { ordinal: 1, shipping: 1, substituted: 1, substitute_isbns: C }),
      fact("t2", "810", A, { invoiced: 2 }), fact("t2", "810", B, { ordinal: 1, invoiced: 2 }),
    ];
    const result = reconcile({ order, lines, facts, received: counted([A, 1], [B, 2], [C, 1]) });
    expect([codes(result), result.status]).toEqual([["SUBSTITUTED", "SUBSTITUTED"], "complete"]);
    // Without C only one of the two billed substitutes is there.
    const short = reconcile({ order, lines, facts, received: counted([A, 1], [B, 2]) });
    expect(short.exceptions.filter((e) => e.code === "INVOICED_OVER_SHIPPED")).toHaveLength(1);
    expect(short.counted).toBe(false);
  });

  it("fills a chain and a cycle of named replacements", () => {
    const D = "9780000000040";
    const names = (pairs: [string, string][]) => pairs.flatMap(([isbn13, named], ordinal) => [
      fact("t1", "855", isbn13, { ordinal, shipping: 1, substituted: 1, substitute_isbns: named }),
      fact("t2", "810", isbn13, { ordinal, invoiced: 2 }),
    ]);
    const run = (pairs: [string, string][], ...counts: [string, number][]) => reconcile(
      { order, lines: pairs.map(([isbn13], at) => line(at + 1, isbn13, 2)), facts: names(pairs), received: counted(...counts) },
    ).status;
    expect(run([[A, B], [B, C], [C, D]], [A, 1], [B, 2], [C, 2], [D, 1])).toBe("complete");
    expect(run([[A, B], [B, C], [C, A]], [A, 2], [B, 2], [C, 2])).toBe("complete");
    expect(run([[A, B], [B, C], [C, A]], [A, 1], [B, 2], [C, 2])).toBe("invoiced");
  });

  it("gives a spare copy to the billed line that names it before the holder's own unbilled substitute", () => {
    const lines = [line(1, A, 1), line(2, B, 2)];
    const facts = [
      fact("t1", "855", A, { substituted: 1, substitute_isbns: B }),
      fact("t1", "855", B, { ordinal: 1, shipping: 1, substituted: 1, substitute_isbns: C }),
      fact("t2", "810", A, { invoiced: 1 }), fact("t3", "810", B, { invoiced: 1 }),
    ];
    const result = reconcile({ order, lines, facts, received: counted([B, 2]) });
    expect([codes(result), result.counted]).toEqual([["SUBSTITUTED", "SUBSTITUTED"], false]);
  });

  it("flags an invoice for more copies than were ordered when two lines name each other's replacements and one is unbilled", () => {
    const lines = [line(1, A, 1), line(2, B, 1)];
    const facts = [
      fact("t1", "855", A, { substituted: 1, substitute_isbns: C }),
      fact("t1", "855", B, { ordinal: 1, substituted: 1, substitute_isbns: A }),
      fact("t2", "810", A, { invoiced: 2 }),
    ];
    const result = reconcile({ order, lines, facts, received: counted([A, 1], [C, 1]) });
    expect(result.status).toBe("invoiced");
    expect(result.exceptions).toContainEqual(expect.objectContaining(
      { code: "INVOICED_OVER_SHIPPED", transaction_id: "t2", isbn13: A },
    ));
  });

  it("completes an order when a substitute of another ordered book is billed and counted under that book's ISBN", () => {
    const lines = [line(1, A, 1), line(2, B, 1)];
    const facts = [
      fact("t1", "855", A, { shipping: 1 }),
      fact("t1", "855", B, { ordinal: 1, substituted: 1, substitute_isbns: A }),
      fact("t2", "810", A, { invoiced: 2 }),
    ];
    const result = reconcile({ order, lines, facts, received: counted([A, 2]) });
    expect([codes(result), result.status]).toEqual([["SUBSTITUTED"], "complete"]);
  });

  it("covers as many billed copies, then as many awaited ones, as any way of sharing out the count", () => {
    let seed = 20261231; // fixed, so a failure repeats
    const pick = (n: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
    };
    const failures: string[] = [];
    for (let run = 0; run < 6000; run += 1) {
      const isbns: string[] = [A, B, C].slice(0, 2 + pick(2));
      const all = [A, B, C, "9780000000040", "9780000000057"];
      const books = isbns.map((isbn13) => {
        const qty = 1 + pick(3), sub = pick(qty + 1), others = all.filter((other) => other !== isbn13);
        return {
          isbn13, qty, sub, invoiced: pick(qty + 1), closed: pick(3) === 0 ? 1 + pick(qty) : 0,
          named: pick(3) === 0 ? [] : [...new Set([others[pick(others.length)]!, ...(pick(5) === 0 ? [others[pick(others.length)]!] : [])])],
        };
      });
      const received = counted(...all.map((isbn13): [string, number] => [isbn13, pick(3)]).filter(([, n]) => n > 0));
      if (!received.size) continue;

      // Every way of giving each copy to spare to one substituted place, or to none.
      const base = books.map((b) => Math.min(received.get(b.isbn13) ?? 0, b.qty - b.sub));
      const spare = [...received].flatMap(([isbn13, n]) => {
        const at = isbns.indexOf(isbn13);
        return new Array<string>(at < 0 ? n : n - base[at]!).fill(isbn13);
      });
      const awaited = books.map((b, i) => Math.max(0, b.sub - Math.max(0, b.closed - (b.qty - b.sub - base[i]!))));
      let best = [-1, -1];
      const seen = new Set<string>();
      const share = (i: number, filled: number[], unused: number[]): void => {
        const key = `${i} ${filled.join()} ${unused.join()}`;
        if (seen.has(key)) return;
        seen.add(key);
        if (i === spare.length) {
          const billed = books.reduce((n, b, k) => n + Math.min(b.invoiced, base[k]! + filled[k]! + unused[k]!), 0);
          const got = books.reduce((n, _, k) => n + Math.min(awaited[k]!, filled[k]!), 0);
          if (billed > best[0]! || (billed === best[0] && got > best[1]!)) best = [billed, got];
          return;
        }
        const isbn13 = spare[i]!;
        share(i + 1, filled, unused.map((n, k) => n + Number(isbns[k] === isbn13)));
        books.forEach((b, k) => {
          if (filled[k]! < b.sub && (b.isbn13 === isbn13 || !b.named.length || b.named.includes(isbn13)))
            share(i + 1, filled.map((n, j) => n + Number(j === k)), unused);
        });
      };
      share(0, books.map(() => 0), books.map(() => 0));

      const lines = books.map((b, i) => line(i + 1, b.isbn13, b.qty));
      const facts = books.flatMap((b, ordinal) => [
        fact("t1", "855", b.isbn13, { ordinal, shipping: b.qty - b.sub, substituted: b.sub, substitute_isbns: b.named.join(" ") || null }),
        fact("t2", "810", b.isbn13, { ordinal, invoiced: b.invoiced }),
      ]);
      const closed = new Map(books.map((b) => [b.isbn13, b.closed]));
      const { exceptions } = reconcile({ order, lines, facts, received, closed });
      const billed = books.reduce((n, b) => {
        const said = exceptions.find((e) => e.isbn13 === b.isbn13 && (e.code === "INVOICED_OVER_SHIPPED" || e.code === "INVOICED_CLOSED"))?.message;
        if (!said) return n + b.invoiced;
        const short = /including (\d+) closed/.exec(said);
        if (short) return n + b.invoiced - Number(short[1]) - Number(/(\d+) other billed/.exec(said)?.[1] ?? 0);
        return n + Number(/but (\d+) (?:have been counted|shipped)/.exec(said)?.[1] ?? 0);
      }, 0);
      const progress = new Map(books.map((b): [string, LineProgress] => [b.isbn13, {
        acknowledged: b.qty - b.sub, backordered: 0, cancelled: 0, substituted: b.sub, substitute_isbns: b.named, shipped: 0, invoiced: b.invoiced,
      }]));
      const got = awaited.reduce((n, count) => n + count, 0) - substitutesToCome(lines, progress, received, closed);
      if (billed !== best[0] || got !== best[1])
        failures.push(`run ${run}: got ${billed},${got} best ${best.join()} ${JSON.stringify({ books, received: [...received] })}`);
    }
    expect([failures.length, ...failures.slice(0, 3)]).toEqual([0]);
  });

  it("settles backordered and substituted copies, and waits for staff to close supplier-cancelled copies", () => {
    const lines = [line(1, A, 4)];
    const facts = [fact("t1", "855", A, { shipping: 1, backordered: 1, cancelled: 1, substituted: 1 })];
    const at = (closed: [string, number][], ...counts: [string, number][]) => {
      const result = reconcile({ order, lines, facts, received: counted(...counts), closed: counted(...closed) });
      return [codes(result), result.status];
    };
    // The replacement is another ISBN, so it is counted as a book that is not on the order.
    expect(at([], [A, 1])).toEqual([["BACKORDERED", "CANCELLED", "SUBSTITUTED"], "acknowledged"]);
    expect(at([], [A, 2])).toEqual([["CANCELLED", "SUBSTITUTED"], "acknowledged"]);
    // Supplier-cancelled copies are never closed automatically.
    expect(at([], [A, 2], [C, 1])).toEqual([["CANCELLED", "SUBSTITUTED"], "acknowledged"]);
    // Once staff closes the cancelled copy, the order closes short and CANCELLED clears.
    expect(at([[A, 1]], [A, 2], [C, 1])).toEqual([["SUBSTITUTED"], "closed"]);
  });

  it("flags an acknowledgement that answers for fewer copies than ordered", () => {
    const facts = [fact("t1", "855", A, { shipping: 1, backordered: 1 })];
    expect(codes(reconcile({ order, lines: [line(1, A, 3)], facts }))).toEqual(["ACK_SHORT", "BACKORDERED"]);
  });

  it("gives the same answer whatever order the documents arrive in", () => {
    const lines = [line(1, A, 3), line(2, B, 2)];
    const facts = [
      // The acknowledgement that arrived last stands, although it was filed under the lower id.
      fact("t1", "855", A, { shipping: 3, received_at: "2026-12-02" }), fact(
        "t2", "855", A, { cancelled: 3, received_at: "2026-12-01" },
      ),
      fact("t3", "856", A, { shipped: 1 }), fact(
        "t4", "810", A, { invoiced: 3 },
      ), fact("t5", "810", C, { invoiced: 1 }),
    ];
    const forward = reconcile({ order, lines, facts });
    expect(codes(forward)).toEqual(["INVOICED_OVER_SHIPPED", "NOT_ACKNOWLEDGED", "NOT_ORDERED"]);
    expect(reconcile({ order, lines, facts: [...facts].reverse() })).toEqual(forward);
  });

  it.each([
    ["NT", { net_numerator: "10", net_denominator: "1", list_numerator: "30", list_denominator: "1" }, []],
    ["NT", { net_numerator: "10001", net_denominator: "1000" }, ["PRICE_ABOVE_ORDER"]],
    ["SR", { list_numerator: "10", list_denominator: "1", net_numerator: "30", net_denominator: "1" }, ["PRICE_ABOVE_ORDER"]],
    ["SR", { list_numerator: "1001", list_denominator: "100" }, ["PRICE_ABOVE_ORDER"]],
  ] as const)("compares the price of a %s order exactly: %o", (price_basis, price, expected) => {
    const facts = [fact("t1", "856", A, { shipped: 1 }), fact("t2", "810", A, { invoiced: 1, ...price })];
    expect(codes(
      reconcile({ order, lines: [line(1, A, 1, { price_basis, unit_price_cents: 1000 })], facts }),
    )).toEqual(expected);
  });

  it.each([
    ["net above the order's list, list equal to the order list",
      { list_numerator: "1000", list_denominator: "100", net_numerator: "1500", net_denominator: "100" },
      /confirmed at a net price above the order's list price/, /the invoice's net price is above the order's list price/],
    ["net above the order's list, list omitted",
      { net_numerator: "1500", net_denominator: "100" },
      /confirmed at a net price above the order's list price/, /the invoice's net price is above the order's list price/],
    ["both list and net above the order's list",
      { list_numerator: "1500", list_denominator: "100", net_numerator: "1800", net_denominator: "100" },
      /confirmed at list and net prices above the order's list price/, /the invoice's list and net prices are above the order's list price/],
    ["net above the document list while both are at or below the order list",
      { list_numerator: "800", list_denominator: "100", net_numerator: "900", net_denominator: "100" },
      /confirmed at a net price above its list price/, /the invoice's net price is above its list price/],
  ] as const)("flags an SR confirmation and invoice at a higher price: %s", (_label, prices, confirmationText, invoiceText) => {
    const lines = [line(1, A, 1, { price_basis: "SR", unit_price_cents: 1000 })];
    const confirmed = reconcile({ order, lines, facts: [fact("t1", "855", A, { shipping: 1, ...prices })] });
    expect(codes(confirmed)).toEqual(["PRICE_ABOVE_ORDER"]);
    expect(confirmed.exceptions[0]!.message).toMatch(confirmationText);
    expect(confirmed.exceptions[0]!.message).toMatch(/Ask the supplier about it now, before the bill comes\.$/);

    const billed = reconcile({
      order, lines, facts: [fact("t1", "856", A, { shipped: 1 }), fact("t2", "810", A, { invoiced: 1, ...prices })],
    });
    expect(codes(billed)).toEqual(["PRICE_ABOVE_ORDER"]);
    expect(billed.exceptions[0]!.message).toMatch(invoiceText);
    expect(billed.exceptions[0]!.message).toMatch(/Check it with the supplier before paying\.$/);
  });

  it("flags an exact sub-cent SR net price above the order's list price", () => {
    const lines = [line(1, A, 1, { price_basis: "SR", unit_price_cents: 1000 })];
    const prices = { list_numerator: "1000", list_denominator: "100", net_numerator: "10001", net_denominator: "1000" };
    const confirmed = reconcile({ order, lines, facts: [fact("t1", "855", A, { shipping: 1, ...prices })] });
    expect(codes(confirmed)).toEqual(["PRICE_ABOVE_ORDER"]);
    const billed = reconcile({
      order, lines, facts: [fact("t1", "856", A, { shipped: 1 }), fact("t2", "810", A, { invoiced: 1, ...prices })],
    });
    expect(codes(billed)).toEqual(["PRICE_ABOVE_ORDER"]);
  });

  it("ignores zero or negative denominators and unreadable fractions without crashing or flagging", () => {
    const lines = [line(1, A, 1, { price_basis: "SR", unit_price_cents: 1000 })];
    for (const prices of [
      { net_numerator: "20000", net_denominator: "0", list_numerator: "20000", list_denominator: "0" },
      { net_numerator: "20000", net_denominator: "-100", list_numerator: "20000", list_denominator: "-1" },
      { net_numerator: "20000", net_denominator: "0", list_numerator: "1000", list_denominator: "100" },
      { net_numerator: "not-a-number", net_denominator: "100", list_numerator: "", list_denominator: "100" },
      { net_numerator: null, net_denominator: null, list_numerator: null, list_denominator: null },
    ]) {
      const confirmed = reconcile({ order, lines, facts: [fact("t1", "855", A, { shipping: 1, ...prices })] });
      expect(codes(confirmed), `confirmation ${JSON.stringify(prices)}`).toEqual([]);
      const billed = reconcile({
        order, lines, facts: [fact("t1", "856", A, { shipped: 1 }), fact("t2", "810", A, { invoiced: 1, ...prices })],
      });
      expect(codes(billed), `invoice ${JSON.stringify(prices)}`).toEqual([]);
    }
  });

  it("does not raise PRICE_ABOVE_ORDER for an SR confirmation in another currency even when net is high", () => {
    const lines = [line(1, A, 1, { price_basis: "SR", unit_price_cents: 1000 })];
    const result = reconcile({ order, lines, facts: [fact("t1", "855", A, {
      shipping: 1, currency: "USD", net_numerator: "20000", net_denominator: "100", list_numerator: "3000", list_denominator: "100",
    })] });
    expect(codes(result)).toEqual(["CURRENCY_MISMATCH"]);
  });

  it("clears an SR confirmation price warning once the bill arrives or all copies are counted", () => {
    const lines = [line(1, A, 1, { price_basis: "SR", unit_price_cents: 1000 })];
    const confirmed = fact("t1", "855", A, {
      shipping: 1, net_numerator: "1500", net_denominator: "100", list_numerator: "1000", list_denominator: "100",
    });
    expect(reconcile({ order, lines, facts: [confirmed] }).exceptions).toMatchObject([
      { code: "PRICE_ABOVE_ORDER", transaction_id: "t1" },
    ]);
    expect(reconcile({ order, lines, facts: [confirmed], received: counted([A, 1]) })).toMatchObject({
      status: "complete", exceptions: [],
    });

    const shipped = fact("t2", "856", A, { shipped: 1 });
    const good = fact("t3", "810", A, {
      invoiced: 1, net_numerator: "1000", net_denominator: "100", list_numerator: "1000", list_denominator: "100",
    });
    expect(reconcile({ order, lines, facts: [confirmed, shipped, good] })).toMatchObject({ status: "invoiced", exceptions: [] });

    const high = fact("t4", "810", A, {
      invoiced: 1, net_numerator: "1500", net_denominator: "100", list_numerator: "1000", list_denominator: "100",
    });
    const billed = reconcile({ order, lines, facts: [confirmed, shipped, high] });
    expect(billed.exceptions).toMatchObject([{ code: "PRICE_ABOVE_ORDER", transaction_id: "t4" }]);
    expect(billed.exceptions).toHaveLength(1);
    expect(billed.exceptions[0]!.message).toMatch(/the invoice's net price is above the order's list price/);
  });

  it("flags a confirmation above the order's price until the bill or the count takes over", () => {
    const lines = [line(1, A, 1, { price_basis: "NT", unit_price_cents: 1000 })];
    const confirmed = fact("t1", "855", A, { shipping: 1, net_numerator: "1001", net_denominator: "100" });
    const told = reconcile({ order, lines, facts: [confirmed] });
    expect(told.exceptions).toMatchObject([{ code: "PRICE_ABOVE_ORDER", isbn13: A, transaction_id: "t1" }]);
    const shipped = fact("t2", "856", A, { shipped: 1 });
    const billed = (net_numerator: string) => reconcile({
      order, lines, facts: [confirmed, shipped, fact("t3", "810", A, { invoiced: 1, net_numerator, net_denominator: "100" })],
    });
    expect(codes(billed("1000"))).toEqual([]);
    // One warning, not two, and it is the bill's.
    expect(billed("1001").exceptions).toMatchObject([{ code: "PRICE_ABOVE_ORDER", transaction_id: "t3" }]);
    expect(reconcile({ order, lines, facts: [confirmed], received: counted([A, 1]) })).toMatchObject({ status: "complete", exceptions: [] });
  });

  it("marks a rejected order and leaves a draft or frozen one where it is", () => {
    const lines = [line(1, A, 1)], refused = { ...order, ack_result: "rejected" };
    expect(reconcile({ order: refused, lines, facts: [] })).toMatchObject({
      status: "rejected", exceptions: [{ code: "ORDER_REJECTED" }],
    });
    // Books that came anyway keep it open for a person to look at.
    expect(reconcile({ order: refused, lines, facts: [], received: counted([A, 1]) }).status).toBe("sent");
    for (const status of ["draft", "frozen"] as const)
      expect(reconcile(
        { order: { ...order, status }, lines, facts: [], received: counted([A, 1]) },
      ).status).toBe(status);
  });

  it("flags another currency and an invoice that does not add up", () => {
    const facts = [
      fact("t1", "856", A, { shipped: 1 }), fact("t2", "810", A, { invoiced: 1, currency: "USD", residual_cents: 1 }),
    ];
    const result = reconcile({ order, lines: [line(1, A, 1)], facts, received: counted([A, 1]) });
    expect([codes(result), result.status]).toEqual([["INVOICE_ARITHMETIC", "CURRENCY_MISMATCH"], "invoiced"]);
  });

  it("keeps an order open for surplus copies no shipping notice explains", () => {
    const lines = [line(1, A, 2)];
    const over = reconcile({ order, lines, facts: [], received: counted([A, 3]) });
    expect([codes(over), over.status]).toEqual([["COUNTED_OVER_ORDER"], "sent"]);
    const told = reconcile({ order, lines, facts: [fact("t1", "856", A, { shipped: 3 })], received: counted([A, 3]) });
    expect([codes(told), told.status]).toEqual([["SHIPPED_OVER_ORDER", "COUNTED_OVER_ORDER"], "complete"]);
  });

  it("subtracts staff-closed copies from supplier-cancelled copies still open", () => {
    expect(supplierCancelledOpen(5, 0, 0, 1, 2)).toBe(1);
  });

  it("flags shipments of more copies than the acknowledgement said would come", () => {
    const facts = [fact("t1", "855", A, { shipping: 1 }), fact("t2", "856", A, { shipped: 2 })];
    const result = reconcile({ order, lines: [line(1, A, 2)], facts });
    expect(result.exceptions).toContainEqual(expect.objectContaining({
      code: "SHIPPED_NOT_ACKNOWLEDGED", isbn13: A,
    }));
  });

  it("does not raise PRICE_ABOVE_ORDER when an acknowledgement is in another currency", () => {
    const facts = [fact("t1", "855", A, {
      shipping: 1, currency: "USD", list_numerator: "2500", list_denominator: "100",
    })];
    const result = reconcile({ order, lines: [line(1, A, 1)], facts });
    expect(codes(result)).toEqual(["CURRENCY_MISMATCH"]);
  });

  it("does not raise PRICE_ABOVE_ORDER when an invoice is in another currency", () => {
    const facts = [
      fact("t1", "856", A, { shipped: 1 }),
      fact("t2", "810", A, { invoiced: 1, currency: "USD", list_numerator: "2500", list_denominator: "100" }),
    ];
    const result = reconcile({ order, lines: [line(1, A, 1)], facts, received: counted([A, 1]) });
    expect(codes(result)).toEqual(["CURRENCY_MISMATCH"]);
  });

  it("does not flag INVOICED_CLOSED when the invoice only covers copies still awaited", () => {
    const facts = [fact("t1", "810", A, { invoiced: 2 })];
    const result = reconcile({ order, lines: [line(1, A, 3)], facts, closed: counted([A, 1]) });
    expect(codes(result)).toEqual(["INVOICED_NOT_SHIPPED"]);
  });

  it("stops raising NOT_ACKNOWLEDGED once all copies of the omitted line are closed", () => {
    const lines = [line(1, A, 2), line(2, B, 1)];
    const facts = [fact("t1", "855", B, { shipping: 1 })];
    const result = reconcile({ order, lines, facts, closed: counted([A, 2]) });
    expect(codes(result)).not.toContain("NOT_ACKNOWLEDGED");
  });
});

describe("refreshInvoiceMatch", () => {
  const seed = (invoice: { po_numbers: string[]; residual_cents: number | null; match: string }, order_ids: string[]) => {
    const ctx = testTenant({ now: "2026-12-21T15:00:00.000Z" });
    ctx.sql.run(
      "INSERT INTO invoices (transaction_id, partner_id, invoice_number, invoice_date, currency, po_numbers, total_cents, residual_cents, match, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      "inv-1", "p-1", "INV-1", "2026-12-21", "CAD", JSON.stringify(invoice.po_numbers), 2000, invoice.residual_cents, invoice.match, "2026-12-21T15:00:00.000Z",
    );
    for (const id of order_ids) {
      ctx.sql.run(
        "INSERT INTO orders (id, partner_id, po_number, order_date, currency, backorder, status, line_count, unit_count, exceptions, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, "p-1", `PO-${id}`, "2026-12-21", "CAD", "O", "invoiced", 1, 1, "[]", "2026-12-21T15:00:00.000Z", "2026-12-21T15:00:00.000Z",
      );
      ctx.sql.run("INSERT INTO transaction_orders (order_id, transaction_id) VALUES (?, ?)", id, "inv-1");
    }
    refreshInvoiceMatch(ctx, "inv-1");
    return ctx.sql.get<{ match: string }>("SELECT match FROM invoices WHERE transaction_id = ?", "inv-1")!.match;
  };

  it("marks an invoice with a non-zero residual as exceptions", () => {
    expect(seed({ po_numbers: ["PO-o1"], residual_cents: 1, match: "matched" }, ["o1"])).toBe("exceptions");
  });

  it("marks an invoice naming a missing PO order as exceptions", () => {
    expect(seed({ po_numbers: ["PO-o1", "PO-missing"], residual_cents: 0, match: "matched" }, ["o1"])).toBe("exceptions");
  });

  it("leaves a held invoice held", () => {
    expect(seed({ po_numbers: ["PO-o1"], residual_cents: 0, match: "held" }, ["o1"])).toBe("held");
  });
});
