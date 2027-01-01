import { expect, it } from "vitest";
import { emptyRefundDraft, refundableState } from "../src/refund.ts";
import { refundPlan, stillRefundable, type OpenRefund } from "../src/refund-desk.ts";
import * as sale from "../src/sale.ts";
import { openStore } from "../src/store.ts";
import { syntheticCatalogue } from "./support/catalogue.ts";
import { item, newTill, ring } from "./support/till.ts";

const openRefund = (refund_id: string): OpenRefund => ({
  refund_id,
  rev: 0,
  draft: emptyRefundDraft({ sale_id: "sale-1", receipt_number: "ABCD-000001" }),
  sent: null,
});

it("keeps one open refund through a reload and never lets a stale window overwrite it", async () => {
  const { factory, store } = await newTill();
  const first = await store.saveRefund(openRefund("ref-1"));
  const second = await store.saveRefund(first);
  store.close();
  const again = await openStore({ factory });
  expect(await again.loadRefund()).toEqual(second);
  await expect(again.saveRefund(first)).rejects.toThrow("changed in another window");
  await expect(again.saveRefund(openRefund("ref-2"))).rejects.toThrow("Another refund is open");
  await again.clearRefund("ref-2");
  expect(await again.loadRefund()).toEqual(second);
  await again.clearRefund("ref-1");
  expect(await again.loadRefund()).toBeUndefined();
});

it("names the same till on refunds as on its sales", async () => {
  const { store } = await newTill();
  const register = await store.registerId();
  expect((await ring(store)).register_id).toBe(register);
  expect(await store.registerId()).toBe(register);
});

it("plans stored value first, then the card, then cash with its rounding", () => {
  const cart = sale.addStandaloneCardTender(
    sale.addStoredValueTender(sale.addItem(sale.emptyCart(), item(1000), 3), {
      account_id: "sv_1", account_number: "GC-1", stored_value_kind: "gift_card", code_last4: "1234", customer_name: null, amount_cents: 1000,
    }), 1000, "AUTH-1");
  const built = sale.buildSale(sale.addCashTender(cart, 1390), {
    sale_id: "sale-1", register_id: "ABCD", receipt_number: "ABCD-000001", sold_at: new Date("2026-01-15T17:00:00Z"), store: syntheticCatalogue().store,
  });
  if (!built.ok) throw new Error(built.error.kind);
  const state = refundableState(built.sale, []);
  const draft = { ...emptyRefundDraft(built.sale), lines: [{ line_id: "L1", quantity: 2, restock_quantity: 2 }] };
  // Two of three at $11.30: the card waits for the gift card's $10.00.
  expect(refundPlan(state, draft, 2260)).toMatchObject({
    left_cents: 2260,
    stored_values: [{ limit_cents: 1000 }],
    cards: [{ limit_cents: 1000 }],
    cash: { due_cents: 2260, rounding_cents: 0 },
  });
  const returned = { kind: "stored_value" as const, amount_cents: 1000, account_id: "sv_1", account_number: "GC-1", stored_value_kind: "gift_card" as const, code_last4: "1234", customer_name: null, original_tender_index: 0 };
  expect(refundPlan(state, { ...draft, tenders: [returned] }, 2262)).toMatchObject({
    left_cents: 1262,
    stored_values: [{ limit_cents: 0 }],
    cards: [{ limit_cents: 1000 }],
    cash: { due_cents: 1260, rounding_cents: -2 },
  });
  expect(refundPlan(state, { ...draft, tenders: [returned] }, 900)).toMatchObject({ left_cents: 0, over_cents: 100, cash: null });
});

it("drops copies another till has refunded since they were chosen", () => {
  const state = { lines: [{ line_id: "L1", remaining_quantity: 1 }, { line_id: "L2", remaining_quantity: 0 }] } as never;
  expect(stillRefundable([{ line_id: "L1", quantity: 3, restock_quantity: 2 }, { line_id: "L2", quantity: 1, restock_quantity: 1 }], state))
    .toEqual([{ line_id: "L1", quantity: 1, restock_quantity: 1 }]);
});
