// An in-memory trading partner behind the EdiTransport contract. Pure logic; no I/O.
//
// `VirtualPartnerTransport` is the deterministic local partner used by the demo and tests: it
// accepts one outbound file with one or more 850 purchase orders and enqueues a realistic CBISAC
// 4010 mailbox response (997, 855, 856 and 810) for the bookstore to inspect and settle. Several
// orders in one interchange are answered with one file per document type, one ST/SE per order.
// Faults can be switched on so the bookstore can practise on the mistakes real distributors make.

import { centsToX12, parseX12, renderX12Group, x12DateTime, type X12Group, type X12Interchange } from "../x12.ts";
import { parse850, type Edi850Parsed } from "../po850.ts";
import { render997 } from "../fa997.ts";
import { decimal810, multiply810, roundedCents810, type Exact810 } from "../invoice810.ts";
import { EDI_DOCUMENT_TYPES } from "./types.ts";
import { assertOutbound, payloadBytes } from "./outbound.ts";
import type {
  VirtualPartnerFaultInjection, VirtualPartnerFaultName, VirtualPartnerRunRecord,
} from "./run-record.ts";
import { SEND_STOPPED } from "./sftp.ts";
import {
  type EdiPutInput, type EdiPutResult, type EdiSettleInput, type EdiTransport, type EdiTransportCapabilities, type EdiTransportObject,
  NotSentError,
} from "./types.ts";

/** Read-only inspection view of every object the simulator has seen (pending, settled, outbound). */
export interface VirtualPartnerHistoryEntry {
  id: string;
  filename: string;
  direction: "inbound" | "outbound";
  document_type?: string | undefined;
  byte_length: number;
  received_at: string;
  status: "pending" | "settled" | "outbound";
  metadata?: Record<string, string> | undefined;
  settlement: (EdiSettleInput & { settled_at: string }) | null;
}

/** Ways the partner can misbehave on request; every one is off by default. */
export interface VirtualPartnerFaults {
  /** Every reply carries ISA15 "P", although the connection is still a sandbox. */
  liveMarkInPractice?: boolean;
  /** A first invoice overstates freight by $5.00 and a second, same number, puts it right. */
  correctedInvoice?: boolean;
  /** No 856 is sent. */
  omitShipNotice?: boolean;
  /** The 856 and 810 carry one copy fewer than the 855 promised. */
  shortShipment?: boolean;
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
  /** The last control and carton number already used, for a partner rebuilt between orders; default 0. */
  lastSequence?: number;
  now?: () => Date;
  faults?: VirtualPartnerFaults;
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
  faults: Required<VirtualPartnerFaults>;
}

/** What the run record needs to know about a file besides its bytes. */
interface FileFacts {
  poNumbers: string[];
  invoiceNumbers: string[];
}

interface StoredRecord {
  facts: FileFacts;
  isa13: string;
  isa15: string;
  id: string;
  filename: string;
  bytes: Uint8Array;
  direction: "inbound" | "outbound";
  document_type?: string | undefined;
  metadata?: Record<string, string> | undefined;
  received_at: string;
  status: "pending" | "settled" | "outbound";
  settlement: (EdiSettleInput & { settled_at: string }) | null;
}

interface GeneratedDocument {
  filename: string;
  document_type: string;
  content: string;
  metadata: Record<string, string>;
  facts: FileFacts;
}

type Injections = Record<VirtualPartnerFaultName, VirtualPartnerFaultInjection[]>;

const noInjections = (): Injections => ({
  liveMarkInPractice: [], correctedInvoice: [], omitShipNotice: [], shortShipment: [],
});

/** How much too much freight the first of two invoices states. */
const OVERSTATED_FREIGHT_CENTS = 500n;

interface LinePlan {
  lineNo: string;
  isbn: string;
  description: string;
  ordered: number;
  backordered: number;
  /** Copies the 855 promises. */
  acknowledged: number;
  /** Copies the 856 and 810 carry; fewer than promised only in a short shipment. */
  shipped: number;
  basis: "SR" | "NT";
  listCents: number;
  listExact: Exact810;
  netExact: Exact810;
  extensionCents: bigint;
}

interface OrderPlan {
  order: Edi850Parsed;
  poNumber: string;
  linePlans: LinePlan[];
  orderedTotal: number;
  shippedTotal: number;
  shippedLines: LinePlan[];
  shipId: string;
  invoiceNumber: string;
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

/**
 * The line a short shipment takes one copy from: the first with two or more, or else the first of
 * several single copies. -1 when the order could not be short and still ship.
 */
function shortLineIndex(acknowledged: number[]): number {
  const several = acknowledged.findIndex((quantity) => quantity >= 2);
  if (several >= 0) return several;
  const singles = acknowledged.filter((quantity) => quantity > 0).length;
  return singles > 1 ? acknowledged.findIndex((quantity) => quantity > 0) : -1;
}

function cloneObject(record: StoredRecord): EdiTransportObject {
  return {
    id: record.id,
    filename: record.filename,
    byte_length: record.bytes.length,
    received_at: record.received_at,
    direction: record.direction,
    ...(record.document_type !== undefined ? { document_type: record.document_type } : {}),
    ...(record.metadata ? { metadata: { ...record.metadata } } : {}),
  };
}

export class VirtualPartnerTransport implements EdiTransport {
  readonly name = "virtual-partner";
  readonly capabilities: EdiTransportCapabilities = {
    supportsMultiSt: true,
    supportedDocuments: EDI_DOCUMENT_TYPES,
    environment: "sandbox",
  };

  private readonly config: ResolvedVirtualPartnerConfig;
  private readonly records: StoredRecord[] = [];
  private readonly byId = new Map<string, StoredRecord>();
  private controlCounter = 0;
  private inboundSequence = 0;
  private outboundSequence = 0;
  private ssccSequence = 0;
  private readonly injections = noInjections();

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
      faults: {
        liveMarkInPractice: config.faults?.liveMarkInPractice ?? false,
        correctedInvoice: config.faults?.correctedInvoice ?? false,
        omitShipNotice: config.faults?.omitShipNotice ?? false,
        shortShipment: config.faults?.shortShipment ?? false,
      },
    };
    if (!Number.isSafeInteger(this.config.freightCents) || this.config.freightCents < 0) {
      throw new Error("freightCents must be a non-negative whole number of cents.");
    }
    computeTaxCents(0n, this.config.gstRatePercent); // throws on an unusable rate
    const lastSequence = config.lastSequence ?? 0;
    if (!Number.isSafeInteger(lastSequence) || lastSequence < 0) throw new Error("lastSequence must be a non-negative whole number.");
    this.controlCounter = lastSequence;
    this.ssccSequence = lastSequence;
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
    const bytes = payloadBytes(input.payload);
    const parsed = assertOutbound(bytes, this.capabilities);
    const interchange = parsed.interchanges[0]!;
    if (interchange.groups.length !== 1) {
      throw new Error(`Expected one functional group per interchange, found ${interchange.groups.length}.`);
    }
    const group = interchange.groups[0]!;
    const documentType = group.transactions[0]!.st01;
    if (group.transactions.some((transaction) => transaction.st01 !== documentType)) {
      throw new Error("A functional group cannot mix transaction types.");
    }
    // Asked once: nothing below waits, so the answer cannot change before the file is stored.
    if (input.mayGo?.() === false) throw new NotSentError(SEND_STOPPED);

    let outbound: StoredRecord;
    if (documentType === "850") {
      outbound = this.putPurchaseOrders(input, bytes, interchange, group);
    } else if (documentType === "997") {
      outbound = this.storeOutbound(this.now(), input, bytes, "997");
    } else {
      throw new Error(`VirtualPartnerTransport does not accept outbound ${documentType} transactions.`);
    }
    return {
      id: outbound.id,
      filename: outbound.filename,
      byte_length: outbound.bytes.length,
      accepted_at: outbound.received_at,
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
    record.settlement = { ...input, settled_at: this.now().toISOString() };
    record.status = "settled";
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

  /** What was exchanged and which faults were injected; a fresh copy on every call. */
  getRunRecord(): VirtualPartnerRunRecord {
    const fault = (name: VirtualPartnerFaultName) => ({
      enabled: this.config.faults[name],
      injections: this.injections[name].map((injection) => ({ ...injection })),
    });
    return {
      partner: { name: this.config.partnerName, mailbox: this.config.partnerMailbox },
      bookstore: { name: this.config.bookstoreName, mailbox: this.config.bookstoreMailbox },
      interchanges: this.records.map((record) => ({
        direction: record.direction === "outbound" ? "sent" : "received",
        document_type: record.document_type ?? "",
        filename: record.filename,
        isa13: record.isa13,
        isa15: record.isa15,
        po_numbers: [...record.facts.poNumbers],
        invoice_numbers: [...record.facts.invoiceNumbers],
        byte_length: record.bytes.length,
        time: record.received_at,
        outcome: record.direction === "outbound" ? "sent" : record.settlement?.outcome ?? "waiting",
        note: record.settlement?.note ?? null,
      })),
      faults: {
        liveMarkInPractice: fault("liveMarkInPractice"),
        correctedInvoice: fault("correctedInvoice"),
        omitShipNotice: fault("omitShipNotice"),
        shortShipment: fault("shortShipment"),
      },
    };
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

  private storeOutbound(
    at: Date,
    input: EdiPutInput,
    bytes: Uint8Array,
    documentType: string,
    poNumbers: string[] = [],
  ): StoredRecord {
    const id = `out-${String(++this.outboundSequence).padStart(4, "0")}`;
    const record: StoredRecord = {
      id,
      filename: input.filename,
      bytes,
      ...this.envelopeOf(bytes),
      facts: { poNumbers, invoiceNumbers: [] },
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

  private envelopeOf(bytes: Uint8Array): { isa13: string; isa15: string } {
    const interchange = parseX12(bytes).interchanges[0]!;
    return { isa13: interchange.isa13, isa15: interchange.usage };
  }

  private storeInbound(at: Date, { filename, document_type, content, metadata, facts }: GeneratedDocument): StoredRecord {
    const bytes = new TextEncoder().encode(content);
    const id = `in-${String(++this.inboundSequence).padStart(4, "0")}`;
    const record: StoredRecord = {
      id,
      filename,
      bytes,
      ...this.envelopeOf(bytes),
      facts,
      direction: "inbound",
      document_type,
      metadata: { ...metadata },
      received_at: at.toISOString(),
      status: "pending",
      settlement: null,
    };
    this.records.push(record);
    this.byId.set(id, record);
    return record;
  }

  private putPurchaseOrders(
    input: EdiPutInput,
    bytes: Uint8Array,
    interchange: X12Interchange,
    group: X12Group,
  ): StoredRecord {
    const parsedOrders: Edi850Parsed[] = [];
    const poNumbers = new Set<string>();
    for (const transaction of group.transactions) {
      const order = parse850(transaction);
      const errors = order.findings.filter((finding) => finding.severity === "error");
      if (errors.length) {
        throw new Error(
          `Invalid 850 purchase order: ${errors.map((finding) => `${finding.code}: ${finding.message}`).join("; ")}`,
        );
      }
      if (poNumbers.has(order.po_number)) {
        throw new Error(`Duplicate PO number '${order.po_number}' in the interchange.`);
      }
      poNumbers.add(order.po_number);
      parsedOrders.push(order);
    }

    const discountText = this.config.discountMultiplier;
    const discount = decimal810(discountText, 10);
    if (!discount) throw new Error(`Invalid discountMultiplier '${discountText}'.`);
    const plans = parsedOrders.map((order) => this.buildOrderPlan(order, discount));

    const at = this.now();
    const counters = [this.controlCounter, this.ssccSequence] as const;
    let generated: GeneratedDocument[];
    const injected = noInjections(); // kept only once the whole order is accepted
    try {
      generated = this.generatePartnerDocuments(at, interchange.isa13, group, plans, discountText, input.metadata, injected);
    } catch (error) {
      [this.controlCounter, this.ssccSequence] = counters; // a refused order uses up no numbers
      throw error;
    }
    const outbound = this.storeOutbound(at, input, bytes, "850", [...poNumbers]);
    for (const doc of generated) this.storeInbound(at, doc);
    for (const name of Object.keys(injected) as VirtualPartnerFaultName[]) this.injections[name].push(...injected[name]);
    return outbound;
  }

  private buildOrderPlan(order: Edi850Parsed, discount: Exact810): OrderPlan {
    const linePlans: LinePlan[] = order.lines.map((line, index) => {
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
      const acknowledged = ordered - backordered;
      return {
        lineNo: (line.line_no || String(index + 1)).slice(0, 20),
        isbn,
        description: cleanDescription(line.description),
        ordered,
        backordered,
        acknowledged,
        shipped: acknowledged,
        basis,
        listCents,
        listExact,
        netExact,
        extensionCents: 0n,
      };
    });
    const short = this.config.faults.shortShipment ? shortLineIndex(linePlans.map((line) => line.acknowledged)) : -1;
    if (short >= 0) linePlans[short]!.shipped -= 1;
    for (const line of linePlans) {
      const extension = multiply810(line.netExact, { numerator: String(line.shipped), denominator: "1" });
      line.extensionCents = BigInt(roundedCents810(extension));
    }

    const orderedTotal = linePlans.reduce((sum, line) => sum + line.ordered, 0);
    const shippedTotal = linePlans.reduce((sum, line) => sum + line.shipped, 0);
    const shippedLines = linePlans.filter((line) => line.shipped > 0);
    const poNumber = order.po_number;
    return {
      order,
      poNumber,
      linePlans,
      orderedTotal,
      shippedTotal,
      shippedLines,
      shipId: `SHIP-${poNumber}`.slice(0, 30),
      invoiceNumber: `INV-${poNumber.slice(-18)}`, // 22 at most; the end of a PO number is what varies
    };
  }

  private build855Body(
    plan: OrderPlan,
    date: string,
    shipDate: string,
    backorderDate: string,
    discountText: string,
  ): string[][] {
    const { order, poNumber, linePlans, orderedTotal } = plan;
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
      if (line.acknowledged > 0) body.push(this.build855Ack(line.acknowledged, "AC", shipDate));
      if (line.backordered > 0) body.push(this.build855Ack(line.backordered, "BO", backorderDate));
    }
    body.push(["CTT", String(linePlans.length), String(orderedTotal)]);
    return body;
  }

  private build856Body(
    plan: OrderPlan,
    date: string,
    time: string,
    shipDate: string,
  ): { body: string[][]; sscc: string } {
    const { order, poNumber, shippedLines, shippedTotal, shipId } = plan;
    const sscc = computeSscc18(this.nextSsccBase(shipDate));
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
    return { body, sscc };
  }

  private build810Body(
    plan: OrderPlan,
    date: string,
    discountText: string,
    freightCents: bigint,
  ): { body: string[][]; invoiceNumber: string } {
    const { poNumber, shippedLines, shippedTotal, invoiceNumber } = plan;
    const goodsCents = shippedLines.reduce((sum, line) => sum + line.extensionCents, 0n);
    const totalGstCents = computeTaxCents(goodsCents + freightCents, this.config.gstRatePercent);
    const freightGstCents = computeTaxCents(freightCents, this.config.gstRatePercent);
    const totalCents = goodsCents + freightCents + totalGstCents;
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
    return { body, invoiceNumber };
  }

  private renderPartnerGroup(
    date: string,
    time: string,
    functionalId: string,
    st01: string,
    bodies: string[][][],
    multi: boolean,
  ): string {
    const control = this.nextControl();
    return renderX12Group({
      sender_id: this.config.partnerMailbox,
      receiver_id: this.config.bookstoreMailbox,
      isa13: control,
      gs06: control,
      usage: this.replyUsage(),
      date,
      time,
      functional_id: functionalId,
      transactions: bodies.map((body, index) => ({
        st01,
        st02: multi ? this.st02For(index + 1) : this.st02For(control),
        body,
      })),
    });
  }

  private replyUsage(): "P" | "T" {
    return this.config.faults.liveMarkInPractice ? "P" : "T";
  }

  private generatePartnerDocuments(
    at: Date,
    isa13: string,
    group: X12Group,
    plans: OrderPlan[],
    discountText: string,
    inputMetadata: Record<string, string> | undefined,
    injected: Injections,
  ): GeneratedDocument[] {
    const { date, time } = x12DateTime(at);
    const shipDate = date;
    const backorderDate = offsetDate(at, 7);
    const multi = plans.length > 1;
    const poNumbers = plans.map((plan) => plan.poNumber);
    // A fully backordered order has nothing to ship or invoice yet.
    const shipped = plans.filter((plan) => plan.shippedLines.length > 0);

    const metadataInput = { ...(inputMetadata ?? {}) };
    if (multi) delete metadataInput.po_number;
    const metadataBase: Record<string, string> = {
      ...metadataInput,
      ...(multi ? {} : { po_number: poNumbers[0] }),
      partner_name: this.config.partnerName,
      partner_mailbox: this.config.partnerMailbox,
      bookstore_name: this.config.bookstoreName,
      bookstore_mailbox: this.config.bookstoreMailbox,
    };

    const bodies855 = plans.map((plan) => this.build855Body(plan, date, shipDate, backorderDate, discountText));
    const { faults } = this.config;
    // A partner that forgets the ship notice packs no numbered carton either.
    const bodies856 = faults.omitShipNotice ? [] : shipped.map((plan) => this.build856Body(plan, date, time, shipDate));
    const freightCents = BigInt(this.config.freightCents);
    const bodies810 = shipped.map((plan) => this.build810Body(plan, date, discountText, freightCents));
    const overstatedFreight = freightCents + OVERSTATED_FREIGHT_CENTS;
    const overstated810 = faults.correctedInvoice
      ? shipped.map((plan) => this.build810Body(plan, date, discountText, overstatedFreight))
      : [];

    const named = (orders: OrderPlan[]): Record<string, string> =>
      multi ? { po_numbers: orders.map((plan) => plan.poNumber).join(",") } : {};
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
          usage: this.replyUsage(),
          date,
          time,
          st02: multi ? "0001" : this.st02For(control),
        },
        {
          group_code: group.gs01,
          group_control: group.gs06,
          result: "A",
          counts: { included: plans.length, received: plans.length, accepted: plans.length },
          transactions: group.transactions.map((transaction) => ({
            st01: transaction.st01,
            st02: transaction.st02,
            result: "A",
            syntax_errors: [],
            segments: [],
          })),
        },
      );
      documents.push({
        filename: multi ? `997-BATCH-${isa13}.edi` : `997-${poNumbers[0]}.edi`,
        document_type: "997",
        content: ack,
        metadata: { ...metadataBase, ...named(plans), document_type: "997" },
        facts: { poNumbers, invoiceNumbers: [] },
      });
    }

    // 2. 855 Purchase Order Acknowledgement.
    {
      const content = this.renderPartnerGroup(date, time, "PR", "855", bodies855, multi);
      documents.push({
        filename: multi ? `855-BATCH-${isa13}.edi` : `855-${poNumbers[0]}.edi`,
        document_type: "855",
        content,
        metadata: { ...metadataBase, ...named(plans), document_type: "855" },
        facts: { poNumbers, invoiceNumbers: [] },
      });
    }

    const shippedPoNumbers = shipped.map((plan) => plan.poNumber);

    // 3. 856 Advance Ship Notice: one carton and SSCC per order.
    if (bodies856.length) {
      const content = this.renderPartnerGroup(date, time, "SH", "856", bodies856.map((built) => built.body), multi);
      const ssccs = bodies856.map((built) => built.sscc);
      documents.push({
        filename: multi ? `856-BATCH-${isa13}.edi` : `856-${poNumbers[0]}.edi`,
        document_type: "856",
        content,
        metadata: {
          ...metadataBase,
          ...named(shipped),
          document_type: "856",
          sscc: ssccs.join(","),
        },
        facts: { poNumbers: shippedPoNumbers, invoiceNumbers: [] },
      });
    }

    // 4. 810 Invoice: exact-rational line nets, additive freight, GST with an included breakdown.
    const invoiceFile = (built: { body: string[][]; invoiceNumber: string }[], suffix: string): GeneratedDocument => {
      const content = this.renderPartnerGroup(date, time, "IN", "810", built.map((invoice) => invoice.body), multi);
      const invoiceNumbers = built.map((invoice) => invoice.invoiceNumber);
      return {
        filename: multi ? `810-BATCH-${isa13}${suffix}.edi` : `810-${poNumbers[0]}${suffix}.edi`,
        document_type: "810",
        content,
        metadata: {
          ...metadataBase,
          ...named(shipped),
          document_type: "810",
          invoice_number: invoiceNumbers.join(","),
        },
        facts: { poNumbers: shippedPoNumbers, invoiceNumbers },
      };
    };
    if (shipped.length) {
      // The wrong invoice goes first, so the one that puts it right is the later of the two.
      if (overstated810.length) documents.push(invoiceFile(overstated810, ""), invoiceFile(bodies810, "-CORRECTED"));
      else documents.push(invoiceFile(bodies810, ""));
    }

    this.noteInjections(injected, plans, documents);
    return documents;
  }

  /** Say where each switched-on fault landed, order by order. */
  private noteInjections(injected: Injections, plans: OrderPlan[], documents: GeneratedDocument[]): void {
    const { faults } = this.config;
    if (faults.liveMarkInPractice) {
      for (const doc of documents) {
        for (const po_number of doc.facts.poNumbers) {
          injected.liveMarkInPractice.push({ po_number, detail: `${doc.filename}: ${doc.document_type} marked live (ISA15 P)` });
        }
      }
    }
    for (const plan of plans.filter((candidate) => candidate.shippedLines.length > 0)) {
      const po_number = plan.poNumber;
      if (faults.correctedInvoice) {
        const freight = BigInt(this.config.freightCents);
        injected.correctedInvoice.push({
          po_number,
          detail: `invoice ${plan.invoiceNumber}: freight $${formatCentsAsDollars(freight + OVERSTATED_FREIGHT_CENTS)}, `
            + `then corrected to $${formatCentsAsDollars(freight)}`,
        });
      }
      if (faults.omitShipNotice) {
        injected.omitShipNotice.push({ po_number, detail: `no 856 for ${plan.shippedTotal} shipped` });
      }
      for (const line of plan.linePlans.filter((candidate) => candidate.shipped < candidate.acknowledged)) {
        injected.shortShipment.push({
          po_number,
          detail: `ISBN ${line.isbn}: acknowledged ${line.acknowledged}, shipped ${line.shipped}`,
        });
      }
    }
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
