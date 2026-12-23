import { describe, expect, it } from "vitest";
import { writeSetting } from "../src/db/store.ts";
import { getSendHold, placeSendHold, releaseSendHold } from "../src/edi/holds.ts";
import { createOrder, deleteOrder, getOrder, reopenRejected, updateOrder } from "../src/edi/orders.ts";
import { cancelOutbound, freezeOrders, getOutbound, markDelivered, resolveUnknown } from "../src/edi/outbound.ts";
import { activatePartner, createPartner } from "../src/edi/partners.ts";
import { testTenant } from "./support/tenant.ts";

async function setup() {
  const ctx = testTenant();
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
    province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
  });
  const partner = await createPartner(ctx, { name: "Maple Book Distribution", san: "2000024",
    environment: "sandbox", transport: { kind: "manual" }
  });
  let n = 0;
  const draft = () => createOrder(ctx, {
    partner_id: partner.id, po_number: `PO-${++n}`,
    lines: [{ isbn13: "9780000000002", qty: 1, unit_price_cents: 1000 }]
  }).id;
  const send = (ids: string[], more: object = {}) =>
    freezeOrders(ctx, { partner_id: partner.id, order_ids: ids, ...more });
  const freeze = async () => (await send([draft()]))[0]!;
  /** A restore that the owner settles by saying the supplier last received `last`. */
  const restore = (last: number) => {
    placeSendHold(ctx, { reason: "restore", note: "Restored" });
    releaseSendHold(ctx, { last_control_numbers: { [partner.id]: last } });
  };
  return { ctx, partner, draft, send, freeze, restore };
}
const throws = (run: () => unknown, expected: object) => expect(run).toThrow(expect.objectContaining(expected));

describe("send holds", () => {
  it("are placed and released, and a restore hold stays until the owner releases it", async () => {
    const { ctx, partner } = await setup();
    placeSendHold(ctx, { reason: "operator", note: "Stocktake" });
    expect(getSendHold(ctx)).toEqual({ reason: "operator", note: "Stocktake", since: "2026-12-21T15:00:00.000Z" });
    releaseSendHold(ctx);
    expect(getSendHold(ctx)).toBeNull();

    placeSendHold(ctx, { reason: "restore", note: "Restored" });
    placeSendHold(ctx, { reason: "operator", note: "Pause" });
    const manager = { ...ctx, actor: { ...ctx.actor!, role: "manager" as const } };
    throws(() => releaseSendHold(manager, { last_control_numbers: { [partner.id]: 0 } }), { status: 403 });
    expect(getSendHold(ctx)?.reason).toBe("restore");
  });
});

describe("release after a restore", () => {
  it("needs every partner's last control number, and numbers continue past it", async () => {
    const { ctx, partner, freeze, restore } = await setup();
    await freeze();
    placeSendHold(ctx, { reason: "restore", note: "Restored" });
    await expect(freeze()).rejects.toMatchObject({ code: "restore_hold" });
    throws(() => releaseSendHold(ctx), { status: 422,
      fields: { [`last_control_numbers.${partner.id}`]: expect.any(String) }
    });
    expect(getSendHold(ctx)?.reason).toBe("restore");
    restore(40);
    const next = await freeze();
    expect([next.isa13, next.gs06]).toEqual([41, 41]);
    restore(0);
    expect((await freeze()).isa13).toBe(42);
  });

  it(
    "questions files the supplier may already have, and lets none be cancelled or marked under a restore hold",
    async () => {
    const { ctx, partner, freeze, restore } = await setup();
    activatePartner(ctx, partner.id);
    const [first, second] = [await freeze(), await freeze()];
    placeSendHold(ctx, { reason: "restore", note: "Restored" });
    throws(() => cancelOutbound(ctx, second.id), { code: "restore_hold" });
    restore(1);
    expect([getOutbound(ctx, first.id).status, getOutbound(ctx, second.id).status]).toEqual(["unknown", "frozen"]);
    resolveUnknown(ctx, first.id, "resend", { confirm_not_received: true });
    throws(() => cancelOutbound(ctx, first.id), { code: "may_have_arrived" });
    placeSendHold(ctx, { reason: "restore", note: "Restored again" });
    throws(() => markDelivered(ctx, first.id), { code: "restore_hold" });
    },
  );

  it("numbers nothing when a restore is settled while the file is prepared", async () => {
    const { ctx, draft, send, restore } = await setup();
    const id = draft();
    const preparing = send([id]);
    restore(50);
    await expect(preparing).rejects.toMatchObject({ code: "changed" });
    expect(getOrder(ctx, id).status).toBe("draft");
  });
});

describe("orders that may be in files the backup lacks", () => {
  it("are not prepared until confirmed, while later orders are", async () => {
    const { ctx, draft, send, restore } = await setup();
    const a = draft();
    restore(3);
    const later = draft();
    await expect(send([a, later])).rejects.toMatchObject({
      code: "may_have_been_sent", message: expect.stringContaining("PO PO-1 may have")
    });
    expect(getOrder(ctx, a)).toMatchObject({ status: "draft", may_have_been_sent: true });
    expect((await send([later]))[0]!.isa13).toBe(4);
    await send([a], { confirm_not_received: true });
    cancelOutbound(ctx, getOrder(ctx, a).outbound_id!);
    expect(await send([a])).toHaveLength(1);
  });

  it("are asked about again before their old file is resent", async () => {
    const { ctx, partner, freeze, restore } = await setup();
    activatePartner(ctx, partner.id);
    const file = await freeze();
    restore(2);
    throws(() => resolveUnknown(ctx, file.id, "resend"), { code: "may_have_been_sent" });
    expect(resolveUnknown(ctx, file.id, "resend", { confirm_not_received: true }).status).toBe("manual");
  });

  it("stay in question through a second restore, including rejected ones reopened later", async () => {
    const { ctx, draft, send, restore } = await setup();
    const [a, rejected] = [draft(), draft()];
    ctx.sql.run("UPDATE orders SET status = 'rejected' WHERE id = ?", rejected);
    restore(2);
    draft();
    restore(5);
    await expect(send([a])).rejects.toMatchObject({ code: "may_have_been_sent" });
    reopenRejected(ctx, rejected);
    await expect(send([rejected])).rejects.toMatchObject({ code: "may_have_been_sent" });
  });

  it("cannot be deleted or moved to another supplier before the release has listed them", async () => {
    const { ctx, partner, draft } = await setup();
    const a = draft();
    const other = await createPartner(ctx, { name: "Other", san: "1697978",
      environment: "sandbox", transport: { kind: "manual" }
    });
    placeSendHold(ctx, { reason: "restore", note: "Restored" });
    throws(() => deleteOrder(ctx, a), { code: "restore_hold" });
    throws(() => updateOrder(ctx, a, { partner_id: other.id }), { code: "restore_hold" });
    releaseSendHold(ctx, { last_control_numbers: { [partner.id]: 1, [other.id]: 0 } });
    updateOrder(ctx, a, { partner_id: other.id });
    await expect(freezeOrders(ctx, { partner_id: other.id, order_ids: [a] }))
      .rejects.toMatchObject({ code: "may_have_been_sent" });
  });
});
