import type * as AdminModule from "@endpaper/admin";
import { render850, VirtualPartnerTransport } from "@endpaper/edi";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hashKey, setOwnerKeyHash } from "../src/auth.ts";
import { putItem } from "../src/catalogue/items.ts";
import { readBytes, writeSetting } from "../src/db/store.ts";
import { getFile, ingestFile, pollPartner } from "../src/edi/inbound.ts";
import { createOrder, getOrder } from "../src/edi/orders.ts";
import { flushOutbound, freezeOrders, listOutbound, releaseOutbound } from "../src/edi/outbound.ts";
import { activatePartner, confirmSan, createPartner, pausePartner } from "../src/edi/partners.ts";
import { getShipment, listInvoices, listShipments } from "../src/edi/receiving.ts";
import { recomputeOrder } from "../src/edi/reconcile.ts";
import { getOpenOrder } from "../src/receiving.ts";
import { saveStep } from "../src/setup/steps.ts";
import { ACTIONS } from "../src/tenant/actions.ts";
import { handleTenant } from "../src/tenant/router.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const spies = vi.hoisted(() => ({
  orderPageArgs: null as unknown[] | null,
  outboundDetailPageArgs: null as unknown[] | null,
}));

vi.mock("@endpaper/admin", async (importOriginal) => {
  const actual = await importOriginal<typeof AdminModule>();
  return {
    ...actual,
    orderPage: (...args: unknown[]) => {
      spies.orderPageArgs = args;
      return (actual.orderPage as (...a: unknown[]) => string)(...args);
    },
    outboundDetailPage: (...args: unknown[]) => {
      spies.outboundDetailPageArgs = args;
      return (actual.outboundDetailPage as (...a: unknown[]) => string)(...args);
    },
  };
});

const [A, B, C] = ["9780000000019", "9780000000026", "9780000000033"] as const;
const NOW = "2026-12-21T15:00:00.000Z";
const PROFILE = {
  store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books Ltd.", san: "1000012", mailbox_id: "S1000012",
  province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
};
const SUPPLIER = { name: "Maple Book Distribution", san: "2000024" };
const OWNER_KEY = `epk_${"a".repeat(43)}`;

function tenantWithProfile(): TestTenant {
  const ctx = testTenant({ now: NOW });
  writeSetting(ctx, "setup.profile", PROFILE);
  return ctx;
}

function readNoticeCookie(response: Response): { kind: string; text: string } | null {
  const header = response.headers.get("set-cookie") ?? "";
  const match = /__Host-endpaper-notice=([^;]+)/.exec(header);
  if (!match) return null;
  return JSON.parse(decodeURIComponent(match[1]!)) as { kind: string; text: string };
}

async function virtualReplyBytes(po: string, lines: { isbn13: string; qty: number }[]): Promise<Uint8Array> {
  const order850 = render850(
    {
      sender_id: "S1000012", receiver_id: "S2000024", isa13: 1, gs06: 1, usage: "T", date: "20261221", time: "1500",
      st02: "0001",
    },
    {
      po_number: po, order_date: "20261221", currency: "CAD", backorder: "O",
      bill_to_san: "1000012", ship_to_san: "1000012", vendor_san: "2000024",
      lines: lines.map((line) => ({ ...line, price_basis: "SR" as const, unit_price_cents: 2000 })),
    },
  );
  const practice = new VirtualPartnerTransport({ now: () => new Date(NOW) });
  await practice.put({ filename: "850.edi", payload: new TextEncoder().encode(order850) });
  const notice = (await practice.list()).find((object) => object.document_type === "855")!;
  return practice.get(notice.id);
}

afterEach(() => {
  spies.orderPageArgs = null;
  spies.outboundDetailPageArgs = null;
});

describe("order walk fixes", () => {
  it("activates a practice virtual supplier added in setup when the store profile exists", async () => {
    const ctx = testTenant({ now: NOW });
    await saveStep(ctx, "profile", PROFILE);
    const state = await saveStep(ctx, "suppliers", { partners: [SUPPLIER] });
    expect(state.partners).toHaveLength(1);
    expect(state.partners[0]).toMatchObject({
      environment: "sandbox",
      transport: { kind: "virtual" },
      status: "active",
    });

    // A live supplier added in setup stays in setup until confirmed and switched on.
    const live = await saveStep(ctx, "suppliers", {
      partners: [{ name: "Live Supplier", san: "3000036", environment: "production" }],
    });
    const addedLive = live.partners.find((p) => p.name === "Live Supplier")!;
    expect(addedLive).toMatchObject({ environment: "production", transport: { kind: "manual" }, status: "setup" });
  });

  it("files an uploaded live reply under the live supplier still in setup, not its practice side", async () => {
    const ctx = testTenant({ now: NOW });
    await saveStep(ctx, "profile", PROFILE);
    await saveStep(ctx, "suppliers", { partners: [SUPPLIER] });
    const state = await saveStep(ctx, "suppliers", { partners: [{ ...SUPPLIER, environment: "production" }] });
    const live = state.partners.find((p) => p.environment === "production")!;
    createOrder(ctx, { partner_id: live.id, po_number: "PO-LIVE", lines: [{ isbn13: A, qty: 1, unit_price_cents: 2000 }] });
    const test = new TextDecoder().decode(await virtualReplyBytes("PO-LIVE", [{ isbn13: A, qty: 1 }]));
    const bytes = new TextEncoder().encode(test.replace("*T*", "*P*"));

    const { file_id } = await ingestFile(ctx, { bytes, filename: "855.edi", source: "upload" });

    const filed = getFile(ctx, file_id);
    expect(filed.partner_id).toBe(live.id);
    expect(filed.transactions[0]!.hold_reason).toContain("PO PO-LIVE is still a draft here");
  });

  it("files an uploaded live reply under the live side even when the practice side is a manual one switched on", async () => {
    const ctx = tenantWithProfile();
    const practice = await createPartner(ctx, { ...SUPPLIER, environment: "sandbox", transport: { kind: "manual" } });
    activatePartner(ctx, practice.id);
    const live = await createPartner(ctx, { ...SUPPLIER, environment: "production", transport: { kind: "manual" } });
    const test = new TextDecoder().decode(await virtualReplyBytes("PO-LIVE", [{ isbn13: A, qty: 1 }]));
    const bytes = new TextEncoder().encode(test.replace("*T*", "*P*"));

    const { file_id } = await ingestFile(ctx, { bytes, filename: "855.edi", source: "upload" });

    expect(getFile(ctx, file_id).partner_id).toBe(live.id);
  });

  it("moves a live reply first filed under practice once the live side is added and it is uploaded again", async () => {
    const ctx = tenantWithProfile();
    const practice = await createPartner(ctx, { ...SUPPLIER, environment: "sandbox", transport: { kind: "manual" } });
    activatePartner(ctx, practice.id);
    const test = new TextDecoder().decode(await virtualReplyBytes("PO-LIVE", [{ isbn13: A, qty: 1 }]));
    const bytes = new TextEncoder().encode(test.replace("*T*", "*P*"));
    const upload = () => ingestFile(ctx, { bytes, filename: "855.edi", source: "upload" });
    const { file_id } = await upload();
    expect(getFile(ctx, file_id).partner_id).toBe(practice.id);
    const live = await createPartner(ctx, { ...SUPPLIER, environment: "production", transport: { kind: "manual" } });

    expect(await upload()).toMatchObject({ file_id, duplicate: false });
    expect(getFile(ctx, file_id).partner_id).toBe(live.id);
  });

  it("asks to resume a paused supplier before sending", async () => {
    const ctx = tenantWithProfile();
    const partner = activatePartner(ctx, (await createPartner(ctx, {
      ...SUPPLIER, environment: "sandbox", transport: { kind: "virtual" },
    })).id);
    const order = createOrder(ctx, { partner_id: partner.id, po_number: "PO-PAUSED", lines: [{ isbn13: A, qty: 1, unit_price_cents: 2000 }] });
    const [out] = await freezeOrders(ctx, { partner_id: partner.id, order_ids: [order.id] });
    pausePartner(ctx, partner.id);
    expect(() => releaseOutbound(ctx, out!.id)).toThrow("Maple Book Distribution is paused. Resume this supplier under Suppliers, then send.");
  });

  it("uses plain supplier wording when refusing to send to an inactive supplier", async () => {
    const ctx = tenantWithProfile();
    const partner = await createPartner(ctx, {
      ...SUPPLIER, environment: "sandbox", transport: { kind: "virtual" },
    });
    const order = createOrder(ctx, {
      partner_id: partner.id, po_number: "PO-INACTIVE",
      lines: [{ isbn13: A, qty: 1, unit_price_cents: 2000 }],
    });
    const [out] = await freezeOrders(ctx, { partner_id: partner.id, order_ids: [order.id] });
    expect(() => releaseOutbound(ctx, out!.id)).toThrow(
      "Maple Book Distribution is not switched on yet. Switch this supplier on under Suppliers, then send.",
    );
  });

  it("collects practice replies and sends 997 receipts right after releasing a virtual order", async () => {
    const ctx = tenantWithProfile();
    const partner = await createPartner(ctx, {
      ...SUPPLIER, environment: "sandbox", transport: { kind: "virtual" },
    });
    activatePartner(ctx, partner.id);
    const order = createOrder(ctx, {
      partner_id: partner.id, po_number: "PO-VIRTUAL-1",
      lines: [{ isbn13: A, qty: 2, unit_price_cents: 2000 }],
    });
    const [out] = await freezeOrders(ctx, { partner_id: partner.id, order_ids: [order.id] });
    const releaseAction = ACTIONS.find((a) => a.path === "/edi/outbound/:id/release")!;
    const outcome = await releaseAction.run(ctx, { id: out!.id }, {});

    expect(outcome.notice).toMatch(/^1 file sent\./);
    expect(outcome.notice).toContain("Collected 4 replies from Maple Book Distribution.");
    expect(getOrder(ctx, order.id).status).toBe("invoiced");
    const acks = listOutbound(ctx, {}).items.filter((item) => item.kind === "997");
    expect(acks).toHaveLength(3);
    expect(acks.every((ack) => ack.status === "sent")).toBe(true);
  });

  it("warns with an error notice when an uploaded inbound file contains held documents", async () => {
    const ctx = tenantWithProfile();
    setOwnerKeyHash(ctx, await hashKey(OWNER_KEY));
    const partner = await createPartner(ctx, {
      ...SUPPLIER, environment: "sandbox", transport: { kind: "manual" },
    });
    activatePartner(ctx, partner.id);

    // An 855 referencing an unknown PO produces a processed file with 1 held transaction.
    const bytes = await virtualReplyBytes("PO-UNKNOWN", [{ isbn13: A, qty: 1 }]);
    const form = new FormData();
    form.set("file", new File([bytes], "held-doc.edi", { type: "application/octet-stream" }));
    const response = await handleTenant(ctx, new Request("https://store.test/admin/edi/inbound", {
      method: "POST",
      headers: { authorization: `Bearer ${OWNER_KEY}` },
      body: form,
    }));

    expect(response.status).toBe(303);
    const fileId = response.headers.get("location")!.split("/").pop()!;
    expect(getFile(ctx, fileId).status).toBe("processed");
    expect(getFile(ctx, fileId).transactions.filter((t) => t.status === "held")).toHaveLength(1);
    expect(readNoticeCookie(response)).toEqual({
      kind: "error",
      text: "The file was read, but 1 document is held and needs review below.",
    });
  });

  it("includes file_id and linked orders on listInvoices", async () => {
    const ctx = tenantWithProfile();
    const partner = await createPartner(ctx, {
      ...SUPPLIER, environment: "sandbox", transport: { kind: "virtual" },
    });
    activatePartner(ctx, partner.id);
    const order = createOrder(ctx, {
      partner_id: partner.id, po_number: "PO-INV-1",
      lines: [{ isbn13: A, qty: 2, unit_price_cents: 2000 }],
    });
    const [out] = await freezeOrders(ctx, { partner_id: partner.id, order_ids: [order.id] });
    releaseOutbound(ctx, out!.id);
    await flushOutbound(ctx);
    await pollPartner(ctx, partner.id);

    const [invoice] = listInvoices(ctx).items;
    expect(invoice).toBeDefined();
    expect(invoice!.file_id).toBeTruthy();
    expect(invoice!.orders).toEqual([{ id: order.id, po_number: order.po_number }]);
  });

  it("enriches getShipment items with order_id and title from order lines or catalogue", async () => {
    const ctx = tenantWithProfile();
    const partner = await createPartner(ctx, {
      ...SUPPLIER, environment: "sandbox", transport: { kind: "virtual" },
    });
    activatePartner(ctx, partner.id);
    putItem(ctx.sql, B, {
      isbn13: B, sku: null, title: "Catalogue Title", contributors: null, publisher: null, format: null,
      product_type: null, price_cents: 1500, tax_class: "book", publication_date: null,
    });
    const order = createOrder(ctx, {
      partner_id: partner.id, po_number: "PO-SHIP-1",
      lines: [{ isbn13: A, qty: 1, unit_price_cents: 2000, description: "Ordered Title" }],
    });
    const [out] = await freezeOrders(ctx, { partner_id: partner.id, order_ids: [order.id] });
    releaseOutbound(ctx, out!.id);
    await flushOutbound(ctx);
    const practice = new VirtualPartnerTransport({ now: () => new Date(NOW) });
    await practice.put({ filename: "850.edi", payload: readBytes(ctx.sql, out!.file_id) });
    const asnObject = (await practice.list()).find((object) => object.document_type === "856")!;
    await ingestFile(ctx, {
      bytes: await practice.get(asnObject.id), filename: "856.edi", source: "transport",
      transport_object_id: "856.edi", partner_id: partner.id,
    });

    const [summary] = listShipments(ctx).items;
    // Add an extra catalogue-only line and an unknown line to the shipment to verify fallback and null.
    ctx.sql.run(
      "INSERT INTO shipment_items (transaction_id, hl, ordinal, isbn13, po_number, quantity, ordered) VALUES (?, 3, 1, ?, ?, 1, 0)",
      summary!.transaction_id, B, order.po_number,
    );
    ctx.sql.run(
      "INSERT INTO shipment_items (transaction_id, hl, ordinal, isbn13, po_number, quantity, ordered) VALUES (?, 3, 2, ?, ?, 1, 0)",
      summary!.transaction_id, C, order.po_number,
    );

    const detail = getShipment(ctx, summary!.transaction_id);
    const items = detail.packs.flatMap((pack) => pack.items);
    expect(items.find((item) => item.isbn13 === A)).toMatchObject({ order_id: order.id, title: "Ordered Title" });
    expect(items.find((item) => item.isbn13 === B)).toMatchObject({ order_id: order.id, title: "Catalogue Title" });
    expect(items.find((item) => item.isbn13 === C)).toMatchObject({ order_id: order.id, title: null });
  });

  it("populates backordered, cancelled, and substituted counts on openOrder lines", async () => {
    const ctx = tenantWithProfile();
    const made = await createPartner(ctx, {
      ...SUPPLIER, environment: "production", transport: { kind: "manual" },
    });
    confirmSan(ctx, made.id);
    const partner = activatePartner(ctx, made.id);
    const order = createOrder(ctx, {
      partner_id: partner.id, po_number: "PO-OPEN-1",
      lines: [{ isbn13: A, qty: 5, unit_price_cents: 2000, description: "Harbour Lights" }],
    });
    ctx.sql.run("UPDATE orders SET status = 'sent' WHERE id = ?", order.id);
    ctx.sql.run(
      `INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipping, backordered, cancelled, substituted)
       VALUES (?, 'tx_855', 0, '855', ?, 1, 1, 2, 1)`,
      order.id, A,
    );
    recomputeOrder(ctx, order.id);

    const open = getOpenOrder(ctx, order.id);
    expect(open.lines[0]).toMatchObject({
      isbn13: A,
      backordered: 1,
      cancelled: 2,
      substituted: 1,
    });
  });

  it("passes partner environment to orderPage and partner status plus linked orders to outboundDetailPage", async () => {
    const ctx = tenantWithProfile();
    setOwnerKeyHash(ctx, await hashKey(OWNER_KEY));
    const partner = await createPartner(ctx, {
      ...SUPPLIER, environment: "sandbox", transport: { kind: "virtual" },
    });
    activatePartner(ctx, partner.id);
    const order = createOrder(ctx, {
      partner_id: partner.id, po_number: "PO-SCREEN-1",
      lines: [{ isbn13: A, qty: 1, unit_price_cents: 2000 }],
    });
    const [out] = await freezeOrders(ctx, { partner_id: partner.id, order_ids: [order.id] });

    const orderRes = await handleTenant(ctx, new Request(`https://store.test/admin/edi/orders/${order.id}`, {
      headers: { authorization: `Bearer ${OWNER_KEY}` },
    }));
    expect(orderRes.status).toBe(200);
    expect(spies.orderPageArgs?.[2]).toMatchObject({ environment: "sandbox" });

    const outboundRes = await handleTenant(ctx, new Request(`https://store.test/admin/edi/outbound/${out!.id}`, {
      headers: { authorization: `Bearer ${OWNER_KEY}` },
    }));
    expect(outboundRes.status).toBe(200);
    expect(spies.outboundDetailPageArgs?.[3]).toEqual({
      partner_status: "active",
      orders: [{ id: order.id, po_number: "PO-SCREEN-1" }],
    });
  });

  it("marks applied 856 documents with has_shipment=false when no shipment row exists", async () => {
    const ctx = tenantWithProfile();
    const partner = activatePartner(ctx, (await createPartner(ctx, {
      ...SUPPLIER, environment: "sandbox", transport: { kind: "virtual" },
    })).id);
    const order = createOrder(ctx, {
      partner_id: partner.id, po_number: "PO-CANCEL-856",
      lines: [{ isbn13: A, qty: 1, unit_price_cents: 2000 }],
    });
    const at = "2026-12-26T12:00:00Z";
    ctx.sql.run(
      `INSERT INTO transactions (id, file_id, partner_id, wire_key, st01, st02, gs06, status, hold_reason, reference, po_numbers, findings, received_at)
       VALUES ('tx_real', 'f1', ?, 'k1', '856', '0001', '1', 'applied', NULL, 'SHP-1', '["PO-CANCEL-856"]', '[]', ?)`,
      partner.id, at,
    );
    ctx.sql.run(
      `INSERT INTO transactions (id, file_id, partner_id, wire_key, st01, st02, gs06, status, hold_reason, reference, po_numbers, findings, received_at)
       VALUES ('tx_cancel', 'f2', ?, 'k2', '856', '0002', '2', 'applied', NULL, 'SHP-2', '["PO-CANCEL-856"]', '[]', ?)`,
      partner.id, at,
    );
    ctx.sql.run("INSERT INTO transaction_orders (order_id, transaction_id) VALUES (?, 'tx_real')", order.id);
    ctx.sql.run("INSERT INTO transaction_orders (order_id, transaction_id) VALUES (?, 'tx_cancel')", order.id);
    ctx.sql.run(
      "INSERT INTO shipments (transaction_id, partner_id, shipment_id, ship_date, carton_count, unit_count, received_at) VALUES ('tx_real', ?, 'SHP-1', '2026-12-26', 1, 1, ?)",
      partner.id, at,
    );

    const detail = getOrder(ctx, order.id);
    expect(detail.documents.find((d) => d.transaction_id === "tx_real")?.has_shipment).toBe(true);
    expect(detail.documents.find((d) => d.transaction_id === "tx_cancel")?.has_shipment).toBe(false);
  });
});
