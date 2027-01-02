import type { PostingBatch } from "@endpaper/contracts";
import { cashRound } from "@endpaper/domain";
import type { Drawer } from "@endpaper/pos/drawer";
import { computeRefund, REFUND_REQUEST_SCHEMA, refundCashDue, type RefundDocument, saleCash } from "@endpaper/pos/refund";
import * as sale from "@endpaper/pos/sale";
import { describe, expect, it } from "vitest";
import { restoreBackup } from "../src/backup.ts";
import { fileJournal, journalDay } from "../src/books/filing.ts";
import { buildJournal } from "../src/books/journal.ts";
import { lateDays } from "../src/books/late-sales.ts";
import type { Actor } from "../src/context.ts";
import { writeSetting } from "../src/db/store.ts";
import { attention } from "../src/edi/attention.ts";
import {
  closeDrawer, correctCount, currentDrawer, drawerDay, getDrawer, listDrawers, moveCash, openDrawer, uncountedCash,
} from "../src/pos/drawers.ts";
import { lookupSaleForRefund, recordRefund } from "../src/pos/refunds.ts";
import { recordSale } from "../src/pos/sales.ts";
import { takeBackup } from "./support/backup.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const START = "2026-12-21T13:00:00.000Z";
const DAY = "2026-12-21";
const ROBIN: Actor = { id: "staff_robin", name: "Robin Example", role: "associate" };
const ALEX: Actor = { id: "staff_alex", name: "Alex Example", role: "associate" };
const SAM: Actor = { id: "staff_sam", name: "Sam Example", role: "manager" };
const STORE: sale.StoreProfile = {
  name: "Northern Leaf Books", address: ["12 Example Lane"], gst_hst_number: "123456782RT0001", province: "NS", time_zone: "America/Halifax",
};

function makeStore(now = START): TestTenant {
  const ctx = testTenant({ now });
  writeSetting(ctx, "setup.profile", { store_name: STORE.name, province: "NS", timezone: STORE.time_zone });
  writeSetting(ctx, "setup.tax", { gst_hst_registered: true, gst_hst_number: STORE.gst_hst_number });
  writeSetting(ctx, "setup.accounting", {
    export: "borealbooks", source_tenant: "northern-leaf", legal_entity_ref: "northern-leaf-books", start_date: "2026-12-01",
  });
  return ctx;
}
/** The same store, with someone else signed in. */
const as = (ctx: TestTenant, actor: Actor): TestTenant => ({ ...ctx, actor });
/** Minutes after the start. */
const time = (minutes: number): string => new Date(Date.parse(START) + minutes * 60_000).toISOString();

let seq = 0;
const next = (prefix: string): string => `${prefix}-${++seq}`;

interface Pay { till?: string; at?: string; quantity?: number; unit?: number; card?: number; extra?: number }
/** A sale of books paid in cash, with `card` cents of it on a card and `extra` handed over for change. */
function ring(ctx: TestTenant, { till = "T1", at = ctx.now().toISOString(), quantity = 1, unit = 1999, card = 0, extra = 0 }: Pay = {}): sale.SaleDocument {
  let cart = sale.addItem(sale.emptyCart(), { sku: "NL-1", isbn: null, barcode: null, title: "A Quiet Harbour", unit_cents: unit, tax_class: "book" }, quantity);
  const total = sale.cartTotals(cart, "NS", sale.storeDate(new Date(at), STORE.time_zone)).total_cents;
  if (card) cart = sale.addStandaloneCardTender(cart, Math.min(card, total), "AUTH1");
  if (card < total) cart = sale.addCashTender(cart, cashRound(total - card) + extra);
  const n = next("sale");
  const built = sale.buildSale(cart, { sale_id: n, register_id: till, receipt_number: n, sold_at: new Date(at), store: STORE });
  if (!built.ok) throw new Error(built.error.kind);
  return built.sale;
}
function send(ctx: TestTenant, doc: sale.SaleDocument): sale.SaleDocument {
  expect(recordSale(ctx, doc.sale_id, new TextEncoder().encode(JSON.stringify(doc))).status).toBe(201);
  return doc;
}
const sell = (ctx: TestTenant, pay: Pay = {}) => send(ctx, ring(ctx, pay));
const kept = (doc: sale.SaleDocument): number =>
  doc.tenders.reduce((sum, t) => sum + (t.kind === "cash" ? t.tendered_cents : 0), 0) - doc.change_cents;

/** Refunds `quantity` copies, all in cash, from the drawer of `till`. */
function refundCash(ctx: TestTenant, doc: sale.SaleDocument, till = doc.register_id, quantity = 1): number {
  const found = lookupSaleForRefund(ctx, { receipt_number: doc.receipt_number });
  if (found.kind !== "found") throw new Error(found.kind);
  const lines = [{ line_id: "L1", quantity, restock_quantity: 0 }];
  const prior = ctx.sql.all<{ body: string }>("SELECT body FROM refunds WHERE sale_id = ?", doc.sale_id).map((r) => JSON.parse(r.body) as RefundDocument);
  const calc = computeRefund(doc, prior, lines);
  if (!calc.ok) throw new Error(calc.error.kind);
  const due = refundCashDue(calc.computed.total_cents, 0, saleCash(found.lookup.refundable)).cash_due_cents;
  const id = next("ref");
  recordRefund(ctx, id, new TextEncoder().encode(JSON.stringify({
    schema: REFUND_REQUEST_SCHEMA, refund_id: id, register_id: till, sale_id: doc.sale_id, receipt_number: doc.receipt_number,
    lines, tenders: [{ kind: "cash", amount_cents: due }], reason: "Changed their mind",
  })));
  return due;
}

const open = (ctx: TestTenant, opening_cents = 10_000, till = "T1", at = ctx.now().toISOString()): Drawer =>
  openDrawer(ctx, { command_id: next("open"), register_id: till, at, opening_cents }).body.drawer;
const close = (ctx: TestTenant, drawer: Drawer, counted_cents: number, left_cents = 0, at = ctx.now().toISOString()): Drawer =>
  closeDrawer(ctx, drawer.id, { command_id: next("close"), at, counted_cents, left_cents }).body.drawer;
const move = (ctx: TestTenant, drawer: Drawer, kind: "in" | "out", amount_cents: number): Drawer =>
  moveCash(ctx, drawer.id, { command_id: next("move"), kind, amount_cents, reason: "Coins" }).body.drawer;
const lines = (batch: PostingBatch, ...roles: string[]): string[] =>
  batch.lines.filter((l) => roles.includes(l.role)).map((l) => `${l.role} ${l.side} ${l.amount}`).sort();

describe("the cash drawer", () => {
  it("is one per till: a till has one open drawer at a time and each sale counts on its own till", () => {
    const ctx = makeStore();
    const one = open(ctx, 10_000, "T1");
    expect(() => open(ctx, 10_000, "T1")).toThrow(expect.objectContaining({ code: "drawer_open" }));
    const two = open(ctx, 10_000, "T2");
    ctx.at(time(5));
    const sold = sell(ctx, { till: "T2" });
    expect(getDrawer(ctx, one.id).expected_cents).toBe(10_000);
    expect(getDrawer(ctx, two.id).expected_cents).toBe(10_000 + kept(sold));
    expect([one.drawer_number, two.drawer_number]).toEqual(["D-1", "D-2"]);
  });

  it("expects starting cash, plus cash kept after change and rounding, less cash refunds, plus in, less out; never card money", () => {
    const ctx = makeStore();
    const drawer = open(ctx, 10_000);
    ctx.at(time(5));
    // $20.99 with tax: $21.00 in cash after rounding, from two $20 notes, so $19.00 change.
    const cash = sell(ctx, { extra: 1900 });
    expect(cash.totals.total_cents).toBe(2099);
    expect(cash.change_cents).toBe(1900);
    sell(ctx, { card: 999_999 });
    sell(ctx, { card: 1000 });
    const refunded = refundCash(ctx, cash);
    move(ctx, drawer, "in", 500);
    move(ctx, drawer, "out", 275);
    expect(getDrawer(ctx, drawer.id)).toMatchObject({
      sales_cash_cents: 2100 + 1100, refunds_cash_cents: refunded, expected_cents: 10_000 + 2100 + 1100 - 2100 + 500 - 275,
    });
  });

  it("takes the count first and then shows the difference; an associate is not told what an open drawer should hold", () => {
    const ctx = makeStore();
    const robin = as(ctx, ROBIN);
    const drawer = open(robin, 10_000);
    ctx.at(time(5));
    sell(ctx);
    for (const seen of [drawer, getDrawer(robin, drawer.id), currentDrawer(robin, "T1").drawer!]) {
      expect(seen).not.toHaveProperty("expected_cents");
      expect(seen).not.toHaveProperty("sales_cash_cents");
      expect(seen).not.toHaveProperty("difference_cents");
    }
    expect(getDrawer(as(ctx, SAM), drawer.id).expected_cents).toBe(12_100);
    const closed = close(robin, drawer, 12_000, 10_000);
    expect(closed).toMatchObject({ status: "closed", expected_cents: 12_100, difference_cents: -100, flags: ["difference"] });
    expect(currentDrawer(robin, "T1")).toEqual({ drawer: null, last_left_cents: 10_000 });
    expect(() => listDrawers(robin)).toThrow(expect.objectContaining({ status: 403 }));
  });

  it("puts a sale that arrives late in the drawer open when it was rung up, keeps the count and points the drawer out", () => {
    const ctx = makeStore();
    const first = open(ctx, 10_000);
    ctx.at(time(10));
    const offline = ring(ctx, { at: time(10) });
    ctx.at(time(20));
    const closed = close(ctx, first, 12_100);
    expect(closed).toMatchObject({ expected_cents: 10_000, difference_cents: 2100 });
    ctx.at(time(30));
    const second = open(ctx, 10_000);
    ctx.at(time(40));
    send(ctx, offline);
    const late = getDrawer(ctx, first.id);
    expect(late).toMatchObject({ counted_cents: 12_100, expected_cents: 12_100, difference_cents: 0 });
    expect(late.flags).toContain("late_sales");
    expect(getDrawer(ctx, second.id).expected_cents).toBe(10_000);
  });

  it("keeps a sale the server already held when the close is dated before it", () => {
    const ctx = makeStore();
    const drawer = open(ctx);
    ctx.at(time(120));
    sell(ctx);
    expect(close(ctx, drawer, 12_100, 0, time(1))).toMatchObject({ expected_cents: 12_100, difference_cents: 0, flags: ["clock_off"] });
  });

  it("does not let a close dated far ahead take in the sales of the next drawer", () => {
    const ctx = makeStore();
    const first = close(ctx, open(ctx), 10_000, 10_000, "2027-06-01T00:00:00.000Z");
    expect(first.flags).toContain("clock_off");
    ctx.at(time(5));
    const second = open(ctx);
    expect(second.opened_at).toBe(time(5));
    ctx.at(time(6));
    sell(ctx);
    expect(getDrawer(ctx, second.id).expected_cents).toBe(12_100);
    expect(getDrawer(ctx, first.id).expected_cents).toBe(10_000);
  });

  it("does not let a sale already held with a date far ahead carry the close out to it", () => {
    const ctx = makeStore();
    const drawer = open(ctx);
    const ahead = "2030-01-01T13:00:00.000Z";
    sell(ctx, { at: ahead });
    ctx.at(time(5));
    expect(close(ctx, drawer, 10_000, 10_000, ahead).closed_at).toBe(time(5));
    ctx.at(time(6));
    const second = open(ctx);
    expect(second.opened_at).toBe(time(6));
    ctx.at(time(7));
    sell(ctx);
    expect(close(ctx, second, 12_100)).toMatchObject({ expected_cents: 12_100, difference_cents: 0 });
  });

  it("never puts a sale the server received before the drawer opened into that drawer, even if it is dated after", () => {
    const ctx = makeStore();
    const early = sell(ctx, { at: time(25) });
    ctx.at(time(5));
    const drawer = open(ctx);
    expect(close(ctx, open(ctx, 10_000, "T2"), 10_000).difference_cents).toBe(0);
    ctx.at(time(60));
    const closed = close(ctx, drawer, 10_000, 10_000);
    expect(closed).toMatchObject({ closed_at: time(60), expected_cents: 10_000, difference_cents: 0, flags: [] });
    expect(uncountedCash(ctx, DAY).items).toMatchObject([{ id: early.sale_id, why: "no_open_drawer" }]);
  });

  it("does not let an open dated far ahead break today's drawer or the next day's", () => {
    const ctx = makeStore();
    const first = open(ctx, 10_000, "T1", "2030-01-01T13:00:00.000Z");
    expect(first.opened_at).toBe(START);
    expect(first.flags).toContain("clock_off");
    ctx.at(time(5));
    sell(ctx);
    ctx.at(time(10));
    const closedFirst = close(ctx, first, 12_100, 10_000);
    expect(closedFirst).toMatchObject({ expected_cents: 12_100, difference_cents: 0 });
    expect(closedFirst.flags).toContain("clock_off");
    ctx.at(time(24 * 60));
    const second = open(ctx, 10_000);
    expect(second.opened_at).toBe(time(24 * 60));
    ctx.at(time(24 * 60 + 5));
    sell(ctx);
    ctx.at(time(24 * 60 + 10));
    expect(close(ctx, second, 12_100, 10_000)).toMatchObject({ expected_cents: 12_100, difference_cents: 0, flags: [] });
  });

  it("never needs a drawer to sell or refund, and lists that cash as not in a counted drawer", () => {
    const ctx = makeStore();
    const before = sell(ctx);
    sell(ctx, { card: 999_999 });
    refundCash(ctx, before);
    const listed = uncountedCash(ctx, DAY);
    expect(listed.items.map((i) => [i.kind, i.cash_cents, i.why])).toEqual([["sale", 2100, "no_open_drawer"], ["refund", -2100, "no_open_drawer"]]);
    expect(listed.total_cents).toBe(0);
    expect(() => uncountedCash(as(ctx, ROBIN), DAY)).toThrow(expect.objectContaining({ status: 403 }));
  });

  it("names the till on every new refund, and lists an older one without it instead of guessing", () => {
    const ctx = makeStore();
    const drawer = open(ctx);
    ctx.at(time(5));
    const sold = sell(ctx);
    expect(() => recordRefund(ctx, "x", new TextEncoder().encode(JSON.stringify({
      schema: REFUND_REQUEST_SCHEMA, refund_id: "x", sale_id: sold.sale_id, receipt_number: sold.receipt_number,
      lines: [{ line_id: "L1", quantity: 1, restock_quantity: 0 }], tenders: [{ kind: "cash", amount_cents: 2100 }], reason: "r",
    })))).toThrow(expect.objectContaining({ code: "bad_refund" }));
    refundCash(ctx, sold);
    // As a refund recorded before the upgrade: no till and no drawer.
    ctx.sql.run("UPDATE refunds SET register_id = NULL, drawer_id = NULL WHERE sale_id = ?", sold.sale_id);
    expect(getDrawer(ctx, drawer.id).expected_cents).toBe(12_100);
    expect(uncountedCash(ctx, DAY).items).toMatchObject([{ kind: "refund", cash_cents: -2100, register_id: null, why: "till_not_recorded" }]);
  });

  it("points out a refund paid from a drawer on a sale that is in no drawer", () => {
    const ctx = makeStore();
    const madeUp = sell(ctx, { till: "NOWHERE" });
    ctx.at(time(5));
    const drawer = open(ctx);
    refundCash(ctx, madeUp, "T1");
    expect(close(ctx, drawer, 7900)).toMatchObject({ difference_cents: 0, flags: ["refund_of_uncounted_sale"] });
  });

  it("points out starting cash that is not what the last close left", () => {
    const ctx = makeStore();
    close(ctx, open(ctx, 10_000), 10_000, 10_000);
    ctx.at(time(60));
    const second = open(ctx, 8000);
    expect(second).toMatchObject({ opening_difference_cents: -2000, previous: { drawer_number: "D-1", left_cents: 10_000 }, flags: ["opening_difference"] });
  });

  it("records a repeated open, movement or close once, and tells a second closer plainly", () => {
    const ctx = makeStore();
    const robin = as(ctx, ROBIN);
    const opening = { command_id: "o1", register_id: "T1", at: START, opening_cents: 10_000 };
    const moving = { command_id: "m1", kind: "out", amount_cents: 500, reason: "Stamps" };
    const closing = { command_id: "c1", at: time(5), counted_cents: 9500, left_cents: 9500 };
    const twice = <T>(send: () => T): T[] => [send(), send()];
    expect(twice(() => openDrawer(robin, opening)).map((r) => [r.status, r.body.status])).toEqual([[201, "accepted"], [200, "already_accepted"]]);
    expect(twice(() => moveCash(robin, "o1", moving)).map((r) => r.status)).toEqual([201, 200]);
    ctx.at(time(5));
    expect(twice(() => closeDrawer(robin, "o1", closing)).map((r) => r.status)).toEqual([201, 200]);
    expect(() => closeDrawer(as(ctx, ALEX), "o1", { ...closing, command_id: "c2", counted_cents: 1000, left_cents: 0 })).toThrow(
      expect.objectContaining({ status: 409, code: "drawer_closed", message: expect.stringContaining("already been closed by Robin Example") }),
    );
    expect(() => moveCash(robin, "o1", { ...moving, amount_cents: 505 })).toThrow(expect.objectContaining({ code: "idempotency_conflict" }));
    expect(() => moveCash(robin, "o1", { ...moving, command_id: "m2" })).toThrow(expect.objectContaining({ code: "drawer_closed" }));
    const drawer = getDrawer(ctx, "o1");
    expect(drawer.movements).toHaveLength(1);
    expect(drawer.counts).toHaveLength(1);
    expect(listDrawers(ctx).items).toHaveLength(1);
  });

  it("records who, when, which till, every amount and the reason", () => {
    const ctx = makeStore();
    const drawer = openDrawer(as(ctx, ROBIN), { command_id: "o", register_id: "T1", at: START, opening_cents: 10_000, note: "Morning" }).body.drawer;
    ctx.at(time(5));
    move(as(ctx, ALEX), drawer, "in", 2000);
    ctx.at(time(9));
    closeDrawer(as(ctx, SAM), "o", { command_id: "c", at: time(9), counted_cents: 12_000, left_cents: 10_000, note: "Quiet day" });
    expect(getDrawer(ctx, "o")).toMatchObject({
      register_id: "T1", opened_at: START, closed_at: time(9), opening_cents: 10_000, note: "Morning", left_cents: 10_000,
      opened_by: { actor_id: ROBIN.id, actor_name: ROBIN.name, received_at: START },
      movements: [{ kind: "in", amount_cents: 2000, reason: "Coins", actor_name: ALEX.name, received_at: time(5) }],
      counts: [{ kind: "close", counted_cents: 12_000, left_cents: 10_000, reason: "Quiet day", actor_name: SAM.name, received_at: time(9) }],
    });
  });

  it("lets any cashier correct a count while approval is off, keeping the first and flagging the drawer", () => {
    const ctx = makeStore();
    const drawer = open(as(ctx, ROBIN), 10_000);
    close(as(ctx, ROBIN), drawer, 9000);
    const fix = (actor: Actor, counted_cents: number, opening_cents?: number) => correctCount(as(ctx, actor), drawer.id, {
      command_id: next("fix"), counted_cents, left_cents: 0, reason: "Missed a roll", ...(opening_cents !== undefined && { opening_cents }),
    }).body.drawer;
    const partial = fix(ALEX, 9500);
    expect(partial.counts.at(-1)).not.toHaveProperty("approved_by");
    expect(partial).toMatchObject({ difference_cents: -500, flags: ["difference", "corrected"] });
    const fixed = fix(SAM, 9800, 9800);
    expect(fixed).toMatchObject({ counted_cents: 9800, opening_cents: 9800, difference_cents: 0, flags: ["corrected"] });
    expect(fixed.counts.map((c) => [c.kind, c.counted_cents, c.opening_cents, c.actor_name])).toEqual([
      ["close", 9000, null, ROBIN.name], ["correct", 9500, null, ALEX.name], ["correct", 9800, 9800, SAM.name],
    ]);
  });

  it("asks for approval to correct a count once the setting is on, and records who gave it", async () => {
    const ctx = makeStore();
    writeSetting(ctx, "approvals.drawer", true);
    const drawer = open(as(ctx, ROBIN), 10_000);
    close(as(ctx, ROBIN), drawer, 9000);
    const fix = (till: TestTenant, id: string) =>
      correctCount(till, drawer.id, { command_id: id, counted_cents: 9500, left_cents: 0, reason: "Missed a roll" }).body.drawer.counts.at(-1)!;
    const grant = (allowed: 0 | 1) => ctx.sql.run(
      "INSERT INTO staff_permissions (staff_id, permission, allowed) VALUES (?, 'may_approve', ?) ON CONFLICT (staff_id, permission) DO UPDATE SET allowed = excluded.allowed",
      ROBIN.id, allowed,
    );
    const needed = expect.objectContaining({ status: 409, code: "approval_needed" });
    expect(() => fix(as(ctx, ROBIN), "f1")).toThrow(needed);
    expect(getDrawer(ctx, drawer.id).counted_cents).toBe(9000);
    expect(fix(as(ctx, SAM), "f2").approved_by).toEqual({ id: SAM.id, name: SAM.name });
    expect(fix({ ...as(ctx, ROBIN), approver: () => SAM }, "f3")).toMatchObject({ actor_id: ROBIN.id, approved_by: { id: SAM.id, name: SAM.name } });
    grant(1);
    expect(fix(as(ctx, ROBIN), "f4").approved_by).toEqual({ id: ROBIN.id, name: ROBIN.name });
    grant(0);
    expect(() => fix(as(ctx, ROBIN), "f5")).toThrow(needed);

    const copy = testTenant();
    await restoreBackup(copy, (await takeBackup(ctx)).chunks, { confirm: "Endpaper" });
    expect(getDrawer(copy, drawer.id).counts).toEqual(getDrawer(ctx, drawer.id).counts);
  });

  it("puts over, short, cash in and cash out in the day's journal, balanced", async () => {
    const ctx = makeStore();
    const first = open(ctx, 10_000, "T1");
    const second = open(ctx, 10_000, "T2");
    ctx.at(time(5));
    move(ctx, first, "in", 2000);
    move(ctx, first, "out", 500);
    close(ctx, first, 11_200);
    const roles = ["cash_over_short", "cash_drop", "cash_paid_out", "till_cash"];
    close(ctx, second, 10_000);
    const short = (await buildJournal(ctx, DAY, false)).batch;
    expect(short.totals.balanced).toBe(true);
    expect(lines(short, ...roles)).toEqual([
      "cash_drop credit 20.00", "cash_over_short debit 3.00", "cash_paid_out debit 5.00",
      "till_cash credit 3.00", "till_cash credit 5.00", "till_cash debit 20.00",
    ]);
    correctCount(ctx, second.id, { command_id: "up", counted_cents: 10_500, left_cents: 0, reason: "r" });
    expect(lines((await buildJournal(ctx, DAY, false)).batch, "cash_over_short")).toEqual(["cash_over_short credit 2.00"]);
  });

  it("lists a filed day to be filed again when its drawer is closed, corrected or reached by a late sale", async () => {
    const ctx = makeStore();
    const drawer = open(ctx);
    ctx.at(time(5));
    const offline = ring(ctx, { at: time(5) });
    const file = async (minute: number) => {
      ctx.at(time(minute));
      await fileJournal(ctx, { date: DAY, reason: "End of day", command_id: next("file"), confirm_provisional: true });
      ctx.at(time(minute + 1));
    };
    /** The day is over, so it can be listed. */
    const listed = () => {
      const then = ctx.now().toISOString();
      ctx.at("2026-12-23T12:00:00.000Z");
      const days = lateDays(ctx).map(({ since: _since, ...day }) => day);
      const titles = attention(ctx).items.filter((i) => i.kind === "books_changed").map((i) => i.title);
      ctx.at(then);
      return { days, titles };
    };
    const marked = (sales: boolean) => [{ date: DAY, sales, refunds: false, drawer: true, stored_value: false }];
    const drawerOnly = [`A cash drawer changed for ${DAY} after it was filed`];
    sell(ctx);
    await file(10);
    // In the same millisecond as the filing.
    ctx.at(time(10));
    close(ctx, drawer, 12_000);
    expect(listed()).toEqual({ days: marked(false), titles: drawerOnly });
    await file(20);
    expect(listed().days).toEqual([]);
    // Again in the filing's own millisecond.
    ctx.at(time(20));
    correctCount(ctx, drawer.id, { command_id: "fix", counted_cents: 12_100, left_cents: 0, reason: "r" });
    expect(listed()).toEqual({ days: marked(false), titles: drawerOnly });
    await file(30);
    send(ctx, offline);
    expect(listed()).toEqual({ days: marked(true), titles: [`More sales arrived for ${DAY} after it was filed`] });
  });

  it("takes a filed day off the list when filing finds that late drawer corrections cancelled out", async () => {
    const ctx = makeStore();
    const drawer = open(ctx);
    sell(ctx);
    close(ctx, drawer, 12_000);
    const file = (command_id: string) => fileJournal(ctx, { date: DAY, reason: "End of day", command_id, confirm_provisional: true });
    await file("first");
    correctCount(ctx, drawer.id, { command_id: "off", counted_cents: 11_000, left_cents: 0, reason: "r" });
    correctCount(ctx, drawer.id, { command_id: "back", counted_cents: 12_000, left_cents: 0, reason: "r" });
    ctx.at("2026-12-23T12:00:00.000Z");
    expect(lateDays(ctx).map((d) => d.date)).toEqual([DAY]);
    // Still offered for filing, though the amounts match what was filed.
    expect(await journalDay(ctx, DAY, { draft: true, revision: null })).toMatchObject({ changed_since_filed: false, listed_to_file_again: true });
    await expect(file("again")).rejects.toMatchObject({ code: "nothing_changed" });
    expect(lateDays(ctx)).toEqual([]);
  });

  it("does not file a day whose drawer changed while it was being filed", async () => {
    const ctx = makeStore();
    const drawer = open(ctx);
    const filing = fileJournal(ctx, { date: DAY, reason: "End of day", command_id: "f", confirm_provisional: true });
    close(ctx, drawer, 9000);
    await expect(filing).rejects.toMatchObject({ code: "drawer_changed" });
  });

  it("is in backups, and a restore never repeats a drawer number", async () => {
    const ctx = makeStore();
    const drawer = open(ctx);
    ctx.at(time(5));
    sell(ctx);
    move(ctx, drawer, "out", 500);
    close(ctx, drawer, 11_000, 10_000);
    const before = getDrawer(ctx, drawer.id);
    const backup = await takeBackup(ctx);
    ctx.at(time(60));
    open(ctx, 10_000);
    await restoreBackup(ctx, backup.chunks, { confirm: STORE.name });
    expect(getDrawer(ctx, drawer.id)).toEqual(before);
    expect(open(ctx).drawer_number).toBe("D-3");
  });
});

/** A small repeatable random source. */
function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

describe("many days on several tills", () => {
  it.each([1, 2, 3])("an honest count differs by exactly nothing and every cash cent is in one place (seed %i)", (seed) => {
    const pick = random(seed);
    const ctx = makeStore();
    let minute = 0;
    const tills = ["T1", "T2", "T3"].map((id) => ({
      id, skew: pick(11) - 5, cash: 100_000, drawer: null as Drawer | null, unsent: [] as sale.SaleDocument[],
    }));
    const tillTime = (till: (typeof tills)[number]) => time(minute + till.skew);
    const sent: sale.SaleDocument[] = [];
    let cashMoved = 0, moved = 0, uncounted = 0, drawers = 0;
    const dates = new Set<string>();
    const deliver = (till: (typeof tills)[number], count: number) => {
      for (const doc of till.unsent.splice(0, count)) {
        send(ctx, doc);
        sent.push(doc);
      }
    };

    for (let day = 0; day < 12; day += 1) {
      minute = day * 24 * 60;
      for (let step = 0; step < 60; step += 1) {
        minute += 1 + pick(8);
        ctx.at(time(minute));
        const till = tills[pick(tills.length)]!;
        dates.add(sale.storeDate(ctx.now(), STORE.time_zone));
        const action = pick(20);
        if (action < 8) {
          const doc = ring(ctx, {
            till: till.id, at: tillTime(till), quantity: 1 + pick(3), unit: 100 + pick(5000),
            card: pick(3) === 0 ? (pick(2) ? 999_999 : 1 + pick(2000)) : 0, extra: pick(4) * 500,
          });
          till.cash += kept(doc);
          cashMoved += kept(doc);
          till.unsent.push(doc);
          if (pick(2) === 0) deliver(till, till.unsent.length);
        } else if (action < 10) {
          const doc = sent[pick(sent.length)];
          if (!doc) continue;
          const state = lookupSaleForRefund(ctx, { receipt_number: doc.receipt_number });
          if (state.kind !== "found" || state.lookup.refundable.lines[0]!.remaining_quantity === 0) continue;
          const paid = refundCash(ctx, doc, till.id);
          till.cash -= paid;
          cashMoved -= paid;
          if (!till.drawer) uncounted += 1;
        } else if (action < 12 && till.drawer) {
          const amount = 5 * (1 + pick(400)), kind = pick(2) ? "in" : "out";
          move(ctx, till.drawer, kind, amount);
          till.cash += kind === "in" ? amount : -amount;
          moved += kind === "in" ? amount : -amount;
        } else if (action < 14) {
          deliver(till, 1 + pick(3));
        } else if (action < 17 && !till.drawer) {
          till.drawer = open(ctx, till.cash, till.id, tillTime(till));
          drawers += 1;
        } else if (action === 19 && till.drawer) {
          const keep = pick(2) ? till.cash : 5 * pick(till.cash / 5 + 1);
          close(ctx, till.drawer, till.cash, keep, tillTime(till));
          till.cash = keep;
          till.drawer = null;
          // The next thing this till does is a minute later at least.
          minute += 1;
        }
      }
    }
    minute += 30;
    ctx.at(time(minute));
    for (const till of tills) {
      deliver(till, till.unsent.length);
      if (till.drawer) close(ctx, till.drawer, till.cash, 0, tillTime(till));
    }

    const all: Drawer[] = [];
    for (let cursor: string | null = null; ;) {
      const page = listDrawers(ctx, { cursor, limit: 100 });
      all.push(...page.items);
      cursor = page.next_cursor;
      if (!cursor) break;
    }
    expect(all).toHaveLength(drawers);
    expect(all.filter((d) => d.difference_cents !== 0).map((d) => [d.drawer_number, d.difference_cents])).toEqual([]);
    const listed = [...dates].flatMap((date) => uncountedCash(ctx, date).items);
    const inDrawers = all.reduce((sum, d) => sum + d.sales_cash_cents! - d.refunds_cash_cents!, 0);
    expect(inDrawers + listed.reduce((sum, i) => sum + i.cash_cents, 0)).toBe(cashMoved);
    expect(new Set(listed.map((i) => `${i.kind} ${i.id}`)).size).toBe(listed.length);
    const books = [...dates].map((date) => drawerDay(ctx, date));
    expect(books.reduce((sum, d) => sum + d.cash_in_cents - d.cash_out_cents, 0)).toBe(moved);
    expect(books.reduce((sum, d) => sum + d.over_cents, 0)).toBe(0);
    // The run really did the awkward things.
    expect(drawers).toBeGreaterThan(20);
    expect(all.filter((d) => d.flags.includes("late_sales")).length).toBeGreaterThan(2);
    expect(listed.length).toBeGreaterThan(20);
    expect(uncounted).toBeGreaterThan(0);
  });
});
