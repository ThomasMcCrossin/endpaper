import { render850, VirtualPartnerTransport } from "@endpaper/edi";
import { describe, expect, it } from "vitest";
import { applyImport, previewImport } from "../src/catalogue/import.ts";
import { getItem, putItem, putStock, takeStock } from "../src/catalogue/items.ts";
import { writeSetting } from "../src/db/store.ts";
import { ingestFile } from "../src/edi/inbound.ts";
import { createOrder, getOrder } from "../src/edi/orders.ts";
import { activatePartner, confirmSan, createPartner } from "../src/edi/partners.ts";
import { findBySscc, getShipment, listShipments } from "../src/edi/receiving.ts";
import { recomputeOrder } from "../src/edi/reconcile.ts";
import { getOpenOrder, getReceipt, listOpenOrders, receiveCount, voidReceipt } from "../src/receiving.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const [A, B] = ["9780000000019", "9780000000026"] as const;
const robin = { id: "staff_1", name: "Robin Example", role: "associate" } as const;
const sam = { id: "staff_2", name: "Sam Example", role: "manager" } as const;

async function setup() {
  const ctx = testTenant();
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
    province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
  });
  const made = await createPartner(
    ctx, { name: "Maple Book Distribution", san: "2000024", environment: "production", transport: { kind: "manual" } },
  );
  confirmSan(ctx, made.id);
  const partner = await activatePartner(ctx, made.id);
  let number = 0;
  const sent = (lines: [string, number][], more: object = {}) => {
    const { id } = createOrder(ctx, {
      partner_id: partner.id, po_number: `PO-${++number}`,
      lines: lines.map(([isbn13, qty]) => ({ isbn13, qty, unit_price_cents: 2000, description: "Ordered book" })), ...more,
    });
    ctx.sql.run("UPDATE orders SET status = 'sent' WHERE id = ?", id);
    return id;
  };
  return { ctx, sent };
}

function add(ctx: TestTenant, key: string, on_hand?: number, sku: string | null = null) {
  ctx.sql.tx(() => {
    putItem(ctx.sql, key, {
      isbn13: sku ? null : key, sku, title: "A Quiet Harbour", contributors: null, publisher: null, format: null,
      product_type: null,
      price_cents: 1800, tax_class: "book", publication_date: null,
    });
    if (on_hand !== undefined) putStock(ctx.sql, { item: key, location: "floor", on_hand, unit_cost_cents: 900 });
  });
}
let serial = 0;
const count = (ctx: TestTenant, lines: object[], order_id?: string) =>
  receiveCount(ctx, { command_id: `count-${++serial}`, lines, ...(order_id ? { order_id } : {}) });
const onHand = (ctx: TestTenant, isbn13: string) => getItem(ctx.sql, isbn13)?.on_hand;
const throws = (run: () => unknown, expected: object) => expect(run).toThrow(expect.objectContaining(expected));

/** The practice supplier's shipping notice for two copies of A on PO-1, filed as a live one. */
async function shippingNotice(ctx: TestTenant) {
  const order850 = render850(
    {
      sender_id: "S1000012", receiver_id: "S2000024", isa13: 1, gs06: 1, usage: "T", date: "20261221", time: "1500",
      st02: "0001",
    },
    { po_number: "PO-1", order_date: "20261221", currency: "CAD", backorder: "O", bill_to_san: "1000012",
    ship_to_san: "1000012",
      vendor_san: "2000024", lines: [{ isbn13: A, qty: 2, price_basis: "SR", unit_price_cents: 2000 }] },
  );
  const practice = new VirtualPartnerTransport({ now: () => ctx.now() });
  await practice.put({ filename: "850.edi", payload: new TextEncoder().encode(order850) });
  const notice = (await practice.list()).find((object) => object.document_type === "856")!;
  const live = new TextDecoder().decode(await practice.get(notice.id)).replace(/^(ISA(?:\*[^*]*){14}\*)T/, "$1P");
  await ingestFile(ctx, { bytes: new TextEncoder().encode(live), filename: "856.edi", source: "upload" });
}

describe("counting a delivery", () => {
  it("takes an order with no shipping notice to complete in two counts", async () => {
    const { ctx, sent } = await setup();
    add(ctx, A, 1);
    const id = sent([[A, 3]]);
    // One book counted on two lines.
    const twice = [{ isbn13: A, quantity: 1 }, { isbn13: A, quantity: 1 }];
    expect(count(ctx, twice, id).receipt).toMatchObject({ order_status: "sent", unit_count: 2 });
    expect(getOpenOrder(ctx, id)).toMatchObject({ received: 2, outstanding: 1 });
    expect(count(ctx, [{ isbn13: A, quantity: 1 }], id).receipt.order_status).toBe("complete");
    expect(onHand(ctx, A)).toBe(4);
    expect(listOpenOrders(ctx).items).toEqual([]);
  });

  it("adds nothing when the same count is sent again", async () => {
    const { ctx, sent } = await setup();
    add(ctx, A);
    const input = { command_id: "again", order_id: sent([[A, 2]]), lines: [{ isbn13: A, quantity: 2 }] };
    const first = receiveCount(ctx, input);
    expect(receiveCount(ctx, input)).toEqual({ status: "already_recorded", receipt: first.receipt });
    throws(
      () => receiveCount(ctx, { ...input, lines: [{ isbn13: A, quantity: 3 }] }),
      { status: 409, code: "idempotency_conflict" },
    );
    expect(onHand(ctx, A)).toBe(2);
    expect(getOrder(ctx, input.order_id).lines[0]!.received).toBe(2);
  });

  it("writes nothing when one line is wrong", async () => {
    const { ctx, sent } = await setup();
    add(ctx, A, 1);
    const id = sent([[A, 2]]);
    throws(() => count(ctx, [{ isbn13: A, quantity: 1 }, { isbn13: B, quantity: 1 }], id), {
      status: 422, fields: { "lines.1.title": expect.any(String), "lines.1.price_cents": expect.any(String) },
    });
    expect(onHand(ctx, A)).toBe(1);
    expect(getOrder(ctx, id).lines[0]!.received).toBe(0);
    expect(getItem(ctx.sql, B)).toBeNull();
  });

  it.each([
    ["draft", "order_not_sent"], ["frozen", "order_not_sent"], [
      "complete", "order_complete",
    ], ["rejected", "order_rejected"],
  ])("refuses a count against a %s order", async (status, code) => {
    const { ctx, sent } = await setup();
    add(ctx, A);
    const id = sent([[A, 1]]);
    ctx.sql.run("UPDATE orders SET status = ? WHERE id = ?", status, id);
    throws(() => count(ctx, [{ isbn13: A, quantity: 1 }], id), { status: 409, code });
    expect(onHand(ctx, A)).toBeNull();
  });

  it("neither lists nor counts a practice order", async () => {
    const { ctx, sent } = await setup();
    const practice = await createPartner(
      ctx, { name: "Practice", san: "2000024", environment: "sandbox", transport: { kind: "virtual" } },
    );
    const id = sent([[A, 1]], { partner_id: practice.id });
    expect(listOpenOrders(ctx).items).toEqual([]);
    throws(() => count(ctx, [{ isbn13: A, quantity: 1 }], id), { status: 409, code: "practice_order" });
  });

  it("adds an unknown book at the order's price, awaiting a tax class", async () => {
    const { ctx, sent } = await setup();
    const [line] = count(ctx, [{ isbn13: A, quantity: 1 }], sent([[A, 2]])).receipt.lines;
    expect(line).toMatchObject({ added: true, needs_review: true, title: "Ordered book" });
    expect(getItem(ctx.sql, A)).toMatchObject({ price_cents: 2000, tax_class: "needs_review", on_hand: 1 });
    // What the store pays, or a US list price, is not what the book sells for.
    for (const [price_basis, currency] of [["NT", "CAD"], ["SR", "USD"]]) {
      const id = sent([], { currency, lines: [{ isbn13: B, qty: 1, unit_price_cents: 1100, price_basis, description: "Ordered book" }] });
      throws(() => count(ctx, [{ isbn13: B, quantity: 1 }], id), {
        status: 422, fields: { "lines.0.price_cents": expect.any(String) },
      });
    }
  });

  it("refuses a typed price that differs from the catalogue's", async () => {
    const { ctx } = await setup();
    add(ctx, A);
    throws(() => count(ctx, [{ isbn13: A, quantity: 1, price_cents: 1500 }]), {
      status: 422, fields: { "lines.0.price_cents": expect.any(String) },
    });
    expect(onHand(ctx, A)).toBeNull();
  });

  it("takes a delivery that had no order", async () => {
    const { ctx } = await setup();
    const { receipt } = count(
      ctx, [{ isbn13: A, quantity: 2, title: "Tide Tables", price_cents: 1500, tax_class: "zero" }],
    );
    expect(receipt).toMatchObject({ order_id: null, unit_count: 2 });
    expect(getItem(ctx.sql, A)).toMatchObject({
      title: "Tide Tables", price_cents: 1500, tax_class: "zero", on_hand: 2,
    });
  });

  it("lets only a manager settle the tax class of a book awaiting one", async () => {
    const { ctx } = await setup();
    count(ctx, [{ isbn13: A, quantity: 1, title: "Tide Tables", price_cents: 1500 }]);
    const input = { command_id: "settle", lines: [{ isbn13: A, quantity: 1, tax_class: "zero" }] };
    throws(() => receiveCount({ ...ctx, actor: robin }, input), { status: 422 });
    expect(getItem(ctx.sql, A)!.tax_class).toBe("needs_review");
    receiveCount({ ...ctx, actor: sam }, input);
    expect(getItem(ctx.sql, A)!.tax_class).toBe("zero");
  });

  it("counts a substitute against the line it replaces", async () => {
    const { ctx, sent } = await setup();
    add(ctx, B);
    const id = sent([[A, 1]]);
    ctx.sql.run(
      `INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, substituted)
        VALUES (?, 't1', 0, '855', ?, 1)`,
      id, A,
    );
    recomputeOrder(ctx, id);
    expect(listOpenOrders(ctx).items).toMatchObject([{ id, outstanding: 1 }]);
    expect(count(ctx, [{ isbn13: B, quantity: 1 }], id).receipt.order_status).toBe("complete");
  });

  it("shows what a shipping notice expects without adding it to stock, and finds it by carton label", async () => {
    const { ctx, sent } = await setup();
    add(ctx, A, 1);
    const id = sent([[A, 2]]);
    await shippingNotice(ctx);
    expect(getOpenOrder(ctx, id)).toMatchObject({ status: "shipping", expected: 2, received: 0, outstanding: 2 });
    expect(onHand(ctx, A)).toBe(1);

    const [shipment] = listShipments(ctx).items;
    const sscc = getShipment(ctx, shipment!.transaction_id).packs.find((pack) => pack.sscc)!.sscc!;
    expect(sscc).toMatch(/^\d{18}$/);
    for (const scanned of [
      sscc, `00${sscc}`, `(00) ${sscc}`,
    ]) expect(findBySscc(ctx, scanned), scanned).toEqual([shipment]);
  });

  it("keeps an order open when more was counted than ordered", async () => {
    const { ctx, sent } = await setup();
    add(ctx, A);
    const id = sent([[A, 2]]);
    expect(count(ctx, [{ isbn13: A, quantity: 20 }], id).receipt.order_status).toBe("sent");
    expect(getOrder(ctx, id).exceptions).toMatchObject([{ code: "COUNTED_OVER_ORDER", isbn13: A }]);
  });

  it("takes a cancelled count's copies off once, below zero if some were sold", async () => {
    const { ctx, sent } = await setup();
    add(ctx, A, 0);
    const id = sent([[A, 3]]);
    const input = { command_id: "undo", order_id: id, lines: [{ isbn13: A, quantity: 3 }] };
    const { receipt } = receiveCount(ctx, input);
    ctx.sql.tx(() => takeStock(ctx.sql, A, 2));
    expect(voidReceipt(ctx, receipt.id).status).toBe("voided");
    expect(voidReceipt(ctx, receipt.id).status).toBe("already_voided");
    expect(receiveCount(ctx, input).status).toBe("already_recorded");
    expect(onHand(ctx, A)).toBe(-2);
    expect(getOrder(ctx, id)).toMatchObject({ status: "sent", lines: [{ received: 0 }] });
  });

  it.each([
    ["keep", 2], ["take", -18],
  ])("asks what to do with stock imported since a count: %s", async (answer, left) => {
    const { ctx, sent } = await setup();
    add(ctx, A, 0);
    const id = sent([[A, 30]]);
    const { receipt } = count(ctx, [{ isbn13: A, quantity: 20 }], id);
    const form = new FormData();
    form.set("inventory", new File([`isbn,on hand,location\n${A},2,floor\n`], "inventory.csv"));
    form.set("allow_existing_balances", "true");
    await applyImport(ctx, { plan_id: (await previewImport(ctx, form)).plan_id });

    throws(() => voidReceipt(ctx, receipt.id), { status: 409, code: "stock_imported" });
    throws(() => voidReceipt(ctx, receipt.id, "yes"), { status: 422 });
    expect(getReceipt(ctx, receipt.id).voided_at).toBeNull();
    expect(voidReceipt(ctx, receipt.id, answer).status).toBe("voided");
    expect(onHand(ctx, A)).toBe(left);
    expect(getOrder(ctx, id).lines[0]!.received).toBe(0);
  });

  it("keeps a book imported with its ISBN as the SKU as one item", async () => {
    const { ctx } = await setup();
    add(ctx, "sku:0-00-000001-9", 2, "0-00-000001-9");
    expect(count(ctx, [{ isbn13: A, quantity: 3 }]).receipt.lines).toMatchObject([{ added: false, on_hand: 5 }]);
    expect(getItem(ctx.sql, A)).toMatchObject({ sku: "0-00-000001-9", on_hand: 5 });
    expect(getItem(ctx.sql, "sku:0-00-000001-9")).toBeNull();
  });

  it("records who counted, and keeps the first name on a repeat", async () => {
    const { ctx } = await setup();
    add(ctx, A);
    const input = { command_id: "stamped", lines: [{ isbn13: A, quantity: 1 }] };
    const { receipt } = receiveCount({ ...ctx, actor: robin }, input);
    receiveCount({ ...ctx, actor: sam }, input);
    expect(getReceipt(ctx, receipt.id)).toMatchObject({ actor_id: "staff_1", actor_name: "Robin Example" });
  });
});
