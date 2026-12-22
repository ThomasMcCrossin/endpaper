import { describe, expect, it } from "vitest";
import { writeSetting } from "../src/db/store.ts";
import { createOrder, createOrderOnce, deleteOrder, getOrder, listOrders, nextPoNumber, reopenRejected, updateOrder } from "../src/edi/orders.ts";
import { createPartner } from "../src/edi/partners.ts";
import { testTenant } from "./support/tenant.ts";

const STORE = {
  store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
  province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
};
const LINE = { isbn13: "978-0-00-000000-2", qty: 3, unit_price_cents: 2495 };

async function setup(now?: string) {
  const ctx = testTenant(now === undefined ? {} : { now });
  writeSetting(ctx, "setup.profile", STORE);
  const partner = await createPartner(ctx, { name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: "manual" }, max_po_length: 10 });
  const order = (po_number: string, more: object = {}) => createOrder(ctx, { partner_id: partner.id, po_number, lines: [LINE], ...more });
  return { ctx, partner, order };
}
const throws = (run: () => unknown, expected: object) => expect(run).toThrow(expect.objectContaining(expected));

describe("purchase orders", () => {
  it("saves a draft with defaults and normalized ISBNs", async () => {
    const { ctx, partner, order } = await setup();
    const made = order("PO-1001");
    expect(made).toMatchObject({
      partner_id: partner.id, partner_name: "Maple Book Distribution", status: "draft", currency: "CAD", backorder: "O",
      order_date: "2026-12-21", line_count: 1, unit_count: 3, exceptions: [], documents: [],
    });
    expect(made.lines[0]).toMatchObject({ line_no: 1, isbn13: "9780000000002", price_basis: "SR", ordered: 3, acknowledged: null, shipped: 0 });
    expect(getOrder(ctx, made.id)).toEqual(made);
  });

  it("dates an order in the store's timezone", async () => {
    const { order } = await setup("2027-01-01T02:00:00.000Z");
    expect(order("PO-1").order_date).toBe("2026-12-31");
  });

  it("refuses anything that could not be sent", async () => {
    const { order } = await setup();
    throws(() => order("PO-TOO-LONG-1"), { status: 422 });
    throws(() => order("PO 1"), { status: 422 });
    throws(() => order("PO-1", { lines: [LINE, { ...LINE, isbn13: "9780000000002" }] }), { status: 422 });
    throws(() => order("PO-1", { lines: [{ ...LINE, isbn13: "9780000000003" }] }), { status: 422, fields: { "lines.0.isbn13": "This is not a valid ISBN." } });
    throws(() => order("PO-1", { lines: [{ ...LINE, unit_price_cents: 0 }] }), { status: 422 });
    throws(() => order("PO-1", { lines: [] }), { status: 422 });
    throws(() => order("PO-1", { order_date: "2026-02-30" }), { status: 422 });
    throws(() => order("PO-1", { partner_id: "tp_missing" }), { status: 422, fields: { partner_id: expect.any(String) } });
  });

  it("keeps PO numbers unique across the store", async () => {
    const { ctx, order } = await setup();
    order("PO-1");
    const second = order("PO-2");
    throws(() => order("PO-1"), { status: 409, code: "po_number_used" });
    throws(() => updateOrder(ctx, second.id, { po_number: "PO-1" }), { status: 409 });
  });

  it("changes only what an update names, and only on a draft", async () => {
    const { ctx, order } = await setup();
    const made = order("PO-1", { promo_code: "SPRING" });
    expect(updateOrder(ctx, made.id, { backorder: "B" })).toMatchObject({ backorder: "B", promo_code: "SPRING", line_count: 1 });
    expect(updateOrder(ctx, made.id, { lines: [{ ...LINE, qty: 7 }] }).unit_count).toBe(7);
    ctx.sql.run("UPDATE orders SET status = 'sent' WHERE id = ?", made.id);
    throws(() => updateOrder(ctx, made.id, { backorder: "O" }), { code: "order_not_draft" });
    throws(() => deleteOrder(ctx, made.id), { code: "order_not_draft" });
  });

  it("deletes a draft and its lines", async () => {
    const { ctx, order } = await setup();
    const made = order("PO-1");
    deleteOrder(ctx, made.id);
    throws(() => getOrder(ctx, made.id), { status: 404 });
    expect(ctx.sql.all("SELECT * FROM order_lines WHERE order_id = ?", made.id)).toHaveLength(0);
  });

  it("reopens only a rejected order, clearing what the rejection left", async () => {
    const { ctx, order } = await setup();
    const made = order("PO-1");
    throws(() => reopenRejected(ctx, made.id), { code: "order_not_rejected" });
    ctx.sql.run("UPDATE orders SET status = 'rejected', outbound_id = 'out_1', st02 = '0001', ack_result = 'rejected', exception_count = 1, exceptions = ? WHERE id = ?",
      JSON.stringify([{ code: "ORDER_REJECTED", message: "Rejected.", isbn13: null, transaction_id: null }]), made.id);
    expect(reopenRejected(ctx, made.id)).toMatchObject({ status: "draft", outbound_id: null, exception_count: 0, exceptions: [] });
  });

  it("pages newest first and takes one filter at a time", async () => {
    const { ctx, partner, order } = await setup();
    const ids = ["PO-1", "PO-2", "PO-3"].map((po) => order(po).id);
    const first = listOrders(ctx, { limit: 2 });
    expect(first.items.map((item) => item.id)).toEqual([ids[2], ids[1]]);
    expect(listOrders(ctx, { limit: 2, cursor: first.next_cursor }).items.map((item) => item.id)).toEqual([ids[0]]);
    expect(listOrders(ctx, { partner_id: partner.id }).items).toHaveLength(3);
    expect(listOrders(ctx, { status: "sent" }).items).toHaveLength(0);
    ctx.sql.run("UPDATE orders SET exception_count = 1 WHERE id = ?", ids[0]!);
    expect(listOrders(ctx, { exceptions: true }).items.map((item) => item.id)).toEqual([ids[0]]);
    expect(listOrders(ctx, { partner_id: partner.id, status: "draft" }).items).toHaveLength(3);
    expect(listOrders(ctx, { partner_id: "tp_other", status: "draft" }).items).toHaveLength(0);
    expect(listOrders(ctx, { partner_id: partner.id, status: "draft", exceptions: true }).items.map((item) => item.id)).toEqual([ids[0]]);
    const plan = (where: string) => ctx.sql.all<{ detail: string }>(`EXPLAIN QUERY PLAN SELECT id FROM orders WHERE ${where} AND id < 'z' ORDER BY id DESC LIMIT 5`).map((row) => row.detail).join();
    expect(plan("partner_id = 'a' AND status = 'draft'")).toContain("orders_partner_status");
    expect(plan("exception_count > 0 AND +partner_id = 'a' AND +status = 'draft'")).toContain("orders_exceptions");
  });
});

describe("automatic PO numbers", () => {
  it("starts at PO-1001 and counts on from the last one, keeping prefix and padding", async () => {
    const { ctx, order } = await setup();
    expect(nextPoNumber(ctx)).toBe("PO-1001");
    expect(order("").po_number).toBe("PO-1001");
    expect(order("  ").po_number).toBe("PO-1002");
    expect(order("NL-2001").po_number).toBe("NL-2001");
    expect(order("").po_number).toBe("NL-2002");
    order("PO-0099");
    expect(order("").po_number).toBe("PO-0100");
    order("RUSH");
    expect(order("").po_number).toBe("PO-0101");
    order("9007199254");
    expect(order("").po_number).toBe("9007199255");
  });

  it("does not hand out a deleted order's number, or one already in use", async () => {
    const { ctx, order } = await setup();
    deleteOrder(ctx, order("").id);
    expect(order("").po_number).toBe("PO-1002");
    order("PO-1004");
    order("PO-1003");
    expect(nextPoNumber(ctx)).toBe("PO-1005");
  });

  it("does not go back to a deleted or changed number after a lower one is typed", async () => {
    const { ctx, order } = await setup();
    order("");
    deleteOrder(ctx, order("").id); // PO-1002
    const renamed = order("PO-1003");
    updateOrder(ctx, renamed.id, { po_number: "PO-1004" });
    deleteOrder(ctx, renamed.id);
    order("PO-1000");
    expect(order("").po_number).toBe("PO-1005");
    expect(order("PO-1002").po_number).toBe("PO-1002"); // still the owner's to type
  });

  it("goes on from the newest order when none has been remembered", async () => {
    const { ctx, order } = await setup();
    order("NL-7");
    ctx.sql.run("DELETE FROM settings WHERE key = 'orders.last_po_number'");
    expect(nextPoNumber(ctx)).toBe("NL-8");
  });

  it("drops the prefix for a supplier that takes fewer characters, and otherwise asks", async () => {
    const { order } = await setup();
    order("LONG-99999");
    expect(order("").po_number).toBe("100000");
    order("9999999999");
    throws(() => order(""), { status: 422, fields: { po_number: expect.stringContaining("Enter one") } });
  });

  it("uses up nothing when the save fails, and leaves an update as it was", async () => {
    const { ctx, order } = await setup();
    const made = order("");
    throws(() => order("", { lines: [] }), { status: 422 });
    throws(() => order("", { lines: [LINE, LINE] }), { status: 422 });
    expect(nextPoNumber(ctx)).toBe("PO-1002");
    throws(() => updateOrder(ctx, made.id, { po_number: "" }), { status: 422, fields: { po_number: "Enter a PO number." } });
    updateOrder(ctx, made.id, { po_number: "ZZ-50" });
    expect(nextPoNumber(ctx)).toBe("PO-1002");
  });
});

describe("who made an order", () => {
  const robin = { id: "staff_1", name: "Robin Example", role: "associate" } as const;
  const sam = { id: "staff_2", name: "Sam Example", role: "manager" } as const;
  const stamp = { actor_id: "staff_1", actor_name: "Robin Example" };
  const nobody = { actor_id: null, actor_name: null };

  it("stamps a new order and keeps the creator through edits", async () => {
    const { ctx, partner } = await setup();
    const made = createOrder({ ...ctx, actor: robin }, { partner_id: partner.id, po_number: "PO-1", lines: [LINE] });
    expect(made).toMatchObject(stamp);
    expect(updateOrder({ ...ctx, actor: sam }, made.id, { backorder: "B" })).toMatchObject(stamp);
    expect(listOrders(ctx, {}).items[0]).toMatchObject(stamp);
  });

  it("leaves the stamp empty when nobody is signed in", async () => {
    const { ctx, partner } = await setup();
    expect(createOrder({ ...ctx, actor: null }, { partner_id: partner.id, po_number: "PO-1", lines: [LINE] })).toMatchObject(nobody);
  });
});

describe("an order sent twice", () => {
  const all = (ctx: Parameters<typeof listOrders>[0]) => listOrders(ctx, {}).items.map((o) => o.po_number);

  it("makes one order, however the same command is written", async () => {
    const { ctx, partner } = await setup();
    const first = createOrderOnce(ctx, { command_id: "order-0001", partner_id: partner.id, lines: [LINE] });
    expect(first).toMatchObject({ replayed: false, order: { po_number: "PO-1001" } });
    // Other key order, the ISBN without hyphens and a default spelled out: all parse to the same order.
    const again = createOrderOnce(ctx, { lines: [{ unit_price_cents: 2495, qty: 3, isbn13: "9780000000002" }], currency: "CAD", po_number: " ", partner_id: partner.id, command_id: "order-0001" });
    expect(again).toMatchObject({ replayed: true, order: { id: first.order.id, po_number: "PO-1001" } });
    expect(all(ctx)).toEqual(["PO-1001"]);
    expect(nextPoNumber(ctx)).toBe("PO-1002");
    // Without an id nothing is remembered.
    createOrder(ctx, { partner_id: partner.id, lines: [LINE] });
    createOrder(ctx, { partner_id: partner.id, lines: [LINE] });
    expect(all(ctx)).toEqual(["PO-1003", "PO-1002", "PO-1001"]);
  });

  it("answers an edited order as it is now, and keeps the id out of it and its updates", async () => {
    const { ctx, partner } = await setup();
    const command = { command_id: "order-0001", partner_id: partner.id, lines: [LINE] };
    const { order } = createOrderOnce(ctx, command);
    expect(order).not.toHaveProperty("command_id");
    expect(updateOrder(ctx, order.id, { backorder: "B", command_id: "order-0002" })).not.toHaveProperty("command_id");
    expect(createOrderOnce(ctx, command)).toMatchObject({ replayed: true, order: { backorder: "B" } });
    expect(createOrderOnce(ctx, { ...command, command_id: "order-0002" }).replayed).toBe(false);
  });

  it("refuses a different order under a used id, and never remakes a deleted one", async () => {
    const { ctx, partner } = await setup();
    const command = { command_id: "order-0001", partner_id: partner.id, lines: [LINE] };
    const { order } = createOrderOnce(ctx, command);
    for (const other of [{ po_number: "PO-1001" }, { order_date: "2026-12-21" }, { lines: [{ ...LINE, qty: 4 }] }])
      throws(() => createOrderOnce(ctx, { ...command, ...other }), { status: 409, code: "idempotency_conflict" });
    expect(all(ctx)).toEqual(["PO-1001"]);
    deleteOrder(ctx, order.id);
    throws(() => createOrderOnce(ctx, command), { status: 409, code: "order_deleted", message: expect.stringContaining("Start a new order") });
    expect(all(ctx)).toEqual([]);
  });

  it("spends no id on a refused order, and refuses an unusable one", async () => {
    const { ctx, partner } = await setup();
    throws(() => createOrderOnce(ctx, { command_id: "order-0001", partner_id: "tp_none", lines: [LINE] }), { status: 422 });
    expect(createOrderOnce(ctx, { command_id: "order-0001", partner_id: partner.id, lines: [LINE] }).replayed).toBe(false);
    for (const command_id of ["", "a b", "x".repeat(65), "'; DROP TABLE orders; --", 7, null])
      throws(() => createOrderOnce(ctx, { command_id, partner_id: partner.id, lines: [LINE] }), { status: 422, fields: { command_id: expect.any(String) } });
    expect(all(ctx)).toEqual(["PO-1001"]);
  });
});
