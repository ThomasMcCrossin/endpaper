import { describe, expect, it } from "vitest";
import {
  check855Envelope,
  check855Parties,
  computeSscc18,
  invoice810Arithmetic,
  isValidSscc,
  parse810,
  parse850,
  parse855,
  parse856,
  parse997,
  parseX12,
  render850,
  render997,
  summarize855,
  VirtualPartnerTransport,
  x12DateTime,
  type X12Transaction,
} from "../src/index.ts";
import { runEdiDemo } from "../src/demo.ts";

const FIXED_DATE = new Date("2026-10-15T14:30:00Z");
const PO_NUMBER = "PO-2026-1001";

function onlyTransaction(bytes: Uint8Array | string): X12Transaction {
  const parsed = parseX12(bytes);
  expect(parsed.findings.filter((f) => f.severity === "error")).toEqual([]);
  expect(parsed.ok).toBe(true);
  expect(parsed.interchanges).toHaveLength(1);
  expect(parsed.interchanges[0]!.groups).toHaveLength(1);
  expect(parsed.interchanges[0]!.groups[0]!.transactions).toHaveLength(1);
  return parsed.interchanges[0]!.groups[0]!.transactions[0]!;
}

function renderDemo850(): string {
  const { date, time } = x12DateTime(FIXED_DATE);
  return render850(
    {
      sender_id: "S1000012",
      receiver_id: "S2000024",
      isa13: 1,
      gs06: 1,
      usage: "T",
      date,
      time,
      st02: "0001",
    },
    {
      po_number: PO_NUMBER,
      order_date: "20261015",
      currency: "CAD",
      backorder: "O",
      bill_to_san: "1000012",
      ship_to_san: "1000012",
      vendor_san: "2000024",
      lines: [
        {
          isbn13: "9780000000019",
          qty: 4,
          price_basis: "SR",
          unit_price_cents: 2500,
          description: "THE WINTER HARBOUR",
        },
        {
          isbn13: "9780000000026",
          qty: 3,
          price_basis: "SR",
          unit_price_cents: 3250,
          description: "CEDAR AND TIDE",
        },
        {
          isbn13: "9780000000033",
          qty: 2,
          price_basis: "SR",
          unit_price_cents: 1800,
          description: "NORTHERN FIELD GUIDE",
        },
      ],
    },
  );
}

function createTransport(): VirtualPartnerTransport {
  return new VirtualPartnerTransport({
    backorderByIsbn: { "9780000000026": 1 },
    now: () => FIXED_DATE,
  });
}

describe("computeSscc18", () => {
  it("produces an 18-digit SSCC accepted by isValidSscc", () => {
    const sscc = computeSscc18("01234567890123456");
    expect(sscc).toMatch(/^\d{18}$/);
    expect(sscc).toHaveLength(18);
    expect(isValidSscc(sscc)).toBe(true);
    expect(computeSscc18("00000000120261015")).toBe("000000001202610158");
    expect(isValidSscc(computeSscc18("00000000120261015"))).toBe(true);
  });

  it("throws on inputs that are not exactly 17 digits", () => {
    expect(() => computeSscc18("1234567890123456")).toThrow(/17 digits/);
    expect(() => computeSscc18("123456789012345678")).toThrow(/17 digits/);
    expect(() => computeSscc18("1234567890123456X")).toThrow(/17 digits/);
    expect(() => computeSscc18("")).toThrow(/17 digits/);
    expect(() => computeSscc18("1234567890123456a")).toThrow(/17 digits/);
  });
});

describe("VirtualPartnerTransport", () => {
  it("runs a full 850 -> 997/855/856/810 round-trip and settles every response", async () => {
    const transport = createTransport();
    const rendered = renderDemo850();

    // Verify our outbound 850 before sending it.
    const outboundTx = onlyTransaction(rendered);
    const parsed850 = parse850(outboundTx);
    expect(parsed850.findings).toEqual([]);
    expect(parsed850.po_number).toBe(PO_NUMBER);
    expect(parsed850.lines).toHaveLength(3);
    expect(parsed850.ctt_units).toBe(9);

    const put = await transport.put({
      filename: `850-${PO_NUMBER}.edi`,
      payload: rendered,
      metadata: { po_number: PO_NUMBER, document_type: "850" },
    });
    expect(put.byte_length).toBe(new TextEncoder().encode(rendered).length);
    expect(put.id).toMatch(/^out-/);

    const inbound = await transport.list();
    expect(inbound).toHaveLength(4);
    expect(inbound.map((doc) => doc.document_type).sort()).toEqual(["810", "855", "856", "997"]);
    expect(inbound.every((doc) => doc.direction === "inbound")).toBe(true);
    const byType = new Map(inbound.map((doc) => [doc.document_type ?? "", doc]));

    // 997 Functional Acknowledgement
    const doc997 = byType.get("997")!;
    const fa = parse997(onlyTransaction(await transport.get(doc997.id)));
    expect(fa.findings).toEqual([]);
    expect(fa.status).toBe("accepted");
    expect(fa.group_code).toBe("PO");
    expect(fa.counts).toEqual({ included: 1, received: 1, accepted: 1 });

    // 855 Purchase Order Acknowledgement
    const doc855 = byType.get("855")!;
    const bytes855 = await transport.get(doc855.id);
    const x12_855 = parseX12(bytes855);
    expect(x12_855.ok).toBe(true);
    expect(x12_855.interchanges).toHaveLength(1);
    const poa = parse855(onlyTransaction(bytes855));
    expect(poa.findings.filter((f) => f.severity === "error")).toEqual([]);
    expect(check855Envelope(x12_855.interchanges[0]!, { mailbox_id: "S1000012", environment: "sandbox" })).toEqual([]);
    expect(check855Parties(poa, { san: "1000012" })).toEqual([]);
    const summary = summarize855(poa, x12_855.findings);
    expect(summary.issues.filter((issue) => issue.severity === "error")).toEqual([]);
    expect(summary.counts).toMatchObject({
      ordered: 9,
      shipping: 8,
      backordered: 1,
      cancelled: 0,
      separate: 0,
      substituted: 0,
    });
    expect(summary.po_number).toBe(PO_NUMBER);
    expect(summary.currency).toBe("CAD");

    // 856 Advance Ship Notice
    const doc856 = byType.get("856")!;
    const asn = parse856(onlyTransaction(await transport.get(doc856.id)));
    expect(asn.findings).toEqual([]);
    expect(asn.complete).toBe(true);
    expect(asn.packs).toHaveLength(1);
    expect(asn.packs[0]!.kind).toBe("carton");
    expect(asn.nodes).toHaveLength(6);
    expect(asn.items).toHaveLength(3);
    expect(asn.items.reduce((sum, item) => sum + (item.announced_qty ?? 0), 0)).toBe(8);
    const ssccAlias = asn.nodes.flatMap((node) => node.aliases).find((alias) => alias.interpretation === "sscc");
    expect(ssccAlias).toBeDefined();
    expect(ssccAlias?.sscc_valid).toBe(true);
    expect(isValidSscc(ssccAlias!.value)).toBe(true);
    expect(ssccAlias?.value).toMatch(/^\d{18}$/);

    // 810 Invoice with exact-rational arithmetic
    const doc810 = byType.get("810")!;
    const invoice = parse810(onlyTransaction(await transport.get(doc810.id)));
    expect(invoice.findings).toEqual([]);
    expect(invoice.invoice_number).toBe(`INV-${PO_NUMBER}`);
    expect(invoice.lines).toHaveLength(3);
    expect(invoice.lines.map((line) => line.rounded_extension_cents)).toEqual(["6000", "3900", "2160"]);
    expect(invoice.sacs).toHaveLength(1);
    expect(invoice.sacs[0]!.amount_cents).toBe("1250");
    expect(invoice.taxes).toHaveLength(2);
    const arithmetic = invoice810Arithmetic(invoice, [
      {
        sac_ordinal: 1,
        role: "included_breakdown",
        invoice_tax_ordinal: 1,
        evidence_ref: "VirtualPartnerTransport GST includes freight tax",
      },
    ]);
    expect(arithmetic.findings.filter((f) => f.severity === "error")).toEqual([]);
    expect(arithmetic.exact_line_total).toEqual({ numerator: "603", denominator: "5" });
    expect(arithmetic.declared_cents).toBe("13976");
    expect(arithmetic.calculated_cents).toBe("13976");
    expect(arithmetic.residual_cents).toBe("0");
    expect(arithmetic.ready_for_review).toBe(true);

    // History records outbound and all four inbound documents as pending.
    const beforeSettle = transport.getHistory();
    expect(beforeSettle).toHaveLength(5);
    const outboundHistory = beforeSettle.find((entry) => entry.id === put.id);
    expect(outboundHistory?.direction).toBe("outbound");
    expect(outboundHistory?.status).toBe("outbound");
    expect(outboundHistory?.document_type).toBe("850");
    expect(beforeSettle.filter((entry) => entry.direction === "inbound" && entry.status === "pending")).toHaveLength(4);

    // Settle all four inbound responses and confirm the inbox drains.
    for (const doc of inbound) {
      await transport.settle(doc.id, { outcome: "accepted" });
    }
    expect(await transport.list()).toEqual([]);
    const afterSettle = transport.getHistory();
    expect(afterSettle).toHaveLength(5);
    const settled = afterSettle.filter((entry) => entry.direction === "inbound");
    expect(settled).toHaveLength(4);
    expect(settled.every((entry) => entry.status === "settled")).toBe(true);
    expect(settled.every((entry) => entry.settlement?.outcome === "accepted")).toBe(true);
    expect(settled.every((entry) => entry.settlement?.settled_at === FIXED_DATE.toISOString())).toBe(true);
  });

  it("rejects double-settle and unknown or outbound ids", async () => {
    const transport = createTransport();
    const put = await transport.put({ filename: `850-${PO_NUMBER}.edi`, payload: renderDemo850() });
    const inbound = await transport.list();
    const first = inbound[0]!;

    await transport.settle(first.id, { outcome: "accepted" });
    await expect(transport.settle(first.id, { outcome: "accepted" })).rejects.toThrow(/already settled/);
    await expect(transport.get("does-not-exist")).rejects.toThrow(/Unknown EDI transport object/);
    await expect(transport.settle("does-not-exist", { outcome: "accepted" })).rejects.toThrow(
      /Unknown EDI transport object/,
    );
    await expect(transport.settle(put.id, { outcome: "accepted" })).rejects.toThrow(/not an inbound document/);
  });

  it("rejects invalid X12 framing and invalid 850 purchase orders", async () => {
    const transport = createTransport();
    await expect(transport.put({ filename: "garbage.edi", payload: "not x12 at all" })).rejects.toThrow(
      /Invalid X12 framing/,
    );

    const valid = renderDemo850();
    const invalidIsbn = valid.replace("9780000000019", "9780000000018");
    expect(invalidIsbn).not.toBe(valid);
    await expect(transport.put({ filename: `850-${PO_NUMBER}.edi`, payload: invalidIsbn })).rejects.toThrow(
      /Invalid 850 purchase order/,
    );

    // Nothing was accepted into the mailbox from the failed puts.
    expect(await transport.list()).toEqual([]);
    expect(transport.getHistory()).toEqual([]);
  });

  it("accepts an outbound 997 without looping back inbound documents", async () => {
    const transport = createTransport();
    const { date, time } = x12DateTime(FIXED_DATE);
    const ack = render997(
      {
        sender_id: "S1000012",
        receiver_id: "S2000024",
        isa13: 7,
        gs06: 7,
        usage: "T",
        date,
        time,
        st02: "0007",
      },
      {
        group_code: "PR",
        group_control: "42",
        result: "A",
        counts: { included: 1, received: 1, accepted: 1 },
        transactions: [{ st01: "855", st02: "0006", result: "A", syntax_errors: [], segments: [] }],
      },
    );

    const put = await transport.put({ filename: "997-PR-42.edi", payload: ack });
    expect(put.id).toMatch(/^out-/);
    expect(await transport.list()).toEqual([]);
    const history = transport.getHistory();
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      id: put.id,
      direction: "outbound",
      document_type: "997",
      status: "outbound",
      settlement: null,
    });
  });
});

describe("runEdiDemo", () => {
  it("completes silently with the expected invariants", async () => {
    const result = await runEdiDemo({ silent: true });
    expect(result.bookstore).toEqual({ name: "Northern Leaf Books", san: "1000012", mailbox: "S1000012" });
    expect(result.distributor).toEqual({
      name: "Maple Book Distribution",
      san: "2000024",
      mailbox: "S2000024",
    });
    expect(result.purchaseOrder.po_number).toBe(PO_NUMBER);
    expect(result.purchaseOrder.line_count).toBe(3);
    expect(result.purchaseOrder.units).toBe(9);

    expect(result.inbound.fa997.status).toBe("accepted");
    expect(result.inbound.fa997.group_code).toBe("PO");
    expect(result.inbound.fa997.findings).toBe(0);

    expect(result.ordered).toBe(9);
    expect(result.shipping).toBe(8);
    expect(result.backordered).toBe(1);
    expect(result.inbound.poa855.ordered).toBe(9);
    expect(result.inbound.poa855.shipping).toBe(8);
    expect(result.inbound.poa855.backordered).toBe(1);
    expect(result.inbound.poa855.errors).toBe(0);
    expect(result.inbound.poa855.envelope_errors).toEqual([]);
    expect(result.inbound.poa855.party_errors).toEqual([]);

    expect(result.sscc).toMatch(/^\d{18}$/);
    expect(result.sscc_valid).toBe(true);
    expect(isValidSscc(result.sscc)).toBe(true);
    expect(result.inbound.asn856.sscc_valid).toBe(true);
    expect(result.inbound.asn856.findings).toBe(0);
    expect(result.inbound.asn856.hl_nodes).toBe(6);
    expect(result.inbound.asn856.cartons).toBe(1);
    expect(result.inbound.asn856.shipped_items).toBe(3);
    expect(result.inbound.asn856.shipped_units).toBe(8);

    expect(result.ready_for_review).toBe(true);
    expect(result.residual_cents).toBe("0");
    expect(result.inbound.invoice810.ready_for_review).toBe(true);
    expect(result.inbound.invoice810.residual_cents).toBe("0");
    expect(result.inbound.invoice810.calculated_cents).toBe(result.inbound.invoice810.declared_cents);
    expect(result.inbound.invoice810.exact_line_subtotal).toBe("$120.60");
    expect(result.inbound.invoice810.freight_cents).toBe("1250");
    expect(result.inbound.invoice810.gst_cents).toBe("666");
    expect(result.inbound.invoice810.error_findings).toBe(0);

    expect(result.settlement.settled).toBe(4);
    expect(result.settlement.total).toBe(4);
    expect(result.settlement.inbox_empty).toBe(true);
  });
});
