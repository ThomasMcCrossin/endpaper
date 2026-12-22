// Documents that arrive again, replace one another or answer what the store did not send.
import type { Partner } from "@endpaper/admin";
import { invoice810Arithmetic, stageInterchanges, VirtualPartnerTransport, type VirtualPartnerConfig } from "@endpaper/edi";
import { describe, expect, it } from "vitest";
import { readBytes, writeSetting } from "../src/db/store.ts";
import { arithmetic } from "../src/edi/documents.ts";
import { applyHeld, dismissTransaction, getFile, getTransaction, ingestFile } from "../src/edi/inbound.ts";
import { createOrder, getOrder } from "../src/edi/orders.ts";
import { cancelOutbound, freezeOrders, getOutbound, noteMayHaveReached, releaseOutbound } from "../src/edi/outbound.ts";
import { activatePartner, createPartner } from "../src/edi/partners.ts";
import { getShipment, listInvoices, listShipments } from "../src/edi/receiving.ts";
import { lineProgress, recomputeOrder } from "../src/edi/reconcile.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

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

/** A frozen order, released unless told otherwise, and what the practice partner would answer to it. */
async function ordered(ctx: TestTenant, p: Partner, po_number: string, options: { release?: boolean; config?: VirtualPartnerConfig } = {}) {
  const { id } = createOrder(ctx, { partner_id: p.id, po_number, lines: [{ isbn13: A, qty: 2, unit_price_cents: 2000 }, { isbn13: B, qty: 1, unit_price_cents: 2000 }] });
  const [out] = await freezeOrders(ctx, { partner_id: p.id, order_ids: [id] });
  if (options.release !== false) releaseOutbound(ctx, out!.id);
  const practice = new VirtualPartnerTransport({ now: () => new Date(NOW), ...options.config });
  await practice.put({ filename: "850.edi", payload: readBytes(ctx.sql, out!.file_id) });
  const docs = {} as Record<Doc, Uint8Array>;
  for (const object of await practice.list()) docs[object.document_type as Doc] = await practice.get(object.id);
  return { id, out: out!, docs };
}

async function setup(options: Parameters<typeof ordered>[3] = {}, extra: Record<string, unknown> = {}) {
  const ctx = tenant();
  const p = await partner(ctx, extra);
  return { ctx, p, ...await ordered(ctx, p, "PO-1", options) };
}

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const edit = (bytes: Uint8Array, change: (t: string) => string): Uint8Array => new TextEncoder().encode(change(text(bytes)));
const renumber = (bytes: Uint8Array, n = 900) => edit(bytes, (t) => t.replace(/^(ISA(?:\*[^*]*){12}\*)\d{9}/, `$1000000${n}`)
  .replace(/^(GS(?:\*[^*]*){5}\*)\d+/m, `$1${n}`).replace(/^(GE\*\d+\*)\d+/m, `$1${n}`).replace(/^(IEA\*1\*)\d+/m, `$1000000${n}`));
/** Another file holding the same interchange, so it is not dropped as identical bytes. */
const again = (bytes: Uint8Array, n = 1) => edit(bytes, (t) => t + "\n".repeat(n));
const send = async (ctx: TestTenant, bytes: Uint8Array) => {
  const file = await ingestFile(ctx, { bytes, filename: "in.edi", source: "upload" });
  expect(file.duplicate).toBe(false);
  return getFile(ctx, file.file_id).transactions[0]!;
};
const held = (reason: string) => ({ status: "held", hold_reason: expect.stringContaining(reason) });
const lines = (ctx: TestTenant, id: string) => getOrder(ctx, id).lines;

describe("a reused control number", () => {
  const changed: Record<Doc, (t: string) => string> = {
    "997": (t) => t.replace("AK5*A", "AK5*E").replace("AK9*A", "AK9*E"),
    "855": (t) => t.replace("CUR*SE*CAD", "CUR*SE*USD"),
    "856": (t) => t.replace("SHIP-PO-1", "SHIP-PO-1-X"),
    "810": (t) => t.replace("INV-PO-1", "INV-PO-1-X"),
  };

  it.each(["997", "855", "856", "810"] as const)("holds a different %s, files it on accept and then knows its replay", async (kind) => {
    const { ctx, docs } = await setup();
    const first = await send(ctx, docs[kind]);
    expect(first.status).toBe("applied");
    const other = edit(docs[kind], changed[kind]);
    expect(text(other)).not.toBe(text(docs[kind]));
    const reuse = await send(ctx, other);
    expect(reuse).toMatchObject(held("reused a control number"));
    expect(applyHeld(ctx, reuse.id).status).toBe("applied");
    expect(getTransaction(ctx, first.id).status).toBe("applied");
    expect((await send(ctx, again(other))).status).toBe("superseded");
    expect((await send(ctx, again(docs[kind], 2))).status).toBe("superseded");
  });

  it("holds another invoice number carrying a filed invoice's control numbers", async () => {
    const { ctx, p, docs } = await setup();
    await send(ctx, docs["810"]);
    const second = await ordered(ctx, p, "PO-2", { config: { lastSequence: 50 } });
    await send(ctx, second.docs["810"]);
    // Control numbers of the first, everything else of the second.
    const mixed = again(edit(second.docs["810"], (t) => {
      const controls = text(docs["810"]).split("\n");
      return t.split("\n").map((l, i) => (/^(ISA|GS|ST|SE|GE|IEA)\*/.test(l) ? controls[i]! : l)).join("\n").replace("TDS*", "TDS*1");
    }));
    expect(await send(ctx, mixed)).toMatchObject(held("reused a control number"));
    expect(listInvoices(ctx).items.filter((i) => i.match !== "held")).toHaveLength(2);
  });

  it("still refuses to accept a 997 that answers no file we sent", async () => {
    const { ctx, docs } = await setup();
    await send(ctx, docs["997"]);
    const wrong = await send(ctx, edit(docs["997"], (t) => t.replace(/AK1\*PO\*\d+/, "AK1*PO*4444")));
    expect(wrong).toMatchObject(held("does not match"));
    expect(() => applyHeld(ctx, wrong.id)).toThrow(/does not match/);
    expect(getTransaction(ctx, wrong.id).status).toBe("held");
  });
});

describe("a shipment ID seen before", () => {
  const notice = (bytes: Uint8Array, purpose: string, n: number) => renumber(edit(bytes, (t) => t.replace("BSN*00*", `BSN*${purpose}*`)), n);
  const fewer = (bytes: Uint8Array) => edit(bytes, (t) => t.replace("SN1**2*UN", "SN1**1*UN").replace("CTT*5*3", "CTT*5*2"));
  async function shipped() {
    const made = await setup();
    const first = await send(made.ctx, made.docs["856"]);
    expect(first.status).toBe("applied");
    expect(lines(made.ctx, made.id).map((l) => l.shipped)).toEqual([2, 1]);
    return { ...made, first };
  }
  const rows = (ctx: TestTenant, table: "shipment_packs" | "shipment_items", id: string) =>
    ctx.sql.all(`SELECT hl FROM ${table} WHERE transaction_id = ?`, id).length;

  it.each(["00", "05"])("holds a changed notice (BSN01 %s) and replaces the filed one on accept", async (purpose) => {
    const { ctx, id, docs, first } = await shipped();
    const next = await send(ctx, notice(fewer(docs["856"]), purpose, 900));
    expect(next).toMatchObject(held(purpose === "05" ? "replaces shipment SHIP-PO-1" : "different contents"));
    expect(next.hold_reason).not.toContain("original BSN");
    expect(lines(ctx, id)[0]!.shipped).toBe(2);
    expect(applyHeld(ctx, next.id).status).toBe("applied");
    expect(getTransaction(ctx, next.id).findings.map((f) => f.code)).toContain("SHIPMENT_REVISED");
    expect(getTransaction(ctx, first.id)).toMatchObject({ status: "superseded", hold_reason: expect.stringContaining("later notice") });
    expect(lines(ctx, id).map((l) => l.shipped)).toEqual([1, 1]);
    expect(listShipments(ctx).items).toMatchObject([{ transaction_id: next.id, unit_count: 2 }]);
    expect([rows(ctx, "shipment_packs", first.id), rows(ctx, "shipment_items", first.id)]).toEqual([0, 0]);
    // The old version is never quietly filed again, under its own control numbers or new ones.
    for (const old of [again(docs["856"]), renumber(docs["856"], 901)]) expect(await send(ctx, old)).toMatchObject(held("earlier version"));
  });

  it("cancels the shipment on accept, leaving no facts or shipment", async () => {
    const { ctx, id, docs, first } = await shipped();
    // A cancellation that names no order and no books at all.
    const bare = edit(docs["856"], (t) => t.replace(/HL\*[\s\S]*(?=SE\*)/, "").replace(/SE\*\d+/, "SE*4"));
    const cancel = await send(ctx, notice(bare, "01", 900));
    expect(cancel).toMatchObject(held("cancels shipment SHIP-PO-1"));
    expect(lines(ctx, id)[0]!.shipped).toBe(2);
    expect(applyHeld(ctx, cancel.id).status).toBe("applied");
    expect(getTransaction(ctx, first.id)).toMatchObject({ status: "superseded", hold_reason: expect.stringContaining("cancelled") });
    expect(listShipments(ctx).items).toEqual([]);
    expect(lines(ctx, id).map((l) => l.shipped)).toEqual([0, 0]);
    expect(() => getShipment(ctx, cancel.id)).toThrow();
    expect(getOrder(ctx, id).documents.map((d) => d.status)).toEqual(["superseded", "applied"]);
    expect((await send(ctx, again(notice(bare, "01", 900)))).status).toBe("superseded");
    expect(await send(ctx, renumber(docs["856"], 901))).toMatchObject(held("earlier version"));
    // There is nothing left for a second, different cancellation to cancel.
    const second = await send(ctx, notice(docs["856"], "01", 902));
    expect(second).toMatchObject(held("no shipment with that ID"));
    expect(() => applyHeld(ctx, second.id)).toThrow(/no shipment/);
    expect(listShipments(ctx).items).toEqual([]);
  });

  it("refuses a cancellation of a shipment never filed", async () => {
    const { ctx, id, docs } = await setup();
    const cancel = await send(ctx, notice(docs["856"], "01", 900));
    expect(cancel).toMatchObject(held("no shipment with that ID"));
    expect(() => applyHeld(ctx, cancel.id)).toThrow(/no shipment/);
    expect(listShipments(ctx).items).toEqual([]);
    expect(lines(ctx, id)[0]!.shipped).toBe(0);
  });
});

describe("an answer to an order the store has not sent", () => {
  const virtual = { transport: { kind: "virtual" } };

  it.each(["997", "855", "856", "810"] as const)("holds a %s for a file never tried, and accepting marks it delivered", async (kind) => {
    const { ctx, id, out, docs } = await setup({ release: false }, virtual);
    const doc = await send(ctx, docs[kind]);
    expect(doc).toMatchObject(held("has not sent"));
    expect(getOutbound(ctx, out.id)).toMatchObject({ status: "frozen", ack_status: "none" });
    expect(getOrder(ctx, id).status).toBe("frozen");
    expect(applyHeld(ctx, doc.id).status).toBe("applied");
    expect(getOutbound(ctx, out.id).status).toBe("sent");
  });

  it("changes nothing when such a document is dismissed", async () => {
    const { ctx, id, out, docs } = await setup({}, virtual);
    expect(getOutbound(ctx, out.id).status).toBe("queued");
    const doc = await send(ctx, docs["855"]);
    dismissTransaction(ctx, doc.id);
    expect(getOutbound(ctx, out.id).status).toBe("queued");
    expect(getOrder(ctx, id).status).toBe("frozen");
  });

  it("takes the answer as proof when an earlier try may have arrived", async () => {
    const { ctx, out, docs } = await setup({}, virtual);
    noteMayHaveReached(ctx, out.id);
    expect((await send(ctx, docs["855"])).status).toBe("applied");
    expect(getOutbound(ctx, out.id).status).toBe("sent");
  });

  it("does not mark the file delivered for a document held for another reason", async () => {
    const { ctx, out, docs } = await setup();
    expect((await send(ctx, edit(docs["855"], (t) => t.replace("BAK*00*AC", "BAK*04*AC")))).status).toBe("held");
    expect(getOutbound(ctx, out.id).status).toBe("manual");
  });

  it("says so for a 997 on a cancelled file, never records it and refuses to accept it", async () => {
    const { ctx, out, docs } = await setup();
    cancelOutbound(ctx, out.id);
    const ack = await send(ctx, docs["997"]);
    expect(ack).toMatchObject(held("you cancelled"));
    expect(() => applyHeld(ctx, ack.id)).toThrow(/cancelled/);
    expect(getOutbound(ctx, out.id)).toMatchObject({ status: "cancelled", ack_status: "none", acknowledged_at: null });
  });

  it.each(["855", "856", "810"] as const)("says so for a %s naming an order that is a draft again", async (kind) => {
    const { ctx, id, out, docs } = await setup();
    cancelOutbound(ctx, out.id);
    const doc = await send(ctx, docs[kind]);
    expect(doc).toMatchObject(held("still a draft"));
    expect(doc.hold_reason).toContain("before sending it again");
    expect(() => applyHeld(ctx, doc.id)).toThrow(/draft/);
    expect(getOrder(ctx, id).status).toBe("draft");
  });
});

describe("an 810 line that names no order here", () => {
  it.each([
    ["an unknown PO", `*NT*EN*${B}*PO*PO-9\n`, (t: string) => t],
    ["no PO", `*NT*EN*${B}\n`, (t: string) => t.replace(/(BIG\*\d+\*INV-PO-1\*\*)PO-1/, "$1").replace(`EN*${A}\n`, `EN*${A}*PO*PO-1\n`)],
  ])("keeps the invoice in exceptions for %s, through recomputes", async (_, line, header) => {
    const { ctx, id, docs } = await setup();
    await send(ctx, docs["856"]);
    const invoice = header(text(docs["810"])).replace(`*NT*EN*${B}\n`, line);
    const sent = await send(ctx, new TextEncoder().encode(invoice));
    if (sent.status === "held") applyHeld(ctx, sent.id);
    for (let i = 0; i < 2; i += 1) recomputeOrder(ctx, id);
    expect(getOrder(ctx, id).exceptions).toContainEqual(expect.objectContaining({ code: "NOT_ORDERED", isbn13: null, transaction_id: sent.id }));
    expect(listInvoices(ctx).items[0]!.match).toBe("exceptions");
    expect([...lineProgress(ctx, id).values()].map((p) => p.invoiced).sort()).toEqual([0, 2]);
  });
});

describe("an 855 that is not plainly for this store", () => {
  it.each([
    ["another buyer", (t: string) => t.replace("*15*1000012", "*15*3000036"), "PARTIES_855"],
    ["another envelope qualifier", (t: string) => t.replace("*ZZ*S2000024", "*01*S2000024"), "ENVELOPE_855"],
  ])("holds %s until a person accepts it", async (_, change, code) => {
    const { ctx, id, docs } = await setup();
    const doc = await send(ctx, edit(docs["855"], change));
    expect(doc.status).toBe("held");
    expect(doc.findings).toContainEqual(expect.objectContaining({ code, severity: "error" }));
    expect(lines(ctx, id)[0]!.acknowledged).toBeNull();
    expect(applyHeld(ctx, doc.id).status).toBe("applied");
  });

  it("takes the qualifier the partner was set up with", async () => {
    const { ctx, docs } = await setup({}, { qualifier: "01" });
    expect((await send(ctx, edit(docs["855"], (t) => t.replace("*ZZ*S2000024", "*01*S2000024")))).status).toBe("applied");
  });
});

describe("hold reasons", () => {
  it.each([
    ["CR", "", "credit memo"], ["CN", "", "credit memo"], ["DR", "", "debit memo"], ["", "01", "cancellation"], ["XX", "07", "BIG07 XX, BIG08 07"],
  ])("names an 810 coded %s/%s", async (type, purpose, named) => {
    const { ctx, docs } = await setup();
    const coded = edit(docs["810"], (t) => t.replace(/(BIG\*\d+\*INV-PO-1\*\*PO-1)\n/, `$1***${type}${purpose && `*${purpose}`}\n`));
    expect(await send(ctx, coded)).toMatchObject(held(named));
  });

  it("asks for 004010 when only the version is wrong", async () => {
    const { ctx, docs } = await setup();
    const doc = await send(ctx, edit(docs["855"], (t) => t.replace("*X*004010", "*X*005010")));
    expect(doc).toMatchObject(held("004010"));
    expect(doc.hold_reason).not.toContain("damaged");
    const broken = await send(ctx, edit(docs["856"], (t) => t.replace("*X*004010", "*X*005010").replace(/SE\*\d+/, "SE*99")));
    expect(broken).toMatchObject(held("damaged"));
  });
});

describe("tax read for the invoice total", () => {
  it("gives the same answer with many freight and other charges", async () => {
    const { docs } = await setup();
    const base = stageInterchanges(docs["810"]).transactions[0]!.document;
    if (base.type !== "810") throw new Error("not an invoice");
    const sac = (ordinal: number, treatment: "additive_freight" | "unresolved") => ({ ...base.value.sacs[0]!, ordinal, treatment, amount_cents: "100" });
    const tax = (ordinal: number, sac_ordinal: number | null, type: string) => ({
      ordinal, sac_ordinal, type, amount_cents: "5", elements: [], coverage: sac_ordinal === null ? "invoice_total" as const : "unresolved_sac_tax" as const,
    });
    // Two invoice taxes of one type: the first is the parent. SAC 3 is not freight; SAC 4 has no parent at first.
    const invoice = {
      ...base.value,
      sacs: [sac(1, "additive_freight"), sac(2, "additive_freight"), sac(3, "unresolved"), sac(4, "additive_freight")],
      taxes: [tax(1, null, "GS"), tax(2, null, "GS"), tax(3, 1, "GS"), tax(4, 1, "GS"), tax(5, 2, "GS"), tax(6, 3, "GS"), tax(7, 4, "SP"), tax(8, 4, "GS")],
    };
    // SACs 1 and 2 take one decision each from their GS tax, SAC 4 from its second line, SAC 3 none.
    const included = (sac_ordinal: number) => ({ sac_ordinal, role: "included_breakdown" as const, invoice_tax_ordinal: 1, evidence_ref: "freight tax is part of the invoice tax" });
    const result = arithmetic(invoice);
    expect(result).toEqual(invoice810Arithmetic(invoice, [included(1), included(2), included(4)]));
    expect(result.findings.map((f) => f.code).filter((c) => c === "TAX_COVERAGE")).toHaveLength(1);
  });
});

describe("versions that arrive while an older one waits", () => {
  it("does not let accepting an older invoice quietly replace the later one", async () => {
    const { ctx, docs } = await setup();
    // A document error holds the first; the second is filed on arrival.
    const old = await send(ctx, edit(docs["810"], (t) => t.replace(/CTT\*\d+/, "CTT*99")));
    expect(old.status).toBe("held");
    ctx.at("2026-12-21T16:00:00.000Z");
    const filed = await send(ctx, renumber(docs["810"]));
    expect(filed.status).toBe("applied");

    const refused = expect.objectContaining({ code: "newer_filed", message: expect.stringContaining("later version") });
    expect(() => applyHeld(ctx, old.id)).toThrow(refused);
    expect(getTransaction(ctx, old.id)).toMatchObject(held("received 2026-12-21 16:00"));
    expect(getTransaction(ctx, filed.id).status).toBe("applied");
    // Read and accepted again, it is what the person wants.
    expect(applyHeld(ctx, old.id).status).toBe("applied");
    expect(getTransaction(ctx, filed.id).status).toBe("superseded");
  });

  it("asks the same of two ship notices accepted out of order", async () => {
    const { ctx, id, docs } = await setup();
    await send(ctx, docs["856"]);
    const revision = (n: number, qty: number) => renumber(edit(docs["856"], (t) => t.replace("BSN*00", "BSN*05").replace(/SN1\*\*\d+/, `SN1**${qty}`)), n);
    const first = await send(ctx, revision(901, 5));
    ctx.at("2026-12-21T16:00:00.000Z");
    const second = await send(ctx, revision(902, 1));
    applyHeld(ctx, second.id);
    expect(() => applyHeld(ctx, first.id)).toThrow(expect.objectContaining({ code: "newer_filed" }));
    expect(lines(ctx, id)[0]!.shipped).toBe(1);
  });

  it("reads each earlier file once for a batch sent a third time", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const ids = Array.from({ length: 12 }, (_, i) => createOrder(ctx, { partner_id: p.id, po_number: `PO-${i + 1}`, lines: [{ isbn13: A, qty: 1, unit_price_cents: 2000 }] }).id);
    const [out] = await freezeOrders(ctx, { partner_id: p.id, order_ids: ids });
    releaseOutbound(ctx, out!.id);
    const practice = new VirtualPartnerTransport({ now: () => new Date(NOW) });
    await practice.put({ filename: "850.edi", payload: readBytes(ctx.sql, out!.file_id) });
    const batch = await practice.get((await practice.list()).find((o) => o.document_type === "810")!.id);
    const version = (n: number) => renumber(edit(batch, (t) => t.replace(/^(BIG\*)\d{8}/gm, `$12026121${n}`)), 900 + n);
    const file = async (n: number) => getFile(ctx, (await ingestFile(ctx, { bytes: version(n), filename: "in.edi", source: "upload" })).file_id);
    for (const n of [1, 2]) expect((await file(n)).transactions.every((t) => t.status === "applied")).toBe(true);

    const reads: unknown[] = [];
    const all = ctx.sql.all.bind(ctx.sql);
    ctx.sql.all = ((query: string, ...rest: never[]) => {
      if (query.startsWith("SELECT bytes FROM blob_chunks")) reads.push(rest[0]);
      return all(query, ...rest);
    }) as typeof ctx.sql.all;
    const third = await file(3);
    expect(third.transactions).toHaveLength(12);
    expect(third.transactions.every((t) => t.status === "applied")).toBe(true);
    expect(reads.length).toBe(new Set(reads).size);
    expect(reads).toHaveLength(2);
  });
});

describe("an acknowledgement sent again", () => {
  it("is filed when only its dates or prices changed, and dropped when nothing did", async () => {
    const { ctx, docs } = await setup();
    await send(ctx, docs["855"]);
    expect(await send(ctx, renumber(docs["855"], 901))).toMatchObject({ status: "superseded" });
    const later = edit(docs["855"], (t) => t.replace(/^(BAK\*.*\*)20261221/m, "$120261222"));
    expect(text(later)).not.toBe(text(docs["855"]));
    expect(await send(ctx, renumber(later, 902))).toMatchObject({ status: "applied" });
  });

  it("is filed under a reused control number once accepted, even when it matches the last one", async () => {
    const { ctx, docs } = await setup();
    await send(ctx, docs["855"]);
    const other = edit(docs["855"], (t) => t.replace(/^(BAK\*.*\*)20261221/m, "$120261222"));
    await send(ctx, renumber(other, 901)); // now the latest
    const reused = await send(ctx, other); // the same words under the first one's number
    expect(reused).toMatchObject(held("reused a control number"));
    expect(applyHeld(ctx, reused.id).status).toBe("applied");
    expect((await send(ctx, again(other))).status).toBe("superseded");
  });

  it("takes ZZ from the practice partner whatever qualifier it was set up with", async () => {
    const { ctx, p, docs } = await setup({}, { transport: { kind: "virtual" }, qualifier: "12" });
    const file = await ingestFile(ctx, { bytes: docs["855"], filename: "in.edi", source: "transport", partner_id: p.id });
    expect(getFile(ctx, file.file_id).transactions[0]!.findings.map((f) => f.code)).not.toContain("ENVELOPE_855");
  });
});

it("keeps why a document was held when a later one is filed, and never offers what cannot be done", async () => {
  const { ctx, docs } = await setup();
  const memo = await send(ctx, edit(docs["810"], (t) => t.replace(/^(BIG\*[^\n~]*)/m, (big) => [...big.split("*"), "", "", "", "", "", ""].slice(0, 7).join("*") + "*CR")));
  expect(memo).toMatchObject(held("credit memo"));
  ctx.at("2026-12-21T16:00:00.000Z");
  expect((await send(ctx, renumber(docs["810"]))).status).toBe("applied");
  expect(() => applyHeld(ctx, memo.id)).toThrow(expect.objectContaining({ code: "cannot_apply" }));
  expect(getTransaction(ctx, memo.id).hold_reason).toBe(memo.hold_reason);
});
