import { VirtualPartnerTransport } from "@endpaper/edi";
import { describe, expect, it } from "vitest";
import { readBytes, writeSetting } from "../src/db/store.ts";
import { attention, overview } from "../src/edi/attention.ts";
import { ingestFile } from "../src/edi/inbound.ts";
import { createOrder } from "../src/edi/orders.ts";
import { freezeOrders, releaseOutbound } from "../src/edi/outbound.ts";
import { activatePartner, createPartner } from "../src/edi/partners.ts";
import { testTenant } from "./support/tenant.ts";

async function setup() {
  const ctx = testTenant();
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
    province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
  });
  const { id } = await createPartner(ctx, { name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: "manual" }, auto_997: false });
  await activatePartner(ctx, id);
  const send = async (po_number: string) => {
    const order = createOrder(ctx, { partner_id: id, po_number, lines: [{ isbn13: "9780000000019", qty: 1, unit_price_cents: 1000 }] });
    const [out] = await freezeOrders(ctx, { partner_id: id, order_ids: [order.id] });
    releaseOutbound(ctx, out!.id);
    return { order: order.id, out: out!.id, bytes: readBytes(ctx.sql, out!.file_id) };
  };
  return { ctx, send };
}
const kinds = (ctx: Parameters<typeof attention>[0]) => attention(ctx).items.map((item) => item.kind);

describe("what needs a person", () => {
  it("is empty for a new store", () => {
    // testTenant fails any query that would scan a table that grows.
    expect(overview(testTenant())).toEqual({ hold: null, attention: [], attention_truncated: false, partners: [], recent_outbound: [], recent_inbound: [] });
  });

  it("lists a file to upload, then the missing receipt a day later", async () => {
    const { ctx, send } = await setup();
    const { out } = await send("PO-1");
    expect(attention(ctx).items).toMatchObject([{ kind: "manual_delivery", ref_id: out, partner_name: "Maple Book Distribution" }]);
    ctx.sql.run("UPDATE outbound SET status = 'sent', sent_at = ? WHERE id = ?", "2026-12-21T15:00:00.000Z", out);
    expect(kinds(ctx)).toEqual([]);
    ctx.at("2026-12-22T15:00:01.000Z");
    expect(attention(ctx).items).toMatchObject([{ kind: "ack_overdue", ref_id: out }]);
  });

  it("points a held document at its file and an owed receipt at itself", async () => {
    const { ctx, send } = await setup();
    const { bytes } = await send("PO-1");
    const practice = new VirtualPartnerTransport({ now: ctx.now });
    await practice.put({ filename: "850.edi", payload: bytes });
    const reply = (await practice.list()).find((object) => object.document_type === "855")!;
    const text = new TextDecoder().decode(await practice.get(reply.id)).replaceAll("PO-1", "PO-X");
    const file = await ingestFile(ctx, { bytes: new TextEncoder().encode(text), filename: "855.edi", source: "upload" });
    const due = ctx.sql.get<{ id: string }>("SELECT id FROM ack_obligations WHERE file_id = ?", file.file_id)!;
    expect(attention(ctx).items).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "document_held", ref_id: file.file_id }),
      expect.objectContaining({ kind: "ack_due", ref_id: due.id }),
    ]));
  });

  it("lists a mailbox that failed three checks in a row, while the supplier is active and has one", async () => {
    const { ctx } = await setup();
    const { id } = ctx.sql.get<{ id: string }>(`UPDATE partners SET transport = '{"kind":"virtual"}', last_error = 'Sign-in failed.' RETURNING id`)!;
    const down = (checks: number) => writeSetting(ctx, `edi.poll_down:${id}`, { checks, since: "2026-12-21T13:00:00.000Z" });
    down(2);
    expect(kinds(ctx)).toEqual([]);
    down(3);
    expect(attention(ctx).items).toEqual([{
      kind: "mailbox_failing", title: "The mailbox failed its last 3 checks", ref_id: id, partner_name: "Maple Book Distribution", since: "2026-12-21T13:00:00.000Z",
      detail: "Confirmations, shipping notices and invoices may be waiting there. Sign-in failed.",
    }]);
    ctx.sql.run("UPDATE partners SET status = 'paused' WHERE id = ?", id);
    expect(kinds(ctx)).toEqual([]);
    ctx.sql.run(`UPDATE partners SET status = 'active', transport = '{"kind":"manual"}' WHERE id = ?`, id);
    expect(kinds(ctx)).toEqual([]);
  });

  it("says when there is more than it lists", async () => {
    const { ctx, send } = await setup();
    for (let n = 0; n < 21; n += 1) await send(`PO-${n}`);
    const { items, truncated } = attention(ctx);
    expect([items.length, truncated]).toEqual([20, true]);
  });

  it("keeps showing an open problem behind many settled ones, from small indexes", async () => {
    const { ctx, send } = await setup();
    const open = await send("PO-0");
    ctx.sql.run("UPDATE orders SET exception_count = 1 WHERE id = ?", open.order);
    ctx.sql.run("UPDATE outbound SET status = 'sent', ack_status = 'errors', acknowledged_at = ? WHERE id = ?", "2026-12-21T14:00:00.000Z", open.out);
    for (let n = 1; n <= 25; n += 1) {
      const { order, out } = await send(`PO-${n}`);
      ctx.sql.run("UPDATE orders SET exception_count = 1, status = 'complete' WHERE id = ?", order);
      ctx.sql.run("UPDATE outbound SET status = 'sent', ack_status = 'errors', acknowledged_at = '2026-11-01T00:00:00.000Z' WHERE id = ?", out);
    }
    expect(attention(ctx)).toMatchObject({ truncated: false, items: [{ kind: "ack_rejected", ref_id: open.out }, { kind: "order_exceptions", ref_id: open.order }] });
    const plan = ctx.sql.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT id FROM orders WHERE exception_count > 0 AND status NOT IN ('complete', 'rejected') ORDER BY id DESC LIMIT 21");
    expect(plan.map((row) => row.detail).join()).toContain("orders_to_check");
  });

  it("chases a confirmed send that has had no reply for three days", async () => {
    const { ctx, send } = await setup();
    const { order, out } = await send("PO-1");
    ctx.sql.run("UPDATE outbound SET status = 'sent', sent_at = '2026-12-21T15:00:00.000Z', ack_status = 'accepted' WHERE id = ?", out);
    ctx.sql.run("UPDATE orders SET status = 'sent' WHERE id = ?", order);
    ctx.at("2026-12-24T15:00:00.000Z");
    expect(kinds(ctx)).toEqual([]);
    ctx.at("2026-12-24T15:00:01.000Z");
    expect(attention(ctx).items).toMatchObject([{ kind: "reply_overdue", title: "No reply yet to PO-1", ref_id: out, partner_name: "Maple Book Distribution" }]);

    // Without a receipt it is listed once, as the missing receipt.
    ctx.sql.run("UPDATE outbound SET ack_status = 'none' WHERE id = ?", out);
    expect(kinds(ctx)).toEqual(["ack_overdue"]);
    ctx.sql.run("UPDATE outbound SET ack_status = 'accepted' WHERE id = ?", out);
    ctx.sql.run("UPDATE orders SET status = 'acknowledged' WHERE id = ?", order);
    expect(kinds(ctx)).toEqual([]);
    // A supplier who only bills has no reply to be late with.
    ctx.sql.run("UPDATE orders SET status = 'sent' WHERE id = ?", order);
    ctx.sql.run("UPDATE partners SET documents = ?", JSON.stringify(["850", "810", "997"]));
    expect(kinds(ctx)).toEqual([]);
  });

  it("counts items without a tax class in one line", () => {
    const ctx = testTenant();
    const add = (n: number) => ctx.sql.run("INSERT INTO catalogue_items (key, title, price_cents, tax_class) VALUES (?, 'A book', 100, 'needs_review')", `sku:${n}`);
    add(0);
    expect(attention(ctx).items).toMatchObject([{ kind: "tax_review", title: "1 item needs a tax class", ref_id: "", partner_name: null, since: "2026-12-21T15:00:00.000Z" }]);
    for (let n = 1; n < 20; n += 1) add(n);
    expect(attention(ctx).items.map((item) => item.title)).toEqual(["20 items need a tax class"]);
    for (let n = 20; n < 40; n += 1) add(n);
    expect(attention(ctx)).toMatchObject({ truncated: false, items: [{ title: "More than 20 items need a tax class" }] });
  });

  const sale = (ctx: Parameters<typeof attention>[0], n: number, received_at: string, flag: string | null = "own_rates") => ctx.sql.run(
    "INSERT INTO sales (command_id, register_id, receipt_number, sold_at, business_date, tax_cents, total_cents, body, received_at, flag) VALUES (?, 'till-1', ?, ?, '2026-12-20', 0, 0, '{}', ?, ?)",
    `sale-${n}`, `R-${n}`, received_at, received_at, flag,
  );

  it("lists till sales at other tax rates for seven days, from their own index", () => {
    const ctx = testTenant();
    sale(ctx, 1, "2026-12-14T14:59:59.000Z"); // a second over seven days
    sale(ctx, 2, "2026-12-14T15:00:00.000Z");
    sale(ctx, 3, "2026-12-21T14:00:00.000Z");
    sale(ctx, 4, "2026-12-21T14:00:00.000Z", null);
    expect(attention(ctx).items).toMatchObject([
      { kind: "sale_flagged", ref_id: "sale-3", title: "Check the tax on receipt R-3 of 2026-12-20", partner_name: null, since: "2026-12-21T14:00:00.000Z" },
      { kind: "sale_flagged", ref_id: "sale-2" },
    ]);
    expect(attention(ctx).items[0]!.detail).toMatch(/other tax rates.*reopening it online.*books/);
    sale(ctx, 40, "2026-12-21T14:30:00.000Z", "store_settings");
    expect(attention(ctx).items[0]!.detail).toMatch(/another province or GST\/HST registration.*reopening it online.*books/);
    sale(ctx, 41, "2026-12-21T14:40:00.000Z", "future_dated");
    expect(attention(ctx).items[0]).toMatchObject({ title: "Check the date on receipt R-41 of 2026-12-20", detail: expect.stringMatching(/clock was ahead.*check the day and the tax/) });
    const plan = ctx.sql.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT command_id FROM sales WHERE flag IS NOT NULL AND received_at >= '2026' ORDER BY received_at DESC LIMIT 21");
    expect(plan.map((row) => row.detail).join()).toContain("sales_flagged");
    for (let n = 5; n < 30; n += 1) sale(ctx, n, "2026-12-21T14:30:00.000Z");
    expect([attention(ctx).items.length, attention(ctx).truncated]).toEqual([20, true]);
  });

  it("puts a shop closed for want of the sales tax answer first", () => {
    const ctx = testTenant();
    sale(ctx, 1, "2026-12-21T14:00:00.000Z");
    // Unpublished, there is no shop to be closed.
    expect(kinds(ctx)).toEqual(["sale_flagged"]);
    writeSetting(ctx, "setup.published_at", "2026-12-01T12:00:00.000Z");
    expect(attention(ctx).items[0]).toMatchObject({ kind: "tax_not_set", title: "Your online shop and till are closed", since: "2026-12-01T12:00:00.000Z" });
    // An older save with no number has not answered either.
    writeSetting(ctx, "setup.tax", { gst_hst_number: null });
    expect(kinds(ctx)).toEqual(["tax_not_set", "sale_flagged"]);
    for (const tax of [{ gst_hst_registered: false }, { gst_hst_registered: true }, { gst_hst_number: "123456782RT0001" }]) {
      writeSetting(ctx, "setup.tax", tax);
      expect(kinds(ctx)).toEqual(["sale_flagged"]);
    }
  });
});
