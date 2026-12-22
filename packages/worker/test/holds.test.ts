import { describe, expect, it } from "vitest";
import { writeSetting } from "../src/db/store.ts";
import { getSendHold, placeSendHold, releaseSendHold } from "../src/edi/holds.ts";
import { createOrder } from "../src/edi/orders.ts";
import { freezeOrders, getOutbound } from "../src/edi/outbound.ts";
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
