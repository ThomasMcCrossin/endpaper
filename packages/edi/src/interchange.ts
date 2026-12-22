// Multi-transaction interchange staging and 997 correlation. Pure: no I/O.
//
// One ISA/GS envelope may carry many ST/SE sets. Each is staged under its own control numbers with
// only its own framing errors, so one damaged transaction never holds back its siblings. A 997
// answers for framing alone: what a document says stays on its own findings for a person to settle.
// Only interchange version 00401 and group version 004010 are read; anything else is an error and
// the group is rejected. Findings stay capped as parseX12 caps them; the cap never changes a code.
import { parse856, type Edi856 } from "./asn856.ts";
import {
  parse997, type AckSegmentError, type AckTransaction, type Edi997,
  type FunctionalAckBody, type FunctionalAckStatus,
} from "./fa997.ts";
import { parse810, type Edi810 } from "./invoice810.ts";
import { parse850, type Edi850Parsed } from "./po850.ts";
import { parse855, type Edi855 } from "./poa855.ts";
import { EDI_DOCUMENT_TYPES, type EdiDocumentType } from "./transports/types.ts";
import {
  MAX_FINDING_TEXT, MAX_X12_FINDINGS, parseX12, tooManyIssues, type X12Finding, type X12Group, type X12Interchange, type X12Transaction,
} from "./x12.ts";

export const FUNCTIONAL_IDS: Readonly<Record<EdiDocumentType, string>> = {
  "850": "PO",
  "855": "PR",
  "856": "SH",
  "810": "IN",
  "997": "FA",
};

export type StagedDocument =
  | { type: "850"; value: Edi850Parsed } | { type: "855"; value: Edi855 } | { type: "856"; value: Edi856 }
  | { type: "810"; value: Edi810 } | { type: "997"; value: Edi997 } | { type: "unsupported"; value: null };

export interface StagedTransaction {
  /** Sender, receiver, ISA13, GS01, GS06 and ST02: the same when a file is delivered twice. */
  key: string;
  interchange_control: string;
  group_control: string;
  st01: string;
  st02: string;
  document: StagedDocument;
  /** Distinct PO numbers the document names, in order. */
  po_references: string[];
  /** AK5 codes for this transaction's own framing; empty when it is sound. */
  syntax_errors: string[];
  transaction: X12Transaction;
}

export interface StagedGroup {
  interchange: X12Interchange;
  group: X12Group;
  transactions: StagedTransaction[];
  /** AK9 codes for the GS/GE envelope. */
  syntax_errors: string[];
}

export interface StagedFile {
  /** False when any framing error was found, including one outside every group. */
  ok: boolean;
  findings: X12Finding[];
  groups: StagedGroup[];
  transactions: StagedTransaction[];
}

const SUPPORTED = EDI_DOCUMENT_TYPES as readonly string[];
const MAX_ACK_SYNTAX_CODES = 5;

function parseDocument(tx: X12Transaction, interchange: X12Interchange): StagedDocument {
  switch (tx.st01) {
    case "850": return { type: "850", value: parse850(tx) };
    case "855": return { type: "855", value: parse855(tx, interchange.delimiters.element) };
    case "856": return { type: "856", value: parse856(tx) };
    case "810": return { type: "810", value: parse810(tx) };
    case "997": return { type: "997", value: parse997(tx, interchange.delimiters.component) };
    default: return { type: "unsupported", value: null };
  }
}

function poReferences(document: StagedDocument): string[] {
  let named: string[] = [];
  if (document.type === "850") {
    named = [document.value.po_number];
  } else if (document.type === "855") {
    named = [document.value.po_number, ...document.value.lines.flatMap((line) => line.ids.filter((x) => x.qualifier === "PO").map((x) => x.id))];
  } else if (document.type === "856") {
    named = document.value.nodes.flatMap((node) => [
      ...node.po_references,
      ...node.items.flatMap((item) => [...item.po_overrides, ...(item.po_number ? [item.po_number] : [])]),
    ]);
  } else if (document.type === "810") {
    named = [document.value.default_po, ...document.value.lines.flatMap((line) => line.po_references)];
  }
  return [...new Set(named.filter((value) => value !== ""))];
}

type LocatedFinding = X12Finding & { offset: number };

/** The findings inside [start, end), by binary search so a damaged file is not scanned once per span. */
function findingsWithin(sorted: readonly LocatedFinding[], start: number, end: number): LocatedFinding[] {
  let low = 0, high = sorted.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (sorted[mid]!.offset < start) low = mid + 1;
    else high = mid;
  }
  const found: LocatedFinding[] = [];
  for (let i = low; i < sorted.length && sorted[i]!.offset < end; i++) found.push(sorted[i]!);
  return found;
}

function groupSyntaxErrors(findings: readonly LocatedFinding[]): string[] {
  const codes: string[] = [];
  for (const finding of findings) {
    const code = finding.code === "GE02" ? "4"
      : finding.code === "GE01" ? "5"
      : finding.code === "GS06" || finding.code === "DUPLICATE_GS06" ? "6" : null;
    if (code && !codes.includes(code)) codes.push(code);
  }
  return codes;
}

/** Stage every closed group and transaction in one X12 file. */
export function stageInterchanges(bytes: Uint8Array): StagedFile {
  const parsed = parseX12(bytes);
  const findings = [...parsed.findings];
  let ok = parsed.ok;
  let dropped = false;
  const report = (code: string, message: string, offset: number) => {
    ok = false;
    if (findings.length < MAX_X12_FINDINGS) findings.push({ severity: "error", code, message: message.slice(0, MAX_FINDING_TEXT), offset });
    else dropped = true;
  };
  const seenIsa = new Set<string>();
  for (const interchange of parsed.interchanges) {
    const identity = `${interchange.sender_id}/${interchange.isa13}`;
    if (seenIsa.has(identity))
      report("DUPLICATE_ISA13", `Interchange control ${interchange.isa13} from ${interchange.sender_id} repeats in one file.`, interchange.start);
    seenIsa.add(identity);
    if (interchange.isa12 !== "00401")
      report("ISA12", `The interchange version (ISA12) is '${interchange.isa12}'; only 00401 can be read.`, interchange.start);
  }

  const groups: StagedGroup[] = [];
  const transactions: StagedTransaction[] = [];
  const located = parsed.findings.filter((f): f is LocatedFinding => f.offset !== null).sort((a, b) => a.offset - b.offset);
  for (const interchange of parsed.interchanges) {
    const controlUses = new Map<string, number>();
    for (const group of interchange.groups) controlUses.set(group.gs06, (controlUses.get(group.gs06) ?? 0) + 1);
    for (const group of interchange.groups) {
      const inGroup = findingsWithin(located, group.start, group.end);
      const groupErrors = groupSyntaxErrors(inGroup);
      // The parser reports only the repeat, but a 997 could not say which of the two it answers.
      if (controlUses.get(group.gs06)! > 1 && !groupErrors.includes("6")) groupErrors.push("6");
      if (group.gs08 !== "004010")
        report("GS08", `The group version (GS08) is '${group.gs08}'; only 004010 can be read.`, group.start);
      // A wrong ISA12 rejects its groups too, so that no 997 accepts anything from that interchange.
      if (group.gs08 !== "004010" || interchange.isa12 !== "00401") groupErrors.push("2");
      const duplicateSt02 = new Set<string>();
      for (const tx of group.transactions) {
        if (findingsWithin(inGroup, tx.start, tx.end).some((finding) => finding.code === "DUPLICATE_ST02")) duplicateSt02.add(tx.st02);
      }
      const stagedTransactions: StagedTransaction[] = [];
      for (const tx of group.transactions) {
        const codes: string[] = [];
        const add = (code: string) => { if (!codes.includes(code)) codes.push(code); };
        for (const finding of findingsWithin(inGroup, tx.start, tx.end)) {
          if (finding.code === "SE02") add("3");
          else if (finding.code === "SE01") add("4");
          else if (finding.code === "MISSING_SE") add("2");
          else if (finding.code === "ST02") add("7");
        }
        if (duplicateSt02.has(tx.st02)) add("23");
        const supported = SUPPORTED.includes(tx.st01);
        if (!/^\d{3}$/.test(tx.st01) || (supported && FUNCTIONAL_IDS[tx.st01 as EdiDocumentType] !== group.gs01)) {
          add("6");
          report("ST01", `ST01 '${tx.st01}' does not belong in a ${group.gs01} group.`, tx.start);
        } else if (!supported) add("1");
        const document = parseDocument(tx, interchange);
        const staged: StagedTransaction = {
          key: [interchange.sender_id, interchange.receiver_id, interchange.isa13, group.gs01, group.gs06, tx.st02].join("/"),
          interchange_control: interchange.isa13,
          group_control: group.gs06,
          st01: tx.st01,
          st02: tx.st02,
          document,
          po_references: poReferences(document),
          syntax_errors: codes,
          transaction: tx,
        };
        stagedTransactions.push(staged);
        transactions.push(staged);
      }
      groups.push({ interchange, group, transactions: stagedTransactions, syntax_errors: groupErrors });
    }
  }
  if (dropped && !findings.some((finding) => finding.code === "TOO_MANY_ISSUES")) findings.push(tooManyIssues());
  return { ok, findings, groups, transactions };
}

/**
 * The 997 body answering for one staged group, or null when there is nothing to answer: a 997 is
 * never acknowledged, and an empty group or one with an unusable GS01 or GS06 cannot be. Add
 * `rejections` by ST02 for transactions refused for reasons this module does not check.
 */
export function acknowledgeGroup(
  staged: StagedGroup,
  rejections?: ReadonlyMap<string, { syntax_errors: string[]; segments?: AckSegmentError[] }>,
): FunctionalAckBody | null {
  const { group } = staged;
  const groupSt02 = new Set(staged.transactions.map((tx) => tx.st02));
  if (rejections) {
    for (const [st02, rejection] of rejections) {
      if (!groupSt02.has(st02)) throw new Error(`Rejection names transaction ${st02}, which is not in group ${group.gs06}.`);
      if (!rejection.syntax_errors.length && !rejection.segments?.length)
        throw new Error(`Rejection for transaction ${st02} has no syntax errors or segment errors.`);
    }
  }
  if (group.gs01 === "FA") return null;
  if (!/^[A-Z]{2}$/.test(group.gs01) || !/^\d{1,9}$/.test(group.gs06)) return null;

  const received = staged.transactions.length;
  if (!received) return null;
  // AK902 repeats the declared GE01; an unreadable one leaves only what was counted.
  const included = /^\d{1,6}$/.test(group.ge01) ? Number(group.ge01) : received;
  if (staged.syntax_errors.length) {
    return {
      group_code: group.gs01,
      group_control: group.gs06,
      result: "R",
      counts: { included, received, accepted: 0 },
      syntax_errors: [...new Set(staged.syntax_errors)].slice(0, MAX_ACK_SYNTAX_CODES),
    };
  }

  const seen = new Set<string>();
  const byControl = new Map<string, StagedTransaction[]>();
  for (const tx of staged.transactions) {
    const same = byControl.get(tx.st02);
    if (same) same.push(tx);
    else byControl.set(tx.st02, [tx]);
  }
  const transactions: AckTransaction[] = [];
  let accepted = 0;
  for (const tx of staged.transactions) {
    // AK2 cannot name these; they stay in the received count and are not accepted.
    if (!/^\d{4,9}$/.test(tx.st02) || !/^\d{3}$/.test(tx.st01)) continue;
    if (seen.has(tx.st02)) continue;
    seen.add(tx.st02);
    const same = byControl.get(tx.st02)!;
    const rejection = rejections?.get(tx.st02);
    const syntax_errors = [...new Set([
      ...same.flatMap((other) => other.syntax_errors),
      ...(rejection?.syntax_errors ?? []),
    ])].slice(0, MAX_ACK_SYNTAX_CODES);
    const segments = rejection?.segments ?? [];
    const result = syntax_errors.length || segments.length ? "R" : "A";
    if (result === "A") accepted++;
    transactions.push({ st01: tx.st01, st02: tx.st02, result, syntax_errors, segments });
  }
  const result = accepted === 0 ? "R" : accepted === received ? "A" : "P";
  return {
    group_code: group.gs01,
    group_control: group.gs06,
    result,
    counts: { included, received, accepted },
    transactions,
  };
}

export interface SentGroup {
  sender_id: string;
  receiver_id: string;
  gs01: string;
  gs06: string;
  transactions: { st01: string; st02: string }[];
}

/** Groups in an outbound file, with GS02/GS03 as sender/receiver; throws on unsound framing. */
export function sentGroups(bytes: Uint8Array): SentGroup[] {
  const parsed = parseX12(bytes);
  if (!parsed.ok) {
    const message = parsed.findings
      .filter((finding) => finding.severity === "error")
      .map((finding) => `${finding.code}: ${finding.message}`)
      .join("; ");
    throw new Error(`Invalid X12 framing: ${message || "unparseable interchange"}`);
  }
  return parsed.interchanges.flatMap((interchange) =>
    interchange.groups.map((group) => ({
      sender_id: group.gs02,
      receiver_id: group.gs03,
      gs01: group.gs01,
      gs06: group.gs06,
      transactions: group.transactions.map((tx) => ({ st01: tx.st01, st02: tx.st02 })),
    })),
  );
}

export type SentStatus = "accepted" | "errors" | "rejected" | "unreported";

export interface AckCorrelation {
  matched: SentGroup | null;
  status: FunctionalAckStatus | null;
  transactions: { st01: string; st02: string; status: SentStatus; syntax_errors: string[] }[];
  issues: string[];
}

const controlNumber = (value: string): string => value.replace(/^0+/, "") || "0";

/**
 * Tie a staged 997 to the one group it answers: same GS01 and GS06, travelling the other way. A
 * transaction is "accepted" or "rejected" only when the 997 says so, by name or by a group result
 * whose count and names all agree with what was sent. In a partial result the unnamed ones are
 * accepted only when every sent transaction was received and the named rejections account for all
 * that were not accepted. Anything else is "unreported".
 */
export function correlate997(
  ack: StagedTransaction,
  ackGroup: Pick<X12Group, "gs02" | "gs03">,
  sent: readonly SentGroup[],
): AckCorrelation {
  if (ack.document.type !== "997") {
    return { matched: null, status: null, transactions: [], issues: [`Transaction ${ack.st01} is not a 997 acknowledgement.`] };
  }
  const value = ack.document.value;
  const errors = [
    ...value.findings.filter((finding) => finding.severity === "error").map((finding) => finding.code),
    ...ack.syntax_errors.map((code) => `AK5 code ${code}`),
  ];
  if (errors.length) {
    return {
      matched: null,
      status: null,
      transactions: [],
      issues: [`The 997 has error findings: ${[...new Set(errors)].join(", ")}.`],
    };
  }
  const matches = sent.filter((group) =>
    group.gs01 === value.group_code &&
    controlNumber(group.gs06) === controlNumber(value.group_control) &&
    ackGroup.gs02 === group.receiver_id &&
    ackGroup.gs03 === group.sender_id,
  );
  if (matches.length !== 1) {
    return {
      matched: null,
      status: value.status,
      transactions: [],
      issues: [matches.length === 0
        ? `No sent group matches ${value.group_code} ${value.group_control} in the reverse direction.`
        : `${matches.length} sent groups match ${value.group_code} ${value.group_control} in the reverse direction.`],
    };
  }

  const matched = matches[0]!;
  const issues: string[] = [];
  const count = matched.transactions.length;
  const complete = value.counts !== null && value.counts.included === count && value.counts.received <= count;
  if (value.counts && !complete)
    issues.push(`AK9 included count ${value.counts.included} and received count ${value.counts.received} do not fit the ${count} sent transactions.`);
  const details = new Map<string, AckTransaction>();
  const sentByControl = new Map<string, SentGroup["transactions"][number]>();
  for (const tx of matched.transactions) if (!sentByControl.has(tx.st02)) sentByControl.set(tx.st02, tx);
  for (const detail of value.transactions) {
    const target = sentByControl.get(detail.st02);
    if (!target) {
      issues.push(`AK2 names transaction ${detail.st01} ${detail.st02}, which was not sent.`);
      continue;
    }
    if (target.st01 !== detail.st01) {
      issues.push(`AK2 for ${detail.st02} names ${detail.st01}, not sent ${target.st01}.`);
      continue;
    }
    details.set(detail.st02, detail);
  }
  const groupSpeaksForAll = complete && details.size === value.transactions.length;
  const someDetailErrs = [...details.values()].some((detail) => detail.result === "E");
  const namedRejects = [...details.values()].filter((detail) => ["M", "R", "W", "X"].includes(detail.result)).length;
  const restAccepted = groupSpeaksForAll && value.result === "P" && value.counts !== null &&
    value.counts.received === count && sentByControl.size === count &&
    namedRejects === value.counts.received - value.counts.accepted;
  const transactions = matched.transactions.map((tx) => {
    const detail = details.get(tx.st02);
    let status: SentStatus;
    if (detail) {
      status = detail.result === "A" ? "accepted"
        : detail.result === "E" ? "errors"
        : ["M", "R", "W", "X"].includes(detail.result) ? "rejected" : "unreported";
    } else if (!groupSpeaksForAll) status = "unreported";
    else if (value.result === "A" || restAccepted) status = "accepted";
    // E accepts every transaction; the errors belong to the ones it names, or else to all of them.
    else if (value.result === "E") status = !value.syntax_errors.length && someDetailErrs ? "accepted" : "errors";
    else if (value.status === "rejected") status = "rejected";
    else status = "unreported";
    return { st01: tx.st01, st02: tx.st02, status, syntax_errors: detail?.syntax_errors ?? [] };
  });
  return { matched, status: value.status, transactions, issues };
}
