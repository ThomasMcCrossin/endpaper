import type { OrderStatus } from "@endpaper/admin";
import { describe, expect, it } from "vitest";
import { type OrderFact, reconcile, type ReconcileLine } from "../src/edi/reconcile.ts";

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

  it("settles backordered, cancelled and substituted copies", () => {
    const lines = [line(1, A, 4)];
    const facts = [fact("t1", "855", A, { shipping: 1, backordered: 1, cancelled: 1, substituted: 1 })];
    const at = (...counts: [string, number][]) => {
      const result = reconcile({ order, lines, facts, received: counted(...counts) });
      return [codes(result), result.status];
    };
    // The replacement is another ISBN, so it is counted as a book that is not on the order.
    expect(at([A, 1])).toEqual([["BACKORDERED", "CANCELLED", "SUBSTITUTED"], "acknowledged"]);
    expect(at([A, 2])).toEqual([["CANCELLED", "SUBSTITUTED"], "acknowledged"]);
    expect(at([A, 2], [C, 1])).toEqual([["CANCELLED", "SUBSTITUTED"], "complete"]);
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
    ["SR", { list_numerator: "10", list_denominator: "1", net_numerator: "30", net_denominator: "1" }, []],
    ["SR", { list_numerator: "1001", list_denominator: "100" }, ["PRICE_ABOVE_ORDER"]],
  ] as const)("compares the price of a %s order exactly: %o", (price_basis, price, expected) => {
    const facts = [fact("t1", "856", A, { shipped: 1 }), fact("t2", "810", A, { invoiced: 1, ...price })];
    expect(codes(
      reconcile({ order, lines: [line(1, A, 1, { price_basis, unit_price_cents: 1000 })], facts }),
    )).toEqual(expected);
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
});
