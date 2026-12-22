import { describe, expect, it } from "vitest";
import {
  build850Body,
  formatRunRecord,
  inboundUsageAccepted,
  invoice810Arithmetic,
  parse810,
  parse855,
  parse856,
  parseX12,
  renderX12Group,
  stageInterchanges,
  VirtualPartnerTransport,
  x12DateTime,
  type Edi850Order,
  type VirtualPartnerConfig,
  type VirtualPartnerFaults,
} from "../src/index.ts";

const FIXED_DATE = new Date("2026-10-15T14:30:00Z");
const WINTER = "9780000000019";
const CEDAR = "9780000000026";
const GUIDE = "9780000000033";
const ALL: VirtualPartnerFaults = { liveMarkInPractice: true, correctedInvoice: true, omitShipNotice: true, shortShipment: true };

function line(isbn13: string, qty: number) {
  return { isbn13, qty, price_basis: "SR" as const, unit_price_cents: 2500, description: "A SAMPLE TITLE" };
}

function order(po_number: string, lines: Edi850Order["lines"]): Edi850Order {
  return {
    po_number, order_date: "20261015", currency: "CAD", backorder: "O",
    bill_to_san: "1000012", ship_to_san: "1000012", vendor_san: "2000024", lines,
  };
}

const PLAIN = order("PO-1", [line(WINTER, 4), line(CEDAR, 3)]);

function render(orders: Edi850Order[], usage: "T" | "P" = "T"): string {
  const { date, time } = x12DateTime(FIXED_DATE);
  return renderX12Group({
    sender_id: "S1000012", receiver_id: "S2000024", isa13: 42, gs06: 7, usage, date, time, functional_id: "PO",
    transactions: orders.map((entry, index) => ({ st01: "850", st02: String(index + 1).padStart(4, "0"), body: build850Body(entry) })),
  });
}

function partner(config: VirtualPartnerConfig = {}): VirtualPartnerTransport {
  return new VirtualPartnerTransport({ now: () => FIXED_DATE, ...config });
}

interface Reply { filename: string; type: string; text: string }

/** Send the orders and read every reply, checking that each one stages cleanly. */
async function exchange(transport: VirtualPartnerTransport, orders: Edi850Order[] = [PLAIN]): Promise<(Reply & { id: string })[]> {
  await transport.put({ filename: "850.edi", payload: render(orders) });
  return Promise.all((await transport.list()).map(async (file) => {
    const bytes = await transport.get(file.id);
    const staged = stageInterchanges(bytes);
    expect(staged.findings).toEqual([]);
    expect(staged.ok).toBe(true);
    for (const tx of staged.transactions) {
      expect(tx.syntax_errors).toEqual([]);
      if (tx.document.type !== "997") expect(tx.document.value?.findings.filter((f) => f.severity === "error")).toEqual([]);
    }
    return { id: file.id, filename: file.filename, type: file.document_type!, text: new TextDecoder().decode(bytes) };
  }));
}

const replies = (config: VirtualPartnerConfig, orders?: Edi850Order[]) => exchange(partner(config), orders);
const faulty = (faults: VirtualPartnerFaults, orders?: Edi850Order[]) => replies({ faults }, orders);
const ofType = (files: Reply[], type: string) => files.filter((file) => file.type === type);
const types = (files: Reply[]) => files.map((file) => file.type);
const transactions = (file: Reply) => parseX12(file.text).interchanges[0]!.groups[0]!.transactions;
const usage = (file: Reply) => parseX12(file.text).interchanges[0]!.usage;
const control = (file: Reply) => parseX12(file.text).interchanges[0]!.isa13;
const invoices = (file: Reply) => transactions(file).map((tx) => parse810(tx));
const notices = (file: Reply) => transactions(file).map((tx) => parse856(tx));
const acknowledgements = (file: Reply) => transactions(file).map((tx) => parse855(tx));

/** The file with every control number blanked, so only what it says is left. */
function withoutControls(file: Reply): string {
  const positions: Record<string, number[]> = { ISA: [13], GS: [6], ST: [2], SE: [2], GE: [2], IEA: [2] };
  return file.text.split("\n").map((segment) => {
    const elements = segment.split("*");
    for (const position of positions[elements[0]!] ?? []) elements[position] = "#";
    return elements.join("*");
  }).join("\n");
}

function balances(file: Reply): void {
  for (const invoice of invoices(file)) {
    expect(invoice.findings.filter((f) => f.severity === "error")).toEqual([]);
    const arithmetic = invoice810Arithmetic(invoice, [
      { sac_ordinal: 1, role: "included_breakdown", invoice_tax_ordinal: 1, evidence_ref: "GST includes freight tax" },
    ]);
    expect(arithmetic.ready_for_review).toBe(true);
    expect(arithmetic.residual_cents).toBe("0");
  }
}

describe("VirtualPartnerTransport faults", () => {
  it("changes no byte when every switch is off", async () => {
    const orders = [PLAIN, order("PO-2", [line(GUIDE, 1)])];
    const base = { backorderByIsbn: { [CEDAR]: 1 } };
    const off = { liveMarkInPractice: false, correctedInvoice: false, omitShipNotice: false, shortShipment: false };
    expect(await replies({ ...base, faults: off }, orders)).toEqual(await replies(base, orders));
  });

  it("copies the switches when it is built", async () => {
    const faults: VirtualPartnerFaults = { omitShipNotice: true };
    const transport = partner({ faults });
    faults.omitShipNotice = false;
    expect(types(await exchange(transport))).toEqual(["997", "855", "810"]);
  });

  it("marks every reply live and changes nothing else", async () => {
    const normal = await replies({});
    const transport = partner({ faults: { liveMarkInPractice: true } });
    const marked = await exchange(transport);
    expect(types(marked)).toEqual(["997", "855", "856", "810"]);
    expect(marked.map(usage)).toEqual(["P", "P", "P", "P"]);
    expect(marked.every((file) => inboundUsageAccepted("sandbox", usage(file)))).toBe(true);
    expect(marked.map((file) => file.text.replace("*P*>\n", "*T*>\n"))).toEqual(normal.map((file) => file.text));
    expect(transport.capabilities.environment).toBe("sandbox");
    await expect(transport.put({ filename: "850-live.edi", payload: render([order("PO-9", [line(WINTER, 1)])], "P") }))
      .rejects.toThrow();
    expect(transport.getRunRecord().faults.liveMarkInPractice.injections).toHaveLength(4);
  });

  it("sends an overstated invoice and then a corrected one with the same number", async () => {
    const normal = await replies({});
    const files = await faulty({ correctedInvoice: true });
    expect(files.map((file) => file.filename)).toEqual([
      "997-PO-1.edi", "855-PO-1.edi", "856-PO-1.edi", "810-PO-1.edi", "810-PO-1-CORRECTED.edi",
    ]);
    expect(files.slice(0, 3).map((file) => file.text)).toEqual(normal.slice(0, 3).map((file) => file.text));
    const [first, second] = ofType(files, "810") as [Reply, Reply];
    const wrong = invoices(first)[0]!;
    const right = invoices(second)[0]!;
    expect(right.invoice_number).toBe(wrong.invoice_number);
    expect(Number(wrong.total_cents) - Number(right.total_cents)).toBe(525); // $5.00 and its 5% GST
    expect([wrong.sacs[0]!.amount_cents, right.sacs[0]!.amount_cents]).toEqual(["1750", "1250"]);
    expect([wrong.purpose, right.purpose, wrong.transaction_type, right.transaction_type]).toEqual(["", "", "", ""]);
    balances(first);
    balances(second);
    expect(withoutControls(second)).toBe(withoutControls(ofType(normal, "810")[0]!));
    expect(control(second)).not.toBe(control(first));
  });

  it("leaves out the ship notice and keeps the 855 and 810", async () => {
    const normal = await replies({});
    const files = await faulty({ omitShipNotice: true });
    expect(types(files)).toEqual(["997", "855", "810"]);
    for (const file of files) expect(withoutControls(file)).toBe(withoutControls(ofType(normal, file.type)[0]!));
  });

  it("ships one copy fewer than the 855 promised", async () => {
    const normal = await replies({});
    const files = await faulty({ shortShipment: true });
    expect(ofType(files, "855")[0]!.text).toBe(ofType(normal, "855")[0]!.text);
    const asn = notices(ofType(files, "856")[0]!)[0]!;
    expect(asn.items.map((item) => item.announced_qty)).toEqual([3, 3]);
    expect(asn.ctt).toEqual({ hl_count: 5, quantity: 6 });
    const invoice = invoices(ofType(files, "810")[0]!)[0]!;
    expect(invoice.lines.map((entry) => entry.quantity)).toEqual(["3", "3"]);
    expect([invoice.ctt_lines, invoice.ctt_units]).toEqual(["2", "6"]);
    // 6 copies at $15.00 and $12.50 freight, plus 5% GST.
    expect(invoice.total_cents).toBe("10763");
    balances(ofType(files, "810")[0]!);
  });

  it("drops the first single-copy line when no line ships two", async () => {
    const transport = partner({ faults: { shortShipment: true }, backorderByIsbn: { [WINTER]: 1 } });
    // The first line is wholly backordered, so the first that ships is the second.
    const files = await exchange(transport, [order("PO-1", [line(WINTER, 1), line(CEDAR, 1), line(GUIDE, 1)])]);
    const asn = notices(ofType(files, "856")[0]!)[0]!;
    expect(asn.items.map((item) => item.isbn13)).toEqual([GUIDE]);
    expect(asn.ctt).toEqual({ hl_count: 4, quantity: 1 });
    const invoice = invoices(ofType(files, "810")[0]!)[0]!;
    expect([invoice.ctt_lines, invoice.ctt_units]).toEqual(["1", "1"]);
    balances(ofType(files, "810")[0]!);
    expect(transport.getRunRecord().faults.shortShipment.injections).toEqual([
      { po_number: "PO-1", detail: `ISBN ${CEDAR}: acknowledged 1, shipped 0` },
    ]);
  });

  it("cannot short an order of a single copy", async () => {
    const orders = [order("PO-1", [line(WINTER, 2)])];
    const config = { backorderByIsbn: { [WINTER]: 1 } };
    const transport = partner({ ...config, faults: { shortShipment: true } });
    const texts = (files: Reply[]) => files.map((file) => file.text);
    expect(texts(await exchange(transport, orders))).toEqual(texts(await replies(config, orders)));
    expect(transport.getRunRecord().faults.shortShipment).toEqual({ enabled: true, injections: [] });
  });

  it("combines every fault across several orders, skipping a fully backordered one", async () => {
    const transport = partner({ faults: ALL, backorderByIsbn: { [GUIDE]: 2 } });
    const files = await exchange(transport, [PLAIN, order("PO-2", [line(GUIDE, 2)]), order("PO-3", [line(WINTER, 2)])]);
    expect(files.map((file) => file.filename)).toEqual([
      "997-BATCH-000000042.edi", "855-BATCH-000000042.edi",
      "810-BATCH-000000042.edi", "810-BATCH-000000042-CORRECTED.edi",
    ]);
    expect(files.map(usage)).toEqual(["P", "P", "P", "P"]);
    const [poa, first, second] = [files[1]!, files[2]!, files[3]!];
    expect(acknowledgements(poa).map((ack) => ack.po_number)).toEqual(["PO-1", "PO-2", "PO-3"]);
    expect(invoices(second).map((invoice) => [invoice.default_po, invoice.ctt_units])).toEqual([["PO-1", "6"], ["PO-3", "1"]]);
    expect(invoices(first).map((invoice) => invoice.invoice_number))
      .toEqual(invoices(second).map((invoice) => invoice.invoice_number));
    balances(first);
    balances(second);
    const { faults } = transport.getRunRecord();
    for (const name of ["correctedInvoice", "omitShipNotice", "shortShipment"] as const) {
      expect(faults[name].injections.map((injection) => injection.po_number)).toEqual(["PO-1", "PO-3"]);
    }
    // The 997 and 855 name three orders, each 810 names two.
    expect(faults.liveMarkInPractice.injections).toHaveLength(3 + 3 + 2 + 2);
  });

  it("records nothing for a refused order", async () => {
    const transport = partner({ faults: ALL });
    const lines = [line(WINTER, 2)];
    const unanswerable = render([order("PO-1", lines), order("PO-2", lines)]).replace(/>\n/, ":\n").replace("PO-2", "PO>2");
    await expect(transport.put({ filename: "850-bad.edi", payload: unanswerable })).rejects.toThrow(/delimiter/);
    expect(transport.getRunRecord()).toEqual(partner({ faults: ALL }).getRunRecord());
    expect(await exchange(transport)).toEqual(await faulty(ALL));
  });
});

describe("run record", () => {
  it("is a copy that cannot change the transport", async () => {
    const transport = partner({ faults: ALL });
    await exchange(transport);
    const before = transport.getRunRecord();
    const tampered = transport.getRunRecord();
    tampered.partner.name = "Someone Else";
    tampered.interchanges[0]!.po_numbers.push("PO-X");
    tampered.interchanges.length = 0;
    tampered.faults.shortShipment.enabled = false;
    tampered.faults.shortShipment.injections[0]!.detail = "nothing";
    expect(transport.getRunRecord()).toEqual(before);
  });

  it("prints a whole run", async () => {
    const transport = partner({ faults: { omitShipNotice: true, shortShipment: true } });
    const [ack, poa] = await exchange(transport) as [Reply & { id: string }, Reply & { id: string }];
    await transport.settle(ack.id, { outcome: "accepted" });
    await transport.settle(poa.id, { outcome: "rejected", note: "Held for review." });
    expect(formatRunRecord(transport.getRunRecord())).toBe(`Practice partner run record
  Partner:   Maple Book Distribution (mailbox S2000024)
  Bookstore: Northern Leaf Books (mailbox S1000012)

Interchanges
  #  Direction  Type  ISA13      ISA15  Bytes  Time                      Outcome   File
  1  sent       850   000000042  T      431    2026-10-15T14:30:00.000Z  sent      850.edi
     PO: PO-1
  2  received   997   000000001  T      240    2026-10-15T14:30:00.000Z  accepted  997-PO-1.edi
     PO: PO-1
  3  received   855   000000002  T      670    2026-10-15T14:30:00.000Z  rejected  855-PO-1.edi
     PO: PO-1
     Note: Held for review.
  4  received   810   000000003  T      631    2026-10-15T14:30:00.000Z  waiting   810-PO-1.edi
     PO: PO-1
     Invoice: INV-PO-1

Injected faults
  No ship notice
    PO-1  no 856 for 6 shipped
  Short shipment
    PO-1  ISBN 9780000000019: acknowledged 4, shipped 3

Outcomes
  Sent      1
  Received  3
  Accepted  1
  Rejected  1
  Archived  0
  Waiting   1
`);
  });

  it("says when no fault is on and when a fault found no order", async () => {
    expect(formatRunRecord(partner().getRunRecord())).toContain("Interchanges\n  none\n\nInjected faults\n  none switched on\n");
    const transport = partner({ faults: { shortShipment: true } });
    await exchange(transport, [order("PO-1", [line(WINTER, 1)])]);
    expect(formatRunRecord(transport.getRunRecord()))
      .toContain("Injected faults\n  Short shipment\n    switched on, but no order it applies to\n");
  });

  it("keeps a note or name with newlines on one line", async () => {
    const transport = partner();
    const [ack] = await exchange(transport) as [Reply & { id: string }];
    await transport.settle(ack.id, { outcome: "archived", note: "first\r\nsecond\tthird\u001b[31m\n" });
    const record = transport.getRunRecord();
    record.partner.name = "Maple\u2028Books"; // an envelope refuses such a name, a hand-built record need not
    const printed = formatRunRecord(record);
    expect(printed).toContain("Note: first second third [31m\n");
    expect(printed).toContain("Partner:   Maple Books (mailbox S2000024)\n");
    expect(printed).toMatch(/^[\x20-\x7e\n]*$/);
    expect(printed).not.toMatch(/ \n|\n\n$/);
  });
});
