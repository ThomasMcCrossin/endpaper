import type { Partner } from "@endpaper/admin";
import { VirtualPartnerTransport } from "@endpaper/edi";
import { describe, expect, it } from "vitest";
import { readBytes, writeSetting } from "../src/db/store.ts";
import { applyHeld, dismissTransaction, fileBytes, getFile, getTransaction, ingestFile } from "../src/edi/inbound.ts";
import { createOrder, getOrder } from "../src/edi/orders.ts";
import { freezeOrders, releaseOutbound } from "../src/edi/outbound.ts";
import { activatePartner, createPartner } from "../src/edi/partners.ts";
import { listInvoices } from "../src/edi/receiving.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const A = "9780000000019";
const NOW = "2026-12-21T15:00:00.000Z";
const REPEAT = "This repeats a document that is already filed. Nothing to do.";

function tenant(): TestTenant {
  const ctx = testTenant({ now: NOW });
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
    province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
  });
  return ctx;
}

async function partner(ctx: TestTenant): Promise<Partner> {
  const made = await createPartner(ctx, { name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: "manual" } });
  return activatePartner(ctx, made.id);
}

/** An order for copies of A, and the practice partner's invoice for it. */
async function invoiced(ctx: TestTenant, p: Partner, po_number: string, qty: number) {
  const { id } = createOrder(ctx, { partner_id: p.id, po_number, lines: [{ isbn13: A, qty, unit_price_cents: 2000 }] });
  const [out] = await freezeOrders(ctx, { partner_id: p.id, order_ids: [id] });
  releaseOutbound(ctx, out!.id);
  const practice = new VirtualPartnerTransport({ now: () => new Date(NOW) });
  await practice.put({ filename: "850.edi", payload: readBytes(ctx.sql, out!.file_id) });
  const object = (await practice.list()).find((o) => o.document_type === "810")!;
  return { id, bytes: await practice.get(object.id) };
}

async function setup() {
  const ctx = tenant();
  const p = await partner(ctx);
  return { ctx, p, ...await invoiced(ctx, p, "PO-1", 3) };
}

const edit = (bytes: Uint8Array, change: (text: string) => string): Uint8Array => new TextEncoder().encode(change(new TextDecoder().decode(bytes)));
const renumber = (bytes: Uint8Array, n = 900) => edit(bytes, (t) => t.replace(/^(ISA(?:\*[^*]*){12}\*)\d{9}/, `$1000000${n}`)
  .replace(/^(GS(?:\*[^*]*){5}\*)\d+/m, `$1${n}`).replace(/^(GE\*\d+\*)\d+/m, `$1${n}`).replace(/^(IEA\*1\*)\d+/m, `$1000000${n}`));
/** The same invoice for one copy fewer, with totals that add up. */
const fewer = (bytes: Uint8Array) => edit(bytes, (t) => {
  const [, qty, price] = /IT1\*[^*]*\*(\d+)\*[^*]*\*([\d.]+)/.exec(t)!;
  const total = Number(/TDS\*(\d+)/.exec(t)![1]);
  const n = Number(qty) - 1;
  return t.replace(/(IT1\*[^*]*\*)\d+/, `$1${n}`).replace(/TDS\*\d+/, `TDS*${total - Math.round(Number(price) * 100)}`)
    .replace(/(CTT\*\d+\*)\d+/, `$1${n}`);
});
const upload = (ctx: TestTenant, bytes: Uint8Array) => ingestFile(ctx, { bytes, filename: "in.edi", source: "upload" });
const send = async (ctx: TestTenant, bytes: Uint8Array) => getFile(ctx, (await upload(ctx, bytes)).file_id).transactions[0]!;
const copies = (ctx: TestTenant, id: string) => getOrder(ctx, id).lines[0]!.invoiced;
const totals = (ctx: TestTenant) => listInvoices(ctx).items.map((i) => i.total_cents);
const count = (ctx: TestTenant) => ctx.sql.get<{ n: number }>("SELECT COUNT(*) AS n FROM transactions WHERE id > ? LIMIT 1", "")!.n;

describe("an invoice number seen before", () => {
  it("ignores exact duplicate bytes", async () => {
    const { ctx, id, bytes } = await setup();
    await upload(ctx, bytes);
    expect((await upload(ctx, bytes)).duplicate).toBe(true);
    expect(totals(ctx)).toHaveLength(1);
    expect(count(ctx)).toBe(1);
    expect(copies(ctx, id)).toBe(3);
  });

  it("supersedes the same content in a new envelope", async () => {
    const { ctx, id, bytes } = await setup();
    await upload(ctx, bytes);
    expect(await send(ctx, renumber(bytes))).toMatchObject({ status: "superseded", hold_reason: REPEAT });
    expect(totals(ctx)).toHaveLength(1);
    expect(copies(ctx, id)).toBe(3);
  });

  it.each([
    ["in a new envelope", (b: Uint8Array) => renumber(b)],
    ["reusing the control numbers", (b: Uint8Array) => b],
  ])("replaces it with a corrected version %s", async (_, envelope) => {
    const { ctx, id, bytes } = await setup();
    const first = await upload(ctx, bytes);
    const was = totals(ctx)[0]!;
    const next = await send(ctx, envelope(fewer(bytes)));
    expect(next).toMatchObject({ status: "applied", findings: [{ code: "INVOICE_REVISED", severity: "warning" }] });
    expect(next.findings[0]!.message).toContain("first filed 2026-12-21");
    expect(getFile(ctx, first.file_id).transactions[0]).toMatchObject({ status: "superseded", hold_reason: expect.stringContaining("Replaced by") });
    expect(totals(ctx)).toHaveLength(1);
    expect(totals(ctx)[0]).toBeLessThan(was);
    expect(copies(ctx, id)).toBe(2);
    expect(fileBytes(ctx, first.file_id).bytes).toEqual(bytes);
  });

  it("holds the original arriving again after a correction until a person accepts it", async () => {
    const { ctx, id, bytes } = await setup();
    await upload(ctx, bytes);
    const corrected = await send(ctx, renumber(fewer(bytes)));
    const old = await send(ctx, renumber(bytes, 901));
    expect(old).toMatchObject({ status: "held", hold_reason: expect.stringContaining("earlier version") });
    expect(copies(ctx, id)).toBe(2);
    expect(getTransaction(ctx, corrected.id).status).toBe("applied");
    expect(applyHeld(ctx, old.id).status).toBe("applied");
    expect(getTransaction(ctx, corrected.id).status).toBe("superseded");
    expect(copies(ctx, id)).toBe(3);
    expect(totals(ctx)).toHaveLength(1);
  });

  it.each([
    ["a content error", (b: Uint8Array) => edit(b, (t) => t.replace(/TDS\*\d+/, "TDS*abc")), "checking"],
    ["a credit memo", (b: Uint8Array) => edit(b, (t) => t.replace(/(BIG\*\d+\*INV-PO-1\*\*PO-1)\n/, "$1***CR\n")), "credit"],
  ])("holds a corrected version with %s and keeps the original", async (_, change, reason) => {
    const { ctx, id, bytes } = await setup();
    const first = await send(ctx, bytes);
    expect(await send(ctx, renumber(change(fewer(bytes))))).toMatchObject({ status: "held", hold_reason: expect.stringContaining(reason) });
    expect(getTransaction(ctx, first.id).status).toBe("applied");
    expect(copies(ctx, id)).toBe(3);
  });

  it("holds the same number for a different order, then replaces on accept", async () => {
    const { ctx, p, id, bytes } = await setup();
    const other = await invoiced(ctx, p, "PO-2", 2);
    const first = await send(ctx, bytes);
    const reused = await send(ctx, renumber(edit(other.bytes, (t) => t.replaceAll("INV-PO-2", "INV-PO-1"))));
    expect(reused).toMatchObject({ status: "held", hold_reason: expect.stringContaining("different order") });
    expect(copies(ctx, id)).toBe(3);
    expect(copies(ctx, other.id)).toBe(0);
    const alsoBroken = await send(ctx, renumber(edit(other.bytes, (t) => t.replaceAll("INV-PO-2", "INV-PO-1").replace(/TDS\*\d+/, "TDS*abc")), 902));
    expect(alsoBroken.hold_reason).toMatch(/different order.*needs checking/);
    dismissTransaction(ctx, alsoBroken.id);
    applyHeld(ctx, reused.id);
    expect(getTransaction(ctx, first.id).status).toBe("superseded");
    expect(copies(ctx, id)).toBe(0);
    expect(copies(ctx, other.id)).toBe(2);
    expect(totals(ctx)).toHaveLength(1);
  });
});

describe("a shipment notice whose order HL number repeats", () => {
  it("gives the packs under it no parent, and files no copies under either order", async () => {
    const { ctx, p, id } = await setup();
    const other = await invoiced(ctx, p, "PO-2", 1);
    const practice = new VirtualPartnerTransport({ now: () => new Date(NOW) });
    const [out] = ctx.sql.all<{ file_id: string }>("SELECT file_id FROM outbound WHERE partner_id = ? ORDER BY id LIMIT 1", p.id);
    await practice.put({ filename: "850.edi", payload: readBytes(ctx.sql, out!.file_id) });
    const object = (await practice.list()).find((o) => o.document_type === "856")!;
    // A second order and its carton, numbered 2 like the first order.
    const second = `HL*2*1*O~PRF*PO-2***20261221~HL*5*2*P~MAN*GM*000000001202612220~HL*6*5*I~LIN*1*EN*${A}~SN1**1*UN~PID*F~`;
    const bytes = edit(await practice.get(object.id), (t) => t
      .replace(/CTT\*\d+\*\d+/, `${second.replaceAll("~", "\n")}CTT*7*4`).replace(/SE\*(\d+)/, (_, n) => `SE*${Number(n) + 8}`));
    const held = await send(ctx, bytes);
    expect(held).toMatchObject({ status: "held" });
    expect(applyHeld(ctx, held.id).status).toBe("applied");
    expect(ctx.sql.all<{ hl: number; parent_hl: number | null }>(
      "SELECT hl, parent_hl FROM shipment_packs WHERE transaction_id = ? AND hl IN (2, 5) ORDER BY hl", held.id,
    )).toEqual([{ hl: 2, parent_hl: null }, { hl: 5, parent_hl: null }]);
    for (const order of [id, other.id]) expect(getOrder(ctx, order).lines[0]!.shipped).toBe(0);
    expect(ctx.sql.all("SELECT po_number FROM shipment_items WHERE transaction_id = ? AND hl IN (3, 6)", held.id))
      .toEqual([{ po_number: null }, { po_number: null }]);
  });
});
