// Whether an X12 file is sound, and what it holds. Pure: no I/O.
import { openX12 } from "./inspect.ts";
import type { StagedTransaction } from "./interchange.ts";
import { invoice810Arithmetic, type Edi810 } from "./invoice810.ts";
import { summarize855 } from "./poa855.ts";
import type { X12Finding } from "./x12.ts";

export interface ValidationFinding extends X12Finding {
  /** `index` counts from 1 across the whole file. */
  segment: { index: number; id: string } | null;
  transaction: { st01: string; st02: string } | null;
}

export interface ValidationDocument {
  type: string; // ST01
  st02: string;
  interchange_control: string;
  group_control: string;
  po_numbers: string[];
  facts: {
    copies_ordered?: number;
    copies_shipping?: number;
    copies_backordered?: number;
    copies_cancelled?: number;
    copies_separate?: number;
    cartons?: number;
    invoice_number?: string;
    total_cents?: string | null;
    result?: string | null; // 997: what was said about the acknowledged group
  };
}

export interface ValidationResult {
  ok: boolean;
  findings: ValidationFinding[];
  documents: ValidationDocument[];
}

const sum = (values: (number | null)[]): number => values.reduce<number>((total, value) => total + (value ?? 0), 0);

export function validateX12(bytes: Uint8Array): ValidationResult {
  const { staged, locate } = openX12(bytes);
  const findings: ValidationFinding[] = [];
  const seen = new Set<string>();
  const add = ({ severity, code, message, offset }: X12Finding, owner: number | null = null) => {
    const key = JSON.stringify([severity, code, offset ?? `transaction ${owner}`, message]);
    if (seen.has(key)) return;
    seen.add(key);
    const place = offset === null ? null : locate(offset);
    const own = owner === null ? null : staged.transactions[owner]!;
    findings.push({
      severity, code, message, offset,
      segment: place?.segment ?? null,
      transaction: own ? { st01: own.st01, st02: own.st02 } : place?.transaction ?? null,
    });
  };

  for (const finding of staged.findings) add(finding);
  const documents = staged.transactions.map((tx, i): ValidationDocument => {
    const facts = check(tx, (finding) => add(finding, i));
    return {
      type: tx.st01, st02: tx.st02, interchange_control: tx.interchange_control,
      group_control: tx.group_control, po_numbers: tx.po_references, facts,
    };
  });

  const failed = () => findings.some((finding) => finding.severity === "error");
  if (!documents.length && !failed())
    add({ severity: "error", code: "NO_TRANSACTION", message: "The file holds no document.", offset: null });
  findings.sort((a, b) => (a.offset ?? Infinity) - (b.offset ?? Infinity) || 0);
  return { ok: !failed() && documents.length > 0, findings, documents };
}

/** Reports one document's own problems and returns its headline facts. */
function check(tx: StagedTransaction, add: (finding: X12Finding) => void): ValidationDocument["facts"] {
  const { document } = tx;
  if (document.type === "unsupported") {
    add({ severity: "error", code: "UNSUPPORTED_DOCUMENT", message: `Document type ${tx.st01} is not supported. Only 850, 855, 856, 810 and 997 are read.`, offset: tx.transaction.start });
    return {};
  }
  if (document.type === "810") return check810(document.value, add);
  for (const finding of document.value.findings) add(finding);

  if (document.type === "850") return { copies_ordered: sum(document.value.lines.map((line) => line.qty)) };
  if (document.type === "856") {
    return {
      cartons: document.value.packs.filter((pack) => pack.kind === "carton").length,
      copies_shipping: sum(document.value.items.map((item) => item.announced_qty)),
    };
  }
  if (document.type === "997") return { result: document.value.status };

  const poa = document.value;
  const summary = summarize855(poa);
  // The summary repeats the parser's findings without their offsets.
  const said = new Set(poa.findings.map((finding) => JSON.stringify([finding.code, finding.message])));
  for (const { severity, code, message, line } of summary.issues) {
    if (said.has(JSON.stringify([code, message]))) continue;
    const position = line === null ? undefined : poa.lines[line - 1]?.segment_index;
    add({ severity, code, message, offset: position === undefined ? null : tx.transaction.segments[position - 1]?.start ?? null });
  }
  // An unknown status, or statuses that do not cover the order, leave copies unaccounted for.
  const reasons = [...new Set([...summary.hold_codes, ...summary.issues.filter((issue) => issue.code === "ACK_SUM").map((issue) => issue.code)])];
  if (reasons.length && !summary.issues.some((issue) => issue.severity === "error"))
    add({ severity: "error", code: "HELD", message: `A person must settle this acknowledgement before anyone relies on it. See ${reasons.join(", ")}.`, offset: null });
  return {
    copies_ordered: summary.counts.ordered,
    copies_shipping: summary.counts.shipping,
    copies_backordered: summary.counts.backordered,
    copies_cancelled: summary.counts.cancelled,
    copies_separate: summary.counts.separate,
  };
}

const dollars = (cents: bigint): string =>
  `${cents < 0n ? "-" : ""}$${(cents < 0n ? -cents : cents) / 100n}.${String((cents < 0n ? -cents : cents) % 100n).padStart(2, "0")}`;

const MAX_TAX_READINGS = 4_096;

/**
 * Whether some of the taxes stated under charges, adding to exactly `amount`, can already be inside
 * the invoice tax of their type. Null when there are too many combinations to try.
 */
function canBeInside(invoice: Edi810, amount: bigint): boolean | null {
  const room = new Map<string, bigint>();
  for (const tax of invoice.taxes)
    if (tax.coverage === "invoice_total" && tax.amount_cents !== null && !room.has(tax.type)) room.set(tax.type, BigInt(tax.amount_cents));
  const types = [...room.keys()];
  // Each reading is how much of each invoice tax is taken up by the taxes read as inside it.
  let readings = new Map<string, bigint[]>([["", types.map(() => 0n)]]);
  for (const tax of invoice.taxes) {
    if (tax.coverage !== "unresolved_sac_tax" || tax.amount_cents === null) continue;
    const at = types.indexOf(tax.type);
    if (at < 0) continue;
    const next = new Map(readings);
    for (const used of readings.values()) {
      const inside = used.map((value, i) => i === at ? value + BigInt(tax.amount_cents!) : value);
      if (inside[at]! <= room.get(tax.type)!) next.set(inside.join(), inside);
    }
    if (next.size > MAX_TAX_READINGS) return null;
    readings = next;
  }
  return [...readings.values()].some((used) => used.reduce((total, value) => total + value, 0n) === amount);
}

function check810(invoice: Edi810, add: (finding: X12Finding) => void): ValidationDocument["facts"] {
  const chargeTaxes = invoice.taxes.filter((tax) => tax.coverage === "unresolved_sac_tax");
  // Reading every such tax as charged on top gives the highest total; the others follow from it.
  const onTop = [...new Set(chargeTaxes.map((tax) => tax.sac_ordinal!))]
    .map((sac_ordinal) => ({ sac_ordinal, role: "additive" as const, evidence_ref: "validation" }));
  const result = invoice810Arithmetic(invoice, onTop);
  for (const finding of result.findings) if (finding.code !== "ROUNDING_RESIDUAL") add(finding);

  const facts = { invoice_number: invoice.invoice_number, total_cents: invoice.total_cents };
  const declared = result.declared_cents === null ? null : BigInt(result.declared_cents);
  const calculated = result.calculated_cents === null ? null : BigInt(result.calculated_cents);
  const mismatch = (message: string) => add({ severity: "error", code: "ROUNDING_RESIDUAL", message, offset: null });

  // A tax of zero gives the same total either way.
  if (chargeTaxes.every((item) => item.amount_cents === "0")) {
    if (declared !== null && calculated !== null && declared !== calculated)
      mismatch(`The invoice total is ${dollars(declared)}, but its lines, charges and taxes add up to ${dollars(calculated)}.`);
    return facts;
  }

  const tax = chargeTaxes.reduce((total, item) => total + BigInt(item.amount_cents ?? "0"), 0n);
  const freight = chargeTaxes.every((item) => invoice.sacs[item.sac_ordinal! - 1]?.code === "G830");
  const name = freight ? "freight tax" : "tax on a charge";
  const decide = `A person must decide whether the ${name} of ${dollars(tax)} is already inside the invoice tax or is charged on top.`;
  const warn = (message: string) => add({ severity: "warning", code: "TAX_COVERAGE", message, offset: null });
  if (declared === null || calculated === null) {
    warn(`${decide} The total could not be checked.`);
    return facts;
  }
  const inside = canBeInside(invoice, calculated - declared);
  if (inside === false)
    mismatch(canBeInside(invoice, tax)
      ? `The invoice total is ${dollars(declared)}, which does not add up whether the ${name} of ${dollars(tax)} is inside the invoice tax or charged on top. Inside, the total would be ${dollars(calculated - tax)}; on top, ${dollars(calculated)}.`
      : `The invoice total is ${dollars(declared)}, which does not add up. With the ${name} of ${dollars(tax)} charged on top it would be ${dollars(calculated)}, and the invoice does not state enough tax of the same type to include all of it.`);
  else warn(`${decide} ${inside === null ? "There are too many combinations to check the total." : `The total of ${dollars(declared)} is right for one of those readings.`}`);
  return facts;
}
