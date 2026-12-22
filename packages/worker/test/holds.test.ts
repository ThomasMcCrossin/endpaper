import { describe, expect, it } from "vitest";
import { buildBackup, restoreBackup } from "../src/backup.ts";
import { writeSetting } from "../src/db/store.ts";
import { getSendHold, placeSendHold, releaseSendHold } from "../src/edi/holds.ts";
import { createOrder, deleteOrder, getOrder, listOrders, reopenRejected, updateOrder } from "../src/edi/orders.ts";
import { cancelOutbound, freezeOrders, getOutbound, resolveUnknown } from "../src/edi/outbound.ts";
import { activatePartner, createPartner } from "../src/edi/partners.ts";
import { testTenant } from "./support/tenant.ts";

async function setup() {
  const ctx = testTenant();
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
    province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
  });
  const partner = await createPartner(ctx, { name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: "manual" } });
  let n = 0;
  const freeze = async () => {
    const order = createOrder(ctx, { partner_id: partner.id, po_number: `PO-${++n}`, lines: [{ isbn13: "9780000000002", qty: 1, unit_price_cents: 1000 }] });
    return (await freezeOrders(ctx, { partner_id: partner.id, order_ids: [order.id] }))[0]!;
  };
  return { ctx, partner, freeze };
}
const throws = (run: () => unknown, expected: object) => expect(run).toThrow(expect.objectContaining(expected));

describe("send hold", () => {
  it("is placed and released", async () => {
    const { ctx } = await setup();
    expect(getSendHold(ctx)).toBeNull();
    expect(placeSendHold(ctx, { reason: "operator", note: "Stocktake" })).toEqual({ reason: "operator", note: "Stocktake", since: "2026-12-21T15:00:00.000Z" });
    releaseSendHold(ctx);
    expect(getSendHold(ctx)).toBeNull();
    throws(() => placeSendHold(ctx, { reason: "other", note: "" }), { status: 422 });
  });

  it("does not let an operator hold replace a restore hold", async () => {
    const { ctx } = await setup();
    placeSendHold(ctx, { reason: "restore", note: "Restored" });
    expect(placeSendHold(ctx, { reason: "operator", note: "Pause" }).reason).toBe("restore");
  });

  it("needs every used partner's last control number after a restore, and numbers past it", async () => {
    const { ctx, partner, freeze } = await setup();
    await freeze();
    placeSendHold(ctx, { reason: "restore", note: "Restored from backup" });
    throws(() => releaseSendHold(ctx), { status: 422, fields: { [`last_control_numbers.${partner.id}`]: expect.stringContaining("Maple") } });
    throws(() => releaseSendHold(ctx, { last_control_numbers: { [partner.id]: 40, tp_missing: 1 } }), { status: 422 });
    expect(getSendHold(ctx)?.reason).toBe("restore");
    releaseSendHold(ctx, { last_control_numbers: { [partner.id]: 40 } });
    expect(getSendHold(ctx)).toBeNull();
    const next = await freeze();
    expect([next.isa13, next.gs06]).toEqual([41, 41]);
  });

  it("never moves a counter back", async () => {
    const { ctx, partner, freeze } = await setup();
    await freeze();
    await freeze();
    placeSendHold(ctx, { reason: "restore", note: "Restored" });
    releaseSendHold(ctx, { last_control_numbers: { [partner.id]: 0 } });
    expect((await freeze()).isa13).toBe(3);
  });

  it("asks about files the partner may already have, and leaves later ones alone", async () => {
    const { ctx, partner, freeze } = await setup();
    const [first, second, third] = [await freeze(), await freeze(), await freeze()];
    placeSendHold(ctx, { reason: "restore", note: "Restored" });
    await expect(freeze()).rejects.toMatchObject({ code: "restore_hold" });
    releaseSendHold(ctx, { last_control_numbers: { [partner.id]: 2 } });
    expect([first, second, third].map((row) => getOutbound(ctx, row!.id).status)).toEqual(["unknown", "unknown", "frozen"]);
    expect(getOutbound(ctx, first!.id).last_error).toContain("before the restore");
    // Sending it again does not prove the supplier never had it.
    activatePartner(ctx, partner.id);
    resolveUnknown(ctx, first!.id, "resend");
    throws(() => cancelOutbound(ctx, first!.id), { code: "may_have_arrived" });
  });

  it("asks about an active partner even when the backup shows nothing sent", async () => {
    const { ctx, partner } = await setup();
    activatePartner(ctx, partner.id);
    placeSendHold(ctx, { reason: "restore", note: "Restored" });
    throws(() => releaseSendHold(ctx), { status: 422 });
  });

  it("asks about a partner still in setup too, because it may have been switched on after the backup", async () => {
    const { ctx, partner } = await setup();
    placeSendHold(ctx, { reason: "restore", note: "Restored" });
    throws(() => releaseSendHold(ctx, {}), { status: 422 });
    releaseSendHold(ctx, { last_control_numbers: { [partner.id]: 0 } });
    expect(getSendHold(ctx)).toBeNull();
  });
});

describe("orders that may be in files the backup lacks", () => {
  async function restored() {
    const made = await setup();
    const { ctx, partner } = made;
    let n = 0;
    const draft = () => createOrder(ctx, { partner_id: partner.id, po_number: `D-${++n}`, lines: [{ isbn13: "9780000000002", qty: 1, unit_price_cents: 1000 }] }).id;
    const restore = (last: number) => {
      placeSendHold(ctx, { reason: "restore", note: "Restored" });
      const others = ctx.sql.all<{ id: string }>("SELECT id FROM partners").map(({ id }) => [id, 0]);
      releaseSendHold(ctx, { last_control_numbers: { ...Object.fromEntries(others), [partner.id]: last } });
    };
    const send = (ids: string[], more: object = {}, supplier = partner.id) => freezeOrders(ctx, { partner_id: supplier, order_ids: ids, ...more });
    const entries = () => ctx.sql.all<{ value: string }>("SELECT value FROM settings WHERE key >= 'edi.restore_missing:' AND key < 'edi.restore_missing;'")
      .map((row) => JSON.parse(row.value) as { missing: number; order_ids: string[] });
    return { ...made, draft, restore, send, entries };
  }

  it("are not prepared until confirmed, and only they are asked about", async () => {
    const { ctx, draft, restore, send, entries } = await restored();
    const [a, b] = [draft(), draft()];
    restore(3);
    const later = draft();
    await expect(send([a, later])).rejects.toMatchObject({
      status: 409, code: "may_have_been_sent", message: expect.stringMatching(/3 files.*PO D-1 may have been sent/),
    });
    await expect(send([a], { confirm_not_received: "yes" })).rejects.toMatchObject({ status: 422 });
    expect(getOrder(ctx, a)).toMatchObject({ status: "draft", may_have_been_sent: true });
    expect(listOrders(ctx, {}).items.map((order) => [order.id, order.may_have_been_sent])).toEqual([[later, false], [b, true], [a, true]]);
    // The refusal used up no control number.
    expect((await send([later]))[0]!.isa13).toBe(4);
    updateOrder(ctx, a, { backorder: "B" });
    await expect(send([a])).rejects.toMatchObject({ code: "may_have_been_sent" });
    await send([a], { confirm_not_received: true });
    expect(entries()).toEqual([{ missing: 3, order_ids: [b] }]);
    await send([b], { confirm_not_received: true });
    expect(entries()).toEqual([]);
  });

  it.each(["rejected", "sent", "frozen"] as const)("include an order the backup has as %s, which may have gone again since", async (status) => {
    const { ctx, partner, draft, restore, send } = await restored();
    activatePartner(ctx, partner.id);
    const a = draft();
    const [file] = await send([a]);
    if (status !== "frozen") ctx.sql.run("UPDATE orders SET status = ? WHERE id = ?", status, a);
    restore(2);
    if (status === "sent") ctx.sql.run("UPDATE orders SET status = 'rejected' WHERE id = ?", a); // its rejection is read again
    if (status !== "frozen") reopenRejected(ctx, a);
    else {
      // The order may have gone in another file since, so sending this one again asks too.
      throws(() => resolveUnknown(ctx, file!.id, "resend"), { code: "may_have_been_sent" });
      expect(getOutbound(ctx, file!.id).status).toBe("unknown");
      expect(resolveUnknown(ctx, file!.id, "resend", { confirm_not_received: true }).status).toBe("manual");
      // Answered for the order too, so it is not asked again.
      cancelOutbound(ctx, file!.id, { confirm_not_received: true });
      expect(await send([a])).toHaveLength(1);
      return;
    }
    await expect(send([a])).rejects.toMatchObject({ code: "may_have_been_sent" });
    expect(await send([a], { confirm_not_received: true })).toHaveLength(1);
  });

  it("records nothing when the backup lacks no file", async () => {
    const { draft, restore, send, entries } = await restored();
    const a = draft();
    await send([draft()]);
    restore(1);
    expect(entries()).toEqual([]);
    await send([a]);
  });

  it("keeps what is still in question through a second restore", async () => {
    const { draft, restore, send, entries } = await restored();
    const a = draft();
    restore(2);
    const b = draft();
    restore(5);
    expect(entries()).toEqual([{ missing: 5, order_ids: [a, b] }]);
    restore(5);
    expect(entries()).toEqual([{ missing: 5, order_ids: [a, b] }]);
    await expect(send([a])).rejects.toMatchObject({ code: "may_have_been_sent" });
  });

  it("stay in question when moved to another supplier, and so do deleted drafts", async () => {
    const { ctx, draft, restore, send, entries } = await restored();
    const [a, b] = [draft(), draft()];
    const other = await createPartner(ctx, { name: "Other", san: "1697978", environment: "sandbox", transport: { kind: "manual" } });
    restore(1);
    updateOrder(ctx, a, { partner_id: other.id });
    await expect(send([a], {}, other.id)).rejects.toMatchObject({ code: "may_have_been_sent", message: expect.stringContaining("Maple") });
    deleteOrder(ctx, b);
    await send([a], { confirm_not_received: true }, other.id);
    expect(entries()).toEqual([{ missing: 1, order_ids: [b] }]);
  });

  it("still ask about a deleted draft that the same backup brings back", async () => {
    const { ctx, draft, restore, send } = await restored();
    const [a, b] = [draft(), draft()];
    const { chunks } = await buildBackup(ctx);
    const again = async () => {
      await restoreBackup(ctx, chunks, { confirm: "Northern Leaf Books" });
      restore(1);
    };
    await again();
    deleteOrder(ctx, b);
    await send([a], { confirm_not_received: true });
    await again();
    expect(getOrder(ctx, b).status).toBe("draft");
    await expect(send([b])).rejects.toMatchObject({ code: "may_have_been_sent" });
  });

  it("cannot be deleted or moved to another supplier before the release has listed them", async () => {
    const { ctx, draft, restore } = await restored();
    const a = draft();
    const other = await createPartner(ctx, { name: "Other", san: "1697978", environment: "sandbox", transport: { kind: "manual" } });
    placeSendHold(ctx, { reason: "restore", note: "Restored" });
    throws(() => deleteOrder(ctx, a), { code: "restore_hold" });
    throws(() => updateOrder(ctx, a, { partner_id: other.id }), { code: "restore_hold" });
    expect(updateOrder(ctx, a, { backorder: "B" }).partner_id).not.toBe(other.id);
    restore(1);
    expect(getOrder(ctx, a).may_have_been_sent).toBe(true);
    deleteOrder(ctx, a);
    placeSendHold(ctx, { reason: "operator", note: "Stock count" });
    deleteOrder(ctx, draft()); // only a restore stops it
  });

  it("are checked again when a restore is released while the file is prepared", async () => {
    const { draft, restore, send } = await restored();
    const a = draft();
    const pending = send([a]);
    restore(2);
    await expect(pending).rejects.toMatchObject({ code: "changed" });
    await expect(send([a])).rejects.toMatchObject({ code: "may_have_been_sent" });
  });

  it("copes with thousands of drafts", async () => {
    const { ctx, partner, draft, restore, send, entries } = await restored();
    const a = draft();
    for (let i = 0; i < 3000; i += 1) {
      ctx.sql.run(
        "INSERT INTO orders (id, partner_id, po_number, order_date, currency, backorder, status, line_count, unit_count, created_at, updated_at) VALUES (?, ?, ?, '2026-12-21', 'CAD', 'O', 'draft', 0, 0, '', '')",
        ctx.id("po"), partner.id, `BULK-${i}`,
      );
    }
    restore(1);
    expect(entries()[0]!.order_ids).toHaveLength(3001);
    expect(JSON.stringify(entries()).length).toBeLessThan(200_000);
    await send([a], { confirm_not_received: true });
    expect(entries()[0]!.order_ids).toHaveLength(3000);
  });
});
