import { VirtualPartnerTransport } from "@endpaper/edi";
import { describe, expect, it } from "vitest";
import { readBytes, writeSetting } from "../src/db/store.ts";
import { applyHeld, dismissTransaction, getFile, getTransaction, ingestFile } from "../src/edi/inbound.ts";
import { createOrder, getOrder } from "../src/edi/orders.ts";
import { cancelOutbound, freezeOrders, getOutbound, releaseOutbound } from "../src/edi/outbound.ts";
import { activatePartner, createPartner } from "../src/edi/partners.ts";
import { listInvoices, listShipments } from "../src/edi/receiving.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const A = "9780000000019";
const B = "9780000000026";
const NOW = "2026-12-21T15:00:00.000Z";
type Doc = "997" | "855" | "856" | "810";

/** A frozen order, released unless told otherwise, and what the practice partner would answer to it. */
async function ordered(ctx: TestTenant, partner_id: string, po_number: string, release = true, lastSequence = 0) {
  const { id } = createOrder(ctx, { partner_id, po_number, lines: [{ isbn13: A, qty: 2, unit_price_cents: 2000 }, { isbn13: B, qty: 1, unit_price_cents: 2000 }] });
  const [out] = await freezeOrders(ctx, { partner_id, order_ids: [id] });
  if (release) releaseOutbound(ctx, out!.id);
  const practice = new VirtualPartnerTransport({ now: () => new Date(NOW), lastSequence });
  await practice.put({ filename: "850.edi", payload: readBytes(ctx.sql, out!.file_id) });
  const docs = {} as Record<Doc, Uint8Array>;
  for (const object of await practice.list()) docs[object.document_type as Doc] = await practice.get(object.id);
  return { id, out: out!, docs };
}

async function setup(options: { release?: boolean; transport?: "manual" | "virtual" } = {}) {
  const ctx = testTenant({ now: NOW });
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
    province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
  });
  const made = await createPartner(ctx, { name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: options.transport ?? "manual" } });
  const partner = activatePartner(ctx, made.id).id;
  return { ctx, partner, ...await ordered(ctx, partner, "PO-1", options.release) };
}

const edit = (bytes: Uint8Array, change: (t: string) => string) => new TextEncoder().encode(change(new TextDecoder().decode(bytes)));
const renumber = (bytes: Uint8Array, n = 900) => edit(bytes, (t) => t.replace(/^(ISA(?:\*[^*]*){12}\*)\d{9}/, `$1000000${n}`)
  .replace(/^(GS(?:\*[^*]*){5}\*)\d+/m, `$1${n}`).replace(/^(GE\*\d+\*)\d+/m, `$1${n}`).replace(/^(IEA\*1\*)\d+/m, `$1000000${n}`));
const send = async (ctx: TestTenant, bytes: Uint8Array) => {
  const file = await ingestFile(ctx, { bytes, filename: "in.edi", source: "upload" });
  return getFile(ctx, file.file_id).transactions[0]!;
};
const held = (reason: string) => ({ status: "held", hold_reason: expect.stringContaining(reason) });
const lines = (ctx: TestTenant, id: string) => getOrder(ctx, id).lines;

/** The invoice for one copy of the first book instead of two, with totals that add up. */
const fewerBilled = (bytes: Uint8Array) => edit(bytes, (t) => {
  const [, price] = /IT1\*[^*]*\*2\*[^*]*\*([\d.]+)/.exec(t)!;
  const total = Number(/TDS\*(\d+)/.exec(t)![1]);
  return t.replace(/(IT1\*[^*]*\*)2/, "$11").replace(/TDS\*\d+/, `TDS*${total - Math.round(Number(price) * 100)}`).replace(/(CTT\*\d+\*)3/, "$12");
});
const fewerShipped = (bytes: Uint8Array) => edit(bytes, (t) => t.replace("SN1**2*UN", "SN1**1*UN").replace("CTT*5*3", "CTT*5*2"));
const notice = (bytes: Uint8Array, purpose: "01" | "05", n: number) => renumber(edit(bytes, (t) => t.replace("BSN*00*", `BSN*${purpose}*`)), n);

describe("a corrected invoice", () => {
  it("replaces the filed one at once, and the original arriving again is held until accepted", async () => {
    const { ctx, id, docs } = await setup();
    const first = await send(ctx, docs["810"]);
    const next = await send(ctx, renumber(fewerBilled(docs["810"])));
    expect(next).toMatchObject({ status: "applied", findings: [{ code: "INVOICE_REVISED", severity: "warning" }] });
    expect(getTransaction(ctx, first.id).status).toBe("superseded");
    expect(listInvoices(ctx).items).toHaveLength(1);
    expect(lines(ctx, id)[0]!.invoiced).toBe(1);

    const old = await send(ctx, renumber(docs["810"], 901));
    expect(old).toMatchObject(held("earlier version"));
    expect(lines(ctx, id)[0]!.invoiced).toBe(1);
    expect(applyHeld(ctx, old.id).status).toBe("applied");
    expect(getTransaction(ctx, next.id).status).toBe("superseded");
    expect(lines(ctx, id)[0]!.invoiced).toBe(2);
    expect(listInvoices(ctx).items).toHaveLength(1);
  });

  it("is held when the number is already filed for a different order, and replaces it on accept", async () => {
    const { ctx, partner, id, docs } = await setup();
    const first = await send(ctx, docs["810"]);
    const other = await ordered(ctx, partner, "PO-2", true, 50);
    const reused = await send(ctx, edit(other.docs["810"], (t) => t.replaceAll("INV-PO-2", "INV-PO-1")));
    expect(reused).toMatchObject(held("different order"));
    expect(lines(ctx, id)[0]!.invoiced).toBe(2);
    expect(lines(ctx, other.id)[0]!.invoiced).toBe(0);
    applyHeld(ctx, reused.id);
    expect(getTransaction(ctx, first.id).status).toBe("superseded");
    expect(lines(ctx, id)[0]!.invoiced).toBe(0);
    expect(lines(ctx, other.id)[0]!.invoiced).toBe(2);
  });

  it("is not quietly replaced by an older version accepted later", async () => {
    const { ctx, docs } = await setup();
    const old = await send(ctx, edit(docs["810"], (t) => t.replace(/CTT\*\d+/, "CTT*99")));
    expect(old.status).toBe("held");
    ctx.at("2026-12-21T16:00:00.000Z");
    const filed = await send(ctx, renumber(docs["810"]));

    expect(() => applyHeld(ctx, old.id)).toThrow(expect.objectContaining({ code: "newer_filed", message: expect.stringContaining("later version") }));
    expect(getTransaction(ctx, old.id)).toMatchObject(held("received 2026-12-21 16:00"));
    expect(getTransaction(ctx, filed.id).status).toBe("applied");
    // Read and accepted again, it is what the person wants.
    expect(applyHeld(ctx, old.id).status).toBe("applied");
    expect(getTransaction(ctx, filed.id).status).toBe("superseded");
  });
});

describe("a ship notice for a shipment already filed", () => {
  it("replaces the shipment only when accepted", async () => {
    const { ctx, id, docs } = await setup();
    const first = await send(ctx, docs["856"]);
    expect(await send(ctx, renumber(fewerShipped(docs["856"]), 899))).toMatchObject(held("different contents"));
    const next = await send(ctx, notice(fewerShipped(docs["856"]), "05", 900));
    expect(next).toMatchObject(held("replaces shipment SHIP-PO-1"));
    expect(lines(ctx, id)[0]!.shipped).toBe(2);
    applyHeld(ctx, next.id);
    expect(getTransaction(ctx, first.id).status).toBe("superseded");
    expect(lines(ctx, id).map((l) => l.shipped)).toEqual([1, 1]);
    expect(listShipments(ctx).items).toMatchObject([{ transaction_id: next.id, unit_count: 2 }]);
    expect(await send(ctx, renumber(docs["856"], 901))).toMatchObject(held("earlier version"));
  });

  it("removes a cancelled shipment when accepted, and refuses to cancel one never filed", async () => {
    const { ctx, id, docs } = await setup();
    const early = await send(ctx, notice(docs["856"], "01", 899));
    expect(early).toMatchObject(held("no shipment with that ID"));
    expect(() => applyHeld(ctx, early.id)).toThrow(/no shipment/);

    await send(ctx, docs["856"]);
    const cancel = await send(ctx, notice(docs["856"], "01", 900));
    expect(cancel).toMatchObject(held("cancels shipment SHIP-PO-1"));
    expect(lines(ctx, id)[0]!.shipped).toBe(2);
    expect(applyHeld(ctx, cancel.id).status).toBe("applied");
    expect(listShipments(ctx).items).toEqual([]);
    expect(lines(ctx, id).map((l) => l.shipped)).toEqual([0, 0]);
  });
});

describe("a reused control number", () => {
  const changed: Record<Doc, (t: string) => string> = {
    "997": (t) => t.replace("AK5*A", "AK5*E").replace("AK9*A", "AK9*E"),
    "855": (t) => t.replace("CUR*SE*CAD", "CUR*SE*USD"),
    "856": (t) => t.replace("SHIP-PO-1", "SHIP-PO-1-X"),
    "810": (t) => t.replace("INV-PO-1", "INV-PO-1-X"),
  };

  it.each(["997", "855", "856", "810"] as const)("holds a different %s, and knows its replay once accepted", async (kind) => {
    const { ctx, docs } = await setup();
    await send(ctx, docs[kind]);
    const other = edit(docs[kind], changed[kind]);
    const reuse = await send(ctx, other);
    expect(reuse).toMatchObject(held("reused a control number"));
    expect(applyHeld(ctx, reuse.id).status).toBe("applied");
    expect((await send(ctx, edit(other, (t) => `${t}\n`))).status).toBe("superseded");
  });
});

describe("a document for an order the store has not sent", () => {
  it.each(["997", "855", "856", "810"] as const)("holds a %s, and accepting it marks the order delivered", async (kind) => {
    const { ctx, id, out, docs } = await setup({ release: false, transport: "virtual" });
    const doc = await send(ctx, docs[kind]);
    expect(doc).toMatchObject(held("has not sent"));
    expect(getOrder(ctx, id).status).toBe("frozen");
    expect(getOutbound(ctx, out.id)).toMatchObject({ status: "frozen", ack_status: "none" });
    expect(applyHeld(ctx, doc.id).status).toBe("applied");
    expect(getOutbound(ctx, out.id).status).toBe("sent");
  });

  it("changes nothing when dismissed", async () => {
    const { ctx, id, out, docs } = await setup({ transport: "virtual" });
    const doc = await send(ctx, docs["855"]);
    dismissTransaction(ctx, doc.id);
    expect(getOutbound(ctx, out.id).status).toBe("queued");
    expect(getOrder(ctx, id).status).toBe("frozen");
    expect(lines(ctx, id)[0]!.acknowledged).toBeNull();
  });

  it("holds replies about an order whose file was cancelled", async () => {
    const { ctx, id, out, docs } = await setup();
    cancelOutbound(ctx, out.id);
    const receipt = await send(ctx, docs["997"]);
    expect(receipt).toMatchObject(held("you cancelled"));
    expect(() => applyHeld(ctx, receipt.id)).toThrow(/cancelled/);
    const answer = await send(ctx, docs["855"]);
    expect(answer).toMatchObject(held("still a draft"));
    expect(() => applyHeld(ctx, answer.id)).toThrow(/draft/);
    expect(getOrder(ctx, id).status).toBe("draft");
  });
});

it("keeps why a document was held when accepting it is refused", async () => {
  const { ctx, docs } = await setup();
  const memo = await send(ctx, edit(docs["810"], (t) => t.replace(/(BIG\*\d+\*INV-PO-1\*\*PO-1)\n/, "$1***CR\n")));
  await send(ctx, renumber(docs["810"]));
  expect(() => applyHeld(ctx, memo.id)).toThrow(expect.objectContaining({ code: "cannot_apply" }));
  expect(getTransaction(ctx, memo.id)).toMatchObject({ status: "held", hold_reason: memo.hold_reason });
});

it.each([
  ["another buyer", "*15*1000012", "*15*3000036"],
  ["another envelope qualifier", "*ZZ*S2000024", "*01*S2000024"],
])("holds an 855 with %s until a person accepts it", async (_, from, to) => {
  const { ctx, id, docs } = await setup();
  const doc = await send(ctx, edit(docs["855"], (t) => t.replace(from, to)));
  expect(doc.status).toBe("held");
  expect(lines(ctx, id)[0]!.acknowledged).toBeNull();
  expect(applyHeld(ctx, doc.id).status).toBe("applied");
});
