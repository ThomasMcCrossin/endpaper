import { describe, expect, it } from "vitest";
import {
  build850Body, build997Body, inboundUsageAccepted, NotSentError, parse810, parse855, parse856, parse997, renderX12Group,
  stageInterchanges, summarize855, VirtualPartnerTransport, type Edi850Order, type VirtualPartnerConfig,
} from "../src/index.ts";

const WINTER = "9780000000019";
const CEDAR = "9780000000026";
const envelope = { sender_id: "S1000012", receiver_id: "S2000024", gs06: 7, date: "20261015", time: "1430" };

const line = (isbn13: string, qty: number) => ({ isbn13, qty, price_basis: "SR" as const, unit_price_cents: 2500 });

const order = (po_number: string, lines = [line(WINTER, 4), line(CEDAR, 3)]): Edi850Order => ({
  po_number, order_date: "20261015", currency: "CAD", backorder: "O",
  bill_to_san: "1000012", ship_to_san: "1000012", vendor_san: "2000024", lines,
});

const file = (orders: Edi850Order[], usage: "T" | "P" = "T") => renderX12Group({
  ...envelope, isa13: 42, usage, functional_id: "PO",
  transactions: orders.map((entry, i) => ({ st01: "850", st02: `000${i + 1}`, body: build850Body(entry) })),
});

const partner = (config: VirtualPartnerConfig = {}) =>
  new VirtualPartnerTransport({ now: () => new Date("2026-10-15T14:30:00Z"), ...config });

const send = (mailbox: VirtualPartnerTransport, payload: string) => mailbox.put({ filename: "850.edi", payload });

async function inbox(mailbox: VirtualPartnerTransport) {
  return Promise.all((await mailbox.list()).map(async ({ id, filename, document_type }) => {
    const bytes = await mailbox.get(id);
    const staged = stageInterchanges(bytes);
    expect(staged.ok).toBe(true);
    const { isa13, usage } = staged.groups[0]!.interchange;
    return { id, filename, type: document_type!, bytes, isa13, usage, txs: staged.transactions };
  }));
}

async function replies(config: VirtualPartnerConfig = {}, orders = [order("PO-1")]) {
  const mailbox = partner(config);
  await send(mailbox, file(orders));
  return inbox(mailbox);
}

type Reply = Awaited<ReturnType<typeof inbox>>[number];
const ofType = (files: Reply[], type: string) => files.filter((reply) => reply.type === type);
const acks = (reply: Reply) => reply.txs.map((tx) => parse855(tx.transaction));
const notices = (reply: Reply) => reply.txs.map((tx) => parse856(tx.transaction));
const invoices = (reply: Reply) => reply.txs.map((tx) => parse810(tx.transaction));
const sscc = (reply: Reply) => notices(reply).map((notice) =>
  notice.nodes.flatMap((node) => node.aliases).find((alias) => alias.interpretation === "sscc")!.value);

describe("practice partner", () => {
  it("answers an order with a 997, 855, 856 and 810 that agree, each settled once", async () => {
    const mailbox = partner({ backorderByIsbn: { [CEDAR]: 1 } });
    await send(mailbox, file([order("PO-1")]));
    const files = await inbox(mailbox);
    expect(files.map((reply) => reply.type)).toEqual(["997", "855", "856", "810"]);
    const [ack, poa, asn, invoice] = files as [Reply, Reply, Reply, Reply];
    expect(parse997(ack.txs[0]!.transaction)).toMatchObject({ status: "accepted", group_code: "PO", group_control: "7" });
    expect(acks(poa)[0]!.po_number).toBe("PO-1");
    expect(summarize855(acks(poa)[0]!).counts).toMatchObject({ ordered: 7, shipping: 6, backordered: 1 });
    expect(notices(asn)[0]!.items.map((item) => [item.po_number, item.isbn13, item.announced_qty]))
      .toEqual([["PO-1", WINTER, 4], ["PO-1", CEDAR, 2]]);
    expect(sscc(asn)).toEqual(["000000001202610158"]);
    expect(invoices(invoice)[0]).toMatchObject({
      invoice_number: "INV-PO-1", default_po: "PO-1", total_cents: "10763",
      lines: [{ isbn13: WINTER, quantity: "4" }, { isbn13: CEDAR, quantity: "2" }],
    });

    await mailbox.settle(invoice.id, { outcome: "accepted" });
    await expect(mailbox.settle(invoice.id, { outcome: "rejected" })).rejects.toThrow(/already settled/);
    expect(await mailbox.list()).toHaveLength(3);
  });

  it("answers several orders in one interchange, each with its own numbers", async () => {
    const pos = ["PO-2026-100000000001", "PO-2026-100000000002"];
    const files = await replies({}, pos.map((po) => order(po)));
    expect(files.map((reply) => reply.txs.length)).toEqual([1, 2, 2, 2]);
    const [, poa, asn, invoice] = files as [Reply, Reply, Reply, Reply];
    for (const reply of [poa, asn, invoice]) expect(reply.txs.map((tx) => tx.st02)).toEqual(["0001", "0002"]);
    expect(acks(poa).map((entry) => entry.po_number)).toEqual(pos);
    expect(sscc(asn)).toEqual(["000000001202610158", "000000002202610155"]);
    expect(invoices(invoice).map((entry) => [entry.default_po, entry.invoice_number])).toEqual([
      [pos[0], "INV--2026-100000000001"],
      [pos[1], "INV--2026-100000000002"],
    ]);
  });

  it("refuses the whole file when one order is bad, using up no numbers", async () => {
    const mailbox = partner();
    const two = file([order("PO-1"), order("PO-2", [line("9780000000033", 1)])]);
    await expect(send(mailbox, two.replace("9780000000033", "9780000000032"))).rejects.toThrow(/Invalid 850/);
    // ">" in a PO number cannot be written back once it is the separator, so the reply fails part way.
    const unanswerable = file([order("PO-1"), order("PO-2")]).replace(/>\n/, ":\n").replace("PO-2", "PO>2");
    await expect(send(mailbox, unanswerable)).rejects.toThrow(/delimiter/);
    expect(mailbox.getHistory()).toEqual([]);

    await send(mailbox, file([order("PO-3")]));
    expect((await inbox(mailbox)).map((reply) => reply.bytes))
      .toEqual((await replies({}, [order("PO-3")])).map((reply) => reply.bytes));
  });

  it("refuses a repeated PO number and a production file", async () => {
    const mailbox = partner();
    await expect(send(mailbox, file([order("PO-1"), order("PO-1")]))).rejects.toThrow(/Duplicate PO number/);
    await expect(send(mailbox, file([order("PO-1")], "P"))).rejects.toThrow(/ISA15 is 'P'/);
    expect(mailbox.getHistory()).toEqual([]);
  });

  it("stores nothing when mayGo says no", async () => {
    const mailbox = partner();
    const stopped = mailbox.put({ filename: "850.edi", payload: file([order("PO-1")]), mayGo: () => false });
    await expect(stopped).rejects.toThrow(NotSentError);
    expect(mailbox.getHistory()).toEqual([]);
  });

  it("answers a replayed order under new control numbers", async () => {
    const mailbox = partner();
    await send(mailbox, file([order("PO-1")]));
    await send(mailbox, file([order("PO-1")]));
    expect((await inbox(mailbox)).map((reply) => Number(reply.isa13))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("stores an outbound 997 without answering it", async () => {
    const mailbox = partner();
    const body = build997Body({
      group_code: "PR", group_control: "42", result: "A", counts: { included: 1, received: 1, accepted: 1 },
      transactions: [{ st01: "855", st02: "0006", result: "A", syntax_errors: [], segments: [] }],
    });
    await send(mailbox, renderX12Group({
      ...envelope, isa13: 9, usage: "T", functional_id: "FA", transactions: [{ st01: "997", st02: "0001", body }],
    }));
    expect(await mailbox.list()).toEqual([]);
    expect(mailbox.getHistory()).toMatchObject([{ direction: "outbound", document_type: "997" }]);
  });
});

describe("practice partner faults", () => {
  it("overstates an invoice by $5.00 plus tax, then sends a corrected one with the same number", async () => {
    const files = ofType(await replies({ faults: { correctedInvoice: true } }), "810");
    expect(files.map((reply) => reply.filename)).toEqual(["810-PO-1.edi", "810-PO-1-CORRECTED.edi"]);
    expect(files.map((reply) => [invoices(reply)[0]!.invoice_number, invoices(reply)[0]!.total_cents]))
      .toEqual([["INV-PO-1", "12863"], ["INV-PO-1", "12338"]]);
  });

  it("sends no ship notice when told to forget it", async () => {
    const files = await replies({ faults: { omitShipNotice: true } });
    expect(files.map((reply) => reply.type)).toEqual(["997", "855", "810"]);
  });

  it("ships and bills one copy fewer than the 855 promised", async () => {
    const files = await replies({ faults: { shortShipment: true } });
    expect(summarize855(acks(ofType(files, "855")[0]!)[0]!).counts).toMatchObject({ shipping: 7 });
    expect(notices(ofType(files, "856")[0]!)[0]!.items.map((item) => item.announced_qty)).toEqual([3, 3]);
    const invoice = invoices(ofType(files, "810")[0]!)[0]!;
    expect(invoice.lines.map((entry) => entry.quantity)).toEqual(["3", "3"]);
    expect(invoice.total_cents).toBe("10763");
  });

  it("marks replies live while still refusing live orders", async () => {
    const mailbox = partner({ faults: { liveMarkInPractice: true } });
    await send(mailbox, file([order("PO-1")]));
    const files = await inbox(mailbox);
    expect(files.map((reply) => reply.usage)).toEqual(["P", "P", "P", "P"]);
    expect(inboundUsageAccepted("sandbox", "P")).toBe(true);
    await expect(send(mailbox, file([order("PO-2")], "P"))).rejects.toThrow(/ISA15/);
  });
});
