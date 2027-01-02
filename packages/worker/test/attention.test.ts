import { type VirtualPartnerConfig, VirtualPartnerTransport } from "@endpaper/edi";
import { describe, expect, it } from "vitest";
import { readBytes, writeSetting } from "../src/db/store.ts";
import { attention, overview } from "../src/edi/attention.ts";
import { ingestFile } from "../src/edi/inbound.ts";
import { createOrder } from "../src/edi/orders.ts";
import { freezeOrders, markDelivered, releaseOutbound } from "../src/edi/outbound.ts";
import { activatePartner, createPartner } from "../src/edi/partners.ts";
import { receiveCount } from "../src/receiving.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const ISBN = "9780000000019";

async function setup() {
  const ctx = testTenant();
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
    province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
  });
  const { id } = await createPartner(ctx, { name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: "manual" }, auto_997: false });
  activatePartner(ctx, id);
  const order = createOrder(ctx, { partner_id: id, po_number: "PO-1", lines: [{ isbn13: ISBN, qty: 1, unit_price_cents: 1000 }] });
  const [out] = await freezeOrders(ctx, { partner_id: id, order_ids: [order.id] });
  releaseOutbound(ctx, out!.id);
  return { ctx, partner: id, order: order.id, out: out!.id, bytes: readBytes(ctx.sql, out!.file_id) };
}
/** The same order with a live supplier, once these documents have come in. */
async function answered(documents: string[], config: VirtualPartnerConfig = {}) {
  const store = await setup();
  const { ctx, partner, out, bytes } = store;
  await markDelivered(ctx, out);
  const practice = new VirtualPartnerTransport({ ...config, now: ctx.now });
  await practice.put({ filename: "850.edi", payload: bytes });
  const files = await practice.list();
  for (const type of documents) {
    const { id, filename } = files.find((file) => file.document_type === type)!;
    await ingestFile(ctx, { bytes: await practice.get(id), filename, source: "upload" });
  }
  ctx.sql.run("UPDATE partners SET environment = 'production' WHERE id = ?", partner);
  return store;
}
const kinds = (ctx: TestTenant) => attention(ctx).items.map((item) => item.kind);

describe("what needs a person", () => {
  it("is empty for a new store", () => {
    expect(overview(testTenant())).toEqual({ hold: null, attention: [], attention_truncated: false, partners: [], recent_outbound: [], recent_inbound: [] });
  });

  it("lists a file to upload, then the receipt still missing a day after it was sent", async () => {
    const { ctx, out } = await setup();
    expect(attention(ctx).items).toMatchObject([{ kind: "manual_delivery", ref_id: out, partner_name: "Maple Book Distribution" }]);
    ctx.sql.run("UPDATE outbound SET status = 'sent', sent_at = '2026-12-21T15:00:00.000Z' WHERE id = ?", out);
    expect(kinds(ctx)).toEqual([]);
    ctx.at("2026-12-22T15:00:01.000Z");
    expect(attention(ctx).items).toMatchObject([{ kind: "ack_overdue", ref_id: out }]);
  });

  it("lists a send that failed, may not have arrived, or was rejected", async () => {
    const { ctx, order, out } = await setup();
    for (const [status, kind] of [["failed", "send_failed"], ["unknown", "send_unknown"]] as const) {
      ctx.sql.run("UPDATE outbound SET status = ? WHERE id = ?", status, out);
      expect(attention(ctx).items).toMatchObject([{ kind, ref_id: out }]);
    }
    ctx.sql.run("UPDATE outbound SET status = 'sent', ack_status = 'rejected', sent_at = '2026-12-21T15:00:00.000Z' WHERE id = ?", out);
    ctx.sql.run("UPDATE orders SET status = 'rejected' WHERE id = ?", order);
    expect(attention(ctx).items).toMatchObject([{ kind: "ack_rejected", ref_id: out }]);
  });

  it("lists a held document, pointing at its file", async () => {
    const { ctx, bytes } = await setup();
    const practice = new VirtualPartnerTransport({ now: ctx.now });
    await practice.put({ filename: "850.edi", payload: bytes });
    const reply = (await practice.list()).find((object) => object.document_type === "855")!;
    const other = new TextDecoder().decode(await practice.get(reply.id)).replaceAll("PO-1", "PO-X");
    const file = await ingestFile(ctx, { bytes: new TextEncoder().encode(other), filename: "855.edi", source: "upload" });
    expect(attention(ctx).items).toContainEqual(expect.objectContaining({ kind: "document_held", ref_id: file.file_id }));
  });

  it("lists a mailbox that has failed three checks in a row", async () => {
    const { ctx, partner, out } = await setup();
    ctx.sql.run("UPDATE outbound SET status = 'cancelled' WHERE id = ?", out);
    ctx.sql.run(`UPDATE partners SET transport = '{"kind":"virtual"}' WHERE id = ?`, partner);
    const down = (checks: number) => writeSetting(ctx, `edi.poll_down:${partner}`, { checks, since: "2026-12-21T13:00:00.000Z" });
    down(2);
    expect(kinds(ctx)).toEqual([]);
    down(3);
    expect(attention(ctx).items).toMatchObject([{ kind: "mailbox_failing", ref_id: partner, since: "2026-12-21T13:00:00.000Z" }]);
  });

  it("lists files a mailbox skipped or keeps failing to collect", async () => {
    const { ctx, partner, out } = await setup();
    ctx.sql.run("UPDATE outbound SET status = 'cancelled' WHERE id = ?", out);
    ctx.sql.run(`UPDATE partners SET transport = '{"kind":"virtual"}' WHERE id = ?`, partner);
    writeSetting(ctx, `edi.poll_skipped:${partner}`, {
      count: 2, shown: ["café.edi: bad name", "long.edi: bad name"], more: 0, since: "2026-12-21T13:00:00.000Z",
    });
    expect(attention(ctx).items).toContainEqual(expect.objectContaining({
      kind: "mailbox_failing", ref_id: partner, partner_name: "Maple Book Distribution",
      title: "2 files in the mailbox could not be collected", detail: expect.stringContaining("café.edi"),
      since: "2026-12-21T13:00:00.000Z",
    }));
    writeSetting(ctx, `edi.poll_skipped:${partner}`, {
      count: 1, shown: ["café.edi: bad name"], more: 0, since: "2026-12-21T13:00:00.000Z",
    });
    expect(attention(ctx).items).toContainEqual(expect.objectContaining({
      kind: "mailbox_failing", title: "1 file in the mailbox could not be collected",
    }));
    writeSetting(ctx, `edi.poll_failed:${partner}`, [{
      id: "in:far.edi", filename: "far.edi", byte_length: 10, received_at: "2026-12-21T14:00:00.000Z",
      tries: 0, failures: 3, error: "Connection reset.", since: "2026-12-21T13:30:00.000Z",
    }]);
    expect(attention(ctx).items).toContainEqual(expect.objectContaining({
      kind: "mailbox_failing", ref_id: partner, title: "far.edi could not be read after 3 checks",
      detail: expect.stringContaining("Connection reset."), since: "2026-12-21T13:30:00.000Z",
    }));
  });

  it("says a stored file could not be moved rather than collected", async () => {
    const { ctx, partner, out } = await setup();
    ctx.sql.run("UPDATE outbound SET status = 'cancelled' WHERE id = ?", out);
    ctx.sql.run(`UPDATE partners SET transport = '{"kind":"virtual"}' WHERE id = ?`, partner);
    writeSetting(ctx, `edi.poll_failed:${partner}`, [{
      id: "in:far.edi", filename: "far.edi", byte_length: 10, received_at: "2026-12-21T14:00:00.000Z",
      tries: 0, failures: 3, error: "Archive folder unavailable.", since: "2026-12-21T13:30:00.000Z", stage: "settle",
    }]);
    expect(attention(ctx).items).toContainEqual(expect.objectContaining({
      kind: "mailbox_failing", ref_id: partner,
      title: "far.edi was stored but could not be moved after 3 checks",
      detail: expect.stringContaining("does not need sending again"),
    }));
    expect(attention(ctx).items.find((item) => item.kind === "mailbox_failing")?.title).not.toContain("could not be collected");
    expect(attention(ctx).items.find((item) => item.kind === "mailbox_failing")?.title).not.toContain("could not be read");
  });

  it("never claims a rejected file whose move failed was stored", async () => {
    const { ctx, partner, out } = await setup();
    ctx.sql.run("UPDATE outbound SET status = 'cancelled' WHERE id = ?", out);
    ctx.sql.run(`UPDATE partners SET transport = '{"kind":"virtual"}' WHERE id = ?`, partner);
    writeSetting(ctx, `edi.poll_failed:${partner}`, [{
      id: "in:empty.edi", filename: "empty.edi", byte_length: 0, received_at: "2026-12-21T14:00:00.000Z",
      tries: 3, failures: 3, error: "Archive folder unavailable.", since: "2026-12-21T13:30:00.000Z", stage: "reject",
    }]);
    const item = attention(ctx).items.find((entry) => entry.kind === "mailbox_failing");
    expect(item).toMatchObject({
      ref_id: partner,
      title: "empty.edi could not be moved after rejecting it (3 checks)",
    });
    expect(item?.detail).toContain("Its contents were not stored.");
    expect(item?.detail).not.toContain("does not need sending again");
  });

  it("shows one mailbox warning instead of repeating it per file when the mailbox is down", async () => {
    const { ctx, partner, out } = await setup();
    ctx.sql.run("UPDATE outbound SET status = 'cancelled' WHERE id = ?", out);
    ctx.sql.run(`UPDATE partners SET transport = '{"kind":"virtual"}' WHERE id = ?`, partner);
    writeSetting(ctx, `edi.poll_down:${partner}`, { checks: 3, since: "2026-12-21T13:00:00.000Z" });
    writeSetting(ctx, `edi.poll_skipped:${partner}`, {
      count: 1, shown: ["café.edi: bad name"], more: 0, since: "2026-12-21T13:00:00.000Z",
    });
    writeSetting(ctx, `edi.poll_failed:${partner}`, [{
      id: "in:far.edi", filename: "far.edi", byte_length: 10, received_at: "2026-12-21T14:00:00.000Z",
      tries: 0, failures: 3, error: "Connection reset.", since: "2026-12-21T13:30:00.000Z",
    }]);
    expect(attention(ctx).items.filter((item) => item.kind === "mailbox_failing")).toMatchObject([
      { title: "The mailbox failed its last 3 checks", ref_id: partner },
    ]);
  });

  it("still shows a persistent failing file when the mailbox itself is reachable", async () => {
    const { ctx, partner, out } = await setup();
    ctx.sql.run("UPDATE outbound SET status = 'cancelled' WHERE id = ?", out);
    ctx.sql.run(`UPDATE partners SET transport = '{"kind":"virtual"}' WHERE id = ?`, partner);
    writeSetting(ctx, `edi.poll_failed:${partner}`, [{
      id: "in:far.edi", filename: "far.edi", byte_length: 10, received_at: "2026-12-21T14:00:00.000Z",
      tries: 0, failures: 3, error: "Connection reset.", since: "2026-12-21T13:30:00.000Z",
    }]);
    expect(attention(ctx).items).toContainEqual(expect.objectContaining({
      kind: "mailbox_failing", ref_id: partner, title: "far.edi could not be read after 3 checks",
    }));
  });

  it("chases an order with no reply three days after it was sent", async () => {
    const { ctx, order, out } = await setup();
    ctx.sql.run("UPDATE outbound SET status = 'sent', sent_at = '2026-12-21T15:00:00.000Z', ack_status = 'accepted' WHERE id = ?", out);
    ctx.sql.run("UPDATE orders SET status = 'sent' WHERE id = ?", order);
    ctx.at("2026-12-24T15:00:00.000Z");
    expect(kinds(ctx)).toEqual([]);
    ctx.at("2026-12-24T15:00:01.000Z");
    expect(attention(ctx).items).toMatchObject([{ kind: "reply_overdue", ref_id: out }]);
  });

  it("asks where promised books are from two weeks to three months after the last news", async () => {
    const { ctx, partner, order } = await answered(["855", "856", "810"]);
    const chased = () => attention(ctx).items.filter((item) => item.kind === "delivery_overdue");
    ctx.at("2027-01-04T15:00:00.000Z");
    expect(chased()).toEqual([]);
    ctx.at("2027-01-04T15:00:01.000Z");
    expect(chased()).toMatchObject([{ ref_id: order, partner_name: "Maple Book Distribution", since: "2026-12-21T15:00:00.000Z" }]);
    // Left unclosed, it is dropped in the end.
    ctx.at("2027-03-21T15:00:01.000Z");
    expect(chased()).toEqual([]);
    ctx.at("2027-01-05T15:00:00.000Z");
    ctx.sql.run("UPDATE partners SET environment = 'sandbox' WHERE id = ?", partner);
    expect(chased()).toEqual([]);
    ctx.sql.run("UPDATE partners SET environment = 'production' WHERE id = ?", partner);
    receiveCount(ctx, { command_id: "count-1", order_id: order, lines: [{ isbn13: ISBN, quantity: 1, title: "A book" }] });
    ctx.at("2027-01-25T15:00:00.000Z");
    expect(chased()).toEqual([]);
  });

  it("does not chase books on backorder, which have no date to be late for", async () => {
    const { ctx } = await answered(["855"], { backorderByIsbn: { [ISBN]: 1 } });
    ctx.at("2027-01-10T15:00:00.000Z");
    expect(kinds(ctx)).not.toContain("delivery_overdue");
  });

  it("counts items without a tax class in one line", () => {
    const ctx = testTenant();
    for (const n of [1, 2]) ctx.sql.run("INSERT INTO catalogue_items (key, title, price_cents, tax_class) VALUES (?, 'A book', 100, 'needs_review')", `sku:${n}`);
    expect(attention(ctx).items).toMatchObject([{ kind: "tax_review", title: "2 items need a tax class" }]);
  });

  it("puts a shop closed for want of the sales tax answer first", () => {
    const ctx = testTenant();
    ctx.sql.run(
      `INSERT INTO sales (command_id, register_id, receipt_number, sold_at, business_date, tax_cents, total_cents, body, received_at, flag)
       VALUES ('sale-1', 'till-1', 'R-1', '2026-12-21T14:00:00.000Z', '2026-12-20', 0, 0, '{}', '2026-12-21T14:00:00.000Z', 'own_rates')`,
    );
    writeSetting(ctx, "setup.published_at", "2026-12-01T12:00:00.000Z");
    expect(kinds(ctx)).toEqual(["tax_not_set", "sale_flagged"]);
    writeSetting(ctx, "setup.tax", { gst_hst_registered: false });
    expect(kinds(ctx)).toEqual(["sale_flagged"]);
  });
});
