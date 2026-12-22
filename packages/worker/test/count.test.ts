import { render850, VirtualPartnerTransport } from "@endpaper/edi";
import { describe, expect, it } from "vitest";
import { getItem, putItem, putStock } from "../src/catalogue/items.ts";
import { writeSetting } from "../src/db/store.ts";
import { ingestFile } from "../src/edi/inbound.ts";
import { createOrder, getOrder } from "../src/edi/orders.ts";
import { freezeOrders, releaseOutbound } from "../src/edi/outbound.ts";
import { activatePartner, confirmSan, createPartner } from "../src/edi/partners.ts";
import { recomputeOrder } from "../src/edi/reconcile.ts";
import { AppError } from "../src/errors.ts";
import { formTree } from "../src/http.ts";
import { getOpenOrder, getReceipt, listOpenOrders, receiveCount } from "../src/receiving.ts";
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
    // A book already in the catalogue keeps its own details.
    count(ctx, [{ isbn13: A, quantity: 1, title: "Other", price_cents: 1, tax_class: "book" }]);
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
