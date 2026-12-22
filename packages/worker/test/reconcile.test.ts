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
const codes = (result: ReturnType<typeof reconcile>) => result.exceptions.map((e) => e.code);

describe("reconcile", () => {
  it("is complete when everything ordered shipped and was billed", () => {
    const result = reconcile({ order, lines: [line(1, A, 2)], facts: [
      fact("t1", "855", A, { shipping: 2 }), fact("t2", "856", A, { shipped: 2 }), fact("t3", "810", A, { invoiced: 2 }),
    ] });
    expect(result).toEqual({ status: "complete", exceptions: [] });
  });

  it("gives the same answer whatever order the shipment and invoice arrive in", () => {
    const lines = [line(2, B, 1), line(1, A, 3)];
    const facts = [
      fact("t1", "855", A, { shipping: 3 }), fact("t2", "856", A, { shipped: 1 }), fact("t3", "810", A, { invoiced: 3 }),
      fact("t4", "856", A, { shipped: 1 }), fact("t5", "810", C, { invoiced: 1 }),
    ];
    const forward = reconcile({ order, lines, facts });
    expect(reconcile({ order, lines, facts: [...facts].reverse() })).toEqual(forward);
    expect(codes(forward)).toEqual(["INVOICED_OVER_SHIPPED", "NOT_ACKNOWLEDGED", "NOT_ORDERED"]);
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
    ] });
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
    for (const status of ["draft", "frozen"] as const)
      expect(reconcile({ order: { ...order, status }, lines, facts: [fact("t1", "856", A, { shipped: 1 })] }).status).toBe(status);
  });
});
