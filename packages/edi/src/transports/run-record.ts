// The practice partner's record of a run, and its printed form. Pure; no I/O and no clock.

import type { VirtualPartnerFaults } from "./virtual.ts";

export type VirtualPartnerFaultName = keyof VirtualPartnerFaults;

export type VirtualPartnerOutcome = "sent" | "waiting" | "accepted" | "rejected" | "archived";

export interface VirtualPartnerRunInterchange {
  /** From the bookstore's side: "sent" for its own files, "received" for the partner's. */
  direction: "sent" | "received";
  document_type: string;
  filename: string;
  isa13: string;
  isa15: string;
  po_numbers: string[];
  /** Filled for an 810 only. */
  invoice_numbers: string[];
  byte_length: number;
  time: string;
  outcome: VirtualPartnerOutcome;
  /** The note given when the file was settled. */
  note: string | null;
}

export interface VirtualPartnerFaultInjection {
  po_number: string;
  detail: string;
}

export interface VirtualPartnerFaultRecord {
  enabled: boolean;
  /** Empty when the fault is off, or on but no order so far could show it. */
  injections: VirtualPartnerFaultInjection[];
}

export interface VirtualPartnerRunParty {
  name: string;
  mailbox: string;
}

export interface VirtualPartnerRunRecord {
  partner: VirtualPartnerRunParty;
  bookstore: VirtualPartnerRunParty;
  /** In the order they were exchanged. */
  interchanges: VirtualPartnerRunInterchange[];
  faults: Record<VirtualPartnerFaultName, VirtualPartnerFaultRecord>;
}

const FAULT_TITLES: Record<VirtualPartnerFaultName, string> = {
  liveMarkInPractice: "Live mark in practice",
  correctedInvoice: "Corrected invoice",
  omitShipNotice: "No ship notice",
  shortShipment: "Short shipment",
};

/** Names, file names and notes come from the caller; a newline in one must not break the layout. */
function clean(text: string): string {
  return text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();
}

/** Pad every column to its widest cell. */
function table(rows: string[][]): string[] {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => `  ${row.map((cell, column) => cell.padEnd(widths[column]!)).join("  ")}`);
}

function interchangeLines(interchanges: VirtualPartnerRunInterchange[]): string[] {
  if (!interchanges.length) return ["  none"];
  const [header, ...rows] = table([
    ["#", "Direction", "Type", "ISA13", "ISA15", "Bytes", "Time", "Outcome", "File"],
    ...interchanges.map((item, index) => [
      String(index + 1), item.direction, item.document_type, item.isa13, item.isa15,
      String(item.byte_length), item.time, item.outcome, clean(item.filename),
    ]),
  ]);
  const indent = " ".repeat(Math.max(1, String(interchanges.length).length) + 4);
  return [header!, ...rows.flatMap((row, index) => {
    const { po_numbers, invoice_numbers, note } = interchanges[index]!;
    const lines = [row];
    if (po_numbers.length) lines.push(`${indent}PO: ${po_numbers.map(clean).join(", ")}`);
    if (invoice_numbers.length) lines.push(`${indent}Invoice: ${invoice_numbers.map(clean).join(", ")}`);
    if (note !== null && clean(note)) lines.push(`${indent}Note: ${clean(note)}`);
    return lines;
  })];
}

function faultLines(faults: VirtualPartnerRunRecord["faults"]): string[] {
  const on = (Object.keys(FAULT_TITLES) as VirtualPartnerFaultName[]).filter((name) => faults[name].enabled);
  if (!on.length) return ["  none switched on"];
  return on.flatMap((name) => {
    const { injections } = faults[name];
    return [
      `  ${FAULT_TITLES[name]}`,
      ...(injections.length
        ? injections.map((injection) => `    ${clean(injection.po_number)}  ${clean(injection.detail)}`)
        : ["    switched on, but no order it applies to"]),
    ];
  });
}

/** The record as aligned plain text ending in one newline. */
export function formatRunRecord(record: VirtualPartnerRunRecord): string {
  const { partner, bookstore, interchanges } = record;
  const count = (outcome: VirtualPartnerOutcome) => interchanges.filter((item) => item.outcome === outcome).length;
  const lines = [
    "Practice partner run record",
    `  Partner:   ${clean(partner.name)} (mailbox ${clean(partner.mailbox)})`,
    `  Bookstore: ${clean(bookstore.name)} (mailbox ${clean(bookstore.mailbox)})`,
    "",
    "Interchanges",
    ...interchangeLines(interchanges),
    "",
    "Injected faults",
    ...faultLines(record.faults),
    "",
    "Outcomes",
    ...table([
      ["Sent", String(count("sent"))],
      ["Received", String(interchanges.filter((item) => item.direction === "received").length)],
      ["Accepted", String(count("accepted"))],
      ["Rejected", String(count("rejected"))],
      ["Archived", String(count("archived"))],
      ["Waiting", String(count("waiting"))],
    ]),
  ];
  return `${lines.map((line) => line.trimEnd()).join("\n")}\n`;
}
