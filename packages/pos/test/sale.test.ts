import { describe, expect, it } from "vitest";
import { cancelCard, chargeCard, checkCard, type CardTerminal } from "../src/card.ts";
import * as sale from "../src/sale.ts";
import { syntheticCatalogue } from "./support/catalogue.ts";
import { item } from "./support/till.ts";

const context = (over: Partial<sale.SaleContext> = {}): sale.SaleContext => ({
  sale_id: "00000000-0000-4000-8000-000000000001",
  register_id: "TEST",
  receipt_number: "TEST-000001",
  sold_at: new Date("2026-01-15T17:00:00Z"),
  store: syntheticCatalogue().store,
  ...over,
});
const cartOf = (...items: sale.LineInput[]) => items.reduce((cart, i) => sale.addItem(cart, i), sale.emptyCart());

it("taxes a book and a tote by province", () => {
  const cart = cartOf(item(2000, "book"), item(1000));
  const on = sale.cartTotals(cart, "ON", "2026-01-15");
  expect([on.tax.tax_cents, on.total_cents]).toEqual([230, 3230]);
  const qc = sale.cartTotals(cart, "QC", "2026-01-15");
  expect(qc.tax.components.map((c) => [c.kind, c.collected_cents])).toEqual([["GST", 150], ["QST", 100]]);
  expect(qc.total_cents).toBe(3250);
});

it("adds a repeated item to its line, but gives one at a new price its own", () => {
  const tote = { ...item(1000), sku: "NL-TOTE" };
  const cart = cartOf(tote, tote, { ...tote, unit_cents: 900 });
  expect(cart.lines.map((line) => [line.unit_cents, line.quantity])).toEqual([[1000, 2], [900, 1]]);
});

it("takes percent and cents discounts off a line, never below zero", () => {
  let cart = cartOf(item(999), item(500));
  cart = sale.setDiscount(cart, "L1", { kind: "percent", percent: 15 });
  cart = sale.setDiscount(cart, "L2", { kind: "cents", cents: 900 });
  expect(cart.lines.map(sale.lineAmounts)).toMatchObject([
    { discount_cents: 150, net_cents: 849 },
    { discount_cents: 500, net_cents: 0 },
  ]);
});

it("dates and taxes a sale by the store's day, not the UTC day", () => {
  // Nova Scotia's rate dropped on 2025-04-01. At 22:00 on March 31 in Halifax the old rate still applies.
  const halifax = { ...syntheticCatalogue().store, province: "NS" as const, time_zone: "America/Halifax" };
  const built = sale.buildSale(
    sale.addCashTender(cartOf(item(10000)), 20000),
    context({ store: halifax, sold_at: new Date("2025-04-01T01:00:00Z") }),
  );
  expect(built).toMatchObject({ ok: true, sale: { business_date: "2025-03-31", totals: { tax_cents: 1500 } } });
});

it("rounds only the cash part of a split sale and records the rounding apart from tax", () => {
  let cart = cartOf(item(1001));
  cart = sale.addStandaloneCardTender(cart, 503, "A-77");
  cart = sale.addCashTender(cart, 1000);
  expect(sale.buildSale(cart, context())).toMatchObject({
    ok: true,
    sale: { totals: { tax_cents: 130, total_cents: 1131, cash_rounding_cents: 2 }, change_cents: 370 },
  });
  // With no cash offered, two cents short is still short.
  expect(sale.buildSale(sale.addStandaloneCardTender(cartOf(item(1001)), 1129, "B-1"), context())).toEqual({
    ok: false,
    error: { kind: "insufficient", remaining_cents: 2 },
  });
});

it("refuses to complete an empty, underpaid or card-overpaid sale", () => {
  expect(sale.buildSale(sale.emptyCart(), context())).toEqual({ ok: false, error: { kind: "empty" } });
  const cart = cartOf(item(1000));
  expect(sale.buildSale(sale.addCashTender(cart, 1000), context())).toEqual({
    ok: false,
    error: { kind: "insufficient", remaining_cents: 130 },
  });
  expect(sale.buildSale(sale.addStandaloneCardTender(cart, 1200, "X1"), context())).toEqual({
    ok: false,
    error: { kind: "card_exceeds_total", excess_cents: 70 },
  });
});

it("refuses a card number as the approval code and cash that coins cannot make", () => {
  const cart = cartOf(item(1000));
  for (const ref of ["4111111111111111", "ref 4111 1111 1111"]) {
    expect(() => sale.addStandaloneCardTender(cart, 100, ref)).toThrow(/card number/);
  }
  expect(() => sale.addCashTender(cart, 503)).toThrow(/5 cents/);
});

it("reads typed money to the exact cent", () => {
  expect(["20", "12.5", "12,50", "$ 0.07", "1.234"].map(sale.parseCents)).toEqual([2000, 1250, 1250, 7, null]);
});

describe("integrated card terminal", () => {
  function setup(answers: Partial<Record<keyof CardTerminal, sale.CardStatus | "throw">>) {
    const calls: string[] = [];
    const reply = (name: keyof CardTerminal) => async () => {
      calls.push(name);
      const status = answers[name] ?? "unknown";
      if (status === "throw") throw new Error("connection lost");
      return { status };
    };
    const terminal: CardTerminal = { start: reply("start"), status: reply("status"), cancel: reply("cancel") };
    let cart = cartOf(item(1000));
    const update = async (change: (c: sale.Cart) => sale.Cart) => ({ cart: (cart = change(cart)) });
    return { calls, terminal, update, cart: () => cart };
  }

  it("blocks the sale while the outcome is unknown and never charges a second time", async () => {
    const t = setup({ start: "throw", cancel: "throw", status: "succeeded" });
    await chargeCard(t.update, t.terminal, "att-1", 1130);
    await cancelCard(t.update, t.terminal, "att-1");
    expect(t.cart().card).toMatchObject({ status: "unknown" });
    expect(sale.buildSale(sale.addCashTender(t.cart(), 5000), context())).toEqual({
      ok: false,
      error: { kind: "card_unresolved" },
    });
    await expect(chargeCard(t.update, t.terminal, "att-2", 1130)).rejects.toThrow(/unresolved/);
    await checkCard(t.update, t.terminal, "att-1");
    expect(t.calls).toEqual(["start", "cancel", "status"]);
    expect(sale.buildSale(t.cart(), context())).toMatchObject({ ok: true });
  });

  it("drops a declined or cancelled charge without recording a payment", async () => {
    const declined = setup({ start: "failed" });
    await chargeCard(declined.update, declined.terminal, "a", 1130);
    expect(declined.cart()).toMatchObject({ card: null, tenders: [] });

    const cancelled = setup({ start: "pending", cancel: "succeeded" });
    await chargeCard(cancelled.update, cancelled.terminal, "a", 1130);
    await cancelCard(cancelled.update, cancelled.terminal, "a");
    expect(cancelled.cart()).toMatchObject({ card: null, tenders: [] });

    // A late answer about the charge before it settles nothing.
    const next = setup({ start: "pending", status: "succeeded" });
    await chargeCard(next.update, next.terminal, "b", 1130);
    await checkCard(next.update, next.terminal, "a");
    expect(next.cart()).toMatchObject({ card: { attempt_id: "b", status: "pending" }, tenders: [] });
  });

  it("records what the cashier read on a terminal that cannot answer", async () => {
    const t = setup({ start: "throw" });
    await chargeCard(t.update, t.terminal, "a", 1130);
    const approved = sale.resolveCardByHand(t.cart(), "a", { approved: true, approval_ref: "Z9" });
    expect(sale.buildSale(approved, context())).toMatchObject({ ok: true, sale: { tenders: [{ kind: "card", amount_cents: 1130, approval_ref: "Z9", terminal: "integrated" }] } });
    expect(sale.resolveCardByHand(t.cart(), "a", { approved: false })).toMatchObject({ card: null, tenders: [] });
  });
});
