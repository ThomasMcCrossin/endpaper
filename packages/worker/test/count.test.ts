import { render850, VirtualPartnerTransport } from "@endpaper/edi";
import { describe, expect, it } from "vitest";
import { buildBackup, restoreBackup } from "../src/backup.ts";
import { applyImport, previewImport } from "../src/catalogue/import.ts";
import { getItem, listedCount, putItem, putStock, takeStock, toRecord } from "../src/catalogue/items.ts";
import { writeSetting } from "../src/db/store.ts";
import { attention } from "../src/edi/attention.ts";
import { ingestFile } from "../src/edi/inbound.ts";
import { createOrder, getOrder } from "../src/edi/orders.ts";
import { freezeOrders, releaseOutbound } from "../src/edi/outbound.ts";
import { activatePartner, confirmSan, createPartner } from "../src/edi/partners.ts";
import { recomputeOrder } from "../src/edi/reconcile.ts";
import { AppError } from "../src/errors.ts";
import { formTree } from "../src/http.ts";
import { posCatalogue, resolveLine } from "../src/pos/catalogue.ts";
import { getOpenOrder, getReceipt, listOpenOrders, listReceipts, receiveCount, voidReceipt } from "../src/receiving.ts";
import { countInput } from "../src/tenant/actions.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const [A, B, C] = ["9780000000019", "9780000000026", "9780000000033"] as const;

async function setup() {
  const ctx = testTenant();
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
    province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
  });
  const made = await createPartner(ctx, { name: "Maple Book Distribution", san: "2000024", environment: "production", transport: { kind: "manual" } });
  confirmSan(ctx, made.id);
  const partner = await activatePartner(ctx, made.id);
  let number = 0;
  const draft = (lines: [string, number][], more: object = {}) => createOrder(ctx, {
    partner_id: partner.id, po_number: `PO-${++number}`,
    lines: lines.map(([isbn13, qty]) => ({ isbn13, qty, unit_price_cents: 2000, description: `Book ${isbn13.slice(-2)}` })), ...more,
  }).id;
  const sent = (lines: [string, number][], more: object = {}) => {
    const id = draft(lines, more);
    ctx.sql.run("UPDATE orders SET status = 'sent' WHERE id = ?", id);
    return id;
  };
  return { ctx, partner, draft, sent };
}

function add(ctx: TestTenant, isbn13: string, shelves: Record<string, number> = {}) {
  ctx.sql.tx(() => {
    putItem(ctx.sql, isbn13, {
      isbn13, sku: null, title: "A Quiet Harbour", contributors: null, publisher: null, format: null, product_type: null,
      price_cents: 1800, tax_class: "book", publication_date: null,
    });
    for (const [location, on_hand] of Object.entries(shelves)) putStock(ctx.sql, { item: isbn13, location, on_hand, unit_cost_cents: 900 });
  });
}

let serial = 0;
const count = (ctx: TestTenant, lines: object[], more: object = {}) => receiveCount(ctx, { command_id: `count-${++serial}`, lines, ...more });
function failure(run: () => unknown): AppError {
  try { run(); } catch (error) { expect(error).toBeInstanceOf(AppError); return error as AppError; }
  throw new Error("expected a failure");
}
const onHand = (ctx: TestTenant, isbn13: string) => getItem(ctx.sql, isbn13)?.on_hand;
const shelves = (ctx: TestTenant, item: string) => ctx.sql.all("SELECT location, on_hand, unit_cost_cents FROM inventory WHERE item = ? ORDER BY location", item);
const written = (ctx: TestTenant) => ({
  receipts: ctx.sql.all("SELECT id FROM receipts WHERE id > '' ORDER BY id"),
  received: ctx.sql.all("SELECT * FROM order_received WHERE order_id > '' ORDER BY order_id, isbn13"),
  items: ctx.sql.all("SELECT key, on_hand FROM catalogue_items WHERE id > 0 ORDER BY id"),
  inventory: ctx.sql.all("SELECT * FROM inventory WHERE item > '' ORDER BY item, location"),
});

describe("counting a delivery", () => {
  it("takes an order with no shipping notice in two counts to complete", async () => {
    const { ctx, sent } = await setup();
    add(ctx, A, { floor: 1 });
    add(ctx, B);
    const id = sent([[A, 3], [B, 1]]);
    expect(getOpenOrder(ctx, id)).toMatchObject({
      ordered: 4, expected: null, received: 0, outstanding: 4, shipments: [],
      lines: [{ isbn13: A, title: "Book 19", expected: null, in_catalogue: true, price_cents: 1800 }, { isbn13: B }],
    });

    const first = count(ctx, [{ isbn13: A, quantity: 2 }], { order_id: id, reference: "  Slip 4  " });
    expect(first).toMatchObject({
      status: "recorded",
      receipt: {
        order_id: id, po_number: "PO-1", order_status: "sent", reference: "Slip 4", unit_count: 2,
        lines: [{ isbn13: A, title: "A Quiet Harbour", quantity: 2, on_hand: 3, on_order: true, added: false, needs_review: false }],
      },
    });
    expect(getReceipt(ctx, first.receipt.id)).toEqual(first.receipt);
    expect(getOpenOrder(ctx, id)).toMatchObject({ received: 2, outstanding: 2 });

    const rest = count(ctx, [{ isbn13: A, quantity: 1 }, { isbn13: B, quantity: 1 }], { order_id: id });
    expect(rest.receipt.order_status).toBe("complete");
    expect(getOrder(ctx, id).status).toBe("complete");
    expect([onHand(ctx, A), onHand(ctx, B)]).toEqual([4, 1]);
    expect(listOpenOrders(ctx).items).toEqual([]);
  });

  it("answers a repeat with the same receipt and adds nothing, even once the order is complete", async () => {
    const { ctx, sent } = await setup();
    add(ctx, A);
    const id = sent([[A, 2]]);
    const input = { command_id: "again", order_id: id, lines: [{ isbn13: A, quantity: 2 }] };
    const first = receiveCount(ctx, input);
    expect(first.receipt.order_status).toBe("complete");
    const before = written(ctx);
    ctx.at("2026-12-22T15:00:00.000Z");
    // The same count, typed another way.
    expect(receiveCount(ctx, { ...input, reference: " ", lines: [{ quantity: 2, isbn13: "978-0-00-000001-9" }] }))
      .toEqual({ status: "already_recorded", receipt: first.receipt });
    expect(written(ctx)).toEqual(before);

    const other = failure(() => receiveCount(ctx, { ...input, lines: [{ isbn13: A, quantity: 3 }] }));
    expect(other).toMatchObject({ status: 409, code: "idempotency_conflict" });
    expect(written(ctx)).toEqual(before);
  });

  it("writes nothing when one line of several is wrong", async () => {
    const { ctx, sent } = await setup();
    add(ctx, A, { floor: 1 });
    const id = sent([[A, 2]]);
    const before = written(ctx);
    expect(failure(() => count(ctx, [{ isbn13: A, quantity: 1 }, { isbn13: B, quantity: 1 }], { order_id: id })).fields)
      .toEqual({ "lines.1.title": expect.any(String), "lines.1.price_cents": expect.any(String) });
    expect(failure(() => count(ctx, [{ isbn13: A, quantity: 1 }, { isbn13: B, quantity: 0 }], { order_id: id })).fields)
      .toEqual({ "lines.1.quantity": expect.any(String) });
    expect(failure(() => count(ctx, []))).toMatchObject({ status: 422, message: "Enter how many copies you counted for at least one book." });
    expect(written(ctx)).toEqual(before);
  });

  it("refuses an order that has not been sent, is complete or was rejected", async () => {
    const { ctx, draft } = await setup();
    add(ctx, A);
    const id = draft([[A, 1]]);
    for (const [status, code] of [["draft", "order_not_sent"], ["frozen", "order_not_sent"], ["complete", "order_complete"], ["rejected", "order_rejected"]] as const) {
      ctx.sql.run("UPDATE orders SET status = ? WHERE id = ?", status, id);
      expect(failure(() => count(ctx, [{ isbn13: A, quantity: 1 }], { order_id: id }))).toMatchObject({ status: 409, code });
      expect(failure(() => getOpenOrder(ctx, id))).toMatchObject({ status: 409, code });
      expect(listOpenOrders(ctx).items).toEqual([]);
    }
    expect(failure(() => count(ctx, [{ isbn13: A, quantity: 1 }], { order_id: "po_missing" })).status).toBe(404);
    expect(onHand(ctx, A)).toBeNull();
  });

  it("accepts books that are not on the order and says which", async () => {
    const { ctx, sent } = await setup();
    add(ctx, A);
    add(ctx, C);
    const id = sent([[A, 2]]);
    expect(count(ctx, [{ isbn13: C, quantity: 1 }], { order_id: id }).receipt.lines[0]).toMatchObject({ on_order: false, on_hand: 1 });
    expect(getOpenOrder(ctx, id)).toMatchObject({
      ordered: 2, received: 1, outstanding: 2,
      lines: [{ isbn13: A }, { isbn13: C, title: "A Quiet Harbour", ordered: 0, received: 1, outstanding: 0 }],
    });
  });

  it("takes a delivery without a purchase order", async () => {
    const { ctx } = await setup();
    const made = count(ctx, [{ isbn13: A, quantity: 2, title: "Tide Tables", price_cents: 1500, tax_class: "zero" }]);
    expect(made.receipt).toMatchObject({ order_id: null, po_number: null, order_status: null, reference: null, lines: [{ added: true, needs_review: false, on_order: false }] });
    expect(getItem(ctx.sql, A)).toMatchObject({ isbn13: A, title: "Tide Tables", price_cents: 1500, tax_class: "zero", on_hand: 2, sku: null });
    expect(shelves(ctx, A)).toEqual([{ location: "", on_hand: 2, unit_cost_cents: null }]);
    // A book already in the catalogue keeps its own title. Repeating its price and tax class is fine.
    count(ctx, [{ isbn13: A, quantity: 1, title: "Other", price_cents: 1500, tax_class: "zero" }]);
    expect(getItem(ctx.sql, A)).toMatchObject({ title: "Tide Tables", price_cents: 1500, tax_class: "zero", on_hand: 3 });
  });

  it("adds an unknown book from the order's Canadian list price, for someone to settle its tax", async () => {
    const { ctx, sent } = await setup();
    const id = sent([[A, 2]]);
    expect(getOpenOrder(ctx, id).lines[0]).toMatchObject({ in_catalogue: false, price_cents: 2000 });
    expect(count(ctx, [{ isbn13: A, quantity: 1 }], { order_id: id }).receipt.lines[0]).toMatchObject({ added: true, needs_review: true, title: "Book 19" });
    expect(getItem(ctx.sql, A)).toMatchObject({ price_cents: 2000, tax_class: "needs_review" });
  });

  it("asks for what neither the line nor the order can say", async () => {
    const { ctx, sent } = await setup();
    const usd = sent([[A, 1]], { currency: "USD" });
    const net = sent([], { lines: [{ isbn13: B, qty: 1, price_basis: "NT", unit_price_cents: 900 }] });
    expect(getOpenOrder(ctx, usd).lines[0]!.price_cents).toBeNull();
    expect(failure(() => count(ctx, [{ isbn13: A, quantity: 1 }], { order_id: usd })).fields).toEqual({ "lines.0.price_cents": expect.any(String) });
    expect(failure(() => count(ctx, [{ isbn13: B, quantity: 1 }], { order_id: net })).fields)
      .toEqual({ "lines.0.title": expect.any(String), "lines.0.price_cents": expect.any(String) });
  });

  it("adds to the fullest location, including uncounted and negative stock", async () => {
    const { ctx } = await setup();
    add(ctx, A, { back: 2, floor: 5 });
    add(ctx, B, { floor: -3 });
    add(ctx, C);
    expect(onHand(ctx, C)).toBeNull();
    count(ctx, [{ isbn13: A, quantity: 4 }, { isbn13: B, quantity: 1 }, { isbn13: C, quantity: 2 }]);
    expect(shelves(ctx, A)).toEqual([{ location: "back", on_hand: 2, unit_cost_cents: 900 }, { location: "floor", on_hand: 9, unit_cost_cents: 900 }]);
    expect([onHand(ctx, A), onHand(ctx, B), onHand(ctx, C)]).toEqual([11, -2, 2]);
  });

  it("sums a book entered on several lines", async () => {
    const { ctx } = await setup();
    const made = count(ctx, [{ isbn13: A, quantity: 1, title: "First", price_cents: 100 }, { isbn13: B, quantity: 1, title: "B", price_cents: 100 }, { isbn13: A, quantity: 2, title: "Second" }]);
    expect(made.receipt.unit_count).toBe(4);
    expect(made.receipt.lines.map((line) => [line.isbn13, line.title, line.quantity])).toEqual([[A, "First", 3], [B, "B", 1]]);
  });

  it("shows what a shipping notice expects without adding it to stock", async () => {
    const { ctx, partner, draft } = await setup();
    add(ctx, A, { floor: 1 });
    const id = draft([[A, 2], [B, 1]]);
    const [out] = await freezeOrders(ctx, { partner_id: partner.id, order_ids: [id] });
    releaseOutbound(ctx, out!.id);
    // The practice supplier answers the 850 it is given, so this one leaves B out of its notice.
    const onlyA = render850(
      { sender_id: "S1000012", receiver_id: "S2000024", isa13: 1, gs06: 1, usage: "T", date: "20261221", time: "1500", st02: "0001" },
      { po_number: "PO-1", order_date: "20261221", currency: "CAD", backorder: "O", bill_to_san: "1000012", ship_to_san: "1000012", vendor_san: "2000024",
        lines: [{ isbn13: A, qty: 2, price_basis: "SR", unit_price_cents: 2000 }] },
    );
    const practice = new VirtualPartnerTransport({ now: () => ctx.now() });
    await practice.put({ filename: "850.edi", payload: new TextEncoder().encode(onlyA) });
    const notice = (await practice.list()).find((object) => object.document_type === "856")!;
    const live = new TextDecoder().decode(await practice.get(notice.id)).replace(/^(ISA(?:\*[^*]*){14}\*)T/, "$1P");
    await ingestFile(ctx, { bytes: new TextEncoder().encode(live), filename: "856.edi", source: "upload" });

    expect(getOpenOrder(ctx, id)).toMatchObject({
      status: "shipping", expected: 2, received: 0, outstanding: 3, shipments: [{ carton_count: 1 }],
      lines: [{ isbn13: A, expected: 2, received: 0 }, { isbn13: B, expected: 0, received: 0 }],
    });
    expect(onHand(ctx, A)).toBe(1);
  });

  it("pages the orders with copies still to count, newest first", async () => {
    const { ctx, sent, draft } = await setup();
    add(ctx, A);
    const ids = [1, 2, 3].map(() => sent([[A, 1]]));
    draft([[A, 1]]);
    // Counted in full but not complete: nothing left to count.
    const counted = sent([[A, 1]]);
    ctx.sql.run("UPDATE orders SET counted = 1 WHERE id = ?", counted);
    const first = listOpenOrders(ctx, { limit: 2 });
    expect(first.items.map((order) => order.id)).toEqual([ids[2], ids[1]]);
    const second = listOpenOrders(ctx, { limit: 2, cursor: first.next_cursor });
    expect([second.items.map((order) => order.id), second.next_cursor]).toEqual([[ids[0]], null]);
  });

  it("counts a substitute against the order whose book it replaces", async () => {
    const { ctx, sent } = await setup();
    add(ctx, A);
    add(ctx, B);
    const id = sent([[A, 1]]);
    ctx.sql.run("INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, substituted) VALUES (?, 't1', 0, '855', ?, 1)", id, A);
    recomputeOrder(ctx, id);
    expect(listOpenOrders(ctx).items).toMatchObject([{ id, status: "acknowledged", outstanding: 1, lines: [{ outstanding: 0 }] }]);
    receiveCount(ctx, { command_id: "c1", order_id: id, lines: [{ isbn13: B, quantity: 1 }] });
    expect(getOrder(ctx, id).status).toBe("complete");
  });

  it("stops listing an order whose remaining copies were cancelled, even while its bill is disputed", async () => {
    const { ctx, sent } = await setup();
    add(ctx, A);
    const id = sent([[A, 3]]);
    ctx.sql.run("INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipping, cancelled) VALUES (?, 't1', 0, '855', ?, 1, 2)", id, A);
    ctx.sql.run("INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, invoiced, currency) VALUES (?, 't2', 0, '810', ?, 1, 'USD')", id, A);
    recomputeOrder(ctx, id);
    expect(listOpenOrders(ctx).items).toMatchObject([{ id, outstanding: 1 }]);
    receiveCount(ctx, { command_id: "c1", order_id: id, lines: [{ isbn13: A, quantity: 1 }] });
    expect(getOrder(ctx, id).status).toBe("invoiced");
    expect(listOpenOrders(ctx).items).toEqual([]);
  });

  it("reads the filled rows of the count form", () => {
    const form = new FormData();
    for (const [name, value] of Object.entries({
      command_id: "c1", order_id: "po_1", reference: "", "lines.0.isbn13": A, "lines.0.quantity": "0", "lines.1.isbn13": B, "lines.1.quantity": "3", "lines.1.price": "$1,200.50",
      "lines.2.isbn13": C, "lines.3.isbn13": C, "lines.3.quantity": "1", "lines.3.price": "24,95",
      "lines.5000.isbn13": A,
    })) form.set(name, value);
    const counted = [{ isbn13: B, quantity: 3, price_cents: 120050 }, { isbn13: C, quantity: 1, price_cents: null }];
    // A book the order lists may be left blank. One typed in without a quantity is kept, so it is refused.
    expect(countInput(formTree(form))).toEqual({ command_id: "c1", order_id: "po_1", lines: [...counted, { isbn13: A, quantity: undefined }] });
    form.delete("order_id");
    expect(countInput(formTree(form)).lines).toEqual([counted[0], { isbn13: C, quantity: undefined }, counted[1], { isbn13: A, quantity: undefined }]);
  });
});

describe("who counted", () => {
  const robin = { id: "staff_1", name: "Robin Example", role: "associate" } as const;
  const sam = { id: "staff_2", name: "Sam Example", role: "manager" } as const;
  const stamp = { actor_id: "staff_1", actor_name: "Robin Example" };
  const nobody = { actor_id: null, actor_name: null };

  it("stamps a receipt and keeps the first person on a replay", async () => {
    const { ctx } = await setup();
    add(ctx, A);
    const input = { command_id: "stamped", lines: [{ isbn13: A, quantity: 1 }] };
    const first = receiveCount({ ...ctx, actor: robin }, input);
    expect(first.receipt).toMatchObject(stamp);
    expect(receiveCount({ ...ctx, actor: sam }, input)).toMatchObject({ status: "already_recorded", receipt: stamp });
    expect(getReceipt(ctx, first.receipt.id)).toMatchObject(stamp);
  });

  it("gives nulls when nobody is signed in, and for receipts stored without the fields", async () => {
    const { ctx } = await setup();
    add(ctx, A);
    const input = { command_id: "unstamped", lines: [{ isbn13: A, quantity: 1 }] };
    const { receipt } = receiveCount({ ...ctx, actor: null }, input);
    expect(receipt).toMatchObject(nobody);
    ctx.sql.run("UPDATE receipts SET result = json_remove(result, '$.actor_id', '$.actor_name') WHERE id = ?", receipt.id);
    expect(getReceipt(ctx, receipt.id)).toMatchObject(nobody);
    expect(receiveCount(ctx, input).receipt).toMatchObject(nobody);
  });
});

describe("a practice order", () => {
  it("brings no books, so it is not listed and cannot be counted", async () => {
    const { ctx, sent } = await setup();
    const real = sent([[A, 1]]);
    const made = await createPartner(ctx, { name: "Practice", san: "2000024", environment: "sandbox", transport: { kind: "virtual" } });
    const practice = Array.from({ length: 3 }, (_, i) => sent([[A, 5]], { partner_id: made.id, po_number: `TRY-${i}` }));
    expect(listOpenOrders(ctx, { limit: 1 })).toMatchObject({ items: [{ id: real }], next_cursor: null });
    const before = written(ctx);
    for (const run of [() => getOpenOrder(ctx, practice[0]!), () => count(ctx, [{ isbn13: A, quantity: 5 }], { order_id: practice[0] })])
      expect(failure(run)).toMatchObject({ status: 409, code: "practice_order", message: expect.stringContaining("TRY-0 is a practice order") });
    expect(written(ctx)).toEqual(before);
    count(ctx, [{ isbn13: A, quantity: 1 }], { order_id: real });
    expect(getOrder(ctx, real).status).toBe("complete");
  });
});

const sam = { id: "staff_2", name: "Sam Example", role: "manager" } as const;
const received = (ctx: TestTenant, id: string) => ctx.sql.all("SELECT isbn13, received FROM order_received WHERE order_id = ? ORDER BY isbn13", id);

describe("counting more than was ordered", () => {
  it("keeps the order open and says both ways out, until the count is cancelled and entered again", async () => {
    const { ctx, sent } = await setup();
    add(ctx, A);
    const id = sent([[A, 20]]);
    const wrong = count(ctx, [{ isbn13: A, quantity: 200 }], { order_id: id });
    expect(wrong.receipt.order_status).toBe("sent");
    expect(getOrder(ctx, id).exceptions).toMatchObject([{ code: "COUNTED_OVER_ORDER", isbn13: A, message: expect.stringMatching(/200 copies.*20 are due.*cancel the count and enter it again.*without an order/) }]);
    // The queue of work must not blame the supplier for the store's own count.
    expect(attention(ctx).items).toMatchObject([{ kind: "order_exceptions", detail: expect.stringContaining("or counted") }]);
    voidReceipt(ctx, wrong.receipt.id);
    expect(getOrder(ctx, id)).toMatchObject({ status: "sent", exceptions: [] });
    expect(count(ctx, [{ isbn13: A, quantity: 20 }], { order_id: id }).receipt.order_status).toBe("complete");
    expect(onHand(ctx, A)).toBe(20);
  });

  it("raises no excess for a huge number of a book not on the order", async () => {
    const { ctx, sent } = await setup();
    add(ctx, A);
    add(ctx, B);
    const id = sent([[A, 1]]);
    count(ctx, [{ isbn13: A, quantity: 1 }, { isbn13: B, quantity: 999 }], { order_id: id });
    expect(getOrder(ctx, id)).toMatchObject({ status: "complete", exceptions: [] });
  });
});

describe("cancelling a count", () => {
  it("takes the copies off the shelf and the order once, and the old command stays used", async () => {
    const { ctx, sent } = await setup();
    add(ctx, A, { floor: 1 });
    add(ctx, B);
    const id = sent([[A, 2], [B, 1]]);
    const input = { command_id: "undo", order_id: id, lines: [{ isbn13: A, quantity: 2 }, { isbn13: B, quantity: 1 }, { isbn13: C, quantity: 1, title: "New", price_cents: 500 }] };
    const first = receiveCount(ctx, input);
    expect(getOrder(ctx, id).status).toBe("complete");
    ctx.at("2026-12-22T10:00:00.000Z");
    const voided = voidReceipt({ ...ctx, actor: sam }, first.receipt.id);
    expect(voided).toMatchObject({ status: "voided", receipt: { voided_at: "2026-12-22T10:00:00.000Z", voided_by_id: "staff_2", voided_by_name: "Sam Example" } });
    expect({ ...voided.receipt, voided_at: null, voided_by_id: null, voided_by_name: null }).toEqual(first.receipt);
    expect([onHand(ctx, A), onHand(ctx, B), onHand(ctx, C)]).toEqual([1, 0, 0]);
    expect(getItem(ctx.sql, C)).toMatchObject({ title: "New" });
    expect(received(ctx, id)).toEqual([]);
    expect(getOrder(ctx, id).status).toBe("sent");
    expect(listOpenOrders(ctx).items).toMatchObject([{ id, received: 0, outstanding: 3, lines: [{ isbn13: A }, { isbn13: B }] }]);

    const before = written(ctx);
    ctx.at("2026-12-23T10:00:00.000Z");
    expect(voidReceipt(ctx, first.receipt.id)).toEqual({ status: "already_voided", receipt: voided.receipt });
    expect(receiveCount(ctx, input)).toEqual({ status: "already_recorded", receipt: voided.receipt });
    expect(written(ctx)).toEqual(before);
    expect(failure(() => voidReceipt(ctx, "rc_missing")).status).toBe(404);
  });

  it("goes below zero for copies sold since, and totals right when another shelf is now the fullest", async () => {
    const { ctx } = await setup();
    add(ctx, A, { back: 2, floor: 5 });
    add(ctx, B);
    const made = count(ctx, [{ isbn13: A, quantity: 4 }, { isbn13: B, quantity: 2 }]);
    ctx.sql.tx(() => {
      putStock(ctx.sql, { item: A, location: "back", on_hand: 20, unit_cost_cents: 900 });
      takeStock(ctx.sql, B, 2);
    });
    voidReceipt(ctx, made.receipt.id);
    expect([onHand(ctx, A), onHand(ctx, B)]).toEqual([25, -2]);
    expect(shelves(ctx, A)).toMatchObject([{ location: "back", on_hand: 16 }, { location: "floor", on_hand: 9 }]);
  });

  it("never makes an order's count negative when a restore lost counts", async () => {
    const { ctx, sent } = await setup();
    add(ctx, A);
    add(ctx, B);
    const id = sent([[A, 5], [B, 5]]);
    const made = count(ctx, [{ isbn13: A, quantity: 3 }, { isbn13: B, quantity: 3 }], { order_id: id });
    ctx.sql.run("UPDATE order_received SET received = 1 WHERE order_id = ? AND isbn13 = ?", id, A);
    ctx.sql.run("DELETE FROM order_received WHERE order_id = ? AND isbn13 = ?", id, B);
    voidReceipt(ctx, made.receipt.id);
    expect(received(ctx, id)).toEqual([]);
  });

  it("lists counts newest first, for one order or all, a page at a time", async () => {
    const { ctx, sent } = await setup();
    add(ctx, A);
    const id = sent([[A, 9]]);
    const made = [id, undefined, id].map((order_id, i) => {
      ctx.at(`2026-12-22T1${i}:00:00.000Z`);
      return count(ctx, [{ isbn13: A, quantity: 1 }], order_id ? { order_id } : {}).receipt.id;
    });
    voidReceipt(ctx, made[0]!);
    const all = listReceipts(ctx, { limit: 2 });
    expect(all.items.map((r) => r.id)).toEqual([made[2], made[1]]);
    expect(listReceipts(ctx, { limit: 2, cursor: all.next_cursor }).items).toMatchObject([{ id: made[0], voided_at: expect.any(String) }]);
    const one = listReceipts(ctx, { order_id: id, limit: 1 });
    expect(one.items.map((r) => r.id)).toEqual([made[2]]);
    expect(listReceipts(ctx, { order_id: id, cursor: one.next_cursor }).items.map((r) => r.id)).toEqual([made[0]]);
    expect(listReceipts(ctx, { order_id: "po_none" }).items).toEqual([]);
    expect(failure(() => listReceipts(ctx, { cursor: "x' OR 1=1" }))).toMatchObject({ status: 400, code: "bad_cursor" });
  });
});

describe("cancelling a count after an import", () => {
  const load = async (ctx: TestTenant, name: "catalogue" | "inventory", body: string) => {
    const form = new FormData();
    form.set(name, new File([body], `${name}.csv`));
    form.set("allow_existing_balances", "true");
    await applyImport(ctx, { plan_id: (await previewImport(ctx, form)).plan_id });
  };
  const stockFile = (ctx: TestTenant, on_hand: number) => load(ctx, "inventory", `isbn,on hand,location\n${A},${on_hand},floor\n`);
  async function imported() {
    const { ctx, sent } = await setup();
    add(ctx, A, { floor: 0 });
    const id = sent([[A, 30]]);
    const made = count(ctx, [{ isbn13: A, quantity: 20 }], { order_id: id });
    await stockFile(ctx, 2);
    return { ctx, id, receipt: made.receipt };
  }

  it("asks what to do with stock, and changes nothing without a usable answer", async () => {
    const { ctx, receipt } = await imported();
    const before = written(ctx);
    expect(failure(() => voidReceipt(ctx, receipt.id))).toMatchObject({ status: 409, code: "stock_imported", message: expect.stringMatching(/Stock was imported after this count.*take.*keep/) });
    for (const stock of ["", "KEEP", null, true, 1, ["keep"], { keep: true }])
      expect(failure(() => voidReceipt(ctx, receipt.id, stock))).toMatchObject({ status: 422, fields: { stock: expect.any(String) } });
    expect(written(ctx)).toEqual(before);
    expect(getReceipt(ctx, receipt.id).voided_at).toBeNull();
  });

  it.each([["keep", 2, true], ["take", -18, undefined]] as const)("cancels the order's count either way: %s", async (stock, on_hand, kept) => {
    const { ctx, id, receipt } = await imported();
    const voided = voidReceipt(ctx, receipt.id, stock);
    expect(voided).toMatchObject({ status: "voided", receipt: { voided_at: expect.any(String) } });
    expect(voided.receipt.stock_kept).toBe(kept);
    expect(onHand(ctx, A)).toBe(on_hand);
    expect(received(ctx, id)).toEqual([]);
    expect(getReceipt(ctx, receipt.id).stock_kept).toBe(kept);
    // A repeat answers as before, whatever it carries.
    for (const again of [undefined, "take", "keep", "nonsense"]) expect(voidReceipt(ctx, receipt.id, again)).toEqual({ status: "already_voided", receipt: voided.receipt });
    expect(onHand(ctx, A)).toBe(on_hand);
  });

  it("asks when the import only confirmed the stock already there", async () => {
    const { ctx } = await setup();
    add(ctx, A, { floor: 0 });
    const { receipt } = count(ctx, [{ isbn13: A, quantity: 20 }]);
    await stockFile(ctx, 20);
    expect(failure(() => voidReceipt(ctx, receipt.id)).code).toBe("stock_imported");
    expect(onHand(ctx, A)).toBe(20);
  });

  it("does not ask when no import named stock since the count", async () => {
    const { ctx } = await setup();
    add(ctx, A, { floor: 0 });
    await stockFile(ctx, 2);
    ctx.at("2027-01-05T10:00:00.000Z");
    const made = count(ctx, [{ isbn13: A, quantity: 20 }]);
    await load(ctx, "catalogue", `isbn,title,price\n${B},Northern Leaf Almanac,10.00\n`);
    expect(voidReceipt(ctx, made.receipt.id).status).toBe("voided");
    expect(onHand(ctx, A)).toBe(2);
  });

  it("still knows after a backup is restored", async () => {
    const { ctx, receipt } = await imported();
    const other = count(ctx, [{ isbn13: A, quantity: 1 }]).receipt;
    await stockFile(ctx, 5);
    voidReceipt(ctx, receipt.id, "keep");
    const backup = await buildBackup(ctx);
    ctx.sql.run("DELETE FROM settings WHERE key = 'stock.imported_at'");
    await restoreBackup(ctx, backup.chunks, { confirm: "Northern Leaf Books" });
    expect(getReceipt(ctx, receipt.id).stock_kept).toBe(true);
    expect(failure(() => voidReceipt(ctx, other.id)).code).toBe("stock_imported");
  });
});

/** As the importer stores a book whose ISBN was given as the SKU. */
function bare(ctx: TestTenant, sku: string, more: { tax_class?: "book" | "needs_review"; on_hand?: number } = {}) {
  ctx.sql.tx(() => {
    putItem(ctx.sql, `sku:${sku}`, {
      isbn13: null, sku, title: "Harbour Song", contributors: null, publisher: null, format: null, product_type: null,
      price_cents: 1800, tax_class: more.tax_class ?? "book", publication_date: null,
    });
    if (more.on_hand !== undefined) putStock(ctx.sql, { item: `sku:${sku}`, location: "floor", on_hand: more.on_hand, unit_cost_cents: 900 });
  });
  return getItem(ctx.sql, `sku:${sku}`)!;
}
// An ISBN-10 and the ISBN-13 of the same made-up book.
const [TEN, THIRTEEN] = ["000-000-0108", "9780000000101"];

describe("a book imported with its ISBN as the SKU", () => {
  it.each(["0000000108", TEN, "000 000 0108", "978-0-00-000010-1"])("takes the ISBN from a count and stays one item: %s", async (sku) => {
    const { ctx } = await setup();
    const before = bare(ctx, sku, { on_hand: 2 });
    const listed = listedCount(ctx.sql);
    const made = count(ctx, [{ isbn13: THIRTEEN, quantity: 3 }]);
    expect(made.receipt.lines).toMatchObject([{ isbn13: THIRTEEN, added: false, on_hand: 5 }]);
    expect(getItem(ctx.sql, `sku:${sku}`)).toBeNull();
    expect(getItem(ctx.sql, THIRTEEN)).toMatchObject({ id: before.id, sku, isbn13: THIRTEEN, on_hand: 5 });
    expect(shelves(ctx, THIRTEEN)).toMatchObject([{ location: "floor", on_hand: 5 }]);
    expect(shelves(ctx, `sku:${sku}`)).toEqual([]);
    expect(listedCount(ctx.sql)).toBe(listed + 1);
    expect(ctx.sql.all("SELECT rowid FROM catalogue_search WHERE catalogue_search MATCH 'harbour'")).toEqual([{ rowid: before.id }]);
    expect(ctx.sql.all("SELECT id FROM catalogue_items WHERE id > 0")).toHaveLength(1);
    voidReceipt(ctx, made.receipt.id);
    expect(onHand(ctx, THIRTEEN)).toBe(2);
  });

  it("matches a final X, and ignores an equal SKU on an item that has its own ISBN", async () => {
    const { ctx } = await setup();
    bare(ctx, "000000006x");
    count(ctx, [{ isbn13: "000000006X", quantity: 1 }]);
    expect(ctx.sql.all("SELECT sku, isbn13 FROM catalogue_items WHERE id > 0")).toEqual([{ sku: "000000006x", isbn13: "9780000000064" }]);
    ctx.sql.tx(() => putItem(ctx.sql, A, { ...toRecord(getItem(ctx.sql, "9780000000064")!), isbn13: A, sku: "0000000108" }));
    expect(count(ctx, [{ isbn13: THIRTEEN, quantity: 1, title: "Other", price_cents: 100 }]).receipt.lines[0]).toMatchObject({ added: true });
  });

  it("chooses neither of two items and creates none", async () => {
    const { ctx } = await setup();
    bare(ctx, "0000000108");
    bare(ctx, THIRTEEN, { on_hand: 1 });
    const before = written(ctx);
    const refused = failure(() => count(ctx, [{ isbn13: THIRTEEN, quantity: 1, title: "T", price_cents: 100 }]));
    expect(refused.fields).toEqual({ "lines.0.isbn13": expect.stringMatching(/share ISBN.*Fix the catalogue first/) });
    expect(written(ctx)).toEqual(before);
  });

  it("is shown on an order as the catalogue book it is, at its own price", async () => {
    const { ctx, sent } = await setup();
    bare(ctx, TEN);
    const id = sent([[THIRTEEN, 1]]);
    expect(getOpenOrder(ctx, id).lines).toMatchObject([{ in_catalogue: true, price_cents: 1800 }]);
  });

  it("is still found by a till sale made before the re-key", async () => {
    const { ctx } = await setup();
    writeSetting(ctx, "setup.tax", { gst_hst_number: "123456782RT0001", gst_hst_registered: true });
    bare(ctx, TEN);
    const sold = posCatalogue(ctx).items[0]!;
    count(ctx, [{ isbn13: THIRTEEN, quantity: 1 }]);
    expect(resolveLine(ctx.sql, { sku: sold.sku, isbn: sold.isbn ?? null, barcode: null })).toBe(THIRTEEN);
    // A line that carries only the SKU as it was then.
    expect(resolveLine(ctx.sql, { sku: TEN, isbn: null, barcode: null })).toBe(THIRTEEN);
    expect(resolveLine(ctx.sql, { sku: "0000000108", isbn: null, barcode: null })).toBeNull();
  });

  it.each([
    ["changes stock it had", 2, "inventory", "sku,on hand\n000-000-0108,7\n"],
    ["first counts an uncounted book", undefined, "inventory", "sku,on hand\n000-000-0108,7\n"],
    ["changes its details", 2, "catalogue", "sku,title,price\n000-000-0108,New Title,30.00\n"],
  ])("refuses an import previewed before the re-key that %s", async (_what, on_hand, kind, csv) => {
    const { ctx } = await setup();
    bare(ctx, TEN, on_hand === undefined ? {} : { on_hand });
    const data = new FormData();
    data.set(kind, new File([csv], "import.csv"));
    const plan = await previewImport(ctx, data);
    expect(plan.apply.ready).toBe(true);
    count(ctx, [{ isbn13: THIRTEEN, quantity: 1 }]);
    const before = written(ctx);
    await expect(applyImport(ctx, { plan_id: plan.plan_id })).rejects.toMatchObject({ status: 409 });
    expect(written(ctx)).toEqual(before);
  });
});

describe("a count of a book already in the catalogue", () => {
  const associate = { id: "staff_1", name: "Robin Example", role: "associate" } as const;

  it("refuses a price or tax class that differs, on every line, all together", async () => {
    const { ctx } = await setup();
    add(ctx, A);
    const before = written(ctx);
    const refused = failure(() => count(ctx, [
      { isbn13: A, quantity: 1, price_cents: 1800 }, { isbn13: A, quantity: 1, price_cents: 1900, tax_class: "zero" }, { isbn13: B, quantity: 1 },
    ]));
    expect(refused.fields).toEqual({
      "lines.1.price_cents": expect.stringMatching(/\$18\.00.*blank/), "lines.1.tax_class": expect.stringMatching(/as a book.*blank/),
      "lines.2.title": expect.any(String), "lines.2.price_cents": expect.any(String),
    });
    expect(written(ctx)).toEqual(before);
  });

  it("lets a manager settle a tax class that was waiting, and not an associate", async () => {
    const { ctx } = await setup();
    bare(ctx, TEN, { tax_class: "needs_review" });
    const input = { command_id: "settle", lines: [{ isbn13: THIRTEEN, quantity: 1, tax_class: "zero" }] };
    expect(failure(() => receiveCount({ ...ctx, actor: associate }, input)).fields).toEqual({ "lines.0.tax_class": expect.stringContaining("A manager sets") });
    expect(failure(() => receiveCount(ctx, { ...input, lines: [...input.lines, { isbn13: THIRTEEN, quantity: 1, tax_class: "book" }] })).fields)
      .toEqual({ "lines.1.tax_class": expect.any(String) });
    const made = receiveCount({ ...ctx, actor: sam }, input);
    expect(made.receipt.lines[0]).toMatchObject({ needs_review: false });
    expect(getItem(ctx.sql, THIRTEEN)).toMatchObject({ tax_class: "zero", isbn13: THIRTEEN });
    // A replay is answered before the book is looked at.
    expect(receiveCount({ ...ctx, actor: associate }, input)).toMatchObject({ status: "already_recorded" });
  });
});
