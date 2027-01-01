// The till's refund screen against the real routes, sign-in and refund rules. Each step is what a cashier does.
import { fmtCad } from "@endpaper/domain";
import { createRefundDesk, cashToGive, type OpenRefund, type RefundNotice, type RefundStore } from "@endpaper/pos/refund-desk";
import { refundReceiptModel } from "@endpaper/pos/refund";
import * as sale from "@endpaper/pos/sale";
import { expect, it } from "vitest";
import { putItem } from "../src/catalogue/items.ts";
import { writeSetting } from "../src/db/store.ts";
import { posCatalogue } from "../src/pos/catalogue.ts";
import { recordSale } from "../src/pos/sales.ts";
import { issueManualStoredValue, lookupStoredValue } from "../src/pos/stored-value.ts";
import { createStaff, setStaffPermissions } from "../src/staff.ts";
import { handleTenant } from "../src/tenant/router.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const BOOK = "9780000000019";
const TOTE = "036000291452";
const ORIGIN = "https://north.test";

/** The till's storage in memory, with the same refusals. */
function memoryStore(unsent: string[] = []): RefundStore {
  let held: OpenRefund | undefined;
  let notices: RefundNotice[] = [];
  const shown = new Set<string>();
  const cancelled = new Map<string, string>();
  return {
    loadRefund: async () => structuredClone(held),
    async saveRefund(next) {
      if ((held?.rev ?? 0) !== next.rev) throw new Error("stale");
      held = { ...structuredClone(next), rev: next.rev + 1 };
      return structuredClone(held);
    },
    clearRefund: async (refund_id, rememberForSaleId) => {
      if (held?.refund_id === refund_id) held = undefined;
      if (rememberForSaleId) cancelled.set(rememberForSaleId, refund_id);
    },
    loadRefundNotices: async () => structuredClone(notices),
    dismissRefundNotice: async (refund_id) => { notices = notices.filter((n) => n.refund_id !== refund_id); },
    recordShownRefund: async (refund_id, sale_id) => {
      if (held?.refund_id === refund_id) held = undefined;
      shown.add(refund_id);
      notices = notices.filter((n) => n.refund_id !== refund_id);
      if (sale_id && cancelled.get(sale_id) === refund_id) cancelled.delete(sale_id);
    },
    recordUnseenRefund: async (notice, sale_id) => {
      if (held?.refund_id === notice.refund_id) held = undefined;
      if (sale_id && cancelled.get(sale_id) === notice.refund_id) cancelled.delete(sale_id);
      if (shown.has(notice.refund_id) || notices.some((n) => n.refund_id === notice.refund_id)) return false;
      notices.push(structuredClone(notice));
      return true;
    },
    cancelledRefundId: async (sale_id) => cancelled.get(sale_id),
    forgetCancelledRefundId: async (sale_id, refund_id) => {
      if (cancelled.get(sale_id) === refund_id) cancelled.delete(sale_id);
    },
    registerId: async () => "TILL-9",
    outbox: async (state) => (state === "pending" ? unsent.map((receipt_number) => ({ receipt_number })) : []),
  };
}

async function shop() {
  const ctx = testTenant({ now: "2026-12-21T19:00:00.000Z" });
  writeSetting(ctx, "setup.profile", { store_name: "Northern Leaf Books", province: "NS", timezone: "America/Halifax", street: null, city: null, postal_code: null });
  writeSetting(ctx, "setup.tax", { gst_hst_registered: true, gst_hst_number: "123456782RT0001", provincial_tax_number: null, confirmed_at: "2026-12-01T00:00:00.000Z" });
  const record = { contributors: null, publisher: null, format: null, product_type: null, publication_date: null };
  ctx.sql.tx(() => {
    putItem(ctx.sql, BOOK, { ...record, isbn13: BOOK, sku: null, title: "A Quiet Harbour", price_cents: 2000, tax_class: "book" });
    putItem(ctx.sql, "sku:NL-TOTE", { ...record, isbn13: null, sku: "NL-TOTE", title: "Canvas tote", price_cents: 1001, tax_class: "standard" });
  });
  const cashier = await createStaff(ctx, { name: "Robin Example", email: "robin@example.com", role: "associate" });
  const manager = await createStaff(ctx, { name: "Sam Example", email: "sam@example.com", role: "manager" });
  const keys = { cashier: cashier.sign_in_key, manager: manager.sign_in_key };
  /** The owner says whether the cashier may refund and approve. */
  const allow = (may_refund: boolean) => {
    const owner = { id: "owner-1", name: "Avery Example", role: "owner" as const };
    setStaffPermissions({ ...ctx, actor: owner, current: () => owner }, cashier.staff.id, { may_refund });
  };
  return { ctx, keys, allow };
}

/** Two books and a tote: $50.01 before tax. */
function sell(ctx: TestTenant, receipt: string, pay: (cart: sale.Cart, total: number) => sale.Cart, register = "TILL-1"): sale.SaleDocument {
  const { store } = posCatalogue(ctx);
  const line = (title: string, unit_cents: number, over: Partial<sale.LineInput>): sale.LineInput => ({ sku: null, isbn: null, barcode: null, title, unit_cents, tax_class: "standard", ...over });
  let cart = sale.addItem(sale.emptyCart(), line("A Quiet Harbour", 2000, { isbn: BOOK, tax_class: "book" }), 2);
  cart = sale.addItem(cart, line("Canvas tote", 1001, { sku: "NL-TOTE", barcode: TOTE }));
  const total = sale.cartTotals(cart, store.province, sale.storeDate(ctx.now(), store.time_zone)).total_cents;
  const built = sale.buildSale(pay(cart, total), { sale_id: crypto.randomUUID(), register_id: register, receipt_number: receipt, sold_at: ctx.now(), store });
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  recordSale(ctx, built.sale.sale_id, new TextEncoder().encode(JSON.stringify(built.sale)));
  return built.sale;
}
const byCash = (cart: sale.Cart, total: number) => sale.addCashTender(cart, sale.quickCashAmounts(total)[0]!);
const byCard = (cart: sale.Cart, total: number) => sale.addStandaloneCardTender(cart, total, "AUTH-1");

/** A till in a browser where `key` signed in. `lose` drops the answer to the next refund after the server has it. */
async function tillFor(ctx: TestTenant, key: string, store = memoryStore()) {
  const signedIn = await handleTenant(ctx, new Request(`${ORIGIN}/api/auth/sign-in`, { method: "POST", body: JSON.stringify({ key }), headers: { "content-type": "application/json" } }));
  const cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;
  const net = {
    online: true,
    lose: false,
    /** Keeps the next refund on its way until `deliver`. */
    hold: false,
    deliver: async (): Promise<unknown> => undefined,
    posts: 0,
    before: () => {},
    /** Every request the desk made, and every refund it saved. */
    sent: [] as { method: string; url: string; headers: Headers; body: string }[],
    saved: [] as OpenRefund[],
  };
  const save = store.saveRefund.bind(store);
  store.saveRefund = (next) => {
    net.saved.push(structuredClone(next));
    return save(next);
  };
  const call = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie);
    if (init.method === "POST") headers.set("origin", ORIGIN);
    return handleTenant(ctx, new Request(ORIGIN + path, { method: init.method ?? "GET", headers, ...(init.body ? { body: init.body } : {}) }));
  };
  const open = () =>
    createRefundDesk({
      store,
      money: (cents) => fmtCad(cents),
      online: () => net.online,
      fetch: (async (input: string, init?: RequestInit) => {
        net.sent.push({ method: init?.method ?? "GET", url: input, headers: new Headers(init?.headers), body: String(init?.body ?? "") });
        if (init?.method === "POST") {
          net.posts += 1;
          net.before();
          if (net.hold) {
            net.hold = false;
            net.deliver = () => call(input, init);
            throw new TypeError("timed out");
          }
        }
        const response = await call(input, init);
        if (init?.method === "POST" && net.lose) {
          net.lose = false;
          throw new TypeError("connection lost");
        }
        return response;
      }) as typeof fetch,
    });
  return { net, open, store, call };
}
type Desk = ReturnType<typeof createRefundDesk>;

/** Each line's copies coming back, by title. */
async function choose(desk: Desk, want: Record<string, number>, damaged = 0) {
  for (const line of desk.sale!.lookup.refundable.lines) {
    const count = want[line.title];
    if (count !== undefined) expect(await desk.choose(line, count, damaged)).toBeNull();
  }
}
const refunds = (ctx: TestTenant) => ctx.sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM refunds WHERE sale_id > ''")[0]!.n;

it("refunds part of a cash sale, then the rest, to the exact total the customer paid", async () => {
  const { ctx, keys } = await shop();
  const sold = sell(ctx, "ABCD-000001", byCash);
  const desk = (await tillFor(ctx, keys.cashier)).open();

  // Typed in small letters.
  expect(await desk.find("abcd-000001")).toBeNull();
  await choose(desk, { "A Quiet Harbour": 1 }, 1);
  expect(desk.computed()).toMatchObject({ subtotal_cents: 2000, tax_cents: 100, total_cents: 2100 });
  expect(await desk.toPay("  ")).toBe("Choose or type a reason for the refund.");
  expect(await desk.toPay("Damaged")).toBeNull();
  expect(desk.plan()!.cash).toEqual({ due_cents: 2100, rounding_cents: 0 });
  expect(await desk.record()).toBeNull();
  expect(desk.step).toBe("done");
  expect(cashToGive(desk.recorded!)).toBe(2100);
  expect(desk.recorded).toMatchObject({ refund_number: "R-1", register_id: "TILL-9", actor_name: "Robin Example", lines: [{ quantity: 1, restock_quantity: 0 }] });
  expect(refundReceiptModel(desk.recorded!)).toMatchObject({ number: "Refund R-1", original: "Original receipt ABCD-000001", lines: [{ note: "1 damaged, not restocked" }] });

  desk.leave();
  expect(await desk.find("ABCD-000001")).toBeNull();
  expect(desk.sale!.lookup.refunds).toMatchObject([{ refund_number: "R-1" }]);
  expect(await desk.chooseAll()).toBeNull();
  expect(await desk.toPay("Changed mind")).toBeNull();
  const cash = desk.plan()!.cash!;
  expect(desk.plan()!.total_cents).toBe(sold.totals.total_cents - 2100);
  expect(cash.rounding_cents).not.toBe(0);
  expect(await desk.record()).toBeNull();
  // Across both refunds the customer gets back exactly the rounded cash they paid.
  expect(2100 + cashToGive(desk.recorded!)).toBe(sold.totals.total_cents + sold.totals.cash_rounding_cents);

  desk.leave();
  expect(await desk.find("ABCD-000001")).toBeNull();
  expect(desk.sale!.lookup.refundable.lines.every((l) => l.remaining_quantity === 0)).toBe(true);
  expect(desk.computed()).toBeNull();
});

it("puts card money back on the card and only the cash part of a split sale in the cashier's hands", async () => {
  const { ctx, keys } = await shop();
  const sold = sell(ctx, "ABCD-000002", (cart, total) => sale.addCashTender(sale.addStandaloneCardTender(cart, total - 2000, "AUTH-7"), 2000));
  const desk = (await tillFor(ctx, keys.cashier)).open();
  await desk.find("ABCD-000002");
  await desk.chooseAll();
  await desk.toPay("Changed mind");
  const cardPaid = sold.totals.total_cents - 2000;
  expect(desk.plan()).toMatchObject({ cards: [{ limit_cents: cardPaid }], cash: { due_cents: 5340, rounding_cents: -1 } });
  expect(await desk.addCard(0, cardPaid + 1, "TERM-1")).toBe(`Enter a card amount up to ${fmtCad(cardPaid)}.`);
  const shown = desk.version;
  expect(await desk.addCard(0, cardPaid, "4000000000000002")).toMatch(/card number/);
  // Nothing to redraw, so the amount and code being typed stay.
  expect(desk.version).toBe(shown);
  expect(await desk.addCard(0, cardPaid, "TERM-1")).toBeNull();
  expect(desk.plan()).toMatchObject({ left_cents: 2000, cards: [{ limit_cents: 0 }], cash: { due_cents: 2000 } });
  expect(await desk.record()).toBeNull();
  expect(desk.recorded!.tenders).toEqual([
    { kind: "card", amount_cents: cardPaid, approval_ref: "TERM-1", terminal: "standalone", original_tender_index: 0 },
    { kind: "cash", amount_cents: 2000 },
  ]);
});

it("lets an associate refund a card sale in cash with nothing extra asked", async () => {
  const { ctx, keys } = await shop();
  sell(ctx, "ABCD-000003", byCard);
  const till = await tillFor(ctx, keys.cashier);
  const desk = till.open();
  await desk.find("ABCD-000003");
  await choose(desk, { "Canvas tote": 1 });
  expect(await desk.toPay("Card was cancelled")).toBeNull();
  expect(desk.refusal).toBeNull();
  expect(await desk.record()).toBeNull();
  expect(desk.recorded).toMatchObject({ actor_name: "Robin Example", tenders: [{ kind: "cash" }], card_money_as_cash_cents: desk.recorded!.totals.total_cents });
  expect(desk.recorded!.approved_by_name).toBeUndefined();
});

it("turns a person who may not refund away before any of it", async () => {
  const { ctx, keys, allow } = await shop();
  sell(ctx, "ABCD-000009", byCard);
  allow(false);
  const till = await tillFor(ctx, keys.cashier);
  const desk = till.open();
  expect(await desk.start()).toBeNull();
  expect(desk.refusal).toBe("You may not make refunds. Ask someone who may.");
  expect(await desk.find("ABCD-000009")).toBe("You may not make refunds. Ask someone who may.");
  expect([desk.step, desk.open, desk.sale]).toEqual(["find", null, null]);
  expect(till.net.sent.every((r) => r.url === "/api/pos/permissions")).toBe(true);
  // Once allowed again, the same screen carries on.
  allow(true);
  await desk.start();
  expect(desk.refusal).toBeNull();
  expect(await desk.find("ABCD-000009")).toBeNull();
});

it("does not open the card step for a person whose permission was removed meanwhile", async () => {
  const { ctx, keys, allow } = await shop();
  sell(ctx, "ABCD-000011", byCard);
  const desk = (await tillFor(ctx, keys.cashier)).open();
  await desk.find("ABCD-000011");
  await desk.chooseAll();
  allow(false);
  expect(await desk.toPay("Changed mind")).toBe("You may not make refunds. Ask someone who may.");
  expect([desk.step, desk.refusal]).toEqual(["pick", "You may not make refunds. Ask someone who may."]);
  expect(desk.nothingRecorded()).toBe("");
});

it("says nothing was recorded when permission is removed while a refund is open", async () => {
  const { ctx, keys, allow } = await shop();
  sell(ctx, "ABCD-000012", byCard);
  const till = await tillFor(ctx, keys.cashier);
  const desk = till.open();
  await desk.find("ABCD-000012");
  await desk.chooseAll();
  await desk.toPay("Changed mind");
  await desk.addCard(0, desk.plan()!.total_cents, "TERM-4");
  allow(false);
  const said = "You may not make refunds. Ask someone who may. Nothing was recorded. The card was already refunded on the terminal, so do not refund it again.";
  expect(await desk.record()).toBe(said);
  expect([desk.step, desk.refusal, refunds(ctx)]).toEqual(["pay", "You may not make refunds. Ask someone who may.", 0]);

  // After a reload the saved refund says the same, and can still be cancelled.
  const reloaded = till.open();
  await reloaded.start();
  expect([reloaded.step, reloaded.refusal]).toEqual(["resume", "You may not make refunds. Ask someone who may."]);
  expect(await reloaded.resume()).toBe("You may not make refunds. Ask someone who may.");
  expect(await reloaded.cancel()).toBeNull();
});

it("shows a refusal of Check again plainly, and cancel still finds a refund that landed after it", async () => {
  const { ctx, keys, allow } = await shop();
  sell(ctx, "ABCD-000013", byCash);
  const till = await tillFor(ctx, keys.cashier);
  const desk = till.open();
  await desk.find("ABCD-000013");
  await desk.chooseAll();
  await desk.toPay("Changed mind");
  // The first request is held on its way while the till gives up on it.
  till.net.hold = true;
  await desk.record();
  expect(desk.step).toBe("unanswered");
  allow(false);
  const reloaded = till.open();
  await reloaded.start();
  expect(await reloaded.checkAgain()).toBe("You may not make refunds. Ask someone who may.");
  expect(reloaded.refusal).toBe("You may not make refunds. Ask someone who may.");
  expect(reloaded.step).toBe("resume");
  allow(true);
  await till.net.deliver();
  expect(await reloaded.cancel()).toBe("This refund was already recorded, so it cannot be cancelled.");
  expect([reloaded.step, refunds(ctx)]).toEqual(["done", 1]);
});

it("blocks a person who needs approval, and records a manager as approver, while the setting is on", async () => {
  const { ctx, keys } = await shop();
  sell(ctx, "ABCD-000010", byCash);
  const cashier = await tillFor(ctx, keys.cashier);
  const desk = cashier.open();
  await desk.find("ABCD-000010");
  await desk.chooseAll();
  await desk.toPay("Changed mind");
  // Test data: the setting cannot be turned on yet.
  writeSetting(ctx, "approvals.refunds", true);
  const needs = "Approving refunds needs a trusted till.";
  expect(await desk.record()).toBe(`${needs} Nothing was recorded.`);
  expect([desk.refusal, refunds(ctx)]).toEqual([needs, 0]);
  expect(await desk.cancel()).toBeNull();
  expect(await desk.find("ABCD-000010")).toBe(needs);
  expect(desk.step).toBe("find");

  const own = (await tillFor(ctx, keys.manager)).open();
  expect(await own.find("ABCD-000010")).toBeNull();
  await own.chooseAll();
  await own.toPay("Changed mind");
  expect(await own.record()).toBeNull();
  expect(own.recorded).toMatchObject({ actor_name: "Sam Example", approved_by_name: "Sam Example" });
  expect(refundReceiptModel(own.recorded!).approver).toContain("Sam Example");
});

it("records a refund once when its answer is lost, even after the till is reloaded", async () => {
  const { ctx, keys } = await shop();
  sell(ctx, "ABCD-000004", byCash);
  const till = await tillFor(ctx, keys.cashier);
  const desk = till.open();
  await desk.find("ABCD-000004");
  await choose(desk, { "A Quiet Harbour": 1 });
  await desk.toPay("Changed mind");
  till.net.lose = true;
  // A double tap sends one request.
  await Promise.all([desk.record(), desk.record()]);
  expect([desk.step, till.net.posts, refunds(ctx)]).toEqual(["unanswered", 1, 1]);

  const reloaded = till.open();
  await reloaded.start();
  expect(reloaded.step).toBe("unanswered");
  till.net.online = false;
  expect(await reloaded.checkAgain()).toMatch(/need a connection/);
  till.net.online = true;
  expect(await reloaded.checkAgain()).toBeNull();
  expect([reloaded.step, reloaded.recorded!.refund_number, refunds(ctx)]).toEqual(["done", "R-1", 1]);
  expect(await till.store.loadRefund()).toBeUndefined();
});

it("cancels an unanswered refund only when the server does not have it", async () => {
  const { ctx, keys } = await shop();
  sell(ctx, "ABCD-000005", byCash);
  const till = await tillFor(ctx, keys.cashier);
  const send = async (reaches: boolean) => {
    const desk = till.open();
    await desk.find("ABCD-000005");
    await choose(desk, { "A Quiet Harbour": 1 });
    await desk.toPay("Changed mind");
    till.net.lose = reaches;
    till.net.before = () => { if (!reaches) throw new TypeError("no route"); };
    await desk.record();
    till.net.before = () => {};
    expect(desk.step).toBe("unanswered");
    return desk;
  };
  const lost = await send(false);
  expect(await lost.cancel()).toBeNull();
  expect([lost.step, refunds(ctx)]).toEqual(["find", 0]);
  const held = await send(true);
  expect(await held.cancel()).toBe("This refund was already recorded, so it cannot be cancelled.");
  expect([held.step, held.recorded!.refund_number]).toEqual(["done", "R-1"]);
});

it("returns what a gift card paid to that gift card before anything else", async () => {
  const { ctx, keys } = await shop();
  const issued = issueManualStoredValue(ctx, { command_id: "gc-1", kind: "gift_card", amount_cents: 3000, reason: "Opening balance" });
  const { account, code_token } = lookupStoredValue(ctx, { code: issued.body.slip!.code });
  sell(ctx, "ABCD-000006", (cart, total) =>
    sale.addStandaloneCardTender(
      sale.addStoredValueTender(cart, {
        account_id: account.id, account_number: account.account_number, stored_value_kind: account.kind,
        code_last4: account.code_last4, customer_name: null, amount_cents: 3000, code_token: code_token!,
      }), total - 3000, "AUTH-1"));
  const desk = (await tillFor(ctx, keys.cashier)).open();
  await desk.find("ABCD-000006");
  await desk.chooseAll();
  await desk.toPay("Changed mind");
  const { total_cents, cards } = desk.plan()!;
  expect(cards[0]!.limit_cents).toBe(total_cents - 3000);
  expect(await desk.addStoredValue(desk.plan()!.stored_values[0]!.stored_value.tender_index)).toBeNull();
  expect(await desk.addCard(cards[0]!.card.tender_index, total_cents - 3000, "TERM-2")).toBeNull();
  expect(desk.plan()!.cash).toBeNull();
  expect(await desk.record()).toBeNull();
  expect(desk.recorded!.tenders).toMatchObject([{ kind: "stored_value", amount_cents: 3000, code_last4: account.code_last4 }, { kind: "card" }]);
  expect(cashToGive(desk.recorded!)).toBe(0);
});

it("says why a sale cannot be found, and lets the cashier choose between two with one number", async () => {
  const { ctx, keys } = await shop();
  sell(ctx, "ABCD-000007", byCash, "TILL-1");
  const second = sell(ctx, "ABCD-000007", byCard, "TILL-2");
  const till = await tillFor(ctx, keys.cashier, memoryStore(["ABCD-000099"]));
  const desk = till.open();
  expect(await desk.find("ABCD-000098")).toMatch(/receipt number.*not found/i);
  expect(await desk.find("abcd-000099")).toMatch(/has not reached the server yet/);
  expect(await desk.find("ABCD-000007")).toMatch(/More than one sale/);
  expect(desk.candidates.map((c) => c.register_id).sort()).toEqual(["TILL-1", "TILL-2"]);
  expect(await desk.find("ABCD-000007", second.sale_id)).toBeNull();
  expect(desk.sale!.lookup.sale.sale_id).toBe(second.sale_id);
  desk.leave();
  till.net.online = false;
  expect(await desk.find("ABCD-000007")).toBe("Refunds need a connection to the server. Reconnect and try again.");
  expect(desk.step).toBe("find");
});

it("adds scanned items and never more than are left, and catches a refund made on another till", async () => {
  const { ctx, keys } = await shop();
  sell(ctx, "ABCD-000008", byCard);
  const first = (await tillFor(ctx, keys.cashier)).open();
  const till = await tillFor(ctx, keys.manager);
  const other = till.open();
  for (const desk of [first, other]) await desk.find("ABCD-000008");
  expect(await first.scan(BOOK)).toBeNull();
  expect(await first.scan(BOOK)).toBeNull();
  expect(await first.scan(BOOK)).toMatch(/No more copies/);
  expect(await first.scan("9780000000026")).toBe("That item is not on this receipt.");
  expect(first.open!.draft.lines).toMatchObject([{ quantity: 2, restock_quantity: 2 }]);

  await choose(other, { "A Quiet Harbour": 1 });
  await other.toPay("Changed mind");
  // The first till refunds the card, and the other records before it does.
  await first.toPay("Changed mind");
  const all = first.plan()!.total_cents;
  await first.addCard(0, all, "TERM-3");
  await other.record();
  const said = await first.record();
  expect(said).toMatch(/Only 1 copy.*Nothing was recorded.*do not refund it again/s);
  expect(first.step).toBe("pick");
  expect(first.open!.draft).toMatchObject({ lines: [{ quantity: 1 }], tenders: [{ kind: "card", approval_ref: "TERM-3" }] });
  await first.toPay("Changed mind");
  expect(first.plan()!.over_cents).toBe(all - first.plan()!.total_cents);
});
