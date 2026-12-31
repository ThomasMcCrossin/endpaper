import { expect, it } from "vitest";
import { parseCatalogue, type CatalogueSnapshot } from "../src/catalogue.ts";
import { receiptHtml, receiptModel } from "../src/receipt.ts";
import * as sale from "../src/sale.ts";
import { syntheticCatalogue } from "./support/catalogue.ts";
import { item } from "./support/till.ts";

function sold(store: Partial<CatalogueSnapshot["store"]> = {}) {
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
    store: parseCatalogue(syntheticCatalogue(store)).store,
  });
  if (!built.ok) throw new Error(built.error.kind);
  return built.sale;
}

// French amounts use non-breaking spaces.
const plain = (rows: { label: string; amount: string }[]) =>
  rows.map((row) => [row.label.replace(/\s/g, " "), row.amount.replace(/\s/g, " ")]);

it("shows exact amounts, tax by component, cash rounding and change", () => {
  const r = receiptModel(sold(), true);
  expect(r.header).toContain("GST/HST No. 000000000 RT0000");
  expect(r.header.join()).not.toContain("QST");
  expect(plain([r.subtotal, ...r.taxes, r.total, r.rounding!, ...r.tenders, r.change])).toEqual([
    ["Subtotal", "$28.01"],
    ["HST 13%", "$3.64"],
    ["Book rebate (HST)", "-$1.44"],
    ["Total", "$30.21"],
    ["Cash rounding", "-$0.01"],
    ["Card, approval A1B2", "$10.00"],
    ["Cash", "$50.00"],
    ["Change", "$29.80"],
  ]);
});

it("prints a Quebec receipt in French, with the QST number only when there is one", () => {
  const r = receiptModel(sold({ province: "QC", qst_number: "0000000000 TQ0000" }), false, "fr-CA");
  expect(r.header.slice(-2)).toEqual(["N° TPS/TVH 000000000 RT0000", "N° TVQ 0000000000 TQ0000"]);
  expect(plain([...r.taxes, r.total])).toEqual([
    ["TPS 5 %", "1,40 $"],
    ["TVQ 9,975 %", "1,00 $"],
    ["Total", "30,41 $"],
  ]);
  expect(r.offline).toMatch(/hors ligne/);
  const without = receiptModel(sold({ province: "QC", qst_number: "" }), true, "fr-CA");
  expect(without.header.at(-1)).toBe("N° TPS/TVH 000000000 RT0000");
});

it("escapes hostile text in the print view", () => {
  const html = receiptHtml(receiptModel(sold({ name: '<img src=x onerror="a()">' }), true));
  expect(html).not.toContain("<img");
  expect(html).not.toContain("<& Moons>");
  expect(html).toContain("Maps &#60;&#38; Moons&#62;");
});

it("charges and shows no GST/HST for an unregistered store", () => {
  const unregistered = sold({ gst_hst_number: null });
  expect(unregistered.totals).toMatchObject({ tax_cents: 0, total_cents: 2801, tax_components: [] });
  const r = receiptModel(unregistered, true);
  expect(r.header.join()).not.toContain("GST/HST");
  expect(r.taxes).toEqual([]);
});
