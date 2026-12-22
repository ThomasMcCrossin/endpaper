import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import * as sale from "../src/sale.ts";
import * as till from "../src/till.ts";
import { syntheticCatalogue } from "./support/catalogue.ts";
import { item, newTill, ring } from "./support/till.ts";

const HOUR = 60 * 60 * 1000;
const AT = "2026-01-15T12:00:00.000Z";
const cart = sale.addItem(sale.emptyCart(), item(1000));

describe("receipt language", () => {
  const profile = syntheticCatalogue().store;

  it("starts in French for a Quebec store and in English elsewhere", () => {
    expect(till.receiptLocale({ ...profile, province: "QC" }, null)).toBe("fr-CA");
    expect(till.receiptLocale({ ...profile, province: "ON" }, null)).toBe("en-CA");
    expect(till.receiptLocale(undefined, null)).toBe("en-CA");
  });

  it("keeps the cashier's pick in any province", () => {
    expect(till.receiptLocale({ ...profile, province: "QC" }, "en-CA")).toBe("en-CA");
    expect(till.receiptLocale({ ...profile, province: "ON" }, "fr-CA")).toBe("fr-CA");
    expect(till.receiptLocale(undefined, "fr-CA")).toBe("fr-CA");
  });
});

describe("sales that need attention", () => {
  it("copies the stored bytes exactly, one or all, and removes nothing", async () => {
    const { store } = await newTill();
    const ids = [(await ring(store)).sale_id, (await ring(store, 500)).sale_id];
    const [first, second] = await Promise.all(ids.map(async (id) => (await store.getSale(id))!));
    expect(till.saleCopy(first!)).toEqual({ name: `${first!.receipt_number}.json`, text: first!.body });
    const all = till.saleCopies([first!, second!]);
    expect(all.text).toBe(`[${first!.body},\n${second!.body}]\n`);
    expect(JSON.parse(all.text)).toHaveLength(2);
    expect(await store.outbox("pending")).toHaveLength(2);
  });
});

describe("device clock on screen", () => {
  const store = syntheticCatalogue().store;

  it.each(["2006-03-01T12:00:00Z", "2024-01-15T12:00:00Z"])("computes no totals at %s", (now) => {
    expect(till.tillTotals(cart, store, AT, new Date(now))).toBeNull();
  });

  it("computes them again once the clock is right", () => {
    expect(till.tillTotals(cart, store, AT, new Date(AT))?.total_cents).toBe(1130);
  });

  it("names the device's date and says to correct it", () => {
    const message = till.clockMessage("behind", new Date("2006-03-01T17:00:00Z"), "America/Toronto");
    expect(message).toContain("March 1, 2006");
    expect(message).toMatch(/Correct its date and time.*open sale is kept/);
  });

  it("warns when more than an hour ahead of a fresh download", () => {
    expect(till.clockAhead(new Date(Date.parse(AT) + HOUR), AT)).toBe(false);
    expect(till.clockAhead(new Date(Date.parse(AT) + HOUR + 1), AT)).toBe(true);
  });

  it("blames storage only for a storage failure", () => {
    expect(till.bootMessage(new till.StorageFailure("storage"))).toMatch(/storage/);
    expect(till.bootMessage(new RangeError("No tax rule"))).not.toMatch(/storage/);
  });
});

it("shows no GST/HST on screen for an unregistered store", () => {
  const { store } = syntheticCatalogue({ gst_hst_number: null });
  expect(till.tillTotals(cart, store, AT, new Date(AT))?.total_cents).toBe(1000);
});

it("closes the line editor when the cart is completed, cleared or replaced", () => {
  const id = cart.lines[0]!.id;
  expect(till.editingAfter(id, cart, "this_tab")).toBe(id);
  // The next sale's first line has the same id.
  for (const source of ["completed", "cleared", "other_tab"] as const) {
    expect(till.editingAfter(id, cart, source)).toBeNull();
  }
  expect(till.editingAfter(id, sale.emptyCart(), "this_tab")).toBeNull();
});

it("says a held item has no tax class, by title", () => {
  expect(till.heldMessage({ sku: "NL-9001", title: "Undecided almanac" })).toBe(
    "Tax class not set: Undecided almanac. A manager must set it before it can be sold.",
  );
});

describe("price refresh", () => {
  const at = (later: number) => ({ now: Date.parse(AT) + later, catalogueAt: AT, triedAt: Date.parse(AT) });

  it("is due on reconnect, when visible with old prices, and every four hours", () => {
    expect(till.refreshDue("online", at(0))).toBe(true);
    expect(till.refreshDue("visible", at(HOUR))).toBe(false);
    expect(till.refreshDue("visible", at(HOUR + 1))).toBe(true);
    expect(till.refreshDue("tick", at(4 * HOUR - 1))).toBe(false);
    expect(till.refreshDue("tick", at(4 * HOUR))).toBe(true);
    expect(till.refreshDue("tick", at(-5 * HOUR))).toBe(true);
    // With no catalogue yet, the timer still waits its turn.
    expect(till.refreshDue("tick", { ...at(HOUR), catalogueAt: undefined })).toBe(false);
    expect(till.refreshDue("visible", { ...at(0), catalogueAt: undefined })).toBe(true);
    // The device was ahead at the last try: setting its clock back asks again at once.
    expect(till.refreshDue("tick", { ...at(-1), ahead: true })).toBe(true);
    expect(till.refreshDue("tick", { ...at(1), ahead: true })).toBe(false);
  });

  it("never runs two at once, and counts a press that joins a background run", async () => {
    let finish!: () => void;
    let asked!: () => boolean;
    const run = vi.fn((byHand: () => boolean) => {
      asked = byHand;
      return new Promise<void>((resolve) => (finish = resolve));
    });
    const refresh = till.oneAtATime(run);
    const first = refresh(false);
    expect(asked()).toBe(false);
    expect(refresh(true)).toBe(first);
    expect(asked()).toBe(true);
    finish();
    await first;
    void refresh(false);
    expect(run).toHaveBeenCalledTimes(2);
    expect(asked()).toBe(false);
  });

  it("shows when the prices are from, in store time", () => {
    expect(till.pricesFrom(AT, "America/Toronto")).toMatch(/^Prices from January 15, 2026.*7:00/);
    expect(till.pricesFrom(undefined, undefined)).toBe("");
  });
});

it("mentions storage only when the device is full", () => {
  const failed = (advice: "free_storage" | "reload" | "retry") =>
    till.saleFailed({ kind: "not_saved", reason: "No.", advice }, String);
  expect(failed("free_storage")).toMatch(/free some storage/);
  expect(failed("reload")).toMatch(/Reload the till/);
  expect(failed("retry")).toMatch(/try again/);
  expect(failed("reload") + failed("retry")).not.toMatch(/storage/);
  expect(till.changeFailed(new DOMException("x", "QuotaExceededError"))).toMatch(/storage/);
  expect(till.changeFailed(new DOMException("x", "VersionError"))).toMatch(/Reload the till/);
  expect(till.changeFailed(new DOMException("x", "AbortError"))).not.toMatch(/storage/);
});

it("keeps the announcement outside the parts that get hidden", async () => {
  const html = await readFile(new URL("../src/app/index.html", import.meta.url), "utf8");
  // #find closes just before it and #more opens just after.
  expect(html).toMatch(/<\/form>\s*<\/div>\s*(<!--[^>]*-->\s*)?<p id="announce" aria-live="polite"><\/p>\s*<div id="more">/);
});
