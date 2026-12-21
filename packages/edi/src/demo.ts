// Runnable end-to-end EDI demo: a Canadian bookstore sends an 850 purchase order to a synthetic
// distributor and receives (and settles) the 997, 855, 856 and 810 from the virtual partner.
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  check855Envelope,
  check855Parties,
  invoice810Arithmetic,
  isValidIsbn13,
  isValidSscc,
  parse810,
  parse850,
  parse855,
  parse856,
  parse997,
  parseX12,
  render850,
  summarize855,
  VirtualPartnerTransport,
  x12DateTime,
  type Edi810Arithmetic,
  type Edi855Summary,
  type Exact810,
  type X12Transaction,
} from "./index.ts";

const BOOKSTORE = {
  name: "Northern Leaf Books",
  san: "1000012",
  mailbox: "S1000012",
} as const;

const DISTRIBUTOR = {
  name: "Maple Book Distribution",
  san: "2000024",
  mailbox: "S2000024",
} as const;

const DEMO_DATE = new Date("2026-10-15T14:30:00Z");
const DEMO_DATE_COMPACT = "20261015";
const PO_NUMBER = "PO-2026-1001";

const DEMO_LINES = [
  {
    isbn13: "9780000000019",
    qty: 4,
    price_basis: "SR" as const,
    unit_price_cents: 2500,
    description: "THE WINTER HARBOUR",
  },
  {
    isbn13: "9780000000026",
    qty: 3,
    price_basis: "SR" as const,
    unit_price_cents: 3250,
    description: "CEDAR AND TIDE",
  },
  {
    isbn13: "9780000000033",
    qty: 2,
    price_basis: "SR" as const,
    unit_price_cents: 1800,
    description: "NORTHERN FIELD GUIDE",
  },
] as const;

export interface EdiDemoResult {
  bookstore: { name: string; san: string; mailbox: string };
  distributor: { name: string; san: string; mailbox: string };
  purchaseOrder: {
    po_number: string;
    order_date: string;
    line_count: number;
    units: number;
    byte_length: number;
    lines: { line_no: number; isbn13: string; qty: number; unit_price_cents: number; description: string }[];
  };
  inbound: {
    fa997: {
      id: string;
      filename: string;
      status: string;
      group_code: string;
      group_control: string;
      counts: { included: number; received: number; accepted: number };
      findings: number;
    };
    poa855: {
      id: string;
      filename: string;
      ordered: number;
      shipping: number;
      backordered: number;
      errors: number;
      envelope_errors: string[];
      party_errors: string[];
      summary: Edi855Summary;
    };
    asn856: {
      id: string;
      filename: string;
      hl_nodes: number;
      cartons: number;
      sscc: string;
      sscc_valid: boolean;
      shipped_items: number;
      shipped_units: number;
      findings: number;
    };
    invoice810: {
      id: string;
      filename: string;
      invoice_number: string;
      exact_line_total: Exact810;
      exact_line_subtotal: string;
      freight_cents: string;
      gst_cents: string;
      declared_cents: string;
      calculated_cents: string;
      residual_cents: string;
      ready_for_review: boolean;
      error_findings: number;
      arithmetic: Edi810Arithmetic;
    };
  };
  settlement: {
    settled: number;
    total: number;
    accepted: string[];
    inbox_empty: boolean;
  };
  // Flat convenience fields for the headline demo invariants.
  ordered: number;
  shipping: number;
  backordered: number;
  sscc: string;
  sscc_valid: boolean;
  ready_for_review: boolean;
  residual_cents: string;
}

function must(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function onlyTransaction(bytes: Uint8Array, label: string): X12Transaction {
  const parsed = parseX12(bytes);
  must(parsed.ok, `${label}: X12 framing has error findings.`);
  must(parsed.interchanges.length === 1, `${label}: expected one interchange.`);
  const groups = parsed.interchanges[0].groups;
  must(groups.length === 1, `${label}: expected one functional group.`);
  must(groups[0].transactions.length === 1, `${label}: expected one transaction.`);
  return groups[0].transactions[0];
}

function errorFindings(findings: { severity: string }[]): number {
  return findings.filter((finding) => finding.severity === "error").length;
}

function formatCents(cents: string | bigint | number): string {
  const value = BigInt(cents);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  return `${negative ? "-" : ""}$${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`;
}

function formatExactDollars(value: Exact810): string {
  const numerator = BigInt(value.numerator);
  const denominator = BigInt(value.denominator);
  if ((numerator * 100n) % denominator === 0n) {
    return formatCents((numerator * 100n) / denominator);
  }
  return `${Number(numerator) / Number(denominator)}`;
}

export async function runEdiDemo(options: { silent?: boolean } = {}): Promise<EdiDemoResult> {
  for (const line of DEMO_LINES) {
    must(isValidIsbn13(line.isbn13), `Demo ISBN-13 ${line.isbn13} is invalid.`);
  }

  const transport = new VirtualPartnerTransport({
    bookstoreName: BOOKSTORE.name,
    bookstoreMailbox: BOOKSTORE.mailbox,
    bookstoreSan: BOOKSTORE.san,
    partnerName: DISTRIBUTOR.name,
    partnerMailbox: DISTRIBUTOR.mailbox,
    partnerSan: DISTRIBUTOR.san,
    backorderByIsbn: { "9780000000026": 1 },
    now: () => DEMO_DATE,
  });

  // 1. Build and send a real CBISAC 4010 850 purchase order.
  const { date, time } = x12DateTime(DEMO_DATE);
  const rendered850 = render850(
    {
      sender_id: BOOKSTORE.mailbox,
      receiver_id: DISTRIBUTOR.mailbox,
      isa13: 1,
      gs06: 1,
      usage: "T",
      date,
      time,
      st02: "0001",
    },
    {
      po_number: PO_NUMBER,
      order_date: DEMO_DATE_COMPACT,
      currency: "CAD",
      backorder: "O",
      bill_to_san: BOOKSTORE.san,
      ship_to_san: BOOKSTORE.san,
      vendor_san: DISTRIBUTOR.san,
      lines: DEMO_LINES.map((line) => ({ ...line })),
    },
  );

  const outboundTx = onlyTransaction(new TextEncoder().encode(rendered850), "rendered 850");
  const parsed850 = parse850(outboundTx);
  must(errorFindings(parsed850.findings) === 0, "Parsed 850 has error findings.");
  must(parsed850.po_number === PO_NUMBER, `Parsed 850 PO number is '${parsed850.po_number}'.`);
  must(parsed850.lines.length === 3, "Parsed 850 does not have 3 lines.");

  const poBytes = new TextEncoder().encode(rendered850);
  const put = await transport.put({
    filename: `850-${PO_NUMBER}.edi`,
    payload: poBytes,
    metadata: { po_number: PO_NUMBER, document_type: "850" },
  });
  must(put.byte_length === poBytes.length, "850 byte length changed in transport.");

  // 2. Read the partner's inbound responses.
  const listed = await transport.list();
  must(listed.length === 4, `Expected 4 inbound documents, found ${listed.length}.`);
  must(
    new Set(listed.map((doc) => doc.document_type)).size === 4 &&
      listed.every((doc) => ["997", "855", "856", "810"].includes(doc.document_type ?? "")),
    "Inbound documents are not exactly 997, 855, 856 and 810.",
  );
  const byType = new Map(listed.map((doc) => [doc.document_type ?? "", doc]));
  const doc997 = byType.get("997");
  const doc855 = byType.get("855");
  const doc856 = byType.get("856");
  const doc810 = byType.get("810");
  must(doc997 && doc855 && doc856 && doc810, "Missing one of the four inbound documents.");

  // 997 Functional Acknowledgement.
  const bytes997 = await transport.get(doc997.id);
  const tx997 = onlyTransaction(bytes997, "997");
  const fa = parse997(tx997);
  must(fa.findings.length === 0, "997 has parse findings.");
  must(fa.status === "accepted", `997 status is '${fa.status}'.`);
  must(fa.group_code === "PO", `997 group code is '${fa.group_code}'.`);
  must(
    fa.counts !== null && fa.counts.included === 1 && fa.counts.received === 1 && fa.counts.accepted === 1,
    "997 counts are not 1/1/1.",
  );

  // 855 Purchase Order Acknowledgement.
  const bytes855 = await transport.get(doc855.id);
  const parsed855 = parseX12(bytes855);
  must(parsed855.ok, "855 X12 framing has error findings.");
  must(parsed855.interchanges.length === 1, "855 expected one interchange.");
  const ic855 = parsed855.interchanges[0];
  const tx855 = onlyTransaction(bytes855, "855");
  const envelopeErrors = check855Envelope(ic855, { mailbox_id: BOOKSTORE.mailbox, environment: "sandbox" });
  const poa = parse855(tx855);
  const partyErrors = check855Parties(poa, { san: BOOKSTORE.san });
  const summary = summarize855(poa, parsed855.findings);
  const summaryErrors = summary.issues.filter((issue) => issue.severity === "error");
  must(envelopeErrors.length === 0, `855 envelope errors: ${envelopeErrors.join("; ")}`);
  must(partyErrors.length === 0, `855 party errors: ${partyErrors.join("; ")}`);
  must(summaryErrors.length === 0, `855 summary errors: ${summaryErrors.map((i) => i.message).join("; ")}`);
  must(summary.counts.ordered === 9, `855 ordered is ${summary.counts.ordered}, not 9.`);
  must(summary.counts.shipping === 8, `855 shipping is ${summary.counts.shipping}, not 8.`);
  must(summary.counts.backordered === 1, `855 backordered is ${summary.counts.backordered}, not 1.`);

  // 856 Advance Ship Notice.
  const bytes856 = await transport.get(doc856.id);
  const tx856 = onlyTransaction(bytes856, "856");
  const asn = parse856(tx856);
  must(asn.findings.length === 0, `856 findings: ${asn.findings.map((f) => f.message).join("; ")}`);
  must(asn.packs.length === 1 && asn.packs[0].kind === "carton", "856 should have one carton pack.");
  const ssccAlias = asn.nodes.flatMap((node) => node.aliases).find((alias) => alias.interpretation === "sscc");
  must(ssccAlias, "856 has no SSCC-18 alias.");
  must(ssccAlias.sscc_valid === true && isValidSscc(ssccAlias.value), `856 SSCC '${ssccAlias.value}' is invalid.`);
  must(asn.items.length === 3, `856 has ${asn.items.length} items, not 3.`);
  const shippedUnits = asn.items.reduce((sum, item) => sum + (item.announced_qty ?? 0), 0);
  must(shippedUnits === 8, `856 ships ${shippedUnits} copies, not 8.`);

  // 810 Invoice.
  const bytes810 = await transport.get(doc810.id);
  const tx810 = onlyTransaction(bytes810, "810");
  const invoice = parse810(tx810);
  const arithmetic = invoice810Arithmetic(invoice, [
    {
      sac_ordinal: 1,
      role: "included_breakdown",
      invoice_tax_ordinal: 1,
      evidence_ref: "VirtualPartnerTransport GST includes freight tax",
    },
  ]);
  must(errorFindings(invoice.findings) === 0, "810 has parse error findings.");
  must(errorFindings(arithmetic.findings) === 0, "810 arithmetic has error findings.");
  must(arithmetic.ready_for_review === true, "810 is not ready_for_review.");
  must(arithmetic.residual_cents === "0", `810 residual is '${arithmetic.residual_cents}'.`);
  must(arithmetic.exact_line_total !== null, "810 has no exact line total.");
  const freight = invoice.sacs[0];
  must(freight?.amount_cents === "1250", `810 freight is '${freight?.amount_cents}'.`);
  const invoiceGst = invoice.taxes.find((tax) => tax.coverage === "invoice_total");
  must(invoiceGst?.amount_cents !== null && invoiceGst?.amount_cents !== undefined, "810 invoice GST missing.");

  // 3. Settle all four inbound documents and confirm the inbox is empty.
  const inboundIds = [doc997.id, doc855.id, doc856.id, doc810.id];
  for (const id of inboundIds) {
    await transport.settle(id, { outcome: "accepted" });
  }
  const remaining = await transport.list();
  must(remaining.length === 0, `Inbox is not empty after settlement (${remaining.length} left).`);

  const result: EdiDemoResult = {
    bookstore: { ...BOOKSTORE },
    distributor: { ...DISTRIBUTOR },
    purchaseOrder: {
      po_number: parsed850.po_number,
      order_date: parsed850.order_date,
      line_count: parsed850.lines.length,
      units: parsed850.lines.reduce((sum, line) => sum + (line.qty ?? 0), 0),
      byte_length: poBytes.length,
      lines: DEMO_LINES.map((line, index) => ({
        line_no: index + 1,
        isbn13: line.isbn13,
        qty: line.qty,
        unit_price_cents: line.unit_price_cents,
        description: line.description,
      })),
    },
    inbound: {
      fa997: {
        id: doc997.id,
        filename: doc997.filename,
        status: fa.status ?? "",
        group_code: fa.group_code,
        group_control: fa.group_control,
        counts: fa.counts!,
        findings: fa.findings.length,
      },
      poa855: {
        id: doc855.id,
        filename: doc855.filename,
        ordered: summary.counts.ordered,
        shipping: summary.counts.shipping,
        backordered: summary.counts.backordered,
        errors: summaryErrors.length,
        envelope_errors: envelopeErrors,
        party_errors: partyErrors,
        summary,
      },
      asn856: {
        id: doc856.id,
        filename: doc856.filename,
        hl_nodes: asn.nodes.length,
        cartons: asn.packs.length,
        sscc: ssccAlias.value,
        sscc_valid: ssccAlias.sscc_valid === true,
        shipped_items: asn.items.length,
        shipped_units: shippedUnits,
        findings: asn.findings.length,
      },
      invoice810: {
        id: doc810.id,
        filename: doc810.filename,
        invoice_number: invoice.invoice_number,
        exact_line_total: arithmetic.exact_line_total,
        exact_line_subtotal: formatExactDollars(arithmetic.exact_line_total),
        freight_cents: freight.amount_cents,
        gst_cents: invoiceGst.amount_cents,
        declared_cents: arithmetic.declared_cents ?? "",
        calculated_cents: arithmetic.calculated_cents ?? "",
        residual_cents: arithmetic.residual_cents ?? "",
        ready_for_review: arithmetic.ready_for_review,
        error_findings: errorFindings(arithmetic.findings),
        arithmetic,
      },
    },
    settlement: {
      settled: inboundIds.length,
      total: listed.length,
      accepted: [...inboundIds],
      inbox_empty: remaining.length === 0,
    },
    ordered: summary.counts.ordered,
    shipping: summary.counts.shipping,
    backordered: summary.counts.backordered,
    sscc: ssccAlias.value,
    sscc_valid: ssccAlias.sscc_valid === true,
    ready_for_review: arithmetic.ready_for_review,
    residual_cents: arithmetic.residual_cents ?? "",
  };

  if (!options.silent) {
    const out: string[] = [];
    out.push("Endpaper EDI demo — CBISAC 4010 bookstore <-> distributor round-trip");
    out.push("");
    out.push(`Bookstore:   ${result.bookstore.name} (SAN ${result.bookstore.san}, mailbox ${result.bookstore.mailbox})`);
    out.push(`Distributor: ${result.distributor.name} (SAN ${result.distributor.san}, mailbox ${result.distributor.mailbox})`);
    out.push("");
    out.push(`Outbound 850 PO ${result.purchaseOrder.po_number} (${result.purchaseOrder.order_date})`);
    for (const line of result.purchaseOrder.lines) {
      out.push(
        `  Line ${line.line_no}: ${line.isbn13}  ${line.description}  qty ${line.qty} @ ${formatCents(line.unit_price_cents)}`,
      );
    }
    out.push(
      `  ${result.purchaseOrder.line_count} lines, ${result.purchaseOrder.units} units, ${result.purchaseOrder.byte_length} bytes`,
    );
    out.push("");
    out.push(
      `Inbound 997 FA: accepted (group ${result.inbound.fa997.group_code} ${result.inbound.fa997.group_control}), ` +
        `${result.inbound.fa997.counts.accepted}/${result.inbound.fa997.counts.received} accepted, ${result.inbound.fa997.findings} findings`,
    );
    out.push(
      `Inbound 855 POA: ${result.inbound.poa855.shipping} shipping (AC), ` +
        `${result.inbound.poa855.backordered} backordered (BO), ${result.inbound.poa855.ordered} ordered, ` +
        `${result.inbound.poa855.errors} errors`,
    );
    out.push(
      `Inbound 856 ASN: ${result.inbound.asn856.hl_nodes} HL nodes, ` +
        `${result.inbound.asn856.cartons} carton, SSCC-18 ${result.inbound.asn856.sscc} ` +
        `${result.inbound.asn856.sscc_valid ? "valid" : "INVALID"}, ` +
        `${result.inbound.asn856.shipped_units} shipped copies across ${result.inbound.asn856.shipped_items} items`,
    );
    out.push(
      `Inbound 810 Invoice ${result.inbound.invoice810.invoice_number}: ` +
        `line subtotal ${result.inbound.invoice810.exact_line_subtotal} ` +
        `(${result.inbound.invoice810.exact_line_total.numerator}/${result.inbound.invoice810.exact_line_total.denominator}), ` +
        `freight ${formatCents(result.inbound.invoice810.freight_cents)}, ` +
        `5% GST ${formatCents(result.inbound.invoice810.gst_cents)}, ` +
        `declared ${formatCents(result.inbound.invoice810.declared_cents)} vs ` +
        `calculated ${formatCents(result.inbound.invoice810.calculated_cents)}, ` +
        `residual ${formatCents(result.inbound.invoice810.residual_cents)}, ` +
        `ready_for_review=${result.inbound.invoice810.ready_for_review}`,
    );
    out.push("");
    out.push(
      `Settlement confirmed: ${result.settlement.settled}/${result.settlement.total} accepted, ` +
        `inbox ${result.settlement.inbox_empty ? "empty" : "NOT empty"}.`,
    );
    process.stdout.write(`${out.join("\n")}\n`);
  }

  return result;
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runEdiDemo()
    .then(() => {
      process.exit(0);
    })
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      process.exit(1);
    });
}
