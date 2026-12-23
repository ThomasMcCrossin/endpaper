// Everything the page shows about one file, as plain data. It runs in a worker so that a large file
// does not stop the page, and hands over one page of lines and problems at a time.
import { openX12, utf8Text, validateX12, type InspectorView, type ValidationDocument, type ValidationFinding } from "@endpaper/edi";
import { DOCUMENTS, RESULTS, cents, explainSegment, plain } from "./explain.ts";

export const PAGE_SIZE = 200;
export const PROBLEM_PAGE = 100;
const MAX_DOCUMENTS = 20;
const MAX_LINE_PROBLEMS = 20;
const MAX_RAW = 2_000;

export interface Problem {
  severity: "error" | "warning";
  code: string;
  message: string;
  segment: { index: number; id: string } | null;
}
export type Fact = [label: string, value: string];
export interface Summary {
  sound: boolean;
  verdict: string;
  documents: { title: string; facts: Fact[] }[];
  moreDocuments: number;
  about: Fact[];
  /** The start of a file that could not be split into lines. */
  preview: string | null;
}
export interface Line {
  index: number;
  id: string;
  label: string | null;
  depth: number;
  raw: string;
  sentence: string;
  elements: { ref: string; value: string }[];
  problems: Problem[];
  moreProblems: number;
}
export interface LinePage { offset: number; total: number; lines: Line[] }
export interface ProblemPage { from: number; total: number; items: Problem[] }

export interface Session {
  summary: Summary;
  lines(offset: number): LinePage;
  problems(from: number): ProblemPage;
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** Text from the file, for the page's own sentences and lists. */
const shown = (value: string): string => plain(utf8Text(value));

/** The distinct values, and how many more there are. */
function some(values: string[], most: number): string {
  const distinct = [...new Set(values.map(shown))];
  const more = distinct.length - most;
  return distinct.slice(0, most).map((value) => value.length > 60 ? `${value.slice(0, 60)}…` : value).join(", ") + (more > 0 ? ` and ${more} more` : "");
}

function facts({ facts }: ValidationDocument, poNumbers: string[]): Fact[] {
  const out: Fact[] = [];
  const add = (label: string, value: string | number | null | undefined) => {
    if (value !== undefined && value !== null && value !== "") out.push([label, String(value)]);
  };
  add("Invoice number", facts.invoice_number && some([facts.invoice_number], 1));
  add(poNumbers.length > 1 ? "Purchase orders" : "Purchase order", some(poNumbers, 5));
  add("Copies ordered", facts.copies_ordered);
  add("Copies shipping", facts.copies_shipping);
  add("Copies sent separately", facts.copies_separate || null);
  add("Copies backordered", facts.copies_backordered);
  add("Copies cancelled", facts.copies_cancelled);
  add("Cartons", facts.cartons);
  add("Invoice total", facts.total_cents && cents(facts.total_cents));
  add("Result", facts.result && (Object.hasOwn(RESULTS, facts.result) ? RESULTS[facts.result as keyof typeof RESULTS] : facts.result));
  return out;
}

/** The 997 reader reports bare codes. These are the ones a cut or incomplete file is likely to get. */
const ACK_PROBLEMS: Record<string, string> = {
  NO_AK1: "The segment naming the group being answered (AK1) is missing.",
  NO_AK5: "A document in this answer has no result (AK5).",
  NO_AK9: "The result for the whole group (AK9) is missing.",
};

/** Invoice total findings carry no position. They belong beside that invoice's total. */
function placeTotals(findings: ValidationFinding[], opened: ReturnType<typeof openX12>): Problem[] {
  const totals = new Map<string, Problem["segment"]>();
  for (const { st01, st02, transaction } of opened.staged.transactions) {
    if (st01 !== "810") continue;
    const tds = transaction.segments.find((segment) => segment.id === "TDS");
    // Two invoices with one control number cannot be told apart here, so neither is pointed at.
    totals.set(st02, totals.has(st02) || !tds ? null : opened.locate(tds.start)?.segment ?? null);
  }
  return findings.map(({ severity, code, message, segment, transaction }) => ({
    severity, code, message: message === `Invalid 997: ${code}.` && Object.hasOwn(ACK_PROBLEMS, code) ? ACK_PROBLEMS[code]! : shown(message),
    segment: segment ?? (transaction && (code === "ROUNDING_RESIDUAL" || code === "TAX_COVERAGE") ? totals.get(transaction.st02) ?? null : null),
  }));
}

export function openSession(bytes: Uint8Array): Session {
  const opened = openX12(bytes);
  const result = validateX12(bytes);
  const all = placeTotals(result.findings, opened);
  // Errors first; each kind stays in file order.
  const problems = [...all.filter((p) => p.severity === "error"), ...all.filter((p) => p.severity !== "error")];
  const byLine = new Map<number, Problem[]>();
  for (const problem of problems) {
    if (!problem.segment) continue;
    const list = byLine.get(problem.segment.index);
    if (list) list.push(problem);
    else byLine.set(problem.segment.index, [problem]);
  }

  const first: InspectorView = opened.page({ limit: 1 });
  const errors = problems.filter((p) => p.severity === "error").length;
  const notes = problems.length - errors;
  const sound = result.ok && errors === 0;
  const envelopes = opened.outline();
  const about: Fact[] = [];
  if (envelopes.length) {
    if (envelopes.length > 1) about.push(["Envelopes", String(envelopes.length)]);
    about.push(["From", some(envelopes.map((e) => e.sender), 3)], ["To", some(envelopes.map((e) => e.receiver), 3)]);
    about.push(["Marked as", [...new Set(envelopes.map(({ usage }) => usage === "T" ? "test data" : usage === "P" ? "live data" : "unknown"))].join(" and ")]);
  }
  about.push(["Lines", String(first.segment_total)], ["Size", plural(first.byte_length, "byte")]);

  return {
    summary: {
      sound,
      verdict: sound
        ? notes ? `Sound, with ${plural(notes, "note")} to read` : "Sound: no problems found"
        : `${plural(errors, "problem")} found${notes ? `, and ${plural(notes, "note")}` : ""}`,
      documents: result.documents.slice(0, MAX_DOCUMENTS).map((document) => ({
        title: Object.hasOwn(DOCUMENTS, document.type)
          ? `${DOCUMENTS[document.type]![0]!.toUpperCase()}${DOCUMENTS[document.type]!.slice(1)} (${document.type})`
          : `Unsupported document (type ${document.type.slice(0, 10)})`,
        facts: facts(document, document.po_numbers),
      })),
      moreDocuments: Math.max(0, result.documents.length - MAX_DOCUMENTS),
      about,
      preview: first.raw_preview,
    },

    lines(offset) {
      const view = opened.page({ offset, limit: PAGE_SIZE });
      const transactions = view.envelopes.flatMap((e) => e.groups.flatMap((g) => g.transactions));
      const decoder = new TextDecoder();
      return {
        offset,
        total: view.segment_total,
        lines: view.segments.map((segment) => {
          const elements = segment.elements.map(({ ref, value }) => ({ ref, value: utf8Text(value) }));
          const transaction = transactions.find((t) => segment.index >= t.first_segment && segment.index < t.first_segment + t.segment_count)?.st01;
          // Four bytes a character at most, so this is enough to fill the box without decoding megabytes.
          const raw = decoder.decode(bytes.subarray(segment.start, Math.min(segment.end, segment.start + MAX_RAW * 4))).replace(/[\r\n]+$/, "");
          const found = byLine.get(segment.index) ?? [];
          return {
            index: segment.index,
            id: segment.id,
            label: segment.label,
            depth: segment.depth,
            raw: raw.length > MAX_RAW ? `${raw.slice(0, MAX_RAW)}…` : raw,
            sentence: explainSegment({ id: segment.id, label: segment.label, elements }, { transaction }),
            elements,
            problems: found.slice(0, MAX_LINE_PROBLEMS),
            moreProblems: Math.max(0, found.length - MAX_LINE_PROBLEMS),
          };
        }),
      };
    },

    problems: (from) => ({ from, total: problems.length, items: problems.slice(from, from + PROBLEM_PAGE) }),
  };
}

export type Request =
  | { kind: "open"; bytes: Uint8Array }
  | { kind: "lines"; offset: number }
  | { kind: "problems"; from: number };
export type Reply =
  | { kind: "open"; summary: Summary; lines: LinePage; problems: ProblemPage }
  | { kind: "lines"; lines: LinePage }
  | { kind: "problems"; problems: ProblemPage }
  | { kind: "failed" };

export function createHandler(): (request: Request) => Reply {
  let session: Session | null = null;
  return (request) => {
    try {
      if (request.kind === "open") {
        session = null;
        session = openSession(request.bytes);
        return { kind: "open", summary: session.summary, lines: session.lines(0), problems: session.problems(0) };
      }
      if (!session) return { kind: "failed" };
      return request.kind === "lines"
        ? { kind: "lines", lines: session.lines(request.offset) }
        : { kind: "problems", problems: session.problems(request.from) };
    } catch {
      return { kind: "failed" };
    }
  };
}
