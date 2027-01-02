import type { Partner } from "@endpaper/admin";
import { render850, render997, VirtualPartnerTransport, type EdiTransport, type VirtualPartnerConfig } from "@endpaper/edi";
import { describe, expect, it, vi } from "vitest";
import { readBytes, writeSetting } from "../src/db/store.ts";
import { applyHeld, dismissFile, dismissTransaction, failedFiles, fileBytes, getFile, ingestFile, listFiles, pollPartner, reprocessFile } from "../src/edi/inbound.ts";
import { createOrder, getOrder } from "../src/edi/orders.ts";
import { cancelOutbound, flushOutbound, freezeOrders, getOutbound, releaseOutbound } from "../src/edi/outbound.ts";
import { activatePartner, confirmSan, createPartner } from "../src/edi/partners.ts";
import { listInvoices, listShipments } from "../src/edi/receiving.ts";
import { recomputeOrder } from "../src/edi/reconcile.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const transportOverride = vi.hoisted(() => ({ wrap: null as null | ((transport: EdiTransport) => EdiTransport) }));
vi.mock("../src/edi/transports.ts", async (original) => {
  const actual = await original<typeof import("../src/edi/transports.ts")>();
  return {
    ...actual,
    openTransport: vi.fn(async (...args: Parameters<typeof actual.openTransport>) => {
      const transport = await actual.openTransport(...args);
      return transportOverride.wrap ? transportOverride.wrap(transport) : transport;
    }),
  };
});

const A = "9780000000019";
const B = "9780000000026";
const NOW = "2026-12-21T15:00:00.000Z";
const PROFILE = {
  store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
  province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
};
type Doc = "997" | "855" | "856" | "810";

function tenant(): TestTenant {
  const ctx = testTenant({ now: NOW });
  writeSetting(ctx, "setup.profile", PROFILE);
  return ctx;
}
const make = (ctx: TestTenant, extra: Record<string, unknown> = {}) =>
  createPartner(ctx, { name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: "manual" }, ...extra });
const partner = async (ctx: TestTenant, extra: Record<string, unknown> = {}) => activatePartner(ctx, (await make(ctx, extra)).id);
async function livePartner(ctx: TestTenant, extra: Record<string, unknown> = {}) {
  const made = await make(ctx, { name: "Maple Live", environment: "production", ...extra });
  confirmSan(ctx, made.id);
  return activatePartner(ctx, made.id);
}
const birchPartner = (ctx: TestTenant) => partner(ctx, { name: "Birch Wholesale", san: "3000036" });

/** Orders frozen into one file and released. */
async function order(ctx: TestTenant, p: Partner, orders: Record<string, [string, number][]>) {
  const ids = Object.entries(orders).map(([po_number, lines]) => createOrder(ctx, {
    partner_id: p.id, po_number, lines: lines.map(([isbn13, qty]) => ({ isbn13, qty, unit_price_cents: 2000 })),
  }).id);
  const [out] = await freezeOrders(ctx, { partner_id: p.id, order_ids: ids });
  releaseOutbound(ctx, out!.id);
  return { ids, id: ids[0]!, out: out!, bytes: readBytes(ctx.sql, out!.file_id) };
}

/** What the practice partner answers to an 850. */
async function answers(bytes: Uint8Array, config: VirtualPartnerConfig = {}): Promise<Record<Doc, Uint8Array>> {
  const practice = new VirtualPartnerTransport({ now: () => new Date(NOW), ...config });
  await practice.put({ filename: "850.edi", payload: bytes });
  const out = {} as Record<Doc, Uint8Array>;
  for (const object of await practice.list()) out[object.document_type as Doc] = await practice.get(object.id);
  return out;
}
/** An 850 this store never made, so its answers name an order that is not here. */
const stranger = () => new TextEncoder().encode(render850(
  { sender_id: "S1000012", receiver_id: "S2000024", isa13: 1, gs06: 1, usage: "T", date: "20261221", time: "1500", st02: "0001" },
  { po_number: "PO-1", order_date: "20261221", currency: "CAD", backorder: "O", bill_to_san: "1000012", ship_to_san: "1000012", vendor_san: "2000024",
    lines: [{ isbn13: A, qty: 2, price_basis: "SR", unit_price_cents: 2000 }] },
));

const edit = (bytes: Uint8Array, change: (text: string) => string) => new TextEncoder().encode(change(new TextDecoder().decode(bytes)));
const renumber = (bytes: Uint8Array, n = 900) => edit(bytes, (t) => t.replace(/^(ISA(?:\*[^*]*){12}\*)\d{9}/, `$1000000${n}`)
  .replace(/^(GS(?:\*[^*]*){5}\*)\d+/m, `$1${n}`).replace(/^(GE\*\d+\*)\d+/m, `$1${n}`).replace(/^(IEA\*1\*)\d+/m, `$1000000${n}`));
const markedLive = (bytes: Uint8Array) => edit(bytes, (t) => t.replace(/^(ISA(?:\*[^*]*){14}\*)T/, "$1P"));
const upload = (ctx: TestTenant, bytes: Uint8Array) => ingestFile(ctx, { bytes, filename: "in.edi", source: "upload" });
const collect = (ctx: TestTenant, bytes: Uint8Array, partner_id: string) =>
  ingestFile(ctx, { bytes, filename: "in.edi", source: "transport", transport_object_id: "in.edi", partner_id });
const only = (ctx: TestTenant, file_id: string) => getFile(ctx, file_id).transactions[0]!;

/** A valid 856 cut off at the item limit; "mixed" adds other errors and "overflow" fills findings first. */
function truncated856(base: Uint8Array, kind: "clean" | "mixed" | "overflow" = "clean"): Uint8Array {
  return edit(base, (t) => {
    const term = t[105]!;
    const pattern = new RegExp(`HL\\*4\\*3\\*I[\\s\\S]*?CTT\\*\\d+\\*\\d+\\${term}`);
    const items = Array.from({ length: 2001 }, (_, i) => {
      const isbn = kind === "mixed" && i < 250 || kind === "overflow" && i < 99 ? "9780000000018" : A;
      const unit = kind === "overflow" && i === 99 ? "CS" : "UN";
      return `HL*${i + 4}*3*I${term}LIN*1*EN*${isbn}${term}SN1**1*${unit}${term}`;
    }).join("");
    const replaced = t.replace(pattern, `${items}CTT*2004*2001${term}`);
    const segs = replaced.split(term).map((s) => s.trim()).filter(Boolean);
    const stIdx = segs.findIndex((s) => s.startsWith("ST*"));
    const seIdx = segs.findIndex((s) => s.startsWith("SE*"));
    return replaced.replace(/SE\*\d+\*/, `SE*${seIdx - stIdx + 1}*`);
  });
}

async function ordered(qty = 2) {
  const ctx = tenant();
  const p = await partner(ctx);
  const made = await order(ctx, p, { "PO-1": [[A, qty]] });
  return { ctx, p, ...made, docs: await answers(made.bytes) };
}

describe("the order lifecycle", () => {
  it("files the practice partner's 997, 855, 856 and 810 and completes the order once counted", async () => {
    const ctx = tenant();
    const p = await partner(ctx, { transport: { kind: "virtual" }, poll_minutes: 30 });
    const { id, out } = await order(ctx, p, { "PO-1": [[A, 2], [B, 1]] });
    await flushOutbound(ctx);

    expect(await pollPartner(ctx, p.id)).toEqual({ fetched: 4, duplicates: 0, held: 0, errors: [] });
    expect(getOrder(ctx, id)).toMatchObject({ status: "invoiced", exceptions: [] });
    for (const [isbn13, copies] of [[A, 2], [B, 1]] as const)
      ctx.sql.run("INSERT INTO order_received (order_id, isbn13, received) VALUES (?, ?, ?)", id, isbn13, copies);
    recomputeOrder(ctx, id);
    expect(getOrder(ctx, id)).toMatchObject({
      status: "complete", exceptions: [],
      lines: [{ ordered: 2, acknowledged: 2, shipped: 2, invoiced: 2, received: 2 }, { ordered: 1, shipped: 1, received: 1 }],
    });
    expect(getOutbound(ctx, out.id).ack_status).toBe("accepted");
    expect(listInvoices(ctx).items).toMatchObject([{ invoice_number: "INV-PO-1", match: "matched", residual_cents: 0 }]);
    expect(listShipments(ctx).items).toMatchObject([{ unit_count: 3, carton_count: 1 }]);
    // A receipt is owed for the 855, 856 and 810, never for the 997.
    const owed = listFiles(ctx, { direction: "inbound" }).items.flatMap((f) => getFile(ctx, f.id).obligations);
    expect(owed.map((o) => o.status)).toEqual(["queued", "queued", "queued"]);
  });

  it("follows a partial backorder through a second shipment and invoice", async () => {
    const { ctx, id, bytes } = await ordered(5);
    const first = await answers(bytes, { backorderByIsbn: { [A]: 2 } });
    for (const doc of ["855", "856", "810"] as const) await upload(ctx, first[doc]);
    expect(getOrder(ctx, id)).toMatchObject({ status: "invoiced", exceptions: [{ code: "BACKORDERED" }] });

    // Answers to a two-copy PO-1 stand in for the later delivery of the two backordered.
    const rest = await answers(stranger(), { lastSequence: 50 });
    const second = (b: Uint8Array) => edit(b, (t) => t.replaceAll("SHIP-PO-1", "SHIP-PO-1-B").replaceAll("INV-PO-1", "INV-PO-1-B"));
    await upload(ctx, second(rest["856"]));
    await upload(ctx, second(rest["810"]));
    expect(getOrder(ctx, id).lines[0]).toMatchObject({ acknowledged: 3, backordered: 2, shipped: 5, invoiced: 5 });
  });

  it("counts copies sent on their own as coming, and replaced ones as substituted, not cancelled", async () => {
    const { ctx, id, docs } = await ordered(4);
    const ack = (code: string, qty: number) => ["ACK", "IA", qty, "UN", ...Array<string>(23).fill(""), "BI", "ACK", code].join("*");
    const answer = edit(docs["855"], (t) => t.replace(/^ACK.*$/m, [ack("AC", 1), ack("WI", 2), ack("AN", 1)].join("\n"))
      .replace(/^SE\*(\d+)/m, (_, n: string) => `SE*${Number(n) + 2}`));
    await upload(ctx, answer);
    expect(getOrder(ctx, id).lines[0]).toMatchObject({ acknowledged: 3, cancelled: 0 });
    expect(getOrder(ctx, id).exceptions).toMatchObject([{ code: "SUBSTITUTED" }]);
  });

  it("flags a confirmation at a higher list price than the order's", async () => {
    const { ctx, id, docs } = await ordered();
    await upload(ctx, edit(docs["855"], (t) => t.replace("CTP**SLP*20.00*", "CTP**SLP*25.00*")));
    expect(getOrder(ctx, id).exceptions).toMatchObject([{ code: "PRICE_ABOVE_ORDER", isbn13: A }]);
  });

  it("takes only the replacement the acknowledgement names as a substitute", async () => {
    const { ctx, id, docs } = await ordered(2);
    const ack = (qty: number, code: string, named: string[]) =>
      ["ACK", "IA", qty, "UN", "", "", "", ...named, ...Array<string>(23 - 3 - named.length).fill(""), "BI", "ACK", code].join("*");
    await upload(ctx, edit(docs["855"], (t) => t.replace(/^ACK.*$/m, [ack(1, "AC", []), ack(1, "AN", ["RR", "9780000000033"])].join("\n"))
      .replace(/^SE\*(\d+)/m, (_, n: string) => `SE*${Number(n) + 1}`)));
    await upload(ctx, docs["810"]);
    const count = (isbn13: string) => {
      ctx.sql.run("INSERT INTO order_received (order_id, isbn13, received) VALUES (?, ?, 1)", id, isbn13);
      recomputeOrder(ctx, id);
      return getOrder(ctx, id);
    };
    count(A);
    expect(count(B).exceptions.map((e) => e.code)).toEqual(["SUBSTITUTED", "INVOICED_OVER_SHIPPED"]);
    expect(count("9780000000033")).toMatchObject({ status: "complete", exceptions: [{ code: "SUBSTITUTED" }] });
  });

  it("ignores the same bytes again and does not count the same documents in a new envelope", async () => {
    const { ctx, id, bytes, docs } = await ordered();
    const again = await answers(bytes, { lastSequence: 500 });
    // The practice partner numbers cartons from its sequence; a real resend carries the same carton.
    const carton = /MAN\*GM\*\d+/.exec(new TextDecoder().decode(docs["856"]))![0];
    again["856"] = edit(again["856"], (t) => t.replace(/MAN\*GM\*\d+/, carton));

    const first = await upload(ctx, docs["856"]);
    expect(await upload(ctx, docs["856"])).toEqual({ file_id: first.file_id, duplicate: true, status: "processed" });
    for (const doc of ["855", "810"] as const) await upload(ctx, docs[doc]);
    for (const doc of ["855", "856", "810"] as const) {
      expect(only(ctx, (await upload(ctx, again[doc])).file_id).status).toBe("superseded");
    }
    expect(getOrder(ctx, id).lines[0]).toMatchObject({ acknowledged: 2, shipped: 2, invoiced: 2 });
    expect(listInvoices(ctx).items).toHaveLength(1);
  });

  it("flags an invoice that arrives before the ship notice, then matches it", async () => {
    const { ctx, id, docs } = await ordered();
    await upload(ctx, docs["810"]);
    expect(getOrder(ctx, id).exceptions).toMatchObject([{ code: "INVOICED_NOT_SHIPPED" }]);
    expect(listInvoices(ctx).items[0]!.match).toBe("exceptions");
    await upload(ctx, docs["856"]);
    expect(getOrder(ctx, id)).toMatchObject({ status: "invoiced", exceptions: [] });
    expect(listInvoices(ctx).items[0]!.match).toBe("matched");
  });

  it("flags an invoice for more than was shipped", async () => {
    const { ctx, id, docs } = await ordered();
    await upload(ctx, edit(docs["856"], (t) => t.replace("SN1**2*UN", "SN1**1*UN").replace("CTT*4*2", "CTT*4*1")));
    await upload(ctx, docs["810"]);
    expect(getOrder(ctx, id).exceptions).toMatchObject([{ code: "INVOICED_OVER_SHIPPED" }]);
    expect(listInvoices(ctx).items[0]!.match).toBe("exceptions");
  });

  it("books each copy in a shipping notice to the order it names", async () => {
    const ctx = tenant();
    const { ids, bytes } = await order(ctx, await partner(ctx), { "PO-1": [[A, 2], [B, 1]], "PO-2": [[B, 1]] });
    const notice = edit((await answers(bytes))["856"], (t) => t.replace(`*EN*${B}\n`, `*EN*${B}*PO*PO-2\n`));
    await upload(ctx, notice);
    expect(ids.map((id) => getOrder(ctx, id).lines.map((line) => line.shipped))).toEqual([[2, 0], [2]]);
  });

  it("flags an invoice line billed against no order of ours", async () => {
    const ctx = tenant();
    const { id, bytes } = await order(ctx, await partner(ctx), { "PO-1": [[A, 2], [B, 1]] });
    const docs = await answers(bytes);
    await upload(ctx, docs["856"]);
    await upload(ctx, edit(docs["810"], (t) => t.replace(`*NT*EN*${B}\n`, `*NT*EN*${B}*PO*PO-9\n`)));
    recomputeOrder(ctx, id);
    expect(getOrder(ctx, id).exceptions).toContainEqual(expect.objectContaining({ code: "NOT_ORDERED" }));
    expect(listInvoices(ctx).items[0]!.match).toBe("exceptions");
  });

  it("flags a shipping notice item sent against no order of ours", async () => {
    const ctx = tenant();
    const { id, bytes } = await order(ctx, await partner(ctx), { "PO-1": [[A, 2], [B, 1]] });
    const docs = await answers(bytes);
    await upload(ctx, edit(docs["856"], (t) => t.replace(`*EN*${B}\n`, `*EN*${B}*PO*PO-9\n`)));
    expect(getOrder(ctx, id).exceptions).toContainEqual(expect.objectContaining({
      code: "NOT_ORDERED", isbn13: null, message: expect.stringContaining("856"),
    }));
    expect(getOrder(ctx, id).lines.map((line) => line.shipped)).toEqual([2, 0]);
  });

  it("flags an accepted acknowledgement line whose PO is not an order here", async () => {
    const ctx = tenant();
    const { id, bytes } = await order(ctx, await partner(ctx), { "PO-1": [[A, 2], [B, 1]] });
    const docs = await answers(bytes);
    const answer = edit(docs["855"], (t) => t.replace(
      `PO1*2*1*UN*20.00*SR*EN*${B}`, `PO1*2*1*UN*20.00*SR*EN*${B}*PO*PO-9`,
    ));
    const held = only(ctx, (await upload(ctx, answer)).file_id);
    expect(held).toMatchObject({ status: "held", hold_reason: expect.stringContaining("PO PO-9") });
    expect(applyHeld(ctx, held.id)).toMatchObject({ status: "applied" });
    expect(getOrder(ctx, id).exceptions).toContainEqual(expect.objectContaining({
      code: "NOT_ORDERED", isbn13: null, message: expect.stringContaining("855"),
    }));
  });

  it("marks the order rejected by a 997", async () => {
    const { ctx, id, out } = await ordered();
    const reject = render997(
      { sender_id: "S2000024", receiver_id: "S1000012", isa13: 9, gs06: 9, usage: "T", date: "20261221", time: "1500", st02: "0001" },
      { group_code: "PO", group_control: String(out.gs06), result: "R", counts: { included: 1, received: 1, accepted: 0 },
        transactions: [{ st01: "850", st02: "0001", result: "R", syntax_errors: ["5"], segments: [] }] },
    );
    await upload(ctx, new TextEncoder().encode(reject));
    expect(getOutbound(ctx, out.id)).toMatchObject({ ack_status: "rejected", status: "sent" });
    expect(getOrder(ctx, id)).toMatchObject({ status: "rejected", exceptions: [{ code: "ORDER_REJECTED" }] });
  });

  it("holds a 997 that answers nothing we sent, even when a person accepts it", async () => {
    const { ctx, out, docs } = await ordered();
    // Another control number, then our number for another kind of file.
    for (const [from, to] of [[/AK1\*PO\*\d+/, "AK1*PO*4444"], [/AK1\*PO/, "AK1*IN"]] as const) {
      const file = await upload(ctx, edit(docs["997"], (t) => t.replace(from, to)));
      expect(only(ctx, file.file_id)).toMatchObject({ status: "held", hold_reason: expect.stringContaining("does not match") });
      expect(() => applyHeld(ctx, only(ctx, file.file_id).id)).toThrow(/does not match/);
    }
    expect(getOutbound(ctx, out.id).ack_status).toBe("none");
  });
});

describe("files and documents that are held", () => {
  it("applies the good transaction beside a damaged one and answers the 997 as partial", async () => {
    const ctx = tenant();
    const { ids, bytes } = await order(ctx, await partner(ctx), { "PO-1": [[A, 2]], "PO-2": [[B, 1]] });
    const file = await upload(ctx, edit((await answers(bytes))["855"], (t) => t.replace(/SE\*\d+\*0002/, "SE*99*0002")));
    const detail = getFile(ctx, file.file_id);
    expect(detail.transactions.map((t) => t.status)).toEqual(["applied", "held"]);
    expect(detail.obligations).toMatchObject([{ result: "P", accepted: 1, received: 2 }]);
    expect(getOrder(ctx, ids[0]!).status).toBe("acknowledged");
    expect(getOrder(ctx, ids[1]!).lines[0]!.acknowledged).toBeNull();
    expect(() => applyHeld(ctx, detail.transactions[1]!.id)).toThrow(/damaged/);
  });

  it("holds a whole file whose envelope counts are wrong", async () => {
    const { ctx, id, docs } = await ordered();
    const file = await upload(ctx, edit(docs["855"], (t) => t.replace(/IEA\*1\*\d+/, "IEA*1*000000999")));
    expect(getFile(ctx, file.file_id)).toMatchObject({ status: "held", transactions: [], obligations: [] });
    expect(getOrder(ctx, id).lines[0]!.acknowledged).toBeNull();
  });

  it("holds a shipping notice whose totals do not add up", async () => {
    const { ctx, id, docs } = await ordered();
    const file = await upload(ctx, edit(docs["856"], (t) => t.replace("CTT*4*2", "CTT*4*3")));
    expect(only(ctx, file.file_id).status).toBe("held");
    expect(getOrder(ctx, id).lines[0]!.shipped).toBe(0);
  });

  it("holds an unknown sender, then files it once the partner exists", async () => {
    const ctx = tenant();
    const file = await upload(ctx, (await answers(stranger()))["855"]);
    expect(getFile(ctx, file.file_id)).toMatchObject({ status: "held", hold_reason: expect.stringContaining("No trading partner") });
    const { id } = await order(ctx, await partner(ctx), { "PO-1": [[A, 2]] });
    expect((await reprocessFile(ctx, file.file_id)).status).toBe("processed");
    expect(getOrder(ctx, id).status).toBe("acknowledged");
    await expect(reprocessFile(ctx, file.file_id)).rejects.toMatchObject({ code: "not_held" });
  });

  it("holds a file for another mailbox or collected from another partner's", async () => {
    const ctx = tenant();
    await partner(ctx);
    const elsewhere = await upload(ctx, (await answers(stranger(), { bookstoreMailbox: "S9999999" }))["855"]);
    expect(getFile(ctx, elsewhere.file_id)).toMatchObject({ status: "held", hold_reason: expect.stringContaining("addressed to S9999999") });
    const birch = await birchPartner(ctx);
    const misdelivered = await collect(ctx, (await answers(stranger()))["855"], birch.id);
    expect(getFile(ctx, misdelivered.file_id)).toMatchObject({ status: "held", hold_reason: expect.stringContaining("not the partner it was collected for") });
  });

  it("holds a file that mixes test and live data", async () => {
    const { ctx, docs } = await ordered();
    const both = edit(docs["855"], (t) => t + new TextDecoder().decode(markedLive(renumber(docs["855"]))));
    expect(getFile(ctx, (await upload(ctx, both)).file_id)).toMatchObject({ status: "held", hold_reason: expect.stringContaining("test and live") });
  });

  it("does not let another partner's document change our order", async () => {
    const { ctx, id, out, bytes } = await ordered();
    await birchPartner(ctx);
    const theirs = await answers(bytes, { partnerMailbox: "S3000036", partnerSan: "3000036" });
    const file = await upload(ctx, theirs["855"]);
    expect(only(ctx, file.file_id)).toMatchObject({ status: "held", hold_reason: expect.stringContaining("PO-1") });
    expect(getOrder(ctx, id)).toMatchObject({ status: "frozen", documents: [] });
    expect(getOutbound(ctx, out.id).status).toBe("manual");
  });

  it("holds a test file when the partner is set up for production only", async () => {
    const ctx = tenant();
    await make(ctx, { environment: "production" });
    const file = await upload(ctx, (await answers(stranger()))["855"]);
    expect(getFile(ctx, file.file_id)).toMatchObject({ status: "held", hold_reason: expect.stringContaining("test files") });
  });

  it("refuses empty and oversized files without storing them", async () => {
    const ctx = tenant();
    await expect(upload(ctx, new Uint8Array())).rejects.toMatchObject({ status: 400 });
    await expect(upload(ctx, new Uint8Array(8_000_001))).rejects.toMatchObject({ status: 413 });
    expect(listFiles(ctx, {}).items).toEqual([]);
  });

  it("keeps the raw file when processing throws", async () => {
    const ctx = testTenant(); // with no store profile, filing fails
    const bytes = (await answers(stranger()))["855"];
    const file = await upload(ctx, bytes);
    expect(getFile(ctx, file.file_id)).toMatchObject({ status: "held", hold_reason: expect.stringContaining("could not be processed") });
    expect(fileBytes(ctx, file.file_id).bytes).toEqual(bytes);
  });

  it("keeps a credit memo held even when a person accepts it", async () => {
    const { ctx, id, docs } = await ordered();
    const file = await upload(ctx, edit(docs["810"], (t) => t.replace(/(BIG\*\d+\*INV-PO-1\*\*PO-1)\n/, "$1***CR\n")));
    const held = only(ctx, file.file_id);
    expect(held).toMatchObject({ status: "held", hold_reason: expect.stringContaining("credit memo") });
    expect(() => applyHeld(ctx, held.id)).toThrow(/credit memo/);
    expect(listInvoices(ctx).items).toMatchObject([{ match: "held" }]);
    expect(getOrder(ctx, id).lines[0]!.invoiced).toBe(0);
    dismissTransaction(ctx, held.id);
    expect(listInvoices(ctx).items).toEqual([]);
  });

  it("files a follow-up acknowledgement only when a person accepts it", async () => {
    const { ctx, id, docs } = await ordered();
    const held = only(ctx, (await upload(ctx, edit(docs["855"], (t) => t.replace("BAK*00*AC", "BAK*04*AC")))).file_id);
    expect(held.status).toBe("held");
    expect(getOrder(ctx, id).lines[0]!.acknowledged).toBeNull();
    expect(applyHeld(ctx, held.id)).toMatchObject({ id: held.id, status: "applied", hold_reason: null });
    expect(getOrder(ctx, id).status).toBe("acknowledged");
    expect(() => applyHeld(ctx, held.id)).toThrow(/held/);
  });
});

describe("live and practice partners", () => {
  it("chooses between two partners that share a mailbox", async () => {
    const ctx = tenant();
    const sandbox = await partner(ctx);
    const production = await make(ctx, { name: "Maple Live", environment: "production" });
    const reply = async (po: string, usage: "T" | "P", partner_id?: string) => {
      const doc = edit((await answers(stranger()))["855"], (t) => t.replaceAll("PO-1", po));
      const bytes = usage === "P" ? markedLive(doc) : doc;
      const file = partner_id ? await collect(ctx, bytes, partner_id) : await upload(ctx, bytes);
      return getFile(ctx, file.file_id);
    };
    // A file marked live is the live side's, even while that side is still being set up.
    expect(await reply("PO-0", "P")).toMatchObject({ status: "processed", partner_id: production.id });
    confirmSan(ctx, production.id);
    activatePartner(ctx, production.id);
    expect(await reply("PO-1", "P")).toMatchObject({ status: "processed", partner_id: production.id });
    expect(await reply("PO-2", "P", sandbox.id)).toMatchObject({ status: "processed", partner_id: sandbox.id });
    expect(await reply("PO-3", "T")).toMatchObject({ status: "processed", partner_id: sandbox.id });
    expect(await reply("PO-4", "T", production.id)).toMatchObject({ status: "held", partner_id: production.id });
  });

  it("keeps a held file with the practice partner it was collected for", async () => {
    const ctx = testTenant({ now: NOW }); // no store profile yet, so the file is held
    const practice = await make(ctx);
    const file = await collect(ctx, markedLive((await answers(stranger()))["855"]), practice.id);
    writeSetting(ctx, "setup.profile", PROFILE);
    await livePartner(ctx);
    expect((await reprocessFile(ctx, file.file_id)).status).toBe("processed");
    expect(getFile(ctx, file.file_id).partner_id).toBe(practice.id);
  });

  it("holds a receipt that could answer either side, so a practice receipt never marks a live order sent", async () => {
    const ctx = tenant();
    const practice = await partner(ctx);
    const live = await livePartner(ctx);
    const tried = await order(ctx, practice, { "TEST-1": [[A, 1]] });
    const real = await order(ctx, live, { "LIVE-1": [[A, 1]] });
    const receipt = markedLive((await answers(tried.bytes))["997"]);

    const file = await upload(ctx, receipt);
    expect(getFile(ctx, file.file_id)).toMatchObject({ status: "held", partner_id: null, hold_reason: expect.stringContaining("may be for Maple Live") });
    expect(getOutbound(ctx, real.out.id)).toMatchObject({ status: "manual", ack_status: "none" });
    // Read and processed again, it is the live side's.
    expect((await reprocessFile(ctx, file.file_id)).status).toBe("processed");
    expect(getOutbound(ctx, real.out.id)).toMatchObject({ status: "sent", ack_status: "accepted" });
  });

  it("moves a misdelivered file once it arrives in the sender's own mailbox, even if dismissed", async () => {
    const { ctx, p, id, docs } = await ordered();
    const birch = await birchPartner(ctx);
    const cedar = await partner(ctx, { name: "Cedar Supply", san: "1000012", mailbox_id: "CEDAR" });
    const first = await collect(ctx, docs["855"], birch.id);
    dismissFile(ctx, first.file_id);
    expect(await collect(ctx, docs["855"], cedar.id)).toMatchObject({ duplicate: true });
    expect(getFile(ctx, first.file_id).partner_id).toBe(birch.id);
    expect(await collect(ctx, docs["855"], p.id)).toEqual({ file_id: first.file_id, duplicate: false, status: "processed" });
    expect(getOrder(ctx, id).status).toBe("acknowledged");
    expect(await collect(ctx, docs["855"], birch.id)).toMatchObject({ duplicate: true });
    expect(getFile(ctx, first.file_id).partner_id).toBe(p.id);
  });

  it("does not undo newer documents when a stray is moved", async () => {
    const { ctx, p, id, bytes, docs } = await ordered();
    const birch = await birchPartner(ctx);
    const oldAnswer = edit((await answers(bytes))["855"], (t) => t.replace(/^(ACK\*)\w+\*\d+/m, "$1IA*1"));
    await collect(ctx, oldAnswer, birch.id);
    const receipt = await collect(ctx, docs["997"], birch.id);
    const invoice = await collect(ctx, docs["810"], birch.id);
    ctx.at("2026-12-21T16:00:00.000Z");
    await collect(ctx, renumber(docs["997"], 902), p.id);
    await collect(ctx, renumber(docs["855"], 902), p.id);
    const corrected = await collect(ctx, renumber(edit(docs["810"], (t) => t.replace(/^(BIG\*)\d{8}/m, "$120261222")), 901), p.id);
    ctx.at("2026-12-21T17:00:00.000Z");
    for (const stray of [oldAnswer, docs["997"], docs["810"]]) await collect(ctx, stray, p.id);

    expect(getOrder(ctx, id).lines[0]!.acknowledged).toBe(2);
    expect(only(ctx, receipt.file_id)).toMatchObject({ status: "held", hold_reason: expect.stringContaining("later receipt") });
    expect(only(ctx, invoice.file_id)).toMatchObject({ status: "held", hold_reason: expect.stringContaining("later version of invoice") });
    expect(only(ctx, corrected.file_id).status).toBe("applied");
  });

  it("moves a file from practice to live only when practice knew none of its orders", async () => {
    const ctx = tenant();
    const practice = await partner(ctx, { auto_997: false });
    const live = await livePartner(ctx, { auto_997: false });
    const real = await order(ctx, live, { "LIVE-1": [[A, 1]] });
    const reply = markedLive((await answers(edit(real.bytes, (t) => t.replace(/^(ISA(?:\*[^*]*){14}\*)P/, "$1T"))))["855"]);
    const first = await collect(ctx, reply, practice.id);
    // The live side has no mailbox, so a person uploads what the supplier sent.
    expect(await upload(ctx, reply)).toMatchObject({ file_id: first.file_id, duplicate: false });
    expect(getFile(ctx, first.file_id)).toMatchObject({ partner_id: live.id });
    expect(getOrder(ctx, real.id).status).toBe("acknowledged");
    // Only the live side still owes a receipt.
    expect(getFile(ctx, first.file_id).obligations.filter((o) => o.status === "due").map((o) => o.partner_id)).toEqual([live.id]);

    // A practice order that is a draft again is still the practice side's.
    const tried = await order(ctx, practice, { "TEST-1": [[A, 1]] });
    const answer = markedLive((await answers(tried.bytes))["855"]);
    cancelOutbound(ctx, tried.out.id);
    const kept = await collect(ctx, answer, practice.id);
    expect(await upload(ctx, answer)).toMatchObject({ duplicate: true });
    expect(getFile(ctx, kept.file_id).partner_id).toBe(practice.id);
  });

  it("refuses to apply an oversized 855 whose later lines were not read", async () => {
    const { ctx, p, bytes, id } = await ordered();
    const base855 = (await answers(bytes))["855"];
    const bigBytes = edit(base855, (t) => {
      const term = t[105]!;
      const oneLine = (n: number) => `PO1*${n}*1*UN*10.00*NT*EN*${A}${term}ACK*AC*1*UN***DR*20261224${term}`;
      const pattern = new RegExp(`PO1\\*[\\s\\S]*?CTT\\*\\d+\\*\\d+\\${term}`);
      const replaced = t.replace(pattern, `${Array.from({ length: 2001 }, (_, i) => oneLine(i + 1)).join("")}CTT*2001*2001${term}`);
      const segs = replaced.split(term).map((s) => s.trim()).filter(Boolean);
      const stIdx = segs.findIndex((s) => s.startsWith("ST*"));
      const seIdx = segs.findIndex((s) => s.startsWith("SE*"));
      return replaced.replace(/SE\*\d+\*/, `SE*${seIdx - stIdx + 1}*`);
    });
    const stored = await collect(ctx, bigBytes, p.id);
    const tx = getFile(ctx, stored.file_id).transactions[0]!;
    expect(tx.status).toBe("held");
    expect(tx.findings.some((f) => f.code === "TOO_MANY_LINES")).toBe(true);
    expect(() => applyHeld(ctx, tx.id)).toThrow(/more than 2,000 lines/);
    expect(getOrder(ctx, id).status).toBe("frozen");
  });

  it("refuses to apply an oversized 810 even when 200+ earlier findings overflow", async () => {
    const { ctx, p, bytes, id } = await ordered();
    const base810 = (await answers(bytes))["810"];
    const makeBig = (badLines: number) => edit(base810, (t) => {
      const term = t[105]!;
      const line = (n: number) => n <= badLines
        ? `IT1*${n}*1*UN*0.00*ZZ*EN*${A}${term}`
        : `IT1*${n}*1*UN*10.00*NT*EN*${A}${term}`;
      const pattern = new RegExp(`IT1\\*[\\s\\S]*?CTT\\*\\d+\\*\\d+\\${term}`);
      const replaced = t.replace(pattern, `${Array.from({ length: 2001 }, (_, i) => line(i + 1)).join("")}CTT*2001*2001${term}`);
      const segs = replaced.split(term).map((s) => s.trim()).filter(Boolean);
      const stIdx = segs.findIndex((s) => s.startsWith("ST*"));
      const seIdx = segs.findIndex((s) => s.startsWith("SE*"));
      return replaced.replace(/SE\*\d+\*/, `SE*${seIdx - stIdx + 1}*`);
    });

    for (const [badLines, tag] of [[0, "clean"], [250, "flooded"]] as const) {
      const stored = await ingestFile(ctx, { bytes: makeBig(badLines), filename: `big-${tag}.edi`, source: "transport", transport_object_id: `big-${tag}.edi`, partner_id: p.id });
      const tx = getFile(ctx, stored.file_id).transactions[0]!;
      expect(tx.status).toBe("held");
      expect(tx.hold_reason).toContain("Ask the supplier to split it into smaller documents");
      expect(tx.findings.some((f) => f.code === "TOO_MANY_LINES")).toBe(true);
      if (tag === "flooded") expect(tx.hold_reason).toContain("other problems");
      else expect(tx.hold_reason).not.toContain("other problems");
      expect(() => applyHeld(ctx, tx.id)).toThrow(/more than 2,000 lines/);
      expect(getOrder(ctx, id).status).toBe("frozen");
    }
  });

  it("holds a clean truncated 856 without claiming it has other problems", async () => {
    const { ctx, p, id, docs } = await ordered();
    const file = await collect(ctx, truncated856(docs["856"], "clean"), p.id);
    const tx = only(ctx, file.file_id);
    expect(tx.status).toBe("held");
    expect(tx.findings.some((f) => f.code === "ITEM_LIMIT")).toBe(true);
    expect(tx.hold_reason).toContain("cannot be filed because it was cut off");
    expect(tx.hold_reason).not.toContain("other problems");
    expect(() => applyHeld(ctx, tx.id)).toThrow(/cut off/);
    expect(getOrder(ctx, id).status).toBe("frozen");
  });

  it("holds a truncated 856 with both cut-off and other problems, and refuses manual apply", async () => {
    const { ctx, p, id, docs } = await ordered();
    const file = await collect(ctx, truncated856(docs["856"], "mixed"), p.id);
    const tx = only(ctx, file.file_id);
    expect(tx.status).toBe("held");
    expect(tx.findings.some((f) => f.code === "ITEM_LIMIT")).toBe(true);
    expect(tx.hold_reason).toContain("cannot be filed because it was cut off");
    expect(tx.hold_reason).toContain("other problems");
    expect(() => applyHeld(ctx, tx.id)).toThrow(/cut off/);
    expect(getOrder(ctx, id).status).toBe("frozen");
  });

  it("says a cut-off 856 was truncated even when its findings overflowed without a limit code", async () => {
    const { ctx, p, docs } = await ordered();
    const file = await collect(ctx, truncated856(docs["856"], "overflow"), p.id);
    const tx = only(ctx, file.file_id);
    expect(tx.status).toBe("held");
    expect(tx.findings.some((f) => ["TOO_MANY_LINES", "HL_LIMIT", "ITEM_LIMIT", "EVIDENCE_LIMIT"].includes(f.code))).toBe(false);
    expect(tx.hold_reason).toContain("cannot be filed because it was cut off");
    expect(tx.hold_reason).toContain("other problems");
    expect(() => applyHeld(ctx, tx.id)).toThrow(/cut off/);
  });

  it("keeps a rejected file marked rejected when its move failed and a later read fails", async () => {
    const ctx = tenant();
    const p = await partner(ctx, { transport: { kind: "virtual" }, poll_minutes: 30 });
    ctx.sql.run(
      "INSERT INTO sandbox_inbox (id, partner_id, filename, document_type, byte_length, received_at) VALUES ('sbx-empty', ?, 'empty.edi', '855', 0, ?)",
      p.id, NOW,
    );
    let failSettle = true, failGet = false;
    transportOverride.wrap = (transport) => ({
      ...transport,
      get: async (id) => {
        if (failGet) throw new Error("Temporary read failure.");
        return transport.get(id);
      },
      settle: async (id, input) => {
        if (failSettle) { failSettle = false; throw new Error("Archive folder unavailable."); }
        return transport.settle(id, input);
      },
    });
    try {
      for (let check = 1; check <= 3; check += 1) await pollPartner(ctx, p.id);
      expect(failedFiles(ctx, p.id)).toContainEqual(expect.objectContaining({
        id: "sbx-empty", tries: 3, failures: 3, stage: "reject", error: "Archive folder unavailable.",
      }));
      failGet = true;
      await pollPartner(ctx, p.id);
      expect(failedFiles(ctx, p.id)).toContainEqual(expect.objectContaining({
        id: "sbx-empty", tries: 3, failures: 4, stage: "reject", error: "Temporary read failure.",
      }));
      expect(listFiles(ctx).items).toMatchObject([{
        filename: "empty.edi", status: "held", hold_reason: expect.stringContaining("The file is empty."),
      }]);
    } finally {
      transportOverride.wrap = null;
    }
  });
});
