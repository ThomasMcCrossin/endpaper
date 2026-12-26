import { fmtCad } from "@endpaper/domain";
import { expect, it, vi } from "vitest";
import * as sale from "../src/sale.ts";
import * as till from "../src/till.ts";
import { syntheticCatalogue } from "./support/catalogue.ts";
import { item, newTill, ring } from "./support/till.ts";

const HOUR = 60 * 60 * 1000;
const AT = "2026-01-15T12:00:00.000Z";

it("starts receipts in French in Quebec and keeps the cashier's pick", () => {
  const profile = syntheticCatalogue().store;
  expect(till.receiptLocale({ ...profile, province: "QC" }, null)).toBe("fr-CA");
  expect(till.receiptLocale({ ...profile, province: "ON" }, null)).toBe("en-CA");
  expect(till.receiptLocale({ ...profile, province: "QC" }, "en-CA")).toBe("en-CA");
});

it("copies sales needing attention byte for byte and leaves them on the till", async () => {
  const { store } = await newTill();
  const ids = [(await ring(store)).sale_id, (await ring(store, 500)).sale_id];
  const [first, second] = await Promise.all(ids.map(async (id) => (await store.getSale(id))!));
  expect(till.saleCopy(first!)).toEqual({ name: `${first!.receipt_number}.json`, text: first!.body });
  expect(till.saleCopies([first!, second!]).text).toBe(`[${first!.body},\n${second!.body}]\n`);
  expect(await store.outbox("pending")).toHaveLength(2);
});

it("shows no totals while the device clock is behind", () => {
  const cart = sale.addItem(sale.emptyCart(), item(1000));
  const profile = syntheticCatalogue().store;
  expect(till.tillTotals(cart, profile, AT, new Date("2024-01-15T12:00:00Z"))).toBeNull();
  expect(till.tillTotals(cart, profile, AT, new Date(AT))?.total_cents).toBe(1130);
  const unregistered = { ...profile, gst_hst_number: null };
  expect(till.tillTotals(cart, unregistered, AT, new Date(AT))?.total_cents).toBe(1000);
});

it("closes the line editor when its cart is completed, cleared or replaced", () => {
  const cart = sale.addItem(sale.emptyCart(), item(1000));
  const id = cart.lines[0]!.id;
  expect(till.editingAfter(id, cart, "this_tab")).toBe(id);
  // The next sale's first line has the same id.
  for (const source of ["completed", "cleared", "other_tab"] as const) {
    expect(till.editingAfter(id, cart, source)).toBeNull();
  }
});

it("refreshes prices on reconnect, on returning to old prices and every four hours", () => {
  const at = (later: number) => ({ now: Date.parse(AT) + later, catalogueAt: AT, triedAt: Date.parse(AT) });
  expect(till.refreshDue("online", at(0))).toBe(true);
  expect(till.refreshDue("visible", at(HOUR))).toBe(false);
  expect(till.refreshDue("visible", at(HOUR + 1))).toBe(true);
  expect(till.refreshDue("tick", at(4 * HOUR - 1))).toBe(false);
  expect(till.refreshDue("tick", at(4 * HOUR))).toBe(true);
});

it("never runs two price refreshes at once", async () => {
  let finish!: () => void;
  const run = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
  const refresh = till.oneAtATime(run);
  const first = refresh(false);
  expect(refresh(true)).toBe(first);
  expect(run).toHaveBeenCalledTimes(1);
  finish();
  await first;
  void refresh(false);
  expect(run).toHaveBeenCalledTimes(2);
});

it("explains 5-cent cash rounding only when cash due differs from what is owed", () => {
  expect(till.cashRoundingNote(1000, 1000, fmtCad)).toBeNull();
  expect(till.cashRoundingNote(1005, 1003, fmtCad)).toBe("Includes +$0.02 cash rounding (card pays $10.03).");
  expect(till.cashRoundingNote(1000, 1002, fmtCad)).toBe("Includes −$0.02 cash rounding (card pays $10.02).");
});
