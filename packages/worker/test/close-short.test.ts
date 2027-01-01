import { describe, expect, it } from "vitest";
import { hashKey, setOwnerKeyHash } from "../src/auth.ts";
import { writeSetting } from "../src/db/store.ts";
import { attention } from "../src/edi/attention.ts";
import { closeOrderShort, reopenOrderShort } from "../src/edi/close-short.ts";
import { lookupIsbn } from "../src/edi/order-entry.ts";
import { createOrder, getOrder, reopenRejected } from "../src/edi/orders.ts";
import { freezeOrders, listOutbound } from "../src/edi/outbound.ts";
import { activatePartner, confirmSan, createPartner } from "../src/edi/partners.ts";
import { listInvoices } from "../src/edi/receiving.ts";
import { recomputeOrder } from "../src/edi/reconcile.ts";
import { getOpenOrder, listOpenOrders, receiveCount } from "../src/receiving.ts";
import { createStaff } from "../src/staff.ts";
import { handleTenant } from "../src/tenant/router.ts";
import { testTenant } from "./support/tenant.ts";

const A = "9780000000019";
const B = "9780000000026";
const OWNER_KEY = `epk_${"a".repeat(43)}`;
const PROFILE = {
  store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books Ltd.", san: "1000012", mailbox_id: "S1000012",
  province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
};

const SUPPLIER = {
  name: "Maple Book Distribution",
  san: "2000024",
  mailbox_id: "S2000024",
  qualifier: "ZZ",
  environment: "production" as const,
  transport: { kind: "manual" as const },
  supports_multi_st: true,
  documents: ["850", "855", "856", "810", "997"] as const,
  max_po_length: 22,
  auto_997: true,
  poll_minutes: null,
};

async function sentOrder(lines = [{ isbn13: A, qty: 10, unit_price_cents: 2495, description: "Small Harbours" }]) {
  const ctx = testTenant({ now: "2026-12-21T15:00:00.000Z" });
  writeSetting(ctx, "setup.profile", PROFILE);
  setOwnerKeyHash(ctx, await hashKey(OWNER_KEY));
  const made = await createPartner(ctx, SUPPLIER);
  confirmSan(ctx, made.id);
  const partner = activatePartner(ctx, made.id);
  const order = createOrder(ctx, { partner_id: partner.id, po_number: "NL-5001", lines });
  ctx.sql.run("UPDATE orders SET status = 'sent' WHERE id = ?", order.id);
  return { ctx, partner, order };
}

describe("close short and reopen", () => {
  it("closes the rest of an order with a reason, updates receiving, reorder on_order and warnings, and sends nothing", async () => {
    const { ctx, order } = await sentOrder([
      { isbn13: A, qty: 10, unit_price_cents: 2495, description: "Small Harbours" },
      { isbn13: B, qty: 4, unit_price_cents: 1995, description: "Winter Birds" },
    ]);
    Object.assign(ctx, { actor: { id: "st_1", name: "Alex Staff", role: "associate" } });

    // Receive 7 of 10 on A and all 4 of B.
    receiveCount(ctx, {
      command_id: "cnt-1",
      order_id: order.id,
      lines: [
        { isbn13: A, quantity: 7, title: "Small Harbours", price_cents: 2495, tax_class: "book" },
        { isbn13: B, quantity: 4, title: "Winter Birds", price_cents: 1995, tax_class: "book" },
      ],
    });
    expect(lookupIsbn(ctx, A).on_order).toBe(3);
    expect(listOpenOrders(ctx).items.map((o) => o.id)).toEqual([order.id]);

    const outboundBefore = listOutbound(ctx, {}).items.length;
    const result = closeOrderShort(ctx, order.id, {
      command_id: "cl-1",
      reason: "out_of_print",
      note: "Publisher confirmed out of print",
    });

    expect(result.status).toBe("recorded");
    expect(result.closure).toMatchObject({
      kind: "close",
      reason: "out_of_print",
      note: "Publisher confirmed out of print",
      unit_count: 3,
      lines: [{ isbn13: A, quantity: 3 }],
      actor_id: "st_1",
      actor_name: "Alex Staff",
    });
    expect(result.order.status).toBe("closed");
    expect(result.order.closed_units).toBe(3);
    expect(result.order.lines[0]).toMatchObject({ isbn13: A, ordered: 10, received: 7, closed: 3, outstanding: 0 });
    expect(result.order.lines[1]).toMatchObject({ isbn13: B, ordered: 4, received: 4, closed: 0, outstanding: 0 });
    expect(result.order.closures).toHaveLength(1);

    // Stops counting as on the way everywhere.
    expect(listOpenOrders(ctx).items).toEqual([]);
    expect(lookupIsbn(ctx, A).on_order).toBe(0);
    expect(listOutbound(ctx, {}).items.length).toBe(outboundBefore);
  });

  it("closes a single line or partial quantity, and requires a note when reason is other", async () => {
    const { ctx, order } = await sentOrder([
      { isbn13: A, qty: 6, unit_price_cents: 2495, description: "Small Harbours" },
      { isbn13: B, qty: 4, unit_price_cents: 1995, description: "Winter Birds" },
    ]);

    expect(() => closeOrderShort(ctx, order.id, { command_id: "cl-bad", reason: "other" })).toThrow(/note/i);

    const single = closeOrderShort(ctx, order.id, {
      command_id: "cl-line-a",
      reason: "ordered_elsewhere",
      lines: [{ isbn13: A, quantity: 4 }],
    });
    expect(single.order.status).toBe("sent");
    expect(single.order.closed_units).toBe(4);
    expect(single.order.lines[0]).toMatchObject({ isbn13: A, closed: 4, outstanding: 2 });
    expect(single.order.lines[1]).toMatchObject({ isbn13: B, closed: 0, outstanding: 4 });
    expect(lookupIsbn(ctx, A).on_order).toBe(2);
    expect(lookupIsbn(ctx, B).on_order).toBe(4);
    expect(getOpenOrder(ctx, order.id)).toMatchObject({ closed: 4, outstanding: 6 });

    const rest = closeOrderShort(ctx, order.id, {
      command_id: "cl-other",
      reason: "other",
      note: "Damaged warehouse stock",
    });
    expect(rest.closure.unit_count).toBe(6);
    expect(rest.order.status).toBe("closed");
    expect(lookupIsbn(ctx, A).on_order).toBe(0);
    expect(lookupIsbn(ctx, B).on_order).toBe(0);
  });

  it("never closes supplier-cancelled copies automatically, and offers one-step closing for them", async () => {
    const { ctx, order } = await sentOrder([
      { isbn13: A, qty: 10, unit_price_cents: 2495, description: "Small Harbours" },
    ]);
    ctx.sql.run(
      `INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipping, backordered, cancelled, substituted)
       VALUES (?, 'tx_855', 0, '855', ?, 7, 0, 3, 0)`,
      order.id, A,
    );
    recomputeOrder(ctx, order.id);

    receiveCount(ctx, {
      command_id: "cnt-7",
      order_id: order.id,
      lines: [{ isbn13: A, quantity: 7, title: "Small Harbours", price_cents: 2495, tax_class: "book" }],
    });

    // Still open — Endpaper never closed the 3 supplier-cancelled copies by itself.
    const before = getOrder(ctx, order.id);
    expect(before.status).toBe("acknowledged");
    expect(before.supplier_cancelled_open).toBe(3);
    expect(before.lines[0]).toMatchObject({ ordered: 10, received: 7, cancelled: 3, closed: 0, outstanding: 3 });
    expect(before.exceptions.map((e) => e.code)).toEqual(["CANCELLED"]);
    expect(listOpenOrders(ctx).items.map((o) => o.id)).toEqual([order.id]);

    // One-step close of supplier-cancelled copies.
    const closed = closeOrderShort(ctx, order.id, {
      command_id: "cl-sup",
      reason: "cancelled_by_supplier",
      mode: "supplier_cancelled",
    });
    expect(closed.closure).toMatchObject({ reason: "cancelled_by_supplier", unit_count: 3, lines: [{ isbn13: A, quantity: 3 }] });
    expect(closed.order.status).toBe("closed");
    expect(closed.order.supplier_cancelled_open).toBe(0);
    expect(closed.order.exceptions).toEqual([]);
    expect(listOpenOrders(ctx).items).toEqual([]);
  });

  it("clears overdue delivery warnings when open confirmed copies are closed short", async () => {
    const { ctx, order } = await sentOrder([
      { isbn13: A, qty: 5, unit_price_cents: 2495, description: "Small Harbours" },
    ]);
    ctx.sql.run(
      `INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipping)
       VALUES (?, 'tx_855', 0, '855', ?, 5)`,
      order.id, A,
    );
    recomputeOrder(ctx, order.id);
    const old = new Date(ctx.now().getTime() - 20 * 86_400_000).toISOString();
    ctx.sql.run("UPDATE orders SET updated_at = ? WHERE id = ?", old, order.id);

    expect(attention(ctx).items.some((i) => i.kind === "delivery_overdue" && i.ref_id === order.id)).toBe(true);

    closeOrderShort(ctx, order.id, { command_id: "cl-late", reason: "cancelled_by_us" });
    expect(attention(ctx).items.some((i) => i.kind === "delivery_overdue" && i.ref_id === order.id)).toBe(false);
    expect(attention(ctx).items.some((i) => i.kind === "order_exceptions" && i.ref_id === order.id)).toBe(false);
  });

  it("allows receiving closed copies that turn up anyway, and flags bills for unreceived closed copies", async () => {
    const { ctx, partner, order } = await sentOrder([
      { isbn13: A, qty: 10, unit_price_cents: 2495, description: "Small Harbours" },
    ]);
    receiveCount(ctx, {
      command_id: "cnt-1",
      order_id: order.id,
      lines: [{ isbn13: A, quantity: 7, title: "Small Harbours", price_cents: 2495, tax_class: "book" }],
    });
    closeOrderShort(ctx, order.id, { command_id: "cl-3", reason: "out_of_print" });
    expect(getOrder(ctx, order.id).status).toBe("closed");

    // Supplier sends an 810 invoice billing all 10 copies (including the 3 closed ones never received).
    ctx.sql.run(
      `INSERT INTO invoices (transaction_id, partner_id, invoice_number, invoice_date, currency, po_numbers, total_cents, residual_cents, match, received_at)
       VALUES ('tx_810', ?, 'INV-900', '2026-12-22', 'CAD', '["NL-5001"]', 24950, 0, 'matched', '2026-12-22T10:00:00Z')`,
      partner.id,
    );
    ctx.sql.run("INSERT INTO transaction_orders (order_id, transaction_id) VALUES (?, 'tx_810')", order.id);
    ctx.sql.run(
      `INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, invoiced, currency)
       VALUES (?, 'tx_810', 0, '810', ?, 10, 'CAD')`,
      order.id, A,
    );
    recomputeOrder(ctx, order.id);

    const billed = getOrder(ctx, order.id);
    expect(billed.status).toBe("invoiced");
    expect(billed.exceptions).toEqual([
      expect.objectContaining({ code: "INVOICED_CLOSED", isbn13: A, transaction_id: "tx_810" }),
    ]);
    expect(listInvoices(ctx).items[0]?.match).toBe("exceptions");
    expect(attention(ctx).items.some((i) => i.kind === "order_exceptions" && i.ref_id === order.id)).toBe(true);

    // 2 of the 3 closed copies turn up anyway and are counted as normal.
    receiveCount(ctx, {
      command_id: "cnt-late-2",
      order_id: order.id,
      lines: [{ isbn13: A, quantity: 2 }],
    });
    const afterTwo = getOrder(ctx, order.id);
    expect(afterTwo.lines[0]).toMatchObject({ ordered: 10, received: 9, closed: 3, closed_received: 2, outstanding: 0 });
    expect(afterTwo.exceptions.map((e) => e.code)).toEqual(["INVOICED_CLOSED"]);
    expect(afterTwo.exceptions[0]?.message).toContain("1 closed copy");

    // The last closed copy arrives too -> all 10 received, billing matches, status becomes complete.
    receiveCount(ctx, {
      command_id: "cnt-late-1",
      order_id: order.id,
      lines: [{ isbn13: A, quantity: 1 }],
    });
    const afterAll = getOrder(ctx, order.id);
    expect(afterAll.status).toBe("complete");
    expect(afterAll.lines[0]).toMatchObject({ ordered: 10, received: 10, closed: 3, closed_received: 3, outstanding: 0 });
    expect(afterAll.exceptions).toEqual([]);
    expect(listInvoices(ctx).items[0]?.match).toBe("matched");
  });

  it("flags an invoice for closed copies even when nothing was counted and an 856 claimed they shipped", async () => {
    const { ctx, partner, order } = await sentOrder([
      { isbn13: A, qty: 5, unit_price_cents: 2495, description: "Small Harbours" },
    ]);
    closeOrderShort(ctx, order.id, { command_id: "cl-all", reason: "cancelled_by_us" });

    ctx.sql.run(
      `INSERT INTO invoices (transaction_id, partner_id, invoice_number, invoice_date, currency, po_numbers, total_cents, residual_cents, match, received_at)
       VALUES ('tx_810', ?, 'INV-901', '2026-12-22', 'CAD', '["NL-5001"]', 12475, 0, 'matched', '2026-12-22T10:00:00Z')`,
      partner.id,
    );
    ctx.sql.run("INSERT INTO transaction_orders (order_id, transaction_id) VALUES (?, 'tx_810')", order.id);
    ctx.sql.run(
      `INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipped) VALUES (?, 'tx_856', 0, '856', ?, 5)`,
      order.id, A,
    );
    ctx.sql.run(
      `INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, invoiced, currency) VALUES (?, 'tx_810', 0, '810', ?, 5, 'CAD')`,
      order.id, A,
    );
    recomputeOrder(ctx, order.id);

    const detail = getOrder(ctx, order.id);
    expect(detail.status).toBe("invoiced");
    expect(detail.exceptions.map((e) => e.code)).toEqual(["INVOICED_CLOSED"]);
    expect(listInvoices(ctx).items[0]?.match).toBe("exceptions");
  });

  it("reopens a close with an audit record, is idempotent on repeat, and prevents concurrent double-close/reopen", async () => {
    const { ctx, order } = await sentOrder([
      { isbn13: A, qty: 5, unit_price_cents: 2495, description: "Small Harbours" },
    ]);
    Object.assign(ctx, { actor: { id: "st_1", name: "Alex Staff", role: "associate" } });

    const first = closeOrderShort(ctx, order.id, { command_id: "cl-same", reason: "out_of_print" });
    expect(first.status).toBe("recorded");

    // Repeating with the same command_id is idempotent.
    const replay = closeOrderShort(ctx, order.id, { command_id: "cl-same", reason: "out_of_print" });
    expect(replay.status).toBe("already_recorded");
    expect(replay.closure.id).toBe(first.closure.id);

    // Reusing the command_id with a different body is refused.
    expect(() => closeOrderShort(ctx, order.id, { command_id: "cl-same", reason: "cancelled_by_us" })).toThrow(/already used/i);

    // A second person closing the same order at the same time (new command_id) is refused cleanly.
    expect(() => closeOrderShort(ctx, order.id, { command_id: "cl-second", reason: "out_of_print" })).toThrow(/no open copies/i);

    // Undo the close (reopen).
    const reopened = reopenOrderShort(ctx, order.id, { command_id: "ro-1", note: "Closed the wrong PO" });
    expect(reopened.status).toBe("recorded");
    expect(reopened.closure).toMatchObject({
      kind: "reopen",
      reason: "reopened",
      note: "Closed the wrong PO",
      unit_count: 5,
      actor_id: "st_1",
      actor_name: "Alex Staff",
    });
    expect(reopened.order.status).toBe("sent");
    expect(reopened.order.closed_units).toBe(0);
    expect(reopened.order.closures).toHaveLength(2);
    expect(lookupIsbn(ctx, A).on_order).toBe(5);
    expect(listOpenOrders(ctx).items.map((o) => o.id)).toEqual([order.id]);

    // Repeat reopen is idempotent; concurrent second reopen is refused cleanly.
    const reopenReplay = reopenOrderShort(ctx, order.id, { command_id: "ro-1", note: "Closed the wrong PO" });
    expect(reopenReplay.status).toBe("already_recorded");
    expect(() => reopenOrderShort(ctx, order.id, { command_id: "ro-2" })).toThrow(/no closed copies/i);
  });

  it("refuses closing draft, frozen or rejected orders, and lets an associate close and reopen over HTTP", async () => {
    const { ctx, partner } = await sentOrder();
    const { sign_in_key: associateKey } = await createStaff(ctx, {
      name: "Sam Clerk", email: "sam@example.com", role: "associate",
    });

    const draft = createOrder(ctx, {
      partner_id: partner.id, po_number: "NL-DRAFT",
      lines: [{ isbn13: A, qty: 2, unit_price_cents: 2000, description: "Small Harbours" }],
    });
    expect(() => closeOrderShort(ctx, draft.id, { command_id: "cl-draft", reason: "cancelled_by_us" })).toThrow(/draft/i);

    await freezeOrders(ctx, { partner_id: partner.id, order_ids: [draft.id] });
    expect(() => closeOrderShort(ctx, draft.id, { command_id: "cl-frozen", reason: "cancelled_by_us" })).toThrow(/not been sent/i);

    const live = createOrder(ctx, {
      partner_id: partner.id, po_number: "NL-LIVE",
      lines: [{ isbn13: A, qty: 3, unit_price_cents: 2000, description: "Small Harbours" }],
    });
    ctx.sql.run("UPDATE orders SET status = 'sent' WHERE id = ?", live.id);

    // Unauthenticated is refused.
    const unauth = await handleTenant(ctx, new Request(`https://store.test/api/edi/orders/${live.id}/close`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command_id: "cl-unauth", reason: "out_of_print" }),
    }));
    expect(unauth.status).toBe(401);

    // Associate can close and reopen via API.
    const closeRes = await handleTenant(ctx, new Request(`https://store.test/api/edi/orders/${live.id}/close`, {
      method: "POST",
      headers: { authorization: `Bearer ${associateKey}`, "content-type": "application/json" },
      body: JSON.stringify({ command_id: "cl-assoc", reason: "out_of_print" }),
    }));
    expect(closeRes.status).toBe(201);
    const closeBody = await closeRes.json() as { closure: { actor_name: string }; order: { status: string } };
    expect(closeBody.closure.actor_name).toBe("Sam Clerk");
    expect(closeBody.order.status).toBe("closed");

    // Replay returns 200.
    const replayRes = await handleTenant(ctx, new Request(`https://store.test/api/edi/orders/${live.id}/close`, {
      method: "POST",
      headers: { authorization: `Bearer ${associateKey}`, "content-type": "application/json" },
      body: JSON.stringify({ command_id: "cl-assoc", reason: "out_of_print" }),
    }));
    expect(replayRes.status).toBe(200);

    // Associate can reopen via API.
    const reopenRes = await handleTenant(ctx, new Request(`https://store.test/api/edi/orders/${live.id}/reopen-short`, {
      method: "POST",
      headers: { authorization: `Bearer ${associateKey}`, "content-type": "application/json" },
      body: JSON.stringify({ command_id: "ro-assoc", note: "Back in print" }),
    }));
    expect(reopenRes.status).toBe(201);
    const reopenBody = await reopenRes.json() as { order: { status: string } };
    expect(reopenBody.order.status).toBe("sent");

    // Admin HTML form POST: single-line close and reopen, plus validation redirect when note is missing for "other".
    const signInRes = await handleTenant(ctx, new Request("https://store.test/admin/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://store.test" },
      body: new URLSearchParams({ key: associateKey }).toString(),
    }));
    const cookie = (signInRes.headers.get("set-cookie") ?? "").split(";")[0]!;

    const badOther = await handleTenant(ctx, new Request(`https://store.test/admin/edi/orders/${live.id}/close`, {
      method: "POST",
      headers: { cookie, origin: "https://store.test", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ command_id: "cl-form-bad", reason: "other", line_isbn: A, quantity: "1" }).toString(),
    }));
    expect(badOther.status).toBe(303);
    expect(badOther.headers.get("location")).toBe(`/admin/edi/orders/${live.id}`);
    expect(decodeURIComponent(badOther.headers.get("set-cookie") ?? "")).toContain("note");

    const formClose = await handleTenant(ctx, new Request(`https://store.test/admin/edi/orders/${live.id}/close`, {
      method: "POST",
      headers: { cookie, origin: "https://store.test", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ command_id: "cl-form-1", reason: "ordered_elsewhere", line_isbn: A, quantity: "2", note: "Bought from local jobber" }).toString(),
    }));
    expect(formClose.status).toBe(303);
    expect(getOrder(ctx, live.id).lines[0]).toMatchObject({ closed: 2, outstanding: 1 });

    const formReopen = await handleTenant(ctx, new Request(`https://store.test/admin/edi/orders/${live.id}/reopen-short`, {
      method: "POST",
      headers: { cookie, origin: "https://store.test", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ command_id: "ro-form-1", line_isbn: A, note: "Supplier found copies" }).toString(),
    }));
    expect(formReopen.status).toBe(303);
    expect(getOrder(ctx, live.id).lines[0]).toMatchObject({ closed: 0, outstanding: 3 });

    // Typing a quantity while "All remaining open copies" is selected is refused instead of silently closing all.
    const badQtyAll = await handleTenant(ctx, new Request(`https://store.test/admin/edi/orders/${live.id}/close`, {
      method: "POST",
      headers: { cookie, origin: "https://store.test", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ command_id: "cl-form-qty-all", reason: "out_of_print", line_isbn: "", quantity: "1" }).toString(),
    }));
    expect(badQtyAll.status).toBe(303);
    expect(decodeURIComponent(badQtyAll.headers.get("set-cookie") ?? "")).toContain("specific title");
    expect(getOrder(ctx, live.id).closed_units).toBe(0);
  });

  it("keeps overdue warnings for remaining confirmed copies after closing supplier-cancelled copies", async () => {
    const { ctx, order } = await sentOrder([
      { isbn13: A, qty: 5, unit_price_cents: 2495, description: "Small Harbours" },
    ]);
    ctx.sql.run(
      `INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipping, cancelled)
       VALUES (?, 'tx_855', 0, '855', ?, 3, 2)`,
      order.id, A,
    );
    recomputeOrder(ctx, order.id);
    receiveCount(ctx, {
      command_id: "cnt-1",
      order_id: order.id,
      lines: [{ isbn13: A, quantity: 1, title: "Small Harbours", price_cents: 2495, tax_class: "book" }],
    });
    closeOrderShort(ctx, order.id, { command_id: "cl-sc", reason: "cancelled_by_supplier", mode: "supplier_cancelled" });

    const old = new Date(ctx.now().getTime() - 20 * 86_400_000).toISOString();
    ctx.sql.run("UPDATE orders SET updated_at = ? WHERE id = ?", old, order.id);
    expect(attention(ctx).items.some((i) => i.kind === "delivery_overdue" && i.ref_id === order.id)).toBe(true);
  });

  it("marks an order rejected even after a partial close, refuses further closes, and clears closures on reopenRejected", async () => {
    const { ctx, order } = await sentOrder([
      { isbn13: A, qty: 5, unit_price_cents: 2495, description: "Small Harbours" },
    ]);
    closeOrderShort(ctx, order.id, { command_id: "cl-1", reason: "cancelled_by_us", lines: [{ isbn13: A, quantity: 1 }] });
    ctx.sql.run("UPDATE orders SET ack_result = 'rejected' WHERE id = ?", order.id);
    recomputeOrder(ctx, order.id);

    expect(getOrder(ctx, order.id).status).toBe("rejected");
    expect(listOpenOrders(ctx).items).toEqual([]);
    expect(lookupIsbn(ctx, A).on_order).toBe(0);
    expect(() => closeOrderShort(ctx, order.id, { command_id: "cl-2", reason: "cancelled_by_us" })).toThrow(/rejected/i);

    const draft = reopenRejected(ctx, order.id);
    expect(draft.status).toBe("draft");
    expect(draft.closed_units).toBe(0);
  });

  it("handles substituted copies cleanly when closing and when closed copies arrive anyway", async () => {
    const { ctx, order } = await sentOrder([
      { isbn13: A, qty: 5, unit_price_cents: 2495, description: "Small Harbours" },
    ]);
    ctx.sql.run(
      `INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipping, substituted)
       VALUES (?, 'tx_855', 0, '855', ?, 4, 1)`,
      order.id, A,
    );
    recomputeOrder(ctx, order.id);

    // Case A: close 1 of A, then count 4 of A -> stays closed (NOT complete), so replacement can still be counted.
    closeOrderShort(ctx, order.id, { command_id: "cl-sub-1", reason: "out_of_print", lines: [{ isbn13: A, quantity: 1 }] });
    receiveCount(ctx, {
      command_id: "cnt-sub-4",
      order_id: order.id,
      lines: [{ isbn13: A, quantity: 4, title: "Small Harbours", price_cents: 2495, tax_class: "book" }],
    });
    expect(getOrder(ctx, order.id).status).toBe("closed");

    // Counting the replacement edition is still allowed on a closed order and completes it.
    receiveCount(ctx, {
      command_id: "cnt-sub-rep",
      order_id: order.id,
      lines: [{ isbn13: B, quantity: 1, title: "Replacement Edition", price_cents: 2495, tax_class: "book" }],
    });
    expect(getOrder(ctx, order.id).status).toBe("complete");

    // Case B: count all 4 original copies, then close the unarrived substitute.
    const { ctx: ctx2, order: order2 } = await sentOrder([
      { isbn13: A, qty: 5, unit_price_cents: 2495, description: "Small Harbours" },
    ]);
    ctx2.sql.run(
      `INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipping, substituted)
       VALUES (?, 'tx_855', 0, '855', ?, 4, 1)`,
      order2.id, A,
    );
    recomputeOrder(ctx2, order2.id);
    receiveCount(ctx2, {
      command_id: "cnt-4",
      order_id: order2.id,
      lines: [{ isbn13: A, quantity: 4, title: "Small Harbours", price_cents: 2495, tax_class: "book" }],
    });
    expect(getOrder(ctx2, order2.id).lines[0]?.outstanding).toBe(1);
    const closedSub = closeOrderShort(ctx2, order2.id, { command_id: "cl-sub-only", reason: "cancelled_by_us" });
    expect(closedSub.closure.unit_count).toBe(1);
    expect(closedSub.order.status).toBe("closed");
    expect(listOpenOrders(ctx2).items).toEqual([]);
    // The closed copy was the substitute, so no closed copy of the ordered book has arrived.
    expect(closedSub.order.lines[0]).toMatchObject({ closed: 1, closed_received: 0 });
    // A bill for all 5 is one more than was counted, not a bill for a closed copy of this book.
    ctx2.sql.run("INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, invoiced, currency) VALUES (?, 'tx_810', 0, '810', ?, 5, 'CAD')", order2.id, A);
    recomputeOrder(ctx2, order2.id);
    const codes = getOrder(ctx2, order2.id).exceptions.map((e) => e.code);
    expect(codes).toContain("INVOICED_OVER_SHIPPED");
    expect(codes).not.toContain("INVOICED_CLOSED");
  });

  it("shows and closes the substitute still awaited on the line whose named replacement has not arrived", async () => {
    const { ctx, order } = await sentOrder([{ isbn13: A, qty: 1, unit_price_cents: 2495, description: "One" }, { isbn13: B, qty: 1, unit_price_cents: 2495, description: "Two" }]);
    for (const [ordinal, isbn13, named] of [[0, A, "9780000000033"], [1, B, "9780000000040"]] as const)
      ctx.sql.run(
        `INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, substituted, substitute_isbns)
         VALUES (?, 'tx_855', ?, '855', ?, 1, ?)`,
        order.id, ordinal, isbn13, named,
      );
    recomputeOrder(ctx, order.id);
    receiveCount(ctx, { command_id: "cnt-rep", order_id: order.id, lines: [{ isbn13: "9780000000033", quantity: 1, title: "Replacement", price_cents: 2495, tax_class: "book" }] });

    expect(getOrder(ctx, order.id).lines.map((line) => line.outstanding)).toEqual([0, 1]);
    const { closure } = closeOrderShort(ctx, order.id, { command_id: "cl-named", reason: "out_of_print" });
    expect(closure.lines).toEqual([{ isbn13: B, quantity: 1 }]);
  });

  it("counts one substitution once for a book on two lines, on the order, the receiving list and close short", async () => {
    const { ctx, order } = await sentOrder([
      { isbn13: A, qty: 1, unit_price_cents: 2495, description: "One" }, { isbn13: B, qty: 1, unit_price_cents: 2495, description: "Two" },
    ]);
    // New orders take one line per ISBN; stored ones may still have two.
    ctx.sql.run("UPDATE order_lines SET isbn13 = ? WHERE order_id = ? AND line_no = 2", A, order.id);
    ctx.sql.run(
      `INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipping, substituted)
       VALUES (?, 'tx_855', 0, '855', ?, 1, 1)`,
      order.id, A,
    );
    recomputeOrder(ctx, order.id);
    const outstanding = () => getOrder(ctx, order.id).lines.map((line) => line.outstanding);

    expect(outstanding()).toEqual([1, 1]);
    expect(listOpenOrders(ctx).items[0]!.outstanding).toBe(2);
    receiveCount(ctx, { command_id: "cnt-rep", order_id: order.id, lines: [{ isbn13: "9780000000033", quantity: 1, title: "Replacement", price_cents: 2495, tax_class: "book" }] });
    expect(outstanding()).toEqual([0, 1]);
    expect(listOpenOrders(ctx).items[0]!.outstanding).toBe(1);
    expect(closeOrderShort(ctx, order.id, { command_id: "cl-dup", reason: "out_of_print" }).closure.unit_count).toBe(1);
  });

  it("caps the billed-for-closed exception count at the number of unreceived closed copies", async () => {
    const { ctx, partner, order } = await sentOrder([
      { isbn13: A, qty: 5, unit_price_cents: 2495, description: "Small Harbours" },
    ]);
    closeOrderShort(ctx, order.id, { command_id: "cl-cap", reason: "out_of_print", lines: [{ isbn13: A, quantity: 1 }] });
    receiveCount(ctx, {
      command_id: "cnt-cap",
      order_id: order.id,
      lines: [{ isbn13: A, quantity: 4, title: "Small Harbours", price_cents: 2495, tax_class: "book" }],
    });
    ctx.sql.run(
      `INSERT INTO invoices (transaction_id, partner_id, invoice_number, invoice_date, currency, po_numbers, total_cents, residual_cents, match, received_at)
       VALUES ('tx_810', ?, 'INV-909', '2026-12-22', 'CAD', '["NL-5001"]', 19960, 0, 'matched', '2026-12-22T10:00:00Z')`,
      partner.id,
    );
    ctx.sql.run("INSERT INTO transaction_orders (order_id, transaction_id) VALUES (?, 'tx_810')", order.id);
    ctx.sql.run(
      `INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, invoiced, currency)
       VALUES (?, 'tx_810', 0, '810', ?, 8, 'CAD')`,
      order.id, A,
    );
    recomputeOrder(ctx, order.id);

    const billed = getOrder(ctx, order.id);
    expect(billed.exceptions).toEqual([
      expect.objectContaining({ code: "INVOICED_CLOSED" }),
    ]);
    expect(billed.exceptions[0]?.message).toContain("including 1 closed copy that was never received");
    expect(billed.exceptions[0]?.message).toContain("3 other billed copies have not been counted: do not pay");
  });

  it("still chases a replacement edition that shipped and has not been counted", async () => {
    const { ctx, order } = await sentOrder([{ isbn13: A, qty: 5, unit_price_cents: 2495, description: "Small Harbours" }]);
    ctx.sql.run(
      `INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipping, substituted)
       VALUES (?, 'tx_855', 0, '855', ?, 4, 1)`,
      order.id, A,
    );
    ctx.sql.run(
      `INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipped)
       VALUES (?, 'tx_856', 0, '856', ?, 4)`,
      order.id, A,
    );
    ctx.sql.run("INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipped) VALUES (?, 'tx_856', 1, '856', ?, 1)", order.id, B);
    recomputeOrder(ctx, order.id);
    receiveCount(ctx, { command_id: "cnt-4", order_id: order.id, lines: [{ isbn13: A, quantity: 4, title: "Small Harbours", price_cents: 2495, tax_class: "book" }] });
    ctx.at("2027-01-10T15:00:00.000Z");

    expect(attention(ctx).items.some((i) => i.kind === "delivery_overdue" && i.ref_id === order.id)).toBe(true);
  });

  it("closes an order whose file was rejected once the supplier has sent a shipping notice", async () => {
    const { ctx, order } = await sentOrder();
    ctx.sql.run("UPDATE orders SET ack_result = 'rejected' WHERE id = ?", order.id);
    ctx.sql.run("INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipped) VALUES (?, 'tx_856', 0, '856', ?, 10)", order.id, A);
    recomputeOrder(ctx, order.id);

    expect(closeOrderShort(ctx, order.id, { command_id: "cl-997", reason: "cancelled_by_us" }).closure.unit_count).toBe(10);
  });

  it("holds a bill for closed substitutes when nothing was counted", async () => {
    const { ctx, order } = await sentOrder([{ isbn13: A, qty: 5, unit_price_cents: 2495, description: "Small Harbours" }]);
    ctx.sql.run("INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, substituted) VALUES (?, 'tx_855', 0, '855', ?, 5)", order.id, A);
    recomputeOrder(ctx, order.id);
    closeOrderShort(ctx, order.id, { command_id: "cl-subs", reason: "cancelled_by_us" });
    ctx.sql.run("INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipped) VALUES (?, 'tx_856', 0, '856', ?, 5)", order.id, A);
    ctx.sql.run("INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, invoiced, currency) VALUES (?, 'tx_810', 0, '810', ?, 5, 'CAD')", order.id, A);
    recomputeOrder(ctx, order.id);

    expect(getOrder(ctx, order.id).exceptions).toContainEqual(expect.objectContaining({ code: "INVOICED_OVER_SHIPPED", transaction_id: "tx_810" }));
  });

  it("puts a closed, rejected and reopened order back on the way once it is sent again", async () => {
    const { ctx, order } = await sentOrder();
    closeOrderShort(ctx, order.id, { command_id: "cl-all", reason: "cancelled_by_us" });
    ctx.sql.run("UPDATE orders SET ack_result = 'rejected' WHERE id = ?", order.id);
    recomputeOrder(ctx, order.id);
    reopenRejected(ctx, order.id);
    ctx.sql.run("UPDATE orders SET status = 'sent' WHERE id = ?", order.id);

    expect(listOpenOrders(ctx).items.map((o) => o.id)).toEqual([order.id]);
    expect(lookupIsbn(ctx, A).on_order).toBe(10);
  });

  it("gives a re-shown count form its own id for closing supplier-cancelled copies", async () => {
    const { ctx, order } = await sentOrder();
    ctx.sql.run("INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipping, cancelled) VALUES (?, 'tx_855', 0, '855', ?, 7, 3)", order.id, A);
    recomputeOrder(ctx, order.id);
    const { sign_in_key } = await createStaff(ctx, { name: "Sam Clerk", email: "sam@example.com", role: "associate" });
    const form = (path: string, cookie: string, body: Record<string, string>) => handleTenant(ctx, new Request(`https://store.test${path}`, {
      method: "POST",
      headers: { cookie, origin: "https://store.test", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body).toString(),
    }));
    const session = ((await form("/admin/login", "", { key: sign_in_key })).headers.get("set-cookie") ?? "").split(";")[0]!;
    const refused = await form("/admin/receiving", session, { command_id: "count-bad", order_id: order.id });
    expect(refused.status).toBe(422);
    const html = await refused.text();

    expect(html).toContain('name="mode" value="supplier_cancelled"');
    expect(html).not.toContain(`value="sc-${order.id}"`);
  });

  it("refuses to close more copies than are open", async () => {
    const { ctx, order } = await sentOrder([{ isbn13: A, qty: 5, unit_price_cents: 2495, description: "Small Harbours" }]);

    expect(() => closeOrderShort(ctx, order.id, {
      command_id: "cl-over",
      reason: "cancelled_by_us",
      lines: [{ isbn13: A, quantity: 6 }],
    })).toThrow(expect.objectContaining({ code: "quantity_changed" }));
  });

  it("refuses to reopen more copies than are closed", async () => {
    const { ctx, order } = await sentOrder([{ isbn13: A, qty: 5, unit_price_cents: 2495, description: "Small Harbours" }]);
    closeOrderShort(ctx, order.id, {
      command_id: "cl-part",
      reason: "cancelled_by_us",
      lines: [{ isbn13: A, quantity: 2 }],
    });

    expect(() => reopenOrderShort(ctx, order.id, {
      command_id: "re-over",
      lines: [{ isbn13: A, quantity: 3 }],
    })).toThrow(expect.objectContaining({ code: "quantity_changed" }));
  });
});
