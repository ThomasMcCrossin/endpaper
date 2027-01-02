import { countPage, invoicesPage, openOrdersPage, orderPage, type Shell } from "@endpaper/admin";
import { VirtualPartnerTransport } from "@endpaper/edi";
import { describe, expect, it } from "vitest";
import { readBytes, writeSetting } from "../src/db/store.ts";
import { attention } from "../src/edi/attention.ts";
import { applyHeld, getFile, ingestFile } from "../src/edi/inbound.ts";
import { createOrder, getOrder } from "../src/edi/orders.ts";
import { freezeOrders, releaseOutbound } from "../src/edi/outbound.ts";
import { activatePartner, confirmSan, createPartner } from "../src/edi/partners.ts";
import { listInvoices } from "../src/edi/receiving.ts";
import { refreshInvoiceMatch } from "../src/edi/reconcile.ts";
import { getOpenOrder, listOpenOrders } from "../src/receiving.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const A = "9780000000019";
const PROFILE = {
  store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
  province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
};
const shell: Shell = {
  store_name: "Northern Leaf Books", path: "/admin/receiving", published: true, attention_count: 0,
  actor: { name: "Owner", role: "owner" },
};
const noForm = { values: {}, errors: {} };
const EVIL = `"'><script>alert(1)</script><img src=x onerror=alert(2)>`;

const edit = (bytes: Uint8Array, change: (text: string) => string) =>
  new TextEncoder().encode(change(new TextDecoder().decode(bytes)));
const live = (bytes: Uint8Array) => edit(bytes, (text) => text.replace(/^(ISA(?:\*[^*]*){14}\*)T/m, "$1P"));
const upload = (ctx: TestTenant, bytes: Uint8Array) => ingestFile(ctx, { bytes, filename: "in.edi", source: "upload" });
const expectInert = (page: string) => {
  expect(page).toContain("<!doctype html>");
  expect(page.trimEnd().endsWith("</html>")).toBe(true);
  expect(page).not.toContain("<script>alert");
  expect(page).not.toContain("<img");
};

/** An SR order at $20 list, answered by a supplier quoting $40 list ($24 net at 0.60). */
async function setup() {
  const ctx = testTenant();
  writeSetting(ctx, "setup.profile", PROFILE);
  const made = await createPartner(ctx, {
    name: "Maple Book Distribution", san: "2000024", environment: "production", transport: { kind: "manual" },
  });
  confirmSan(ctx, made.id);
  const partner = await activatePartner(ctx, made.id);
  const order = createOrder(ctx, {
    partner_id: partner.id, po_number: "PO-1",
    lines: [{ isbn13: A, qty: 1, price_basis: "SR", unit_price_cents: 2000, description: "<b>Harbour</b> notes" }],
  });
  const [out] = await freezeOrders(ctx, { partner_id: partner.id, order_ids: [order.id] });
  releaseOutbound(ctx, out!.id);
  const bytes = readBytes(ctx.sql, out!.file_id);
  const revised = edit(bytes, (text) => text.replace("*20.00*SR*", "*40.00*SR*")
    .replace(/^(ISA(?:\*[^*]*){14}\*)P/m, "$1T"));
  const practice = new VirtualPartnerTransport({ now: ctx.now });
  await practice.put({ filename: "850.edi", payload: revised });
  const docs: Record<string, Uint8Array> = {};
  for (const object of await practice.list()) {
    if (object.document_type && ["855", "856", "810"].includes(object.document_type)) docs[object.document_type] = await practice.get(object.id);
  }
  return { ctx, id: order.id, docs };
}

describe("SR orders with a net price above the list price", () => {
  it("warns on an 855 and surfaces it on receiving, count and order screens", async () => {
    const { ctx, id, docs } = await setup();
    await upload(ctx, live(docs["855"]!));

    const order = getOrder(ctx, id);
    expect(order.status).toBe("acknowledged");
    expect(order.exceptions).toMatchObject([{
      code: "PRICE_ABOVE_ORDER", isbn13: A, transaction_id: expect.any(String),
      message: expect.stringContaining("list and net prices above the order's list price"),
    }]);
    expect(order.exceptions[0]!.message).toContain("Ask the supplier about it now, before the bill comes.");

    const open = getOpenOrder(ctx, id);
    expect(open.price_warnings).toMatchObject([{ code: "PRICE_ABOVE_ORDER", isbn13: A }]);
    expect(open.lines[0]!.price_warning).toContain("above the order's list price");

    const listed = listOpenOrders(ctx);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]!.price_warnings?.map((e) => e.code)).toEqual(["PRICE_ABOVE_ORDER"]);

    expect(attention(ctx).items).toContainEqual(expect.objectContaining({ kind: "order_exceptions", ref_id: id }));

    const openHtml = openOrdersPage(shell, listed);
    expectInert(openHtml);
    expect(openHtml).toContain("Check price");

    const countHtml = countPage(shell, { order: open, command_id: "c1", form: noForm });
    expectInert(countHtml);
    expect(countHtml).toContain("Check these prices before paying.");
    expect(countHtml).not.toContain("<p>Check with the supplier before paying.</p>");
    expect(countHtml).toContain("Price higher than ordered");
    expect(countHtml).toContain("list and net prices above the order&#39;s list price");
    // The order's title is outside text and stays escaped.
    expect(countHtml).not.toContain("<b>Harbour</b>");
    expect(countHtml).toContain("&lt;b&gt;Harbour&lt;/b&gt; notes");

    const orderHtml = orderPage(shell, order, { environment: "production" });
    expectInert(orderHtml);
    expect(orderHtml).toContain("Price higher than ordered");
    expect(orderHtml).toContain("list and net prices above the order&#39;s list price");
    expect(orderHtml).not.toContain("<b>Harbour</b>");
    expect(orderHtml).toContain("&lt;b&gt;Harbour&lt;/b&gt; notes");

    // Hostile warning text is escaped on each screen that shows it.
    const hostileOpen = {
      ...open, partner_name: EVIL,
      price_warnings: [{ ...open.price_warnings![0]!, message: EVIL }],
      lines: [{ ...open.lines[0]!, price_warning: EVIL }],
    };
    const hostileCount = countPage(shell, { order: hostileOpen, command_id: "c2", form: noForm });
    expectInert(hostileCount);
    expect(hostileCount).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    const hostileOrder = {
      ...order,
      exceptions: [{ ...order.exceptions[0]!, message: EVIL }],
    };
    const hostileOrderHtml = orderPage(shell, hostileOrder, { environment: "production" });
    expectInert(hostileOrderHtml);
    expect(hostileOrderHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    const hostileOpenHtml = openOrdersPage(shell, {
      ...listed, items: [{ ...listed.items[0]!, partner_name: EVIL }],
    });
    expectInert(hostileOpenHtml);
    expect(hostileOpenHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("warns on an 810, marks the invoice exceptions, and shows it on invoicesPage", async () => {
    const { ctx, id, docs } = await setup();
    await upload(ctx, live(docs["856"]!));
    await upload(ctx, live(docs["810"]!));

    const order = getOrder(ctx, id);
    const price = order.exceptions.find((e) => e.code === "PRICE_ABOVE_ORDER");
    expect(price).toBeDefined();
    expect(price!.message).toContain("the invoice's list and net prices are above the order's list price");
    expect(price!.message).toMatch(/Check it with the supplier before paying\.$/);

    const page = listInvoices(ctx);
    expect(page.items).toHaveLength(1);
    const invoice = page.items[0]!;
    expect(price!.transaction_id).toBe(invoice.transaction_id);
    expect(invoice.match).toBe("exceptions");
    expect(invoice.price_warnings).toEqual(["Price higher than ordered"]);
    expect(invoice.orders).toEqual([{ id, po_number: "PO-1" }]);

    refreshInvoiceMatch(ctx, invoice.transaction_id);
    expect(listInvoices(ctx).items[0]!.match).toBe("exceptions");
    expect(attention(ctx).items).toContainEqual(expect.objectContaining({ kind: "order_exceptions", ref_id: id }));

    const invoiceHtml = invoicesPage(shell, page);
    expectInert(invoiceHtml);
    expect(invoiceHtml).toContain("<small>Price higher than ordered</small>");

    const hostileInvoiceHtml = invoicesPage(shell, {
      ...page, items: [{ ...invoice, price_warnings: [EVIL] }],
    });
    expectInert(hostileInvoiceHtml);
    expect(hostileInvoiceHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("labels an invoice net-above-list warning accurately on order and invoice screens", async () => {
    const { ctx, id, docs } = await setup();
    const sameListHighNet = edit(docs["810"]!, (text) =>
      text.replace("CTP**SLP*40.00***DIS*0.60", "CTP**SLP*20.00***DIS*1.00"));
    await upload(ctx, live(docs["856"]!));
    const held = await upload(ctx, live(sameListHighNet));
    const tx = getFile(ctx, held.file_id).transactions[0]!;
    expect(tx.status).toBe("held");
    applyHeld(ctx, tx.id);

    const order = getOrder(ctx, id);
    const price = order.exceptions.find((e) => e.code === "PRICE_ABOVE_ORDER");
    expect(price?.message).toContain("the invoice's net price is above the order's list price");
    expect(orderPage(shell, order, { environment: "production" })).toContain("Net price above list price");
    const page = listInvoices(ctx);
    expect(page.items[0]!.price_warnings).toEqual(["Net price above list price"]);
    expect(invoicesPage(shell, page)).toContain("<small>Net price above list price</small>");
  });
});
