import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  invoice810Arithmetic,
  isValidIsbn13,
  isValidSan,
  isValidSscc,
  stageInterchanges,
  summarize855,
  validateX12,
  type StagedTransaction,
  type X12Finding,
} from "../src/index.ts";

interface Finding {
  reported_by: string;
  code: string;
  severity: string;
  offset: number | null;
}

interface Expected {
  path: string;
  description: string;
  document_types: string[];
  po_numbers: string[];
  ok: boolean;
  findings: Finding[];
  facts: Record<string, unknown>;
}

const samples = new URL("../samples/", import.meta.url);
const expected = JSON.parse(readFileSync(new URL("expected.json", samples), "utf8")) as Expected[];
const read = (path: string) => readFileSync(new URL(path, samples));
const filesIn = (folder: string) => readdirSync(new URL(`${folder}/`, samples)).map((name) => `${folder}/${name}`);

const found = (reportedBy: string, findings: { code: string; severity: string; offset?: number | null }[]): Finding[] =>
  findings.map(({ code, severity, offset }) => ({ reported_by: reportedBy, code, severity, offset: offset ?? null }));

const sum = (values: (number | string | null)[]) => values.reduce<number>((total, value) => total + Number(value), 0);

/** Runs the check that follows parsing for one document, and picks out its headline facts. */
function readDocument({ document }: StagedTransaction): { findings: Finding[]; facts: Record<string, unknown> } {
  const parsed = (findings: X12Finding[]) => found(`parse${document.type}`, findings);
  switch (document.type) {
    case "850":
      return {
        findings: parsed(document.value.findings),
        facts: { lines: document.value.lines.length, copies_ordered: sum(document.value.lines.map((line) => line.qty)) },
      };
    case "855": {
      const summary = summarize855(document.value);
      // The summary repeats the parser's findings; list each of those once.
      const repeated = new Set(document.value.findings.map((finding) => `${finding.code} ${finding.message}`));
      const added = summary.issues.filter((issue) => !repeated.has(`${issue.code} ${issue.message}`));
      return {
        findings: [...parsed(document.value.findings), ...found("summarize855", added)],
        facts: {
          copies_ordered: summary.counts.ordered,
          copies_shipping: summary.counts.shipping,
          copies_backordered: summary.counts.backordered,
          held: summary.held,
        },
      };
    }
    case "856": {
      const carton = document.value.nodes.flatMap((node) => node.aliases).find((alias) => alias.interpretation === "sscc");
      return {
        findings: parsed(document.value.findings),
        facts: {
          sscc: carton?.value,
          sscc_valid: carton?.sscc_valid,
          cartons: document.value.packs.length,
          copies_shipped: sum(document.value.items.map((item) => item.announced_qty)),
        },
      };
    }
    case "810": {
      // The caller says how the freight tax relates to the invoice tax; here it is already inside it.
      const arithmetic = invoice810Arithmetic(document.value, [
        { sac_ordinal: 1, role: "included_breakdown", invoice_tax_ordinal: 1, evidence_ref: "Invoice GST includes the freight GST" },
      ]);
      return {
        findings: [
          ...parsed(document.value.findings),
          // The arithmetic result starts with the parser's findings.
          ...found("invoice810Arithmetic", arithmetic.findings.slice(document.value.findings.length)),
        ],
        facts: {
          lines_cents: sum(document.value.lines.map((line) => line.rounded_extension_cents)),
          freight_cents: sum(document.value.sacs.map((sac) => sac.amount_cents)),
          gst_cents: sum(document.value.taxes.filter((tax) => tax.coverage === "invoice_total").map((tax) => tax.amount_cents)),
          declared_cents: Number(arithmetic.declared_cents),
          calculated_cents: Number(arithmetic.calculated_cents),
          residual_cents: Number(arithmetic.residual_cents),
          ready_for_review: arithmetic.ready_for_review,
        },
      };
    }
    case "997":
      return {
        findings: parsed(document.value.findings),
        facts: { acknowledges_group: document.value.group_code, status: document.value.status, counts: document.value.counts },
      };
    default:
      throw new Error("No sample has an unsupported document type.");
  }
}

function readSample(path: string) {
  const staged = stageInterchanges(read(path));
  const documents = staged.transactions.map(readDocument);
  const facts: Record<string, unknown> = {};
  // Two orders in one file add up; every other sample holds one document.
  for (const document of documents)
    for (const [key, value] of Object.entries(document.facts))
      facts[key] = key in facts ? Number(facts[key]) + Number(value) : value;
  return {
    document_types: [...new Set(staged.transactions.map((tx) => tx.st01))],
    po_numbers: [...new Set(staged.transactions.flatMap((tx) => tx.po_references))],
    ok: staged.ok,
    findings: [...found("stageInterchanges", staged.findings), ...documents.flatMap((document) => document.findings)],
    facts,
  };
}

/** Each broken file is this good file with this one edit. */
const FAULTS: Record<string, [good: string, from: string, to: string]> = {
  "broken/810-total-does-not-match.edi": ["good/810-invoice-freight-gst.edi", "TDS*13976\n", "TDS*14076\n"],
  "broken/850-cut-off-before-iea.edi": ["good/850-purchase-order.edi", "IEA*1*000000001\n", ""],
  "broken/850-version-00501.edi": ["good/850-purchase-order.edi", "*00401*", "*00501*"],
  "broken/850-wrong-segment-count.edi": ["good/850-purchase-order.edi", "SE*15*", "SE*14*"],
  "broken/855-unknown-status-code.edi": ["good/855-one-backordered.edi", "*ACK*BO\n", "*ACK*ZZ\n"],
  "broken/856-bad-carton-barcode.edi": ["good/856-one-carton.edi", "000000001202610158", "000000001202610157"],
  // SE counts the segments, so it has to drop with the AK9 or there would be a second fault.
  "broken/997-missing-ak9.edi": ["good/997-order-accepted.edi", "AK9*A*1*1*1\nSE*6*", "SE*5*"],
};

describe("sample EDI files", () => {
  it("lists every file in expected.json, and only files that exist", () => {
    expect(expected.map((entry) => entry.path).sort()).toEqual([...filesIn("broken"), ...filesIn("good")].sort());
  });

  it.each(expected)("$path gives its expected result", ({ path, description: _, ...result }) => {
    expect(readSample(path)).toEqual(result);
    expect(validateX12(read(path)).ok).toBe(path.startsWith("good/"));
  });

  it("puts exactly one fault in each broken file", () => {
    expect(Object.keys(FAULTS).sort()).toEqual(filesIn("broken").sort());
    for (const [path, [good, from, to]] of Object.entries(FAULTS)) {
      const parts = read(good).toString("latin1").split(from);
      expect(parts, path).toHaveLength(2);
      expect(read(path).toString("latin1"), path).toBe(parts.join(to));
    }
  });

  it("uses only valid identifiers and the two made-up trading partners in the good files", () => {
    const sans = new Set<string>();
    const isbns = new Set<string>();
    const ssccs = new Set<string>();
    const mailboxes = new Set<string>();
    for (const path of filesIn("good")) {
      for (const { interchange, group, transactions } of stageInterchanges(read(path)).groups) {
        for (const id of [interchange.sender_id, interchange.receiver_id, group.gs02, group.gs03]) mailboxes.add(id);
        for (const { id, elements } of transactions.flatMap((tx) => tx.transaction.segments)) {
          if (id === "N1" && elements[2] === "15") sans.add(elements[3]!);
          if (id === "MAN") ssccs.add(elements[1]!);
          elements.forEach((element, index) => {
            if (element === "EN") isbns.add(elements[index + 1]!);
          });
        }
      }
    }
    expect([...mailboxes].sort()).toEqual(["S1000012", "S2000024"]);
    expect([...sans].sort()).toEqual(["1000012", "2000024"]);
    for (const san of sans) expect(isValidSan(san), san).toBe(true);
    expect([...isbns].sort()).toEqual(["9780000000019", "9780000000026", "9780000000033"]);
    for (const isbn of isbns) expect(isValidIsbn13(isbn), isbn).toBe(true);
    expect(ssccs.size).toBe(1);
    for (const sscc of ssccs) expect(isValidSscc(sscc), sscc).toBe(true);
  });
});
