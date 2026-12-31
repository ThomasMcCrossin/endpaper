import { describe, expect, it } from "vitest";
import { putItem } from "../src/catalogue/items.ts";
import { writeSetting } from "../src/db/store.ts";
import { parseIsbnList, prepareOrderForm } from "../src/edi/order-entry.ts";
import {
  createOrder, createOrderOnce, deleteOrder, getOrder, listOrders, reopenRejected, updateOrder,
} from "../src/edi/orders.ts";
import { createPartner } from "../src/edi/partners.ts";
import { createStaff } from "../src/staff.ts";
import { handleTenant } from "../src/tenant/router.ts";
import { testTenant } from "./support/tenant.ts";

const BOOK = "9780000000019";
const LINE = { isbn13: "978-0-00-000001-9", qty: 3, unit_price_cents: 2495 };
const CATALOGUED = {
  isbn13: BOOK, sku: null, title: "A Quiet Harbour", contributors: null, publisher: null, format: null,
  product_type: null,
  price_cents: 2495, tax_class: "book" as const, publication_date: null,
};

async function setup(timezone = "America/Halifax", now?: string) {
  const ctx = testTenant(now ? { now } : {});
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
    province: "NS", timezone, contact_email: "orders@example.com",
  });
  const partner = await createPartner(ctx, {
    name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: "manual" },
    max_po_length: 10,
  });
  const order = (po_number: string, more: object = {}) => createOrder(
    ctx, { partner_id: partner.id, po_number, lines: [LINE], ...more },
  );
  const numbers = () => listOrders(ctx, {}).items.map((o) => o.po_number);
  return { ctx, partner, order, numbers };
}
const throws = (run: () => unknown, expected: object) => expect(run).toThrow(expect.objectContaining(expected));

describe("purchase orders", () => {
  it("saves a draft with plain ISBNs, dated by the store's clock in a half-hour daylight-saving zone", async () => {
    // 02:15 UTC on 1 July is 23:45 on 30 June in St. John's. A zone on either whole hour would not say both.
    const { ctx, order } = await setup("America/St_Johns", "2026-07-01T02:15:00.000Z");
    const made = order("PO-1");
    expect(made).toMatchObject({
      status: "draft", order_date: "2026-06-30", unit_count: 3, lines: [{ isbn13: BOOK, ordered: 3 }],
    });
    expect(getOrder(ctx, made.id)).toEqual(made);
  });

  it("refuses an order that could not be sent", async () => {
    const { order, numbers } = await setup();
    throws(() => order("PO-TOO-LONG-1"), { status: 422 });
    throws(() => order("PO-1", { lines: [LINE, { ...LINE, isbn13: BOOK }] }), { status: 422 });
    throws(() => order("PO-1", { lines: [{ ...LINE, isbn13: "9780000000018" }] }), { status: 422 });
    throws(() => order("PO-1", { lines: [{ ...LINE, unit_price_cents: 0 }] }), { status: 422 });
    expect(numbers()).toEqual([]);
  });

  it("keeps PO numbers unique", async () => {
    const { ctx, order, numbers } = await setup();
    order("PO-1");
    const second = order("PO-2");
    throws(() => order("PO-1"), { status: 409, code: "po_number_used" });
    throws(() => updateOrder(ctx, second.id, { po_number: "PO-1" }), { status: 409, code: "po_number_used" });
    expect(numbers()).toEqual(["PO-2", "PO-1"]);
  });

  it("updates and deletes only a draft", async () => {
    const { ctx, order, numbers } = await setup();
    const made = order("PO-1", { promo_code: "SPRING" });
    expect(updateOrder(ctx, made.id, { backorder: "B" })).toMatchObject({
      backorder: "B", promo_code: "SPRING", unit_count: 3,
    });
    ctx.sql.run("UPDATE orders SET status = 'sent' WHERE id = ?", made.id);
    throws(() => updateOrder(ctx, made.id, { backorder: "O" }), { code: "order_not_draft" });
    throws(() => deleteOrder(ctx, made.id), { code: "order_not_draft" });
    expect(getOrder(ctx, made.id).backorder).toBe("B");
    ctx.sql.run("UPDATE orders SET status = 'draft' WHERE id = ?", made.id);
    deleteOrder(ctx, made.id);
    expect(numbers()).toEqual([]);
  });

  it("reopens only a rejected order", async () => {
    const { ctx, order } = await setup();
    const made = order("PO-1");
    ctx.sql.run("UPDATE orders SET status = 'sent' WHERE id = ?", made.id);
    throws(() => reopenRejected(ctx, made.id), { code: "order_not_rejected" });
    ctx.sql.run(
      "UPDATE orders SET status = 'rejected', outbound_id = 'out_1', ack_result = 'rejected' WHERE id = ?", made.id,
    );
    expect(reopenRejected(ctx, made.id)).toMatchObject({ status: "draft", outbound_id: null });
  });

  it("counts PO numbers on from the last one and never reuses a deleted one", async () => {
    const { ctx, order } = await setup();
    expect(order("").po_number).toBe("PO-1001");
    deleteOrder(ctx, order("").id);
    expect(order("").po_number).toBe("PO-1003");
    expect(order("NL-0099").po_number).toBe("NL-0099");
    expect(order("").po_number).toBe("NL-0100");
    order("RUSH");
    expect(order("").po_number).toBe("NL-0101");
    // A lower number typed by hand does not lead back to one already used.
    order("PO-1000");
    expect(order("").po_number).toBe("PO-1004");
  });

  it("makes one order from a repeated command and refuses a different order under its id", async () => {
    const { ctx, partner, numbers } = await setup();
    const command = { command_id: "order-1", partner_id: partner.id, lines: [LINE] };
    const first = createOrderOnce(ctx, command);
    const again = createOrderOnce(ctx, { ...command, currency: "CAD", lines: [{ ...LINE, isbn13: BOOK }] });
    expect(again).toMatchObject({ replayed: true, order: { id: first.order.id } });
    throws(
      () => createOrderOnce(ctx, { ...command, lines: [{ ...LINE, qty: 4 }] }),
      { status: 409, code: "idempotency_conflict" },
    );
    expect(numbers()).toEqual(["PO-1001"]);
    deleteOrder(ctx, first.order.id);
    throws(() => createOrderOnce(ctx, command), { status: 409, code: "order_deleted" });
    expect(numbers()).toEqual([]);
  });
});

describe("a pasted list", () => {
  it("reads quantities and ISBNs in common shapes and adds up repeats", () => {
    const pasted = [
      "ISBN, Copies", "9780000000019", "978-0-00-000001-9, 2", "9780000000019;3", "\"9780000000019\"\t\"4\"",
      "9780000000019 x 5",
      "0-00-000001-9 6", "978000000001951700", "", "9780000000026, 51700",
    ].join("\r\n");
    expect(parseIsbnList(pasted)).toMatchObject({
      lines: [{ isbn13: BOOK, qty: 22 }, { isbn13: "9780000000026", qty: 51_700 }], problems: [],
    });
  });

  it("does not take a price add-on or a thousands comma for a quantity", () => {
    for (const line of ["9780000000019 51700", "9780000000019, 1,000", "978 0 306 40615 8"])
      expect(parseIsbnList(line), line).toMatchObject({ lines: [], problems: [{ text: line }] });
  });

  it("never fills a Canadian catalogue price into a US or net-price order", async () => {
    const { ctx } = await setup();
    ctx.sql.tx(() => putItem(ctx.sql, BOOK, CATALOGUED));
    const price = (form: Record<string, string>) => prepareOrderForm(
      ctx, { paste: BOOK, ...form },
    ).values["lines.0.unit_price"];
    expect(price({ currency: "CAD" })).toBe("24.95");
    expect(price({ currency: "USD" })).toBeUndefined();
    expect(price({ paste: "", "lines.0.isbn13": BOOK, "lines.0.price_basis": "NT" })).toBeUndefined();
  });

  it("saves nothing while a line is bad", async () => {
    const { ctx, partner, numbers } = await setup();
    ctx.sql.tx(() => putItem(ctx.sql, BOOK, CATALOGUED));
    const { sign_in_key } = await createStaff(
      ctx, { name: "Robin Example", email: "robin@example.com", role: "associate" },
    );
    const save = (paste: string) => handleTenant(ctx, new Request("https://north.test/admin/edi/orders/new", {
      method: "POST",
      headers: { authorization: `Bearer ${sign_in_key}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        partner_id: partner.id, po_number: "PO-7", currency: "CAD", backorder: "O", paste,
      }).toString(),
    }));
    expect((await save(`${BOOK}, 2\nnonsense`)).status).toBe(422);
    expect(numbers()).toEqual([]);
    expect((await save(`${BOOK}, 2`)).status).toBe(303);
    expect(numbers()).toEqual(["PO-7"]);
  });
});
