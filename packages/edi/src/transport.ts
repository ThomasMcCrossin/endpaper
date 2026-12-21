// Pluggable EDI transport boundary plus an in-memory virtual trading partner. Pure logic; no I/O.
//
// `EdiTransport` is the small contract every mailbox implementation (PubNet, SFTP, AS2) maps onto.
// `VirtualPartnerTransport` is the deterministic local partner used by the demo and tests: it
// accepts an outbound 850 purchase order and enqueues a realistic CBISAC 4010 mailbox response
// (997, 855, 856 and 810) for the bookstore to inspect and settle.

import { centsToX12, parseX12, renderX12, x12DateTime, type X12Group, type X12Transaction } from "./x12.ts";
import { parse850 } from "./po850.ts";
import { render997 } from "./fa997.ts";
import { decimal810, multiply810, roundedCents810, type Exact810 } from "./invoice810.ts";

export interface EdiTransportObject {
  id: string;
  filename: string;
  byte_length: number;
  received_at: string;
  direction: "inbound" | "outbound";
  document_type?: string;
  metadata?: Record<string, string>;
}

export interface EdiPutInput {
  filename: string;
  payload: Uint8Array | string;
  metadata?: Record<string, string>;
}

export interface EdiPutResult {
  id: string;
  filename: string;
  byte_length: number;
  accepted_at: string;
}

export interface EdiSettleInput {
  outcome: "accepted" | "rejected" | "archived";
  note?: string;
}

export interface EdiTransport {
  readonly name: string;
  list(): Promise<EdiTransportObject[]>;
  put(input: EdiPutInput): Promise<EdiPutResult>;
  get(id: string): Promise<Uint8Array>;
  settle(id: string, input: EdiSettleInput): Promise<void>;
}

/** Read-only inspection view of every object the simulator has seen (pending, settled, outbound). */
export interface VirtualPartnerHistoryEntry {
  id: string;
  filename: string;
  direction: "inbound" | "outbound";
  document_type?: string;
  byte_length: number;
  received_at: string;
  status: "pending" | "settled" | "outbound";
  metadata?: Record<string, string>;
  settlement: (EdiSettleInput & { settled_at: string }) | null;
}

export interface VirtualPartnerConfig {
  partnerName?: string;
  partnerMailbox?: string;
  partnerSan?: string;
  bookstoreName?: string;
  bookstoreMailbox?: string;
  bookstoreSan?: string;
  /** Trade discount multiplier off suggested retail list price; default "0.60" (40% discount). */
  discountMultiplier?: string;
  /** Flat freight charge in cents; default 1250 ($12.50 CAD). */
  freightCents?: number;
  /** GST rate as a percentage; default 5. */
  gstRatePercent?: number;
  /** Copies to backorder per ISBN so an acknowledgement can show a partial backorder. */
  backorderByIsbn?: Record<string, number>;
  now?: () => Date;
}

interface ResolvedVirtualPartnerConfig {
  partnerName: string;
  partnerMailbox: string;
  partnerSan: string;
  bookstoreName: string;
  bookstoreMailbox: string;
  bookstoreSan: string;
  discountMultiplier: string;
  freightCents: number;
  gstRatePercent: number;
  backorderByIsbn: Record<string, number>;
  now: () => Date;
}

interface StoredRecord {
  id: string;
  filename: string;
  bytes: Uint8Array;
  direction: "inbound" | "outbound";
  document_type?: string;
  metadata?: Record<string, string>;
  received_at: string;
  status: "pending" | "settled" | "outbound";
  settlement: (EdiSettleInput & { settled_at: string }) | null;
}

interface GeneratedDocument {
  filename: string;
  document_type: string;
  content: string;
  metadata: Record<string, string>;
}

/** Compute the GS1 mod-10 check digit for a 17-digit SSCC base, returning the 18-digit SSCC. */
export function computeSscc18(seventeenDigits: string): string {
  if (!/^\d{17}$/.test(seventeenDigits)) {
    throw new Error("An SSCC base must be exactly 17 digits.");
  }
  let sum = 0;
  for (let i = 0; i < 17; i += 1) {
    sum += Number(seventeenDigits[i]) * (i % 2 === 0 ? 3 : 1);
  }
  const check = (10 - (sum % 10)) % 10;
  return `${seventeenDigits}${check}`;
}

function toBytes(payload: Uint8Array | string): Uint8Array {
  if (typeof payload === "string") return new TextEncoder().encode(payload);
  return new Uint8Array(payload);
}

function formatCentsAsDollars(cents: bigint): string {
  const negative = cents < 0n;
  const abs = negative ? -cents : cents;
  return `${negative ? "-" : ""}${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`;
}

function formatExactDollars(value: Exact810): string {
  const numerator = BigInt(value.numerator);
  const denominator = BigInt(value.denominator);
  if (denominator === 0n) throw new Error("Exact amount has a zero denominator.");
  if ((numerator * 100n) % denominator === 0n) {
    return formatCentsAsDollars((numerator * 100n) / denominator);
  }
  let rest = denominator;
  let twos = 0;
  let fives = 0;
  while (rest % 2n === 0n) { rest /= 2n; twos += 1; }
  while (rest % 5n === 0n) { rest /= 5n; fives += 1; }
  if (rest !== 1n) {
    throw new Error("The discount produces a non-terminating price; choose a list price or multiplier with an exact decimal result.");
  }
  const scale = Math.max(twos, fives);
  const scaled = (numerator * (10n ** BigInt(scale))) / denominator;
  const digits = scaled.toString().padStart(scale + 1, "0");
  if (scale === 0) return digits;
  const whole = digits.slice(0, -scale);
  const fraction = digits.slice(-scale).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

function computeTaxCents(amountCents: bigint, ratePercent: number): bigint {
  if (!Number.isFinite(ratePercent) || ratePercent < 0) {
    throw new Error("gstRatePercent must be a non-negative finite number.");
  }
  const rate = decimal810(String(ratePercent), 17);
  if (!rate) throw new Error("gstRatePercent is not an exact decimal.");
  // amountCents is in cents; the tax rate is a percentage. Express the tax in dollars as an
  // exact rational, then round once to whole cents (half-up) at the boundary.
  const taxDollars: Exact810 = {
    numerator: String(amountCents * BigInt(rate.numerator)),
    denominator: String(10000n * BigInt(rate.denominator)),
  };
  return BigInt(roundedCents810(taxDollars));
}

function cleanDescription(text: string | null | undefined): string {
  if (!text) return "";
  return text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/[*>~^|\n\r]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase()
    .slice(0, 80)
    .trim();
}

function offsetDate(at: Date, days: number): string {
  const shifted = new Date(at.getTime() + days * 86_400_000);
  return shifted.toISOString().slice(0, 10).replaceAll("-", "");
}

function clampBackorder(value: number | undefined, ordered: number): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  const whole = Math.trunc(value);
  if (whole <= 0) return 0;
  return Math.min(whole, ordered);
}

function cloneObject(record: StoredRecord): EdiTransportObject {
  return {
    id: record.id,
    filename: record.filename,
    byte_length: record.bytes.length,
    received_at: record.received_at,
    direction: record.direction,
    document_type: record.document_type,
    metadata: record.metadata ? { ...record.metadata } : undefined,
  };
}

export class VirtualPartnerTransport implements EdiTransport {
  readonly name = "virtual-partner";

  private readonly config: ResolvedVirtualPartnerConfig;
  private readonly records: StoredRecord[] = [];
  private readonly byId = new Map<string, StoredRecord>();
  private controlCounter = 0;
  private inboundSequence = 0;
  private outboundSequence = 0;
  private ssccSequence = 0;

  constructor(config: VirtualPartnerConfig = {}) {
    this.config = {
      partnerName: config.partnerName ?? "Maple Book Distribution",
      partnerMailbox: config.partnerMailbox ?? "S2000024",
      partnerSan: config.partnerSan ?? "2000024",
      bookstoreName: config.bookstoreName ?? "Northern Leaf Books",
      bookstoreMailbox: config.bookstoreMailbox ?? "S1000012",
      bookstoreSan: config.bookstoreSan ?? "1000012",
      discountMultiplier: config.discountMultiplier ?? "0.60",
      freightCents: config.freightCents ?? 1250,
      gstRatePercent: config.gstRatePercent ?? 5,
      backorderByIsbn: { ...(config.backorderByIsbn ?? {}) },
      now: config.now ?? (() => new Date()),
    };
    if (!Number.isSafeInteger(this.config.freightCents) || this.config.freightCents < 0) {
      throw new Error("freightCents must be a non-negative whole number of cents.");
    }
    const discount = decimal810(this.config.discountMultiplier, 10);
    if (!discount || BigInt(discount.numerator) > BigInt(discount.denominator)) {
      throw new Error("discountMultiplier must be a decimal from 0 to 1, such as \"0.60\".");
    }
  }

  async list(): Promise<EdiTransportObject[]> {
    return this.records
      .filter((record) => record.direction === "inbound" && record.status === "pending")
      .map(cloneObject);
  }

  async put(input: EdiPutInput): Promise<EdiPutResult> {
    const bytes = toBytes(input.payload);
    const parsed = parseX12(bytes);
    if (!parsed.ok) {
      const message = parsed.findings
        .filter((finding) => finding.severity === "error")
        .map((finding) => `${finding.code}: ${finding.message}`)
        .join("; ");
      throw new Error(`Invalid X12 framing: ${message || "unparseable interchange"}`);
    }

    const entries = parsed.interchanges.flatMap((interchange) =>
      interchange.groups.flatMap((group) =>
        group.transactions.map((transaction) => ({ interchange, group, transaction })),
      ),
    );
    if (entries.length !== 1) {
      throw new Error(`Expected one outbound transaction per interchange, found ${entries.length}.`);
    }
    const { group, transaction } = entries[0];

    if (transaction.st01 === "850") {
      this.putPurchaseOrder(input, bytes, group, transaction);
    } else if (transaction.st01 === "997") {
      this.storeOutbound(input, bytes, "997");
    } else {
      throw new Error(`VirtualPartnerTransport does not accept outbound ${transaction.st01} transactions.`);
    }

    const outbound = this.records[this.records.length - 1];
    // For an 850 the generated inbound documents are appended after the outbound record, so find
    // the outbound record by id order rather than assuming it is last.
    const outboundRecord = this.records.find(
      (record) => record.direction === "outbound" && record.filename === input.filename && record.bytes === bytes,
    ) ?? outbound;
    return {
      id: outboundRecord.id,
      filename: outboundRecord.filename,
      byte_length: outboundRecord.bytes.length,
      accepted_at: outboundRecord.received_at,
    };
  }

  async get(id: string): Promise<Uint8Array> {
    const record = this.byId.get(id);
    if (!record) throw new Error(`Unknown EDI transport object '${id}'.`);
    return new Uint8Array(record.bytes);
  }

  async settle(id: string, input: EdiSettleInput): Promise<void> {
    const record = this.byId.get(id);
    if (!record) throw new Error(`Unknown EDI transport object '${id}'.`);
    if (record.direction !== "inbound") {
      throw new Error(`EDI transport object '${id}' is not an inbound document.`);
    }
    if (record.status !== "pending") {
      throw new Error(`EDI transport object '${id}' is already settled.`);
    }
    record.status = "settled";
    record.settlement = { ...input, settled_at: this.now().toISOString() };
  }

  /** Read-only inspection view of outbound, pending and settled records. */
  getHistory(): readonly VirtualPartnerHistoryEntry[] {
    return this.records.map((record) => ({
      id: record.id,
      filename: record.filename,
      direction: record.direction,
      document_type: record.document_type,
      byte_length: record.bytes.length,
      received_at: record.received_at,
      status: record.status,
      metadata: record.metadata ? { ...record.metadata } : undefined,
      settlement: record.settlement ? { ...record.settlement } : null,
    }));
  }

  private now(): Date {
    const value = this.config.now();
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
      throw new Error("Configured now() must return a valid Date.");
    }
    return value;
  }

  private nextControl(): number {
    this.controlCounter = (this.controlCounter % 999_999_999) + 1;
    return this.controlCounter;
  }

  private st02For(control: number): string {
    return String(control).padStart(4, "0");
  }

  private renderPartnerEnvelope(
    at: Date,
    functionalId: string,
    st01: string,
    body: string[][],
  ): string {
    const { date, time } = x12DateTime(at);
    const control = this.nextControl();
    return renderX12({
      sender_id: this.config.partnerMailbox,
      receiver_id: this.config.bookstoreMailbox,
      isa13: control,
      gs06: control,
      usage: "T",
      date,
      time,
      functional_id: functionalId,
      transaction: { st01, st02: this.st02For(control), body },
    });
  }

  private storeOutbound(input: EdiPutInput, bytes: Uint8Array, documentType: string): StoredRecord {
    const at = this.now();
    const id = `out-${String(++this.outboundSequence).padStart(4, "0")}`;
    const record: StoredRecord = {
      id,
      filename: input.filename,
      bytes,
      direction: "outbound",
      document_type: documentType,
      metadata: input.metadata ? { ...input.metadata } : undefined,
      received_at: at.toISOString(),
      status: "outbound",
      settlement: null,
    };
    this.records.push(record);
    this.byId.set(id, record);
    return record;
  }

  private storeInbound(
    at: Date,
    filename: string,
    documentType: string,
    content: string,
    metadata: Record<string, string>,
  ): StoredRecord {
    const bytes = new TextEncoder().encode(content);
    const id = `in-${String(++this.inboundSequence).padStart(4, "0")}`;
    const record: StoredRecord = {
      id,
      filename,
      bytes,
      direction: "inbound",
      document_type: documentType,
      metadata: { ...metadata },
      received_at: at.toISOString(),
      status: "pending",
      settlement: null,
    };
    this.records.push(record);
    this.byId.set(id, record);
    return record;
  }

  private putPurchaseOrder(
    input: EdiPutInput,
    bytes: Uint8Array,
    group: X12Group,
    transaction: X12Transaction,
  ): void {
    const order = parse850(transaction);
    const errors = order.findings.filter((finding) => finding.severity === "error");
    if (errors.length) {
      throw new Error(
        `Invalid 850 purchase order: ${errors.map((finding) => `${finding.code}: ${finding.message}`).join("; ")}`,
      );
    }

    const at = this.now();
    this.storeOutbound(input, bytes, "850");

    const generated = this.generatePartnerDocuments(at, order, group, transaction, input.metadata);
    for (const doc of generated) {
      this.storeInbound(at, doc.filename, doc.document_type, doc.content, doc.metadata);
    }
  }

  private generatePartnerDocuments(
    at: Date,
    order: ReturnType<typeof parse850>,
    group: X12Group,
    transaction: X12Transaction,
    inputMetadata: Record<string, string> | undefined,
  ): GeneratedDocument[] {
    const { date, time } = x12DateTime(at);
    const shipDate = date;
    const backorderDate = offsetDate(at, 7);
    const poNumber = order.po_number;
    const discountText = this.config.discountMultiplier;
    const discount = decimal810(discountText, 10);
    if (!discount) throw new Error(`Invalid discountMultiplier '${discountText}'.`);

    const linePlans = order.lines.map((line, index) => {
      const isbn = line.isbn13;
      if (!isbn) throw new Error(`PO line ${line.line_no || index + 1} has no valid ISBN-13.`);
      const ordered = line.qty;
      if (ordered === null || ordered < 1) {
        throw new Error(`PO line ${line.line_no || index + 1} has no positive quantity.`);
      }
      const priceCents = line.price_cents ?? line.unit_price_cents;
      if (priceCents === null || priceCents <= 0) {
        throw new Error(`PO line ${line.line_no || index + 1} has no positive price.`);
      }
      const basis = line.price_basis === "SR" ? "SR" : "NT";
      const listCents = priceCents;
      const listExact = decimal810(centsToX12(listCents), 17);
      if (!listExact) throw new Error(`PO line ${line.line_no || index + 1} has an unreadable list price.`);
      const netExact = multiply810(listExact, discount);
      const backordered = clampBackorder(this.config.backorderByIsbn[isbn], ordered);
      const shipped = ordered - backordered;
      const extensionExact = multiply810(netExact, { numerator: String(shipped), denominator: "1" });
      const extensionCents = BigInt(roundedCents810(extensionExact));
      return {
        lineNo: (line.line_no || String(index + 1)).slice(0, 20),
        isbn,
        description: cleanDescription(line.description),
        ordered,
        backordered,
        shipped,
        basis,
        listCents,
        listExact,
        netExact,
        extensionCents,
      };
    });

    const orderedTotal = linePlans.reduce((sum, line) => sum + line.ordered, 0);
    const shippedTotal = linePlans.reduce((sum, line) => sum + line.shipped, 0);
    const shippedLines = linePlans.filter((line) => line.shipped > 0);

    const metadataBase: Record<string, string> = {
      ...(inputMetadata ?? {}),
      po_number: poNumber,
      partner_name: this.config.partnerName,
      partner_mailbox: this.config.partnerMailbox,
      bookstore_name: this.config.bookstoreName,
      bookstore_mailbox: this.config.bookstoreMailbox,
    };

    const documents: GeneratedDocument[] = [];

    // 1. 997 Functional Acknowledgement: accept the 850's PO functional group.
    {
      const control = this.nextControl();
      const ack = render997(
        {
          sender_id: this.config.partnerMailbox,
          receiver_id: this.config.bookstoreMailbox,
          isa13: control,
          gs06: control,
          usage: "T",
          date,
          time,
          st02: this.st02For(control),
        },
        {
          group_code: group.gs01,
          group_control: group.gs06,
          result: "A",
          counts: { included: 1, received: 1, accepted: 1 },
          transactions: [
            { st01: transaction.st01, st02: transaction.st02, result: "A", syntax_errors: [], segments: [] },
          ],
        },
      );
      documents.push({
        filename: `997-${poNumber}.edi`,
        document_type: "997",
        content: ack,
        metadata: { ...metadataBase, document_type: "997" },
      });
    }

    // 2. 855 Purchase Order Acknowledgement.
    {
      const body: string[][] = [
        ["BAK", "00", "AC", poNumber, order.order_date, "", poNumber, "", `855-${poNumber}`, date],
        ["CUR", "SE", "CAD"],
        ["N1", "BT", this.config.bookstoreName, "15", this.config.bookstoreSan],
        ["N1", "ST", this.config.bookstoreName, "15", this.config.bookstoreSan],
        ["N1", "VN", this.config.partnerName, "15", this.config.partnerSan],
      ];
      for (const line of linePlans) {
        body.push(["PO1", line.lineNo, String(line.ordered), "UN", centsToX12(line.listCents), line.basis, "EN", line.isbn]);
        body.push(["CTP", "", "SLP", centsToX12(line.listCents), "", "", "DIS", discountText]);
        body.push(["PID", "F", "", "", "", line.description]);
        if (line.shipped > 0) body.push(this.build855Ack(line.shipped, "AC", shipDate));
        if (line.backordered > 0) body.push(this.build855Ack(line.backordered, "BO", backorderDate));
      }
      body.push(["CTT", String(linePlans.length), String(orderedTotal)]);
      documents.push({
        filename: `855-${poNumber}.edi`,
        document_type: "855",
        content: this.renderPartnerEnvelope(at, "PR", "855", body),
        metadata: { ...metadataBase, document_type: "855" },
      });
    }

    // 3. 856 Advance Ship Notice: one carton carrying every shipped line.
    {
      const sscc = computeSscc18(this.nextSsccBase(shipDate));
      const shipId = `SHIP-${poNumber}`.slice(0, 30);
      const body: string[][] = [
        ["BSN", "00", shipId, date, time, "0001"],
        ["DTM", "011", date],
        ["HL", "1", "", "S"],
        ["N1", "SF", this.config.partnerName],
        ["N1", "ST", this.config.bookstoreName],
        ["HL", "2", "1", "O"],
        ["PRF", poNumber, "", "", order.order_date],
        ["HL", "3", "2", "P"],
        ["MAN", "GM", sscc],
      ];
      let hl = 3;
      for (const line of shippedLines) {
        hl += 1;
        body.push(["HL", String(hl), "3", "I"]);
        body.push(["LIN", line.lineNo, "EN", line.isbn]);
        body.push(["SN1", "", String(line.shipped), "UN"]);
        body.push(["PID", "F", "", "", "", line.description]);
      }
      body.push(["CTT", String(hl), String(shippedTotal)]);
      documents.push({
        filename: `856-${poNumber}.edi`,
        document_type: "856",
        content: this.renderPartnerEnvelope(at, "SH", "856", body),
        metadata: { ...metadataBase, document_type: "856", sscc },
      });
    }

    // 4. 810 Invoice: exact-rational line nets, additive freight, GST with an included breakdown.
    {
      const goodsCents = shippedLines.reduce((sum, line) => sum + line.extensionCents, 0n);
      const freightCents = BigInt(this.config.freightCents);
      const totalGstCents = computeTaxCents(goodsCents + freightCents, this.config.gstRatePercent);
      const freightGstCents = computeTaxCents(freightCents, this.config.gstRatePercent);
      const totalCents = goodsCents + freightCents + totalGstCents;
      const invoiceNumber = `INV-${poNumber}`.slice(0, 22);
      const body: string[][] = [
        ["BIG", date, invoiceNumber, "", poNumber],
        ["CUR", "SE", "CAD"],
        ["N1", "BT", this.config.bookstoreName, "15", this.config.bookstoreSan],
        ["N1", "ST", this.config.bookstoreName, "15", this.config.bookstoreSan],
        ["N1", "VN", this.config.partnerName, "15", this.config.partnerSan],
        ["ITD", "01", "3", "", "", "", "", "30"],
        ["DTM", "011", date],
      ];
      for (const line of shippedLines) {
        body.push([
          "IT1",
          line.lineNo,
          String(line.shipped),
          "UN",
          formatExactDollars(line.netExact),
          "NT",
          "EN",
          line.isbn,
        ]);
        body.push(["CTP", "", "SLP", centsToX12(line.listCents), "", "", "DIS", discountText]);
        body.push(["PID", "F", "", "", "", line.description]);
      }
      body.push(["TDS", totalCents.toString()]);
      body.push(["TXI", "GS", formatCentsAsDollars(totalGstCents)]);
      const sacElements = Array<string>(12).fill("");
      sacElements[0] = "C";
      sacElements[1] = "G830";
      sacElements[4] = freightCents.toString();
      sacElements[11] = "06";
      body.push(["SAC", ...sacElements]);
      body.push(["TXI", "GS", formatCentsAsDollars(freightGstCents)]);
      body.push(["CTT", String(shippedLines.length), String(shippedTotal)]);
      documents.push({
        filename: `810-${poNumber}.edi`,
        document_type: "810",
        content: this.renderPartnerEnvelope(at, "IN", "810", body),
        metadata: { ...metadataBase, document_type: "810", invoice_number: invoiceNumber },
      });
    }

    return documents;
  }

  private build855Ack(quantity: number, code: "AC" | "BO", shipDate: string): string[] {
    const elements = Array<string>(29).fill("");
    elements[0] = "IA";
    elements[1] = String(quantity);
    elements[2] = "UN";
    elements[3] = "068";
    elements[4] = shipDate;
    elements[26] = "BI";
    elements[27] = "ACK";
    elements[28] = code;
    return ["ACK", ...elements];
  }

  private nextSsccBase(date: string): string {
    this.ssccSequence += 1;
    const serial = String(this.ssccSequence % 100_000_000).padStart(8, "0");
    return `0${serial}${date}`;
  }
}
