import type { OrderStatus } from "@endpaper/admin";
import { describe, expect, it } from "vitest";
import { type OrderFact, reconcile, type ReconcileLine } from "../src/edi/reconcile.ts";

const A = "9780000000019";
const B = "9780000000026";
const C = "9780000000033";

const order = { status: "sent" as OrderStatus, currency: "CAD", ack_result: null as string | null };
const line = (line_no: number, isbn13: string, qty: number, extra: Partial<ReconcileLine> = {}): ReconcileLine =>
  ({ line_no, isbn13, qty, price_basis: "SR", unit_price_cents: 2000, ...extra });
const fact = (transaction_id: string, st01: string, isbn13: string | null, extra: Partial<OrderFact> = {}): OrderFact => ({
  transaction_id, ordinal: 0, st01, isbn13, shipping: 0, backordered: 0, cancelled: 0, substituted: 0, shipped: 0, invoiced: 0,
  net_numerator: null, net_denominator: null, list_numerator: null, list_denominator: null, currency: null,
  residual_cents: st01 === "810" ? 0 : null, ...extra,
});
const counted = (...counts: [string, number][]) => new Map(counts);
const codes = (result: ReturnType<typeof reconcile>) => result.exceptions.map((e) => e.code);

describe("reconcile", () => {
  it("is complete when everything ordered shipped, was billed and was counted", () => {
    const lines = [line(1, A, 2)], facts = [
      fact("t1", "855", A, { shipping: 2 }), fact("t2", "856", A, { shipped: 2 }), fact("t3", "810", A, { invoiced: 2 }),
    ];
    expect(reconcile({ order, lines, facts, received: counted([A, 2]) })).toMatchObject({ status: "complete", exceptions: [] });
    // The documents alone never finish an order.
    expect(reconcile({ order, lines, facts })).toMatchObject({ status: "invoiced", exceptions: [] });
  });

  it("is complete once counted with no documents at all", () => {
    const lines = [line(1, A, 2), line(2, B, 1)];
    expect(reconcile({ order, lines, facts: [], received: counted([A, 2], [B, 1]) })).toMatchObject({ status: "complete", exceptions: [] });
    expect(reconcile({ order, lines, facts: [], received: counted([A, 2]) })).toMatchObject({ status: "sent", exceptions: [] });
  });

  it("is complete on a count and an invoice with no shipment notice", () => {
    const result = reconcile({ order, lines: [line(1, A, 2)], facts: [fact("t1", "810", A, { invoiced: 2 })], received: counted([A, 2]) });
    expect(result).toMatchObject({ status: "complete", exceptions: [] });
  });

  it("is not complete on a shipment notice with nothing counted", () => {
    const result = reconcile({ order, lines: [line(1, A, 2)], facts: [fact("t1", "856", A, { shipped: 2 })] });
    expect(result).toMatchObject({ status: "shipping", exceptions: [] });
  });

  it("stays open while fewer are counted than shipped, and holds the bill to the count", () => {
    const result = reconcile({ order, lines: [line(1, A, 5)], facts: [
      fact("t1", "856", A, { shipped: 5 }), fact("t2", "810", A, { invoiced: 5 }),
    ], received: counted([A, 3]) });
    expect(result.status).toBe("invoiced");
    expect(result.exceptions).toMatchObject([{ code: "INVOICED_OVER_SHIPPED", transaction_id: "t2", isbn13: A }]);
    expect(result.exceptions[0]!.message).toContain("billed for 5 copies but 3 have been counted");
  });

  it("flags an invoice for more than was counted even when every ordered copy arrived", () => {
    const result = reconcile({ order, lines: [line(1, A, 2)], facts: [
      fact("t1", "856", A, { shipped: 3 }), fact("t2", "810", A, { invoiced: 3 }),
    ], received: counted([A, 2]) });
    expect(codes(result)).toEqual(["SHIPPED_OVER_ORDER", "INVOICED_OVER_SHIPPED"]);
    expect(result.status).toBe("invoiced");
  });

  it("settles doubts about what will arrive with a full count", () => {
    const result = reconcile({ order, lines: [line(1, A, 2), line(2, B, 1)], facts: [
      fact("t1", "855", A, { shipping: 2 }), fact("t2", "856", A, { shipped: 3 }),
    ], received: counted([A, 3], [B, 1]) });
    expect(codes(result)).toEqual(["SHIPPED_OVER_ORDER", "SHIPPED_NOT_ACKNOWLEDGED", "COUNTED_OVER_ORDER", "NOT_ACKNOWLEDGED"]);
    expect(result.status).toBe("complete");
  });

  it("stops calling copies backordered once they have arrived", () => {
    const facts = [fact("t1", "855", A, { shipping: 1, backordered: 1 })], lines = [line(1, A, 2)];
    expect(codes(reconcile({ order, lines, facts, received: counted([A, 1]) }))).toEqual(["BACKORDERED"]);
    expect(reconcile({ order, lines, facts, received: counted([A, 2]) })).toMatchObject({ status: "complete", exceptions: [] });
  });

  it("needs no count when every copy is cancelled", () => {
    const result = reconcile({ order, lines: [line(1, A, 2)], facts: [fact("t1", "855", A, { cancelled: 2 })] });
    expect(result.status).toBe("complete");
  });

  it("waits for substitutes to be counted, whichever book they turn out to be", () => {
    const lines = [line(1, A, 2), line(2, B, 1)], facts = [fact("t1", "855", A, { substituted: 2 }), fact("t1", "855", B, { ordinal: 1, shipping: 1 })];
    const at = (...counts: [string, number][]) => reconcile({ order, lines, facts, received: counted(...counts) });
    expect(at()).toMatchObject({ status: "acknowledged", counted: false });
    expect(at([B, 1], [C, 1])).toMatchObject({ status: "acknowledged", counted: false });
    expect(at([B, 1], [C, 2]).status).toBe("complete");
    expect(at([A, 2], [B, 1]).status).toBe("complete"); // the original came after all
  });

  it("gives the same answer whatever order the shipment and invoice arrive in", () => {
    const lines = [line(2, B, 1), line(1, A, 3)];
    const facts = [
      fact("t1", "855", A, { shipping: 3 }), fact("t2", "856", A, { shipped: 1 }), fact("t3", "810", A, { invoiced: 3 }),
      fact("t4", "856", A, { shipped: 1 }), fact("t5", "810", C, { invoiced: 1 }),
    ];
    const forward = reconcile({ order, lines, facts });
    expect(reconcile({ order, lines, facts: [...facts].reverse() })).toEqual(forward);
    const received = counted([A, 1]);
    expect(reconcile({ order, lines, facts: [...facts].reverse(), received })).toEqual(reconcile({ order, lines, facts, received }));
    expect(codes(forward)).toEqual(["INVOICED_OVER_SHIPPED", "NOT_ACKNOWLEDGED", "NOT_ORDERED"]);
  });

  it("keeps an invoice line with no order or ISBN as a difference that adds nothing to the lines", () => {
    const lines = [line(1, A, 1)];
    const result = reconcile({ order, lines, facts: [fact("t1", "856", A, { shipped: 1 }), fact("t2", "810", null)], received: counted([A, 1]) });
    expect(result.exceptions).toMatchObject([{ code: "NOT_ORDERED", isbn13: null, transaction_id: "t2", message: expect.stringContaining("no PO number") }]);
    expect(result.status).toBe("invoiced");
  });

  it("takes the latest acknowledgement that names a book", () => {
    const result = reconcile({ order, lines: [line(1, A, 2), line(2, B, 2)], facts: [
      fact("t2", "855", A, { cancelled: 2 }), fact("t1", "855", A, { shipping: 2 }), fact("t1", "855", B, { ordinal: 1, shipping: 2 }),
    ] });
    expect(codes(result)).toEqual(["CANCELLED"]);
    expect(result.status).toBe("acknowledged");
  });

  it("reports a short answer and a line left out, only once an acknowledgement exists", () => {
    const lines = [line(1, A, 5), line(2, B, 1)];
    expect(codes(reconcile({ order, lines, facts: [] }))).toEqual([]);
    expect(codes(reconcile({ order, lines, facts: [fact("t1", "855", A, { shipping: 3 })] }))).toEqual(["ACK_SHORT", "NOT_ACKNOWLEDGED"]);
  });

  it("is complete when the rest was cancelled or substituted", () => {
    const result = reconcile({ order, lines: [line(1, A, 3)], facts: [
      fact("t1", "855", A, { shipping: 1, cancelled: 1, substituted: 1 }), fact("t2", "856", A, { shipped: 1 }), fact("t3", "810", A, { invoiced: 1 }),
    ], received: counted([A, 1], [C, 1]) });
    expect(result.status).toBe("complete");
    expect(codes(result)).toEqual(["CANCELLED", "SUBSTITUTED"]);
  });

  it("flags goods billed before any shipment and names the invoice", () => {
    const result = reconcile({ order, lines: [line(1, A, 2)], facts: [fact("t9", "810", A, { invoiced: 2 })] });
    expect(result.status).toBe("invoiced");
    expect(result.exceptions).toMatchObject([{ code: "INVOICED_NOT_SHIPPED", transaction_id: "t9", isbn13: A }]);
  });

  it("flags more copies shipped than ordered or acknowledged", () => {
    const result = reconcile({ order, lines: [line(1, A, 2)], facts: [fact("t1", "855", A, { shipping: 2 }), fact("t2", "856", A, { shipped: 3 })] });
    expect(codes(result)).toEqual(["SHIPPED_OVER_ORDER", "SHIPPED_NOT_ACKNOWLEDGED"]);
  });

  it("compares prices exactly, net for NT orders and list for SR orders", () => {
    const invoice = (extra: Partial<OrderFact>) => fact("t1", "810", A, { invoiced: 1, ...extra });
    const check = (basis: "SR" | "NT", extra: Partial<OrderFact>) =>
      codes(reconcile({ order, lines: [line(1, A, 1, { price_basis: basis, unit_price_cents: 1000 })], facts: [fact("t0", "856", A, { shipped: 1 }), invoice(extra)] }));
    expect(check("NT", { net_numerator: "10", net_denominator: "1" })).toEqual([]);
    expect(check("NT", { net_numerator: "10001", net_denominator: "1000" })).toEqual(["PRICE_ABOVE_ORDER"]);
    expect(check("NT", { list_numerator: "30", list_denominator: "1" })).toEqual([]);
    expect(check("SR", { net_numerator: "30", net_denominator: "1", list_numerator: "10", list_denominator: "1" })).toEqual([]);
    expect(check("SR", { list_numerator: "1001", list_denominator: "100" })).toEqual(["PRICE_ABOVE_ORDER"]);
  });

  it("flags another currency and an invoice that does not add up", () => {
    const result = reconcile({ order, lines: [line(1, A, 1)], facts: [
      fact("t1", "856", A, { shipped: 1 }), fact("t2", "810", A, { invoiced: 1, currency: "USD", residual_cents: null }),
    ] });
    expect(codes(result)).toEqual(["INVOICE_ARITHMETIC", "CURRENCY_MISMATCH"]);
    expect(result.status).toBe("invoiced");
  });

  it("marks a rejected order, and never moves a draft or frozen one", () => {
    const lines = [line(1, A, 1)];
    expect(reconcile({ order: { ...order, ack_result: "rejected" }, lines, facts: [] })).toMatchObject({ status: "rejected", exceptions: [{ code: "ORDER_REJECTED" }] });
    // Books that arrived outrank the rejection, which a person still has to look at.
    expect(reconcile({ order: { ...order, ack_result: "rejected" }, lines, facts: [], received: counted([A, 1]) }))
      .toMatchObject({ status: "sent", exceptions: [{ code: "ORDER_REJECTED" }] });
    for (const status of ["draft", "frozen"] as const)
      expect(reconcile({ order: { ...order, status }, lines, facts: [fact("t1", "856", A, { shipped: 1 })], received: counted([A, 1]) }).status).toBe(status);
  });

  it("keeps an order open for more counted than due, unless the documents say that many shipped", () => {
    const lines = [line(1, A, 2)];
    const over = reconcile({ order, lines, facts: [], received: counted([A, 3]) });
    expect([codes(over), over.status, over.counted]).toEqual([["COUNTED_OVER_ORDER"], "sent", true]);
    const told = reconcile({ order, lines, facts: [fact("t1", "856", A, { shipped: 3 })], received: counted([A, 3]) });
    expect([codes(told), told.status]).toEqual([["SHIPPED_OVER_ORDER", "COUNTED_OVER_ORDER"], "complete"]);
    expect(reconcile({ order, lines, facts: [fact("t1", "856", A, { shipped: 2 })], received: counted([A, 3]) }).status).toBe("shipping");
    // Cancelled copies are not due.
    expect(codes(reconcile({ order, lines, facts: [fact("t1", "855", A, { shipping: 1, cancelled: 1 })], received: counted([A, 2]) }))).toContain("COUNTED_OVER_ORDER");
  });

  it("lets surplus stand for a substitute, using books not on the order first", () => {
    const lines = [line(1, A, 2), line(2, B, 1)];
    const facts = [fact("t1", "855", B, { substituted: 1 }), fact("t1", "855", A, { ordinal: 1, shipping: 2 })];
    const check = (...books: [string, number][]) => reconcile({ order, lines, facts, received: counted(...books) });
    expect([codes(check([A, 3])), check([A, 3]).status]).toEqual([["SUBSTITUTED"], "complete"]);
    expect(codes(check([A, 4]))).toContain("COUNTED_OVER_ORDER");
    expect(codes(check([A, 3], [C, 1]))).toContain("COUNTED_OVER_ORDER");
  });

  it("adds up an ISBN that is on two lines before calling a count too high", () => {
    expect(codes(reconcile({ order, lines: [line(1, A, 2), line(2, A, 3)], facts: [], received: counted([A, 5]) }))).toEqual([]);
  });
});
