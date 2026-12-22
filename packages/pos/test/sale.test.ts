import { cashRound, computeCartTax } from "@endpaper/domain";
import { describe, expect, it } from "vitest";
import { cancelCard, chargeCard, checkCard, type CardTerminal } from "../src/card.ts";
import * as sale from "../src/sale.ts";
import { syntheticCatalogue } from "./support/catalogue.ts";
import { item } from "./support/till.ts";

const profile = syntheticCatalogue().store;
const context = (over: Partial<sale.SaleContext> = {}): sale.SaleContext => ({
  sale_id: "00000000-0000-4000-8000-000000000001",
  register_id: "TEST",
  receipt_number: "TEST-000001",
  sold_at: new Date("2026-01-15T17:00:00Z"),
  store: profile,
  ...over,
});
const cartOf = (...items: sale.LineInput[]) => items.reduce((cart, i) => sale.addItem(cart, i), sale.emptyCart());

describe("cart", () => {
  it("merges repeat scans, changes quantity and removes", () => {
    const book = { ...item(2000, "book"), sku: "NL-1" };
    let cart = sale.addItem(sale.addItem(sale.emptyCart(), book), book);
    expect(cart.lines).toMatchObject([{ quantity: 2 }]);
    cart = sale.setQuantity(cart, "L1", 5);
    expect(cart.lines[0]!.quantity).toBe(5);
    expect(sale.setQuantity(cart, "L1", 0).lines).toEqual([]);
    expect(() => sale.setQuantity(cart, "L1", 1.5)).toThrow(RangeError);
    expect(() => sale.addItem(cart, item(-1))).toThrow(RangeError);
  });

  it("applies percent and cents discounts and floors at zero", () => {
    let cart = cartOf(item(999), item(500));
    cart = sale.setDiscount(cart, "L1", { kind: "percent", percent: 15 });
    cart = sale.setDiscount(cart, "L2", { kind: "cents", cents: 900 });
    expect(cart.lines.map(sale.lineAmounts)).toMatchObject([
      { discount_cents: 150, net_cents: 849 },
      { discount_cents: 500, net_cents: 0 },
    ]);
    expect(() => sale.setDiscount(cart, "L1", { kind: "percent", percent: 101 })).toThrow(RangeError);
  });

  it("taxes Ontario and Quebec book carts through the domain engine", () => {
    const cart = cartOf(item(2000, "book"), item(1000, "standard"));
    const on = sale.cartTotals(cart, "ON", "2026-01-15");
    expect(on.tax.tax_cents).toBe(100 + 130);
    expect(on.total_cents).toBe(3230);
    const qc = sale.cartTotals(cart, "QC", "2026-01-15");
    // GST on both lines, QST only on the tote: 9.975% of $10.00 is $1.00.
    expect(qc.tax.components.map((c) => [c.kind, c.collected_cents])).toEqual([["GST", 150], ["QST", 100]]);
    expect(qc.total_cents).toBe(3250);
  });

  it("matches computeCartTax for the same lines", () => {
    const direct = computeCartTax({
      destination: { province: "ON" },
      date: "2026-01-15",
      lines: [
        { id: "L1", amount_cents: 333, tax_class: "book" },
        { id: "L2", amount_cents: 777, tax_class: "standard" },
      ],
    });
    expect(sale.cartTotals(cartOf(item(333, "book"), item(777)), "ON", "2026-01-15").tax).toEqual(direct);
  });

  it("uses the store's date near midnight, not the UTC date", () => {
    const vancouver = { ...profile, province: "BC" as const, time_zone: "America/Vancouver" };
    const built = sale.buildSale(
      sale.addCashTender(cartOf(item(1000)), 2000),
      context({ store: vancouver, sold_at: new Date("2026-02-01T07:59:00Z") }),
    );
    expect(built).toMatchObject({ ok: true, sale: { business_date: "2026-01-31" } });
    expect(sale.storeDate(new Date("2026-02-01T08:00:00Z"), "America/Vancouver")).toBe("2026-02-01");

    // Nova Scotia's rate changed on 2025-04-01: 22:00 on March 31 still pays the old one.
    const halifax = { ...profile, province: "NS" as const, time_zone: "America/Halifax" };
    const late = sale.buildSale(
      sale.addCashTender(cartOf(item(10000)), 20000),
      context({ store: halifax, sold_at: new Date("2025-04-01T01:00:00Z") }),
    );
    expect(late).toMatchObject({ ok: true, sale: { business_date: "2025-03-31", totals: { tax_cents: 1500 } } });
  });
});

describe("store date in Whitehorse", () => {
  // Yukon stays on UTC-7 all year.
  it.each([
    ["2026-01-15T06:30:00Z", "2026-01-14"],
    ["2026-01-15T07:30:00Z", "2026-01-15"],
  ])("%s is %s", (instant, date) => {
    expect(sale.storeDate(new Date(instant), "America/Whitehorse")).toBe(date);
  });
});

describe("tenders", () => {
  it("rounds only the cash remainder, for every split of many totals", () => {
    for (let total = 1; total <= 260; total++) {
      for (let card = 0; card <= total; card += card < 12 || total - card < 12 ? 1 : 7) {
        const tenders: sale.Tender[] = card
          ? [{ kind: "card", amount_cents: card, approval_ref: "OK1", terminal: "standalone" }]
          : [];
        const rest = total - card;
        const due = cashRound(rest);
        const paid = sale.settle(total, [...tenders, { kind: "cash", tendered_cents: due + 500 }]);
        expect(paid).toMatchObject({
          cash_due_cents: due,
          cash_rounding_cents: due - rest,
          change_cents: 500,
          remaining_cents: 0,
        });
        expect(card + paid.cash_tendered_cents - paid.change_cents).toBe(total + paid.cash_rounding_cents);
        expect(due % 5).toBe(0);
        expect(Math.abs(paid.cash_rounding_cents)).toBeLessThanOrEqual(2);
        if (due > 0) {
          expect(sale.settle(total, [...tenders, { kind: "cash", tendered_cents: due - 5 }]).remaining_cents).toBe(5);
        }
        // Card alone is never rounded.
        expect(sale.settle(total, tenders)).toMatchObject({ cash_rounding_cents: 0, remaining_cents: rest });
      }
    }
  });

  it("records rounding apart from tax on a completed split sale", () => {
    let cart = cartOf(item(1001));
    cart = sale.addStandaloneCardTender(cart, 500, "A-77");
    cart = sale.addCashTender(cart, 1000);
    expect(sale.buildSale(cart, context())).toMatchObject({
      ok: true,
      sale: { totals: { tax_cents: 130, total_cents: 1131, cash_rounding_cents: -1 }, change_cents: 370 },
    });
  });

  it("returns errors for an empty, underpaid or card-overpaid sale", () => {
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

  it("refuses card numbers as approval references", () => {
    for (const ref of ["4111111111111111", "4111 1111 1111 1111", "ref 411111111111", ""]) {
      expect(() => sale.addStandaloneCardTender(sale.emptyCart(), 100, ref), ref).toThrow(RangeError);
    }
  });

  it("reads typed money without floating point and offers quick cash", () => {
    expect(["12", "12.5", "12,50", "$ 0.07", ".5"].map(sale.parseCents)).toEqual([1200, 1250, 1250, 7, 50]);
    expect(["", "1.234", "-1", "abc"].map(sale.parseCents)).toEqual([null, null, null, null]);
    expect(sale.quickCashAmounts(1131)).toEqual([1130, 1500, 2000, 5000]);
  });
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

  it("blocks completion on an unknown outcome and never charges again", async () => {
    const t = setup({ start: "throw", status: "succeeded" });
    await chargeCard(t.update, t.terminal, "att-1", 1130);
    expect(t.cart().card).toMatchObject({ status: "unknown" });
    expect(sale.buildSale(sale.addCashTender(t.cart(), 5000), context())).toEqual({
      ok: false,
      error: { kind: "card_unresolved" },
    });
    await expect(chargeCard(t.update, t.terminal, "att-2", 1130)).rejects.toThrow(/unresolved/);
    await checkCard(t.update, t.terminal, "att-1");
    expect(t.calls).toEqual(["start", "status"]);
    expect(sale.buildSale(t.cart(), context())).toMatchObject({ ok: true });
  });

  it("clears a declined or cancelled attempt, keeps a failed cancel unknown", async () => {
    const declined = setup({ start: "failed" });
    await chargeCard(declined.update, declined.terminal, "a", 1130);
    expect(declined.cart()).toMatchObject({ card: null, tenders: [] });

    const waiting = setup({ start: "pending", cancel: "succeeded" });
    await chargeCard(waiting.update, waiting.terminal, "a", 1130);
    await cancelCard(waiting.update, waiting.terminal, "a");
    expect(waiting.cart()).toMatchObject({ card: null, tenders: [] });

    const stuck = setup({ start: "pending", cancel: "throw" });
    await chargeCard(stuck.update, stuck.terminal, "a", 1130);
    await cancelCard(stuck.update, stuck.terminal, "a");
    expect(stuck.cart().card).toMatchObject({ status: "unknown" });
    expect(sale.resolveCardByHand(stuck.cart(), "a", { approved: true, approval_ref: "Z9" }).tenders).toHaveLength(1);
    expect(sale.resolveCardByHand(stuck.cart(), "a", { approved: false }).card).toBeNull();
  });
});

describe("cash without pennies", () => {
  it("refuses cash that coins cannot make, so a split cash sale can always be finished", () => {
    const cart = cartOf(item(1002, "zero"));
    expect(() => sale.addCashTender(cart, 503)).toThrow(/5 cents/);
    for (let first = 5; first < 1000; first += 5) {
      const { remaining_cents } = sale.settle(1002, sale.addCashTender(cart, first).tenders);
      const paid = sale.settle(1002, sale.addCashTender(sale.addCashTender(cart, first), sale.quickCashAmounts(remaining_cents)[0]!).tenders);
      expect([paid.remaining_cents, paid.change_cents]).toEqual([0, 0]);
    }
  });
});
