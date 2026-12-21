// Multi-transaction interchange staging and 997 correlation. Pure: no I/O.
//
// One ISA/GS envelope may carry many ST/SE sets. Each is staged under its own control numbers with
// only its own framing errors, so one damaged transaction never holds back its siblings. A 997
// answers for framing alone: what a document says stays on its own findings for a person to settle.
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
  parseX12, type X12Finding, type X12Group, type X12Interchange, type X12Transaction,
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
  if (document.type === "850" || document.type === "855") {
    named = [document.value.po_number];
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

function groupSyntaxErrors(findings: readonly X12Finding[], group: X12Group): string[] {
  const codes: string[] = [];
  for (const finding of findings) {
    if (finding.offset === null || finding.offset < group.start || finding.offset >= group.end) continue;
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
  const seenIsa = new Set<string>();
  for (const interchange of parsed.interchanges) {
    const identity = `${interchange.sender_id}/${interchange.isa13}`;
    if (seenIsa.has(identity)) {
      findings.push({
        severity: "error",
        code: "DUPLICATE_ISA13",
        message: `Interchange control ${interchange.isa13} from ${interchange.sender_id} repeats in one file.`,
        offset: interchange.start,
      });
      ok = false;
    }
    seenIsa.add(identity);
  }

  const groups: StagedGroup[] = [];
  const transactions: StagedTransaction[] = [];
  for (const interchange of parsed.interchanges) {
    for (const group of interchange.groups) {
      const groupErrors = groupSyntaxErrors(parsed.findings, group);
      const duplicateSt02 = new Set<string>();
      for (const finding of parsed.findings) {
        if (finding.code !== "DUPLICATE_ST02" || finding.offset === null || finding.offset < group.start || finding.offset >= group.end) continue;
        const repeated = group.transactions.find((tx) => finding.offset! >= tx.start && finding.offset! < tx.end);
        if (repeated) duplicateSt02.add(repeated.st02);
      }
      const stagedTransactions: StagedTransaction[] = [];
      for (const tx of group.transactions) {
        const codes: string[] = [];
        const add = (code: string) => { if (!codes.includes(code)) codes.push(code); };
        for (const finding of parsed.findings) {
          if (finding.offset === null || finding.offset < tx.start || finding.offset >= tx.end) continue;
          if (finding.code === "SE02") add("3");
          else if (finding.code === "SE01") add("4");
          else if (finding.code === "ST02") add("7");
        }
        if (duplicateSt02.has(tx.st02)) add("23");
        if (!SUPPORTED.includes(tx.st01)) add("1");
        else if (FUNCTIONAL_IDS[tx.st01 as EdiDocumentType] !== group.gs01) add("6");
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
  // X12Group does not carry GE01, so included is received (AK902 may not be below AK903).
  if (staged.syntax_errors.length) {
    return {
      group_code: group.gs01,
      group_control: group.gs06,
      result: "R",
      counts: { included: received, received, accepted: 0 },
      syntax_errors: [...new Set(staged.syntax_errors)].slice(0, MAX_ACK_SYNTAX_CODES),
    };
  }

  const seen = new Set<string>();
  const transactions: AckTransaction[] = [];
  let accepted = 0;
  for (const tx of staged.transactions) {
    if (seen.has(tx.st02)) continue;
    seen.add(tx.st02);
    // AK2 cannot name these; they stay in the received count and are not accepted.
    if (!/^\d{4,9}$/.test(tx.st02) || !/^\d{3}$/.test(tx.st01)) continue;
    const same = staged.transactions.filter((other) => other.st02 === tx.st02);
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
    counts: { included: received, received, accepted },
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

/** Correlate a staged 997 with the group we sent, matching the reverse direction. */
export function correlate997(
  ack: StagedTransaction,
  ackGroup: Pick<X12Group, "gs02" | "gs03">,
  sent: readonly SentGroup[],
): AckCorrelation {
  if (ack.document.type !== "997") {
    return { matched: null, status: null, transactions: [], issues: [`Transaction ${ack.st01} is not a 997 acknowledgement.`] };
  }
  const value = ack.document.value;
  const errors = value.findings.filter((finding) => finding.severity === "error");
  if (errors.length) {
    return {
      matched: null,
      status: null,
      transactions: [],
      issues: [`The 997 has error findings: ${[...new Set(errors.map((finding) => finding.code))].join(", ")}.`],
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

  const matched = matches[0];
  const issues: string[] = [];
  const complete = value.counts?.included === matched.transactions.length;
  if (value.counts && !complete)
    issues.push(`AK9 included count ${value.counts.included} differs from the ${matched.transactions.length} sent transactions.`);
  const details = new Map<string, AckTransaction>();
  for (const detail of value.transactions) {
    const target = matched.transactions.find((tx) => tx.st02 === detail.st02);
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
  const transactions = matched.transactions.map((tx) => {
    const detail = details.get(tx.st02);
    let status: SentStatus;
    if (detail) {
      status = detail.result === "A" ? "accepted"
        : detail.result === "E" ? "errors"
        : ["M", "R", "W", "X"].includes(detail.result) ? "rejected" : "unreported";
    } else if (value.result === "A" && complete) status = "accepted"; // a short count proves nothing about the rest
    else if (value.status === "rejected") status = "rejected";
    else status = "unreported";
    return { st01: tx.st01, st02: tx.st02, status, syntax_errors: detail?.syntax_errors ?? [] };
  });
  return { matched, status: value.status, transactions, issues };
}
