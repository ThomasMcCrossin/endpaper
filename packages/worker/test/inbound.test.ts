import type { Partner } from "@endpaper/admin";
import { render850, render997, VirtualPartnerTransport, type VirtualPartnerConfig } from "@endpaper/edi";
import { describe, expect, it, vi } from "vitest";
import { readBytes, writeSetting } from "../src/db/store.ts";
import {
  applyHeld, dismissFile, dismissTransaction, duePolls, fileBytes, getFile, getTransaction, ingestFile, listFiles, pollPartner, reprocessFile, waiveObligation,
} from "../src/edi/inbound.ts";
import { createOrder, getOrder } from "../src/edi/orders.ts";
import { cancelOutbound, flushOutbound, freezeOrders, getOutbound, queueAck, releaseOutbound } from "../src/edi/outbound.ts";
import { activatePartner, confirmSan, createPartner, updatePartner } from "../src/edi/partners.ts";
import { listInvoices, listShipments } from "../src/edi/receiving.ts";
import { recomputeOrder } from "../src/edi/reconcile.ts";
import { NodeSqlDriver, testTenant, type TestTenant } from "./support/tenant.ts";

vi.mock("../src/edi/outbound.ts", async (original) => {
  const real = await original<typeof import("../src/edi/outbound.ts")>();
  return { ...real, queueAck: vi.fn(real.queueAck) };
});

const A = "9780000000019";
const B = "9780000000026";
const NOW = "2026-12-21T15:00:00.000Z";
type Doc = "997" | "855" | "856" | "810";

function tenant(): TestTenant {
  const ctx = testTenant({ now: NOW });
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
    province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
  });
  return ctx;
}

async function partner(ctx: TestTenant, extra: Record<string, unknown> = {}): Promise<Partner> {
  const made = await createPartner(ctx, { name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: "manual" }, ...extra });
  return activatePartner(ctx, made.id);
}

/** Orders frozen together and released; the outbound file holds one 850 for each. */
async function order(ctx: TestTenant, p: Partner, orders: Record<string, [string, number][]>) {
  const ids = Object.entries(orders).map(([po_number, lines]) => createOrder(ctx, {
    partner_id: p.id, po_number, lines: lines.map(([isbn13, qty]) => ({ isbn13, qty, unit_price_cents: 2000 })),
  }).id);
  const [out] = await freezeOrders(ctx, { partner_id: p.id, order_ids: ids });
  releaseOutbound(ctx, out!.id);
  return { ids, out: out!, bytes: readBytes(ctx.sql, out!.file_id) };
}

/** What the practice partner answers to an 850. */
async function answers(bytes: Uint8Array, config: VirtualPartnerConfig = {}): Promise<Record<Doc, Uint8Array>> {
  const practice = new VirtualPartnerTransport({ now: () => new Date(NOW), ...config });
  await practice.put({ filename: "850.edi", payload: bytes });
  const out = {} as Record<Doc, Uint8Array>;
  for (const object of await practice.list()) out[object.document_type as Doc] = await practice.get(object.id);
  return out;
}

/** Puts copies counted against an order, and works out the order again. */
function count(ctx: TestTenant, order_id: string, counts: Record<string, number>): void {
  for (const [isbn13, received] of Object.entries(counts))
    ctx.sql.run("INSERT INTO order_received (order_id, isbn13, received) VALUES (?, ?, ?)", order_id, isbn13, received);
  recomputeOrder(ctx, order_id);
}

const edit = (bytes: Uint8Array, change: (text: string) => string): Uint8Array => new TextEncoder().encode(change(new TextDecoder().decode(bytes)));
const upload = (ctx: TestTenant, bytes: Uint8Array, partner_id?: string) => ingestFile(ctx, { bytes, filename: "in.edi", source: "upload", ...(partner_id === undefined ? {} : { partner_id }) });
const only = (ctx: TestTenant, file_id: string) => getFile(ctx, file_id).transactions[0]!;

const plain850 = (po: string, qty = 2) => new TextEncoder().encode(render850(
  { sender_id: "S1000012", receiver_id: "S2000024", isa13: 1, gs06: 1, usage: "T", date: "20261221", time: "1500", st02: "0001" },
  { po_number: po, order_date: "20261221", currency: "CAD", backorder: "O", bill_to_san: "1000012", ship_to_san: "1000012", vendor_san: "2000024",
    lines: [{ isbn13: A, qty, price_basis: "SR", unit_price_cents: 2000 }] },
));

describe("the practice partner from order to invoice", () => {
  it("files 997, 855, 856 and 810 and leaves the order complete", async () => {
    const ctx = tenant();
    const p = await partner(ctx, { transport: { kind: "virtual" }, poll_minutes: 30 });
    const { ids, out } = await order(ctx, p, { "PO-1": [[A, 2], [B, 1]] });
    await flushOutbound(ctx);
    expect(duePolls(ctx)).toEqual([p.id]);

    expect(await pollPartner(ctx, p.id)).toEqual({ fetched: 4, duplicates: 0, held: 0, errors: [] });
    expect(getOrder(ctx, ids[0]!)).toMatchObject({ status: "invoiced", exceptions: [], lines: [{ received: 0 }, { received: 0 }] });
    count(ctx, ids[0]!, { [A]: 2, [B]: 1 });
    const done = getOrder(ctx, ids[0]!);
    expect(done.exceptions).toEqual([]);
    expect(done.status).toBe("complete");
    expect(done.lines[0]).toMatchObject({ ordered: 2, acknowledged: 2, shipped: 2, invoiced: 2, received: 2 });
    expect(getOutbound(ctx, out.id).ack_status).toBe("accepted");
    expect(listInvoices(ctx).items).toMatchObject([{ match: "matched", residual_cents: 0, invoice_number: "INV-PO-1" }]);
    expect(listShipments(ctx).items).toMatchObject([{ unit_count: 3, carton_count: 1 }]);
    // A 997 is owed for the 855, 856 and 810, never for the 997.
    const obligations = listFiles(ctx, { direction: "inbound" }).items.flatMap((f) => getFile(ctx, f.id).obligations);
    expect(obligations.map((o) => o.status)).toEqual(["queued", "queued", "queued"]);
    expect(duePolls(ctx)).toEqual([]);
    expect(await pollPartner(ctx, p.id)).toEqual({ fetched: 0, duplicates: 0, held: 0, errors: [] });
  });

  it("records a failed check and still schedules the next one", async () => {
    const ctx = tenant();
    const p = await partner(ctx, { poll_minutes: 30, transport: { kind: "virtual" } });
    ctx.sql.run("UPDATE partners SET transport = ? WHERE id = ?", JSON.stringify({ kind: "sftp", folders: {} }), p.id);
    const result = await pollPartner(ctx, p.id);
    expect(result.errors).toHaveLength(1);
    expect(ctx.sql.get("SELECT last_error, next_poll_at FROM partners WHERE id = ?", p.id))
      .toMatchObject({ last_error: result.errors[0], next_poll_at: "2026-12-21T15:30:00.000Z" });
  });

  it("refuses to check a partner whose files are moved by hand", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    ctx.sql.run("UPDATE partners SET next_poll_at = ? WHERE id = ?", ctx.now().toISOString(), p.id);
    await expect(pollPartner(ctx, p.id)).rejects.toMatchObject({ code: "manual_partner" });
    // Or the alarm would come straight back for it.
    expect(duePolls(ctx)).toEqual([]);
  });
});

describe("documents over time", () => {
  it("follows a partial backorder through a second shipment and invoice", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const { ids, out, bytes } = await order(ctx, p, { "PO-1": [[A, 5]] });
    const first = await answers(bytes, { backorderByIsbn: { [A]: 2 } });
    for (const doc of ["855", "856", "810"] as const) await upload(ctx, first[doc]);
    // The documents prove the unsent file arrived.
    expect(getOutbound(ctx, out.id).status).toBe("sent");
    expect(getOrder(ctx, ids[0]!)).toMatchObject({ status: "invoiced", exceptions: [{ code: "BACKORDERED" }] });
    expect(listInvoices(ctx).items[0]!.match).toBe("matched");

    const rest = await answers(plain850("PO-1"), { lastSequence: 50 });
    const second = (b: Uint8Array) => edit(b, (t) => t.replaceAll("SHIP-PO-1", "SHIP-PO-1-B").replaceAll("INV-PO-1", "INV-PO-1-B"));
    await upload(ctx, second(rest["856"]));
    await upload(ctx, second(rest["810"]));
    count(ctx, ids[0]!, { [A]: 5 });
    const done = getOrder(ctx, ids[0]!);
    expect(done.status).toBe("complete");
    expect(done.exceptions).toEqual([]);
    expect(done.lines[0]).toMatchObject({ acknowledged: 3, backordered: 2, shipped: 5, invoiced: 5 });
  });

  it("ignores the same bytes a second time", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const { bytes } = await order(ctx, p, { "PO-1": [[A, 2]] });
    const docs = await answers(bytes);
    const first = await upload(ctx, docs["856"]);
    expect(await upload(ctx, docs["856"])).toEqual({ file_id: first.file_id, duplicate: true, status: "processed" });
    expect(listFiles(ctx, { direction: "inbound" }).items).toHaveLength(1);
    expect(fileBytes(ctx, first.file_id).bytes).toEqual(docs["856"]);
  });

  it("does not count documents twice when they are sent again in new envelopes", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const { ids, bytes } = await order(ctx, p, { "PO-1": [[A, 2]] });
    const first = await answers(bytes);
    const again = await answers(bytes, { lastSequence: 500 });
    // The practice partner numbers cartons from its sequence; a resend carries the same carton.
    const carton = /MAN\*GM\*\d+/.exec(new TextDecoder().decode(first["856"]))![0];
    again["856"] = edit(again["856"], (t) => t.replace(/MAN\*GM\*\d+/, carton));
    for (const doc of ["855", "856", "810"] as const) await upload(ctx, first[doc]);
    for (const doc of ["855", "856", "810"] as const) {
      const resent = await upload(ctx, again[doc]);
      expect(only(ctx, resent.file_id).status).toBe("superseded");
      // A resent file still owes its own 997.
      expect(getFile(ctx, resent.file_id).obligations).toHaveLength(1);
    }
    expect(getOrder(ctx, ids[0]!).lines[0]).toMatchObject({ acknowledged: 2, shipped: 2, invoiced: 2 });
    expect(listInvoices(ctx).items).toHaveLength(1);
  });

  it("files a repeated answer that changes only the currency", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const { ids, bytes } = await order(ctx, p, { "PO-1": [[A, 2]] });
    const docs = await answers(bytes);
    await upload(ctx, docs["855"]);
    const inUsd = edit(docs["855"], (t) => t.replace(/CUR\*SE\*CAD/, "CUR*SE*USD").replace(/^(ISA(?:\*[^*]*){12}\*)\d{9}/, "$1000000900")
      .replace(/^(GS(?:\*[^*]*){5}\*)\d+/m, "$1900").replace(/^(GE\*\d+\*)\d+/m, "$1900").replace(/^(IEA\*1\*)\d+/m, "$1000000900"));
    expect(new TextDecoder().decode(inUsd)).toContain("CUR*SE*USD");
    const file = await upload(ctx, inUsd);
    expect(only(ctx, file.file_id).status).toBe("applied");
    expect(getOrder(ctx, ids[0]!).exceptions.map((e) => e.code)).toContain("CURRENCY_MISMATCH");
  });

  it("flags an invoice that arrives before the shipment notice, then matches it", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const { ids, bytes } = await order(ctx, p, { "PO-1": [[A, 2]] });
    const docs = await answers(bytes);
    await upload(ctx, docs["810"]);
    expect(getOrder(ctx, ids[0]!).exceptions).toMatchObject([{ code: "INVOICED_NOT_SHIPPED" }]);
    expect(listInvoices(ctx).items[0]!.match).toBe("exceptions");
    await upload(ctx, docs["856"]);
    expect(getOrder(ctx, ids[0]!)).toMatchObject({ status: "invoiced", exceptions: [] });
    expect(listInvoices(ctx).items[0]!.match).toBe("matched");
  });

  it("flags an invoice for more than was shipped", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const { ids, bytes } = await order(ctx, p, { "PO-1": [[A, 2]] });
    const docs = await answers(bytes);
    await upload(ctx, edit(docs["856"], (t) => t.replace("SN1**2*UN", "SN1**1*UN").replace("CTT*4*2", "CTT*4*1")));
    await upload(ctx, docs["810"]);
    expect(getOrder(ctx, ids[0]!).exceptions).toMatchObject([{ code: "INVOICED_OVER_SHIPPED" }]);
    expect(listInvoices(ctx).items[0]!.match).toBe("exceptions");
  });

  it("applies the part of an invoice that names a known order and flags the rest", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const { ids, bytes } = await order(ctx, p, { "PO-1": [[A, 2], [B, 1]] });
    const docs = await answers(bytes);
    const mixed = edit(docs["810"], (t) => t.replace(`*NT*EN*${B}\n`, `*NT*EN*${B}*PO*PO-9\n`));
    const file = await upload(ctx, mixed);
    expect(only(ctx, file.file_id)).toMatchObject({ status: "applied", po_numbers: ["PO-1", "PO-9"] });
    expect(getOrder(ctx, ids[0]!).lines.map((l) => l.invoiced)).toEqual([2, 0]);
    expect(listInvoices(ctx).items[0]!.match).toBe("exceptions");
  });

  it("marks the order rejected when the 997 rejects it", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const { ids, out } = await order(ctx, p, { "PO-1": [[A, 2]] });
    const reject = render997(
      { sender_id: "S2000024", receiver_id: "S1000012", isa13: 9, gs06: 9, usage: "T", date: "20261221", time: "1500", st02: "0001" },
      { group_code: "PO", group_control: String(out.gs06), result: "R", counts: { included: 1, received: 1, accepted: 0 },
        transactions: [{ st01: "850", st02: "0001", result: "R", syntax_errors: ["5"], segments: [] }] },
    );
    const file = await upload(ctx, new TextEncoder().encode(reject));
    expect(only(ctx, file.file_id)).toMatchObject({ status: "applied", po_numbers: ["PO-1"] });
    expect(getFile(ctx, file.file_id).obligations).toEqual([]);
    expect(getOutbound(ctx, out.id)).toMatchObject({ ack_status: "rejected", status: "sent" });
    expect(getOrder(ctx, ids[0]!)).toMatchObject({ status: "rejected", exceptions: [{ code: "ORDER_REJECTED" }] });
  });

  it("holds a 997 that answers nothing we sent", async () => {
    const ctx = tenant();
    await partner(ctx);
    const docs = await answers(plain850("PO-1"));
    const file = await upload(ctx, docs["997"]);
    expect(only(ctx, file.file_id)).toMatchObject({ status: "held", hold_reason: expect.stringContaining("does not match") });
  });
});

describe("files and documents that are held", () => {
  it("applies the good transaction beside a damaged one and answers P", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const { ids, bytes } = await order(ctx, p, { "PO-1": [[A, 2]], "PO-2": [[B, 1]] });
    const docs = await answers(bytes);
    const file = await upload(ctx, edit(docs["855"], (t) => t.replace(/SE\*\d+\*0002/, "SE*99*0002")));
    const detail = getFile(ctx, file.file_id);
    expect(detail.transactions.map((t) => t.status)).toEqual(["applied", "held"]);
    expect(detail.obligations).toMatchObject([{ result: "P", accepted: 1, received: 2 }]);
    expect(getOrder(ctx, ids[0]!).status).toBe("acknowledged");
    // Both orders left in one file, so the good answer proves the second arrived too.
    expect(getOrder(ctx, ids[1]!)).toMatchObject({ status: "sent", documents: [{ status: "held" }] });
    expect(() => applyHeld(ctx, detail.transactions[1]!.id)).toThrow(/damaged/);
  });

  it("holds a whole file whose envelope does not add up", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const { ids, bytes } = await order(ctx, p, { "PO-1": [[A, 2]] });
    const docs = await answers(bytes);
    const file = await upload(ctx, edit(docs["855"], (t) => t.replace(/IEA\*1\*\d+/, "IEA*1*000000999")));
    expect(getFile(ctx, file.file_id)).toMatchObject({ status: "held", hold_reason: expect.stringMatching(/damaged|cut short/), transactions: [], obligations: [] });
    expect(getOrder(ctx, ids[0]!).status).not.toBe("acknowledged");
  });

  it("holds an unknown sender, then files it once the partner exists", async () => {
    const ctx = tenant();
    const docs = await answers(plain850("PO-1"));
    const file = await upload(ctx, docs["855"]);
    expect(file.status).toBe("held");
    expect(getFile(ctx, file.file_id)).toMatchObject({ hold_reason: expect.stringContaining("No trading partner"), transactions: [], obligations: [] });

    const p = await partner(ctx);
    const { ids } = await order(ctx, p, { "PO-1": [[A, 2]] });
    expect((await reprocessFile(ctx, file.file_id)).status).toBe("processed");
    expect(getOrder(ctx, ids[0]!).status).toBe("acknowledged");
    await expect(reprocessFile(ctx, file.file_id)).rejects.toMatchObject({ code: "not_held" });
  });

  it("holds a file for another mailbox, from another partner, or that is not X12", async () => {
    const ctx = tenant();
    await partner(ctx);
    const elsewhere = await answers(plain850("PO-1"), { bookstoreMailbox: "S9999999" });
    const wrong = await upload(ctx, elsewhere["855"]);
    expect(getFile(ctx, wrong.file_id).hold_reason).toContain("S9999999");

    const docs = await answers(plain850("PO-1"));
    const mismatched = await upload(ctx, docs["855"], "tp_other");
    expect(mismatched.status).toBe("held");

    const text = await upload(ctx, new TextEncoder().encode("hello"));
    expect(getFile(ctx, text.file_id)).toMatchObject({ status: "held", hold_reason: expect.stringContaining("X12") });
    dismissFile(ctx, text.file_id);
    expect(getFile(ctx, text.file_id)).toMatchObject({ status: "processed", hold_reason: expect.stringContaining("X12") });
  });

  it("holds a test file when the partner is set up for production only", async () => {
    const ctx = tenant();
    await createPartner(ctx, { name: "Maple Book Distribution", san: "2000024", environment: "production", transport: { kind: "manual" } });
    const file = await upload(ctx, (await answers(plain850("PO-1")))["855"]);
    expect(getFile(ctx, file.file_id).hold_reason).toContain("test files");
  });

  it("refuses empty and oversized files without storing them", async () => {
    const ctx = tenant();
    await expect(upload(ctx, new Uint8Array())).rejects.toMatchObject({ status: 400 });
    await expect(upload(ctx, new Uint8Array(8_000_001))).rejects.toMatchObject({ status: 413 });
    expect(listFiles(ctx, {}).items).toEqual([]);
  });

  it("keeps the raw file when processing throws", async () => {
    const ctx = testTenant(); // no store profile, so the mailbox cannot be checked
    const docs = await answers(plain850("PO-1"));
    const file = await upload(ctx, docs["855"]);
    expect(getFile(ctx, file.file_id)).toMatchObject({ status: "held", hold_reason: expect.stringContaining("store profile") });
    expect(fileBytes(ctx, file.file_id).bytes).toEqual(docs["855"]);
  });

  it("does not let another partner's document change our order", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    await partner(ctx, { name: "Birch Wholesale", san: "3000036" });
    const { ids, out, bytes } = await order(ctx, p, { "PO-1": [[A, 2]] });
    const docs = await answers(bytes, { partnerMailbox: "S3000036", partnerSan: "3000036" });
    const file = await upload(ctx, docs["855"]);
    expect(only(ctx, file.file_id)).toMatchObject({ status: "held", hold_reason: expect.stringContaining("PO-1") });
    expect(getOrder(ctx, ids[0]!)).toMatchObject({ status: "frozen", documents: [] });
    expect(getOutbound(ctx, out.id).status).not.toBe("sent");
  });

  it("holds a credit memo even when someone accepts it, and lists it as held", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const { ids, bytes } = await order(ctx, p, { "PO-1": [[A, 2]] });
    const credit = edit((await answers(bytes))["810"], (t) => t.replace(/(BIG\*\d+\*INV-PO-1\*\*PO-1)\n/, "$1***CR\n"));
    const file = await upload(ctx, credit);
    const held = only(ctx, file.file_id);
    expect(held).toMatchObject({ status: "held", hold_reason: expect.stringContaining("credit") });
    expect(() => applyHeld(ctx, held.id)).toThrow(/credit/);
    expect(only(ctx, file.file_id).status).toBe("held");
    expect(listInvoices(ctx).items).toMatchObject([{ match: "held" }]);
    expect(getOrder(ctx, ids[0]!).lines[0]!.invoiced).toBe(0);
    dismissTransaction(ctx, held.id);
    expect(listInvoices(ctx).items).toEqual([]);
    expect(only(ctx, file.file_id).status).toBe("dismissed");
  });

  it("files a follow-up acknowledgement only when a person accepts it", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const { ids, bytes } = await order(ctx, p, { "PO-1": [[A, 2]] });
    const change = edit((await answers(bytes))["855"], (t) => t.replace("BAK*00*AC", "BAK*04*AC"));
    const file = await upload(ctx, change);
    const held = only(ctx, file.file_id);
    expect(held.status).toBe("held");
    expect(getOrder(ctx, ids[0]!).lines[0]!.acknowledged).toBeNull();
    expect(applyHeld(ctx, held.id)).toMatchObject({ id: held.id, status: "applied", hold_reason: null });
    expect(getOrder(ctx, ids[0]!)).toMatchObject({ status: "acknowledged", documents: [{ status: "applied" }] });
    expect(() => applyHeld(ctx, held.id)).toThrow(/held/);
  });

  it("leaves the 997 due when it cannot be queued, and lets it be waived once", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const { bytes } = await order(ctx, p, { "PO-1": [[A, 2]] });
    vi.mocked(queueAck).mockRejectedValueOnce(new Error("unavailable"));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const file = await upload(ctx, (await answers(bytes))["855"]);
    quiet.mockRestore();
    expect(file.status).toBe("processed");
    const [owed] = getFile(ctx, file.file_id).obligations;
    expect(owed!.status).toBe("due");
    waiveObligation(ctx, owed!.id);
    expect(() => waiveObligation(ctx, owed!.id)).toThrow(/still due/);
  });
});

describe("which partner a file belongs to", () => {
  /** ISA15 is one character, so the fixed-width header keeps its length. */
  const marked = (bytes: Uint8Array, usage: "T" | "P") => edit(bytes, (t) => t.replace(/^(ISA(?:\*[^*]*){14}\*)[PT]/, `$1${usage}`));

  it.each(["T", "P"] as const)("applies a %s reply from a sandbox partner and answers it", async (usage) => {
    const ctx = tenant();
    const p = await partner(ctx);
    const { ids, bytes } = await order(ctx, p, { "PO-1": [[A, 2]] });
    const reply = marked((await answers(bytes))["855"], usage);
    expect(new TextDecoder().decode(reply)).toContain(`*${usage}*`);
    const file = await upload(ctx, reply);
    expect(file.status).toBe("processed");
    expect(only(ctx, file.file_id).status).toBe("applied");
    expect(getOrder(ctx, ids[0]!).status).toBe("acknowledged");
    expect(getFile(ctx, file.file_id)).toMatchObject({ partner_id: p.id, obligations: [{ partner_id: p.id }] });
  });

  it("takes only live files for a production partner", async () => {
    const ctx = tenant();
    const made = await createPartner(ctx, { name: "Maple Live", san: "2000024", environment: "production", transport: { kind: "manual" } });
    const reply = (await answers(plain850("PO-1")))["855"];
    const test = await upload(ctx, reply);
    expect(getFile(ctx, test.file_id).hold_reason).toContain("test files");
    const file = await upload(ctx, marked(reply, "P"));
    expect(getFile(ctx, file.file_id)).toMatchObject({ status: "processed", partner_id: made.id });
  });

  it("chooses between two partners that share a mailbox", async () => {
    const ctx = tenant();
    const sandbox = await partner(ctx);
    const production = await createPartner(ctx, { name: "Maple Live", san: "2000024", environment: "production", transport: { kind: "manual" } });
    const reply = async (po: string, usage: "T" | "P", partner_id?: string) => {
      const file = await upload(ctx, marked((await answers(plain850(po)))["855"], usage), partner_id);
      return getFile(ctx, file.file_id);
    };
    // A live partner still being set up has been sent nothing, so it cannot be the one answering.
    expect(await reply("PO-0", "P")).toMatchObject({ status: "processed", partner_id: sandbox.id });
    confirmSan(ctx, production.id);
    activatePartner(ctx, production.id);
    expect(await reply("PO-1", "P")).toMatchObject({ status: "processed", partner_id: production.id });
    expect(await reply("PO-2", "P", sandbox.id)).toMatchObject({ status: "processed", partner_id: sandbox.id });
    expect(await reply("PO-3", "T")).toMatchObject({ status: "processed", partner_id: sandbox.id });
    expect(await reply("PO-4", "T", production.id)).toMatchObject({ status: "held", hold_reason: expect.stringContaining("not the partner") });
  });

  it("stops checks for a supplier changed to files by hand, and starts them again when it is changed back", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const next = () => ctx.sql.get<{ next_poll_at: string | null }>("SELECT next_poll_at FROM partners WHERE id = ?", p.id)!.next_poll_at;
    await updatePartner(ctx, p.id, { transport: { kind: "virtual" }, poll_minutes: 15 });
    expect(next()).not.toBeNull();
    await updatePartner(ctx, p.id, { transport: { kind: "manual" } });
    expect(next()).toBeNull();
    activatePartner(ctx, p.id);
    expect(next()).toBeNull();
    await updatePartner(ctx, p.id, { transport: { kind: "virtual" } });
    expect(next()).not.toBeNull();
  });
});

describe("a file stays with the partner it was collected for", () => {
  async function two(ctx: TestTenant) {
    const maple = await partner(ctx);
    const birch = await partner(ctx, { name: "Birch Wholesale", san: "3000036" });
    return { maple, birch };
  }
  const collect = (ctx: TestTenant, bytes: Uint8Array, partner_id: string) =>
    ingestFile(ctx, { bytes, filename: "in.edi", source: "transport", transport_object_id: "in:in.edi", partner_id });

  it("when held, and through processing it again", async () => {
    const ctx = tenant();
    const { birch } = await two(ctx);
    const file = await collect(ctx, (await answers(plain850("PO-1")))["855"], birch.id);
    expect(getFile(ctx, file.file_id)).toMatchObject({ status: "held", partner_id: birch.id, hold_reason: expect.stringContaining("own mailbox") });
    expect((await reprocessFile(ctx, file.file_id)).status).toBe("held");
    expect(getFile(ctx, file.file_id)).toMatchObject({ partner_id: birch.id, transactions: [] });
  });

  it("never reaches the live partner from the practice mailbox", async () => {
    const ctx = tenant();
    // No store profile yet, so the file is held by the fallback after the transaction fails.
    const bare = testTenant({ now: NOW });
    const made = await createPartner(bare, { name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: "manual" } });
    const reply = edit((await answers(plain850("PO-1")))["855"], (t) => t.replace(/^(ISA(?:\*[^*]*){14}\*)T/, "$1P"));
    const file = await collect(bare, reply, made.id);
    expect(getFile(bare, file.file_id)).toMatchObject({ status: "held", partner_id: made.id });
    const live = await createPartner(bare, { name: "Maple Live", san: "2000024", environment: "production", transport: { kind: "manual" } });
    confirmSan(bare, live.id);
    writeSetting(bare, "setup.profile", JSON.parse(ctx.sql.get<{ value: string }>("SELECT value FROM settings WHERE key = 'setup.profile'")!.value));
    activatePartner(bare, live.id);
    expect((await reprocessFile(bare, file.file_id)).status).toBe("processed");
    expect(getFile(bare, file.file_id).partner_id).toBe(made.id);
  });

  it("moves a held file when the same bytes arrive in the sender's own mailbox", async () => {
    const ctx = tenant();
    const { maple, birch } = await two(ctx);
    const { ids, bytes } = await order(ctx, maple, { "PO-1": [[A, 2]] });
    const reply = (await answers(bytes))["855"];
    const first = await collect(ctx, reply, birch.id);
    expect(await collect(ctx, reply, birch.id)).toEqual({ file_id: first.file_id, duplicate: true, status: "held" });
    expect(await collect(ctx, reply, maple.id)).toEqual({ file_id: first.file_id, duplicate: false, status: "processed" });
    expect(getFile(ctx, first.file_id)).toMatchObject({ partner_id: maple.id, hold_reason: null });
    expect(getOrder(ctx, ids[0]!).status).toBe("acknowledged");
    expect(await collect(ctx, reply, birch.id)).toEqual({ file_id: first.file_id, duplicate: true, status: "processed" });
  });

  it("files it even after someone dismissed the misdelivered copy", async () => {
    const ctx = tenant();
    const { maple, birch } = await two(ctx);
    const { ids, bytes } = await order(ctx, maple, { "PO-1": [[A, 2]] });
    const reply = (await answers(bytes))["855"];
    const first = await collect(ctx, reply, birch.id);
    dismissFile(ctx, first.file_id);
    expect(await collect(ctx, reply, birch.id)).toEqual({ file_id: first.file_id, duplicate: true, status: "processed" }); // still dismissed
    expect(getOrder(ctx, ids[0]!).status).toBe("frozen");
    expect(await collect(ctx, reply, maple.id)).toEqual({ file_id: first.file_id, duplicate: false, status: "processed" });
    expect(getOrder(ctx, ids[0]!).status).toBe("acknowledged");
    expect((await collect(ctx, reply, maple.id)).duplicate).toBe(true);
    expect(getFile(ctx, first.file_id).transactions).toHaveLength(1);
  });

  it("does not move a held file to another wrong mailbox", async () => {
    const ctx = tenant();
    const { birch } = await two(ctx);
    const cedar = await partner(ctx, { name: "Cedar Supply", san: "1000012", mailbox_id: "CEDAR" });
    const reply = (await answers(plain850("PO-1")))["855"];
    const first = await collect(ctx, reply, birch.id);
    expect(await collect(ctx, reply, cedar.id)).toMatchObject({ duplicate: true, status: "held" });
    expect(getFile(ctx, first.file_id).partner_id).toBe(birch.id);
  });
});

describe("files that are badly damaged", () => {
  /** A Durable Object refuses a value over 2 MB. */
  function limited() {
    const real = NodeSqlDriver.prototype.exec;
    return vi.spyOn(NodeSqlDriver.prototype, "exec").mockImplementation(function (this: NodeSqlDriver, query, ...bindings) {
      if (bindings.some((v) => typeof v === "string" && new TextEncoder().encode(v).length > 2_000_000)) throw new Error("string or blob too big");
      return real.call(this, query, ...bindings);
    });
  }

  it("is stored with only the findings that fit", async () => {
    const ctx = tenant();
    const limit = limited();
    // Control characters grow sixfold as JSON, so a thousand findings quoting them come near 2 MB.
    const bad = edit(plain850("PO-1"), (t) => t.replace(/ST\*850[\s\S]*SE\*\d+\*0001\n/,
      Array.from({ length: 1_200 }, (_, i) => `ST*850*${String(i + 1).padStart(4, "0")}\nSE*2*${"\x01".repeat(300)}\n`).join("")));
    const file = await upload(ctx, bad);
    limit.mockRestore();
    expect(file.status).toBe("held");
    const stored = ctx.sql.get<{ findings: string }>("SELECT findings FROM files WHERE id = ?", file.file_id)!.findings;
    expect(new TextEncoder().encode(stored).length).toBeLessThan(1_001_000);
    const { findings } = getFile(ctx, file.file_id);
    expect(findings[0]!.code).not.toBe("FINDINGS_CUT");
    expect(findings.at(-1)).toMatchObject({ severity: "warning", code: "FINDINGS_CUT" });
    expect(fileBytes(ctx, file.file_id).bytes).toEqual(bad);
  });

  it("is stored with no findings when processing fails", async () => {
    const ctx = testTenant(); // no store profile
    const file = await upload(ctx, edit((await answers(plain850("PO-1")))["855"], (t) => t.replace(/SE\*\d+\*/, "SE*99*")));
    expect(getFile(ctx, file.file_id)).toMatchObject({ status: "held", findings: [] });
  });

  it("answers a wrong interchange version with a rejecting 997", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const { bytes } = await order(ctx, p, { "PO-1": [[A, 2]] });
    const file = await upload(ctx, edit((await answers(bytes))["855"], (t) => t.replace("*00401*", "*00501*")));
    const detail = getFile(ctx, file.file_id);
    expect(detail).toMatchObject({ status: "processed", transactions: [{ status: "held" }], obligations: [{ result: "R", accepted: 0 }] });
  });
});

describe("a receipt that could answer the live or the practice side", () => {
  async function both() {
    const ctx = tenant();
    const practice = await partner(ctx);
    const made = await createPartner(ctx, { name: "Maple Live", san: "2000024", environment: "production", transport: { kind: "manual" } });
    confirmSan(ctx, made.id);
    const live = activatePartner(ctx, made.id);
    const tried = await order(ctx, practice, { "TEST-1": [[A, 1]] });
    const real = await order(ctx, live, { "LIVE-1": [[A, 1]] });
    // Practice systems may mark their replies as live.
    const receipt = edit((await answers(tried.bytes))["997"], (t) => t.replace(/^(ISA(?:\*[^*]*){14}\*)T/, "$1P"));
    return { ctx, practice, live, tried, real, receipt };
  }

  it("is held, so a practice receipt never marks a live order as sent", async () => {
    const { ctx, real, receipt } = await both();
    const file = await upload(ctx, receipt);
    expect(getFile(ctx, file.file_id)).toMatchObject({ status: "held", partner_id: null, hold_reason: expect.stringContaining("may be for Maple Live (live) or for Maple Book Distribution (practice)") });
    expect(getOutbound(ctx, real.out.id)).toMatchObject({ status: "manual", ack_status: "none" });
    expect(getOrder(ctx, real.ids[0]!).status).toBe("frozen");
    // Reading why and processing it again says it is the live one's.
    expect((await reprocessFile(ctx, file.file_id)).status).toBe("processed");
    expect(getOutbound(ctx, real.out.id)).toMatchObject({ status: "sent", ack_status: "accepted" });
  });

  it("is filed at once when it was collected for one of them", async () => {
    const { ctx, practice, real, tried, receipt } = await both();
    expect(await upload(ctx, receipt, practice.id)).toMatchObject({ status: "processed" });
    expect(getOutbound(ctx, tried.out.id).ack_status).toBe("accepted");
    expect(getOutbound(ctx, real.out.id).ack_status).toBe("none");
  });
});

describe("a receipt that came before the live side had such a file", () => {
  it("goes to the practice side, so it can never be applied to the live file", async () => {
    const ctx = tenant();
    const practice = await partner(ctx);
    const made = await createPartner(ctx, { name: "Maple Live", san: "2000024", environment: "production", transport: { kind: "manual" } });
    confirmSan(ctx, made.id);
    activatePartner(ctx, made.id);
    const tried = await order(ctx, practice, { "TEST-1": [[A, 1]] });
    const receipt = edit((await answers(tried.bytes))["997"], (t) => t.replace(/^(ISA(?:\*[^*]*){14}\*)T/, "$1P"));
    const file = await upload(ctx, receipt);
    expect(getFile(ctx, file.file_id)).toMatchObject({ status: "processed", partner_id: practice.id });
    expect(getOutbound(ctx, tried.out.id).ack_status).toBe("accepted");
  });
});

describe("a stray that reaches the right place later", () => {
  const collect = (ctx: TestTenant, bytes: Uint8Array, partner_id: string) =>
    ingestFile(ctx, { bytes, filename: "in.edi", source: "transport", transport_object_id: "in:in.edi", partner_id });
  async function strays() {
    const ctx = tenant();
    const maple = await partner(ctx);
    const birch = await partner(ctx, { name: "Birch Wholesale", san: "3000036" });
    return { ctx, maple, birch, ...await order(ctx, maple, { "PO-1": [[A, 2]] }) };
  }

  it("is filed from a hand upload, for a supplier with no mailbox", async () => {
    const { ctx, birch, ids, bytes } = await strays();
    const reply = (await answers(bytes))["855"];
    const first = await collect(ctx, reply, birch.id);
    dismissFile(ctx, first.file_id);
    expect(await upload(ctx, reply)).toEqual({ file_id: first.file_id, duplicate: false, status: "processed" });
    expect(getOrder(ctx, ids[0]!).status).toBe("acknowledged");
    expect((await upload(ctx, reply)).duplicate).toBe(true);
  });

  it("does not replace a corrected invoice that arrived in between", async () => {
    const { ctx, maple, birch, bytes } = await strays();
    const invoice = (await answers(bytes))["810"];
    const first = await collect(ctx, invoice, birch.id);
    ctx.at("2026-12-21T16:00:00.000Z");
    const later = edit(invoice, (t) => t.replace(/^(BIG\*)\d{8}/m, "$120261222").replace(/^(ISA(?:\*[^*]*){12}\*)\d{9}/, "$1000000901").replace(/^(GS(?:\*[^*]*){5}\*)\d+/m, "$1901").replace(/^(GE\*\d+\*)\d+/m, "$1901").replace(/^(IEA\*1\*)\d+/m, "$1000000901"));
    const corrected = only(ctx, (await collect(ctx, later, maple.id)).file_id);
    expect(corrected.status).toBe("applied");
    ctx.at("2026-12-21T17:00:00.000Z");
    await collect(ctx, invoice, maple.id);
    const old = only(ctx, first.file_id);
    expect(old).toMatchObject({ status: "held", hold_reason: expect.stringContaining("later version of invoice") });
    expect(getTransaction(ctx, corrected.id).status).toBe("applied");
    // The reason was there to read, so one acceptance is enough.
    expect(applyHeld(ctx, old.id).status).toBe("applied");
  });

  it("does not undo a newer acknowledgement or receipt", async () => {
    const { ctx, maple, birch, ids, out, bytes } = await strays();
    const all = await answers(bytes), short = await answers(bytes, { fill_rate: 0.5 } as VirtualPartnerConfig);
    const renumbered = (doc: Uint8Array) => edit(doc, (t) => t.replace(/^(ISA(?:\*[^*]*){12}\*)\d{9}/, "$1000000902").replace(/^(GS(?:\*[^*]*){5}\*)\d+/m, "$1902").replace(/^(GE\*\d+\*)\d+/m, "$1902").replace(/^(IEA\*1\*)\d+/m, "$1000000902"));
    const rejecting = edit(all["997"], (t) => t.replace("AK5*A", "AK5*R").replace(/AK9\*A\*(\d+)\*(\d+)\*\d+/, "AK9*R*$1*$2*0"));
    const oldAnswer = edit(short["855"], (t) => t.replace(/^(ACK\*)\w+\*\d+/m, "$1IA*1"));
    await collect(ctx, oldAnswer, birch.id);
    const receipt = await collect(ctx, rejecting, birch.id);
    ctx.at("2026-12-21T16:00:00.000Z");
    await collect(ctx, renumbered(all["997"]), maple.id);
    await collect(ctx, renumbered(all["855"]), maple.id);
    const before = getOrder(ctx, ids[0]!).lines;
    ctx.at("2026-12-21T17:00:00.000Z");
    await collect(ctx, oldAnswer, maple.id);
    await collect(ctx, rejecting, maple.id);
    expect(getOrder(ctx, ids[0]!)).toMatchObject({ status: "acknowledged", lines: before });
    expect(only(ctx, receipt.file_id)).toMatchObject({ status: "held", hold_reason: expect.stringContaining("later receipt") });
    // The newest is still the one a repeat is compared with.
    expect(only(ctx, (await collect(ctx, edit(all["855"], (t) => t.replace(/^(ISA(?:\*[^*]*){12}\*)\d{9}/, "$1000000903").replace(/^(GS(?:\*[^*]*){5}\*)\d+/m, "$1903").replace(/^(GE\*\d+\*)\d+/m, "$1903").replace(/^(IEA\*1\*)\d+/m, "$1000000903")), maple.id)).file_id).status).toBe("superseded");
    expect(getOutbound(ctx, out.id).ack_status).toBe("accepted");
  });

  it("moves from the practice mailbox to the live one when practice knew none of its orders", async () => {
    const ctx = tenant();
    const practice = await partner(ctx, { auto_997: false });
    const made = await createPartner(ctx, { name: "Maple Live", san: "2000024", environment: "production", transport: { kind: "manual" }, auto_997: false });
    confirmSan(ctx, made.id);
    const live = activatePartner(ctx, made.id);
    const real = await order(ctx, live, { "LIVE-1": [[A, 1]] });
    const reply = (await answers(edit(real.bytes, (t) => t.replace(/^(ISA(?:\*[^*]*){14}\*)P/, "$1T"))))["855"];
    const marked = edit(reply, (t) => t.replace(/^(ISA(?:\*[^*]*){14}\*)T/, "$1P"));
    const first = await collect(ctx, marked, practice.id);
    expect(only(ctx, first.file_id).status).toBe("held");
    // The live side has no mailbox, so a person uploads what the supplier sent.
    expect(await upload(ctx, marked)).toMatchObject({ file_id: first.file_id, duplicate: false });
    expect(getFile(ctx, first.file_id)).toMatchObject({ partner_id: live.id });
    expect(getFile(ctx, first.file_id).transactions.map((t) => t.status).sort()).toEqual(["applied", "dismissed"]);
    expect(getOrder(ctx, real.ids[0]!).status).toBe("acknowledged");
    // One receipt is owed, by the live side.
    expect(getFile(ctx, first.file_id).obligations.map((o) => [o.partner_id, o.status]).sort()).toEqual([[live.id, "due"], [practice.id, "waived"]].sort());
    // Back in the practice mailbox, or uploaded again, it stays where it was filed.
    expect((await collect(ctx, marked, practice.id)).duplicate).toBe(true);
    expect((await upload(ctx, marked)).duplicate).toBe(true);
  });

  it("stays with the practice side when it is about a practice order", async () => {
    const ctx = tenant();
    const practice = await partner(ctx);
    const made = await createPartner(ctx, { name: "Maple Live", san: "2000024", environment: "production", transport: { kind: "manual" } });
    confirmSan(ctx, made.id);
    activatePartner(ctx, made.id);
    const tried = await order(ctx, practice, { "TEST-1": [[A, 1]] });
    const doubtful = edit((await answers(tried.bytes))["810"], (t) => t.replace(/^(ISA(?:\*[^*]*){14}\*)T/, "$1P").replace(/CTT\*\d+/, "CTT*99"));
    const first = await collect(ctx, doubtful, practice.id);
    expect(only(ctx, first.file_id).status).toBe("held");
    expect(await upload(ctx, doubtful)).toMatchObject({ duplicate: true });
    expect(getFile(ctx, first.file_id)).toMatchObject({ partner_id: practice.id, transactions: [{ status: "held" }] });
  });
});

describe("replies to a practice file that was cancelled here", () => {
  const live = (doc: Uint8Array) => edit(doc, (t) => t.replace(/^(ISA(?:\*[^*]*){14}\*)T/, "$1P"));
  async function cancelled() {
    const ctx = tenant();
    const practice = await partner(ctx);
    const tried = await order(ctx, practice, { "TEST-1": [[A, 1]] });
    const replies = await answers(tried.bytes);
    cancelOutbound(ctx, tried.out.id);
    const goLive = async () => {
      const made = await createPartner(ctx, { name: "Maple Live", san: "2000024", environment: "production", transport: { kind: "manual" } });
      confirmSan(ctx, made.id);
      return order(ctx, activatePartner(ctx, made.id), { "LIVE-1": [[A, 1]] });
    };
    return { ctx, practice, replies, goLive };
  }

  it.each(["before", "after"])("never mark a live order as sent, when the receipt first comes %s going live", async (when) => {
    const { ctx, replies, goLive } = await cancelled();
    const receipt = live(replies["997"]);
    if (when === "before") expect(only(ctx, (await upload(ctx, receipt)).file_id).hold_reason).toContain("you cancelled");
    const real = await goLive();
    const file = await upload(ctx, receipt);
    expect(getFile(ctx, file.file_id)).toMatchObject({ status: "held", hold_reason: expect.stringContaining("may be for Maple Live (live) or for") });
    expect(getOutbound(ctx, real.out.id)).toMatchObject({ status: "manual", ack_status: "none" });
    expect(getOrder(ctx, real.ids[0]!).status).toBe("frozen");
  });

  it("stay with the practice side while its order is a draft again", async () => {
    const { ctx, practice, replies, goLive } = await cancelled();
    const reply = live(replies["855"]);
    const first = await upload(ctx, reply);
    expect(only(ctx, first.file_id).hold_reason).toContain("PO TEST-1 is still a draft here");
    await goLive();
    expect((await upload(ctx, reply)).duplicate).toBe(true);
    expect(getFile(ctx, first.file_id)).toMatchObject({ partner_id: practice.id, obligations: [{ partner_id: practice.id }], transactions: [{ hold_reason: expect.stringContaining("still a draft") }] });
  });
});
