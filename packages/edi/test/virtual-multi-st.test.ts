import { describe, expect, it } from "vitest";
import {
  build850Body,
  build997Body,
  isValidSscc,
  parse810,
  parse855,
  parse856,
  parse997,
  parseX12,
  renderX12Group,
  summarize855,
  VirtualPartnerTransport,
  x12DateTime,
  type Edi850Order,
  type X12Transaction,
} from "../src/index.ts";

const FIXED_DATE = new Date("2026-10-15T14:30:00Z");

function line(isbn13: string, qty: number, priceCents: number, description: string) {
  return { isbn13, qty, price_basis: "SR" as const, unit_price_cents: priceCents, description };
}

function makeOrder(poNumber: string, lines: Edi850Order["lines"]): Edi850Order {
  return {
    po_number: poNumber,
    order_date: "20261015",
    currency: "CAD",
    backorder: "O",
    bill_to_san: "1000012",
    ship_to_san: "1000012",
    vendor_san: "2000024",
    lines,
  };
}

function renderOrders(orders: Edi850Order[], isa13 = 42, usage: "T" | "P" = "T"): string {
  const { date, time } = x12DateTime(FIXED_DATE);
  return renderX12Group({
    sender_id: "S1000012",
    receiver_id: "S2000024",
    isa13,
    gs06: 7,
    usage,
    date,
    time,
    functional_id: "PO",
    transactions: orders.map((order, index) => ({
      st01: "850",
      st02: String(index + 1).padStart(4, "0"),
      body: build850Body(order),
    })),
  });
}

function renderTwoGroups(orders: Edi850Order[], isa13: number): string {
  const { date, time } = x12DateTime(FIXED_DATE);
  const renderGroup = (order: Edi850Order, gs06: number) =>
    renderX12Group({
      sender_id: "S1000012",
      receiver_id: "S2000024",
      isa13,
      gs06,
      usage: "T",
      date,
      time,
      functional_id: "PO",
      transactions: [{ st01: "850", st02: "0001", body: build850Body(order) }],
    });
  const linesA = renderGroup(orders[0]!, 1).trimEnd().split("\n");
  const linesB = renderGroup(orders[1]!, 2).trimEnd().split("\n");
  const groups = [...linesA.slice(1, -1), ...linesB.slice(1, -1)];
  return [linesA[0], ...groups, `IEA*2*${String(isa13).padStart(9, "0")}`].join("\n") + "\n";
}

function singleGroupTransactions(bytes: Uint8Array): X12Transaction[] {
  const parsed = parseX12(bytes);
  expect(parsed.findings.filter((finding) => finding.severity === "error")).toEqual([]);
  expect(parsed.ok).toBe(true);
  expect(parsed.interchanges).toHaveLength(1);
  expect(parsed.interchanges[0]!.groups).toHaveLength(1);
  return parsed.interchanges[0]!.groups[0]!.transactions;
}

function createTransport(): VirtualPartnerTransport {
  return new VirtualPartnerTransport({
    backorderByIsbn: { "9780000000026": 1 },
    now: () => FIXED_DATE,
  });
}

describe("VirtualPartnerTransport multi-ST", () => {
  it("answers two purchase orders in one interchange with four batch files", async () => {
    const transport = createTransport();
    const orders = [
      makeOrder("PO-2026-2001", [
        line("9780000000019", 4, 2500, "THE WINTER HARBOUR"),
        line("9780000000026", 3, 3250, "CEDAR AND TIDE"),
      ]),
      makeOrder("PO-2026-2002", [line("9780000000033", 2, 1800, "NORTHERN FIELD GUIDE")]),
    ];
    const payload = renderOrders(orders, 42);
    const put = await transport.put({
      filename: "850-batch.edi",
      payload,
      metadata: { document_type: "850" },
    });
    expect(put.filename).toBe("850-batch.edi");
    expect(put.byte_length).toBe(new TextEncoder().encode(payload).length);

    const inbound = await transport.list();
    expect(inbound).toHaveLength(4);
    expect(inbound.map((doc) => doc.filename).sort()).toEqual([
      "810-BATCH-000000042.edi",
      "855-BATCH-000000042.edi",
      "856-BATCH-000000042.edi",
      "997-BATCH-000000042.edi",
    ]);
    expect(inbound.every((doc) => doc.metadata?.po_numbers === "PO-2026-2001,PO-2026-2002")).toBe(true);
    expect(inbound.every((doc) => doc.metadata?.po_number === undefined)).toBe(true);
    const byType = new Map(inbound.map((doc) => [doc.document_type ?? "", doc]));

    // 997: one ST acknowledging both 850s of the functional group.
    const doc997 = byType.get("997")!;
    const txs997 = singleGroupTransactions(await transport.get(doc997.id));
    expect(txs997.map((tx) => tx.st02)).toEqual(["0001"]);
    const fa = parse997(txs997[0]!);
    expect(fa.findings).toEqual([]);
    expect(fa.status).toBe("accepted");
    expect(fa.group_code).toBe("PO");
    expect(fa.group_control).toBe("7");
    expect(fa.counts).toEqual({ included: 2, received: 2, accepted: 2 });
    expect(fa.transactions.map((tx) => [tx.st01, tx.st02, tx.result])).toEqual([
      ["850", "0001", "A"],
      ["850", "0002", "A"],
    ]);

    // 855: one ST per PO, in PO order, with each PO's own backorder.
    const doc855 = byType.get("855")!;
    const txs855 = singleGroupTransactions(await transport.get(doc855.id));
    expect(txs855.map((tx) => tx.st02)).toEqual(["0001", "0002"]);
    const poas = txs855.map((tx) => parse855(tx));
    for (const poa of poas) expect(poa.findings.filter((f) => f.severity === "error")).toEqual([]);
    expect(poas.map((poa) => poa.po_number)).toEqual(["PO-2026-2001", "PO-2026-2002"]);
    expect(summarize855(poas[0]!).counts).toMatchObject({ ordered: 7, shipping: 6, backordered: 1 });
    expect(summarize855(poas[1]!).counts).toMatchObject({ ordered: 2, shipping: 2, backordered: 0 });

    // 856: one ST and carton per PO, each with its own SSCC.
    const doc856 = byType.get("856")!;
    const txs856 = singleGroupTransactions(await transport.get(doc856.id));
    expect(txs856.map((tx) => tx.st02)).toEqual(["0001", "0002"]);
    const ssccs: string[] = [];
    const poByAsn: string[] = [];
    for (const tx of txs856) {
      const asn = parse856(tx);
      expect(asn.findings).toEqual([]);
      expect(asn.complete).toBe(true);
      expect(asn.packs).toHaveLength(1);
      expect(asn.packs[0]!.kind).toBe("carton");
      const alias = asn.nodes.flatMap((node) => node.aliases).find((a) => a.interpretation === "sscc");
      expect(alias?.sscc_valid).toBe(true);
      ssccs.push(alias!.value);
      poByAsn.push(asn.items[0]!.po_number ?? "");
    }
    expect(poByAsn).toEqual(["PO-2026-2001", "PO-2026-2002"]);
    expect(new Set(ssccs).size).toBe(2);
    expect(ssccs.every(isValidSscc)).toBe(true);
    expect(doc856.metadata?.sscc).toBe(ssccs.join(","));

    // 810: one ST and invoice per PO, distinct invoice numbers, freight on each.
    const doc810 = byType.get("810")!;
    const txs810 = singleGroupTransactions(await transport.get(doc810.id));
    expect(txs810.map((tx) => tx.st02)).toEqual(["0001", "0002"]);
    const invoices = txs810.map((tx) => parse810(tx));
    for (const invoice of invoices) expect(invoice.findings).toEqual([]);
    expect(invoices.map((invoice) => invoice.default_po)).toEqual(["PO-2026-2001", "PO-2026-2002"]);
    expect(invoices.map((invoice) => invoice.invoice_number)).toEqual([
      "INV-PO-2026-2001",
      "INV-PO-2026-2002",
    ]);
    expect(new Set(invoices.map((invoice) => invoice.invoice_number)).size).toBe(2);
    expect(invoices.every((invoice) => invoice.sacs.length === 1 && invoice.sacs[0]!.amount_cents === "1250")).toBe(
      true,
    );
    expect(doc810.metadata?.invoice_number).toBe("INV-PO-2026-2001,INV-PO-2026-2002");

    // Every response settles and drains the inbox.
    for (const doc of inbound) await transport.settle(doc.id, { outcome: "accepted" });
    expect(await transport.list()).toEqual([]);
    const history = transport.getHistory();
    expect(history).toHaveLength(5);
    expect(history.find((entry) => entry.id === put.id)).toMatchObject({
      direction: "outbound",
      document_type: "850",
      status: "outbound",
    });
    const settled = history.filter((entry) => entry.direction === "inbound");
    expect(settled).toHaveLength(4);
    expect(settled.every((entry) => entry.status === "settled" && entry.settlement?.outcome === "accepted")).toBe(
      true,
    );
  });

  it("answers three purchase orders in one interchange with N STs per document file", async () => {
    const transport = createTransport();
    const orders = [
      makeOrder("PO-2026-3001", [line("9780000000019", 1, 2500, "THE WINTER HARBOUR")]),
      makeOrder("PO-2026-3002", [line("9780000000026", 2, 3250, "CEDAR AND TIDE")]),
      makeOrder("PO-2026-3003", [line("9780000000033", 3, 1800, "NORTHERN FIELD GUIDE")]),
    ];
    await transport.put({ filename: "850-batch.edi", payload: renderOrders(orders, 77) });
    const inbound = await transport.list();
    expect(inbound).toHaveLength(4);
    expect(inbound.map((doc) => doc.filename).sort()).toEqual([
      "810-BATCH-000000077.edi",
      "855-BATCH-000000077.edi",
      "856-BATCH-000000077.edi",
      "997-BATCH-000000077.edi",
    ]);
    const byType = new Map(inbound.map((doc) => [doc.document_type ?? "", doc]));
    const poList = ["PO-2026-3001", "PO-2026-3002", "PO-2026-3003"];

    const txs997 = singleGroupTransactions(await transport.get(byType.get("997")!.id));
    expect(txs997.map((tx) => tx.st02)).toEqual(["0001"]);
    const fa = parse997(txs997[0]!);
    expect(fa.findings).toEqual([]);
    expect(fa.counts).toEqual({ included: 3, received: 3, accepted: 3 });
    expect(fa.transactions.map((tx) => [tx.st01, tx.st02])).toEqual([
      ["850", "0001"],
      ["850", "0002"],
      ["850", "0003"],
    ]);

    const txs855 = singleGroupTransactions(await transport.get(byType.get("855")!.id));
    expect(txs855.map((tx) => tx.st02)).toEqual(["0001", "0002", "0003"]);
    const poas = txs855.map((tx) => parse855(tx));
    for (const poa of poas) expect(poa.findings.filter((f) => f.severity === "error")).toEqual([]);
    expect(poas.map((poa) => poa.po_number)).toEqual(poList);
    expect(poas.map((poa) => summarize855(poa).counts.backordered)).toEqual([0, 1, 0]);

    const txs856 = singleGroupTransactions(await transport.get(byType.get("856")!.id));
    expect(txs856.map((tx) => tx.st02)).toEqual(["0001", "0002", "0003"]);
    const asns = txs856.map((tx) => parse856(tx));
    for (const asn of asns) expect(asn.findings).toEqual([]);
    expect(asns.map((asn) => asn.items[0]!.po_number)).toEqual(poList);
    const ssccs = asns.map((asn) =>
      asn.nodes.flatMap((node) => node.aliases).find((alias) => alias.interpretation === "sscc")!.value,
    );
    expect(new Set(ssccs).size).toBe(3);
    expect(ssccs.every(isValidSscc)).toBe(true);

    const txs810 = singleGroupTransactions(await transport.get(byType.get("810")!.id));
    expect(txs810.map((tx) => tx.st02)).toEqual(["0001", "0002", "0003"]);
    const invoices = txs810.map((tx) => parse810(tx));
    for (const invoice of invoices) expect(invoice.findings.filter((f) => f.severity === "error")).toEqual([]);
    expect(invoices.map((invoice) => invoice.default_po)).toEqual(poList);
    expect(new Set(invoices.map((invoice) => invoice.invoice_number)).size).toBe(3);
  });

  it("is all-or-nothing when one 850 in the interchange is invalid", async () => {
    const transport = createTransport();
    const orders = [
      makeOrder("PO-2026-4001", [line("9780000000019", 1, 2500, "THE WINTER HARBOUR")]),
      makeOrder("PO-2026-4002", [line("9780000000033", 1, 1800, "NORTHERN FIELD GUIDE")]),
    ];
    const payload = renderOrders(orders, 51);
    const invalid = payload.replace("9780000000033", "9780000000032");
    expect(invalid).not.toBe(payload);
    await expect(transport.put({ filename: "850-bad.edi", payload: invalid })).rejects.toThrow(
      /Invalid 850 purchase order/,
    );
    expect(await transport.list()).toEqual([]);
    expect(transport.getHistory()).toEqual([]);
  });

  it("uses up no control or carton numbers on an order it cannot answer", async () => {
    const transport = createTransport();
    const lines = [line("9780000000019", 1, 2500, "THE WINTER HARBOUR")];
    const unanswerable = renderOrders([makeOrder("PO-1", lines), makeOrder("PO-2", lines)], 55)
      .replace(/>\n/, ":\n").replace("PO-2", "PO>2");
    await expect(transport.put({ filename: "850-bad.edi", payload: unanswerable })).rejects.toThrow(/delimiter/);
    expect(transport.getHistory()).toEqual([]);

    const good = renderOrders([makeOrder("PO-3", lines)], 56);
    const fresh = createTransport();
    await fresh.put({ filename: "850.edi", payload: good });
    await transport.put({ filename: "850.edi", payload: good });
    for (const { id } of await fresh.list()) expect(await transport.get(id)).toEqual(await fresh.get(id));
  });

  it("ships and invoices only orders that are not fully backordered", async () => {
    const transport = createTransport();
    const backordered = makeOrder("PO-2026-8001", [line("9780000000026", 1, 3250, "CEDAR AND TIDE")]);
    const shipping = makeOrder("PO-2026-8002", [line("9780000000019", 1, 2500, "THE WINTER HARBOUR")]);
    await transport.put({ filename: "850-both.edi", payload: renderOrders([backordered, shipping], 57) });
    const files = await transport.list();
    expect(files.map((file) => [file.document_type, file.metadata?.po_numbers])).toEqual([
      ["997", "PO-2026-8001,PO-2026-8002"], ["855", "PO-2026-8001,PO-2026-8002"], ["856", "PO-2026-8002"], ["810", "PO-2026-8002"],
    ]);
    const [asn] = singleGroupTransactions(await transport.get(files[2]!.id)).map((tx) => parse856(tx));
    expect(asn!.findings).toEqual([]);

    const alone = createTransport();
    await alone.put({ filename: "850-one.edi", payload: renderOrders([backordered], 58) });
    expect((await alone.list()).map((file) => file.document_type)).toEqual(["997", "855"]);
  });

  it("keeps invoice numbers distinct for long PO numbers", async () => {
    const transport = createTransport();
    const lines = [line("9780000000019", 1, 2500, "THE WINTER HARBOUR")];
    await transport.put({ filename: "850.edi", payload: renderOrders([makeOrder("PO-2026-100000000001", lines), makeOrder("PO-2026-100000000002", lines)], 59) });
    const invoices = (await transport.list()).find((file) => file.document_type === "810")!;
    const numbers = singleGroupTransactions(await transport.get(invoices.id)).map((tx) => parse810(tx).invoice_number);
    expect(new Set(numbers).size).toBe(2);
  });

  it("leaves a document in the inbox when settling fails", async () => {
    let now = FIXED_DATE;
    const transport = new VirtualPartnerTransport({ now: () => now });
    await transport.put({ filename: "850.edi", payload: renderOrders([makeOrder("PO-1", [line("9780000000019", 1, 2500, "THE WINTER HARBOUR")])], 60) });
    const [first] = await transport.list();
    now = new Date(NaN);
    await expect(transport.settle(first!.id, { outcome: "accepted" })).rejects.toThrow(/valid Date/);
    expect(await transport.list()).toHaveLength(4);
  });

  it("refuses duplicate PO numbers in one interchange", async () => {
    const transport = createTransport();
    const orders = [
      makeOrder("PO-2026-5001", [line("9780000000019", 1, 2500, "THE WINTER HARBOUR")]),
      makeOrder("PO-2026-5001", [line("9780000000033", 1, 1800, "NORTHERN FIELD GUIDE")]),
    ];
    await expect(
      transport.put({ filename: "850-duplicate.edi", payload: renderOrders(orders, 52) }),
    ).rejects.toThrow(/Duplicate PO number 'PO-2026-5001'/);
    expect(await transport.list()).toEqual([]);
    expect(transport.getHistory()).toEqual([]);
  });

  it("refuses an interchange with two functional groups", async () => {
    const transport = createTransport();
    const orders = [
      makeOrder("PO-2026-6001", [line("9780000000019", 1, 2500, "THE WINTER HARBOUR")]),
      makeOrder("PO-2026-6002", [line("9780000000033", 1, 1800, "NORTHERN FIELD GUIDE")]),
    ];
    await expect(
      transport.put({ filename: "850-two-groups.edi", payload: renderTwoGroups(orders, 53) }),
    ).rejects.toThrow(/Expected one functional group per interchange, found 2/);
    expect(await transport.list()).toEqual([]);
    expect(transport.getHistory()).toEqual([]);
  });

  it("refuses ISA15 P in the sandbox environment", async () => {
    const transport = createTransport();
    const orders = [makeOrder("PO-2026-7001", [line("9780000000019", 1, 2500, "THE WINTER HARBOUR")])];
    await expect(
      transport.put({ filename: "850-production.edi", payload: renderOrders(orders, 54, "P") }),
    ).rejects.toThrow(/ISA15 is 'P'/);
    expect(await transport.list()).toEqual([]);
    expect(transport.getHistory()).toEqual([]);
  });

  it("stores an outbound multi-ST 997 file without answering", async () => {
    const transport = createTransport();
    const { date, time } = x12DateTime(FIXED_DATE);
    const ackBody = (groupControl: string) =>
      build997Body({
        group_code: "PO",
        group_control: groupControl,
        result: "A",
        counts: { included: 1, received: 1, accepted: 1 },
        transactions: [{ st01: "850", st02: "0001", result: "A", syntax_errors: [], segments: [] }],
      });
    const payload = renderX12Group({
      sender_id: "S1000012",
      receiver_id: "S2000024",
      isa13: 9,
      gs06: 9,
      usage: "T",
      date,
      time,
      functional_id: "FA",
      transactions: [
        { st01: "997", st02: "0001", body: ackBody("1") },
        { st01: "997", st02: "0002", body: ackBody("2") },
      ],
    });
    const put = await transport.put({ filename: "997-batch.edi", payload });
    expect(put.id).toMatch(/^out-/);
    expect(await transport.list()).toEqual([]);
    const history = transport.getHistory();
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      id: put.id,
      filename: "997-batch.edi",
      direction: "outbound",
      document_type: "997",
      status: "outbound",
    });
  });
});
