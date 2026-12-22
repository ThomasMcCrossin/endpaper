import { describe, expect, it } from "vitest";
import { receiptHtml, receiptModel } from "../src/receipt.ts";
import * as sale from "../src/sale.ts";
import { statusLine } from "../src/status.ts";
import { syntheticCatalogue } from "./support/catalogue.ts";
import { item } from "./support/till.ts";

function sold(province: "ON" | "QC") {
  let cart = sale.addItem(sale.emptyCart(), { ...item(2000, "book"), title: "Maps <& Moons>" });
  cart = sale.addItem(cart, item(1001));
  cart = sale.setDiscount(cart, "L1", { kind: "percent", percent: 10 });
  cart = sale.addStandaloneCardTender(cart, 1000, "A1B2");
  cart = sale.addCashTender(cart, 5000);
  const built = sale.buildSale(cart, {
    sale_id: "s",
    register_id: "R",
    receipt_number: "R-000009",
    sold_at: new Date("2026-01-15T17:00:00Z"),
    store: syntheticCatalogue({ province }).store,
  });
  if (!built.ok) throw new Error(built.error.kind);
  return built.sale;
}

const cents = (amount: string) => Number(amount.replace(/[^\d-]/g, ""));

describe("receipt", () => {
  it("shows header, tax by component, rounding, tenders, change and adds up", () => {
    const r = receiptModel(sold("ON"), true);
    expect(r.header).toContain("GST/HST No. 000000000 RT0000");
    expect(r.number).toContain("R-000009");
    expect(r.lines[0]!.discount).toMatchObject({ label: "Discount 10 %" });
    expect(r.taxes.map((t) => t.label)).toEqual(["HST 13%", "Book rebate (HST)"]);
    expect(cents(r.subtotal.amount) + r.taxes.reduce((s, t) => s + cents(t.amount), 0)).toBe(cents(r.total.amount));
    expect(r.rounding).not.toBeNull();
    expect(r.tenders).toHaveLength(2);
    expect(r.offline).toBeNull();
  });

  it("is available in French and marks an unsent sale", () => {
    const r = receiptModel(sold("QC"), false, "fr-CA");
    expect(r.taxes.map((t) => t.label.split(" ")[0])).toEqual(["TPS", "TVQ"]);
    expect(r.lines[0]!.discount!.label).toContain("Rabais");
    expect(r.offline).toMatch(/hors ligne/);
  });

  it("escapes text in the print view", () => {
    const html = receiptHtml(receiptModel(sold("ON"), false));
    expect(html).not.toContain("<& Moons>");
    expect(html).toContain("Offline copy");
  });
});

it("words the status line plainly", () => {
  expect(statusLine({ online: false, blocked: null, pending: 3, parked: 0 })).toBe("Offline. 3 sales waiting to send.");
  expect(statusLine({ online: true, blocked: "sign_in", pending: 1, parked: 2 })).toBe(
    "Sign in to send sales. 1 sale waiting to send. 2 sales need attention.",
  );
  expect(statusLine({ online: true, blocked: null, pending: 0, parked: 0 })).toBe("Online. No sales waiting to send.");
});
