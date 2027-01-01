import { fmtCad, type MoneyLocale } from "@endpaper/domain";
import { writeCsv } from "./csv.ts";
import { IMPORT_KINDS, type Finding, type ImportKind } from "./finding.ts";
import { changedFields, type Operation, type Plan } from "./plan.ts";
import { PROFILE_CAVEAT } from "./profiles.ts";
import type { SourceTotals } from "./records.ts";

export interface ReportOptions {
  /** Show customer names, email addresses, phone numbers, addresses and card codes. */
  reveal_pii?: boolean | undefined;
  /** Findings and changes listed in full; counts are always complete. */
  max_detail?: number | undefined;
  locale?: MoneyLocale | undefined;
}

export interface ReportChange {
  entity: ImportKind;
  action: "create" | "update";
  key: string;
  line: number;
  fields: Record<string, { before: unknown; after: unknown }>;
}

export interface Report {
  plan_id: string;
  preset_caveat: string;
  counts: Record<ImportKind, { rows: number; create: number; update: number; unchanged: number; blocked: number }>;
  errors: number;
  warnings: number;
  totals: SourceTotals;
  files: Plan["files"];
  codes: Record<string, number>;
  findings: Finding[];
  findings_not_shown: number;
  changes: ReportChange[];
  changes_not_shown: number;
}

const initials = (value: string) => value.split(/\s+/).filter(Boolean).map((part) => `${[...part][0]}***`).join(" ");
const maskEmail = (value: string) => value.replace(/^(.)[^@]*(@.*)?$/u, "$1***$2");
const tail = (value: string) => (value.length > 4 ? `***${value.slice(-2)}` : "***");

const MASKS: Record<string, (value: string) => string> = {
  name: initials,
  email: maskEmail,
  phone: tail,
  address: () => "***",
  city: () => "***",
  postal_code: (v) => `${v.slice(0, 3)} ***`,
  card_code: tail,
};

const PII_SHAPE = /@|(?:\d[\s().+-]*){7}/;

/** Column headings can be a data row when an export lacks its header. */
function maskHeadings(headings: readonly string[], mapped: number): string[] {
  return headings.map((h) => (mapped === 0 || PII_SHAPE.test(h) ? "***" : h));
}

export function buildReport(plan: Plan, options: ReportOptions = {}): Report {
  const max = options.max_detail ?? 200;
  const reveal = options.reveal_pii === true;
  const counts = Object.fromEntries(
    IMPORT_KINDS.map((kind) => [kind, { rows: 0, create: 0, update: 0, unchanged: 0, blocked: 0 }]),
  ) as Report["counts"];
  for (const file of plan.files) counts[file.kind].rows = file.row_count;
  for (const op of plan.operations) counts[op.entity][op.action]++;
  for (const u of plan.unchanged) counts[u.entity].unchanged++;
  for (const b of plan.blocked) counts[b.entity].blocked++;

  const codes: Record<string, number> = {};
  for (const f of plan.findings) codes[f.code] = (codes[f.code] ?? 0) + 1;

  const change = (op: Operation): ReportChange => {
    const fields = changedFields(op.before ?? {}, op.after);
    if (!reveal && op.entity === "customers") {
      for (const [field, value] of Object.entries(fields)) {
        const mask = MASKS[field];
        if (!mask) continue;
        const hide = (v: unknown) => (typeof v === "string" ? mask(v) : v);
        fields[field] = { before: hide(value.before), after: hide(value.after) };
      }
    }
    let key = op.key;
    // Some systems use the email address as the customer id.
    if (!reveal && (op.entity === "customers" || op.entity === "store_credit") && key.includes("@")) {
      key = maskEmail(key);
      for (const name of ["source_id", "customer"]) {
        if (fields[name]) fields[name] = { before: fields[name].before === null ? null : key, after: key };
      }
    }
    return { entity: op.entity, action: op.action, key, line: op.line, fields };
  };

  const personal = (kind: ImportKind | undefined) => kind === "customers" || kind === "store_credit";
  // Errors first, so truncation never hides an error behind warnings.
  const findings = [...plan.findings.filter((f) => f.severity === "error"), ...plan.findings.filter((f) => f.severity === "warning")];

  return {
    plan_id: plan.plan_id,
    preset_caveat: PROFILE_CAVEAT,
    counts,
    errors: plan.error_count,
    warnings: plan.warning_count,
    totals: plan.totals,
    files: plan.files.map((file) => {
      if (reveal || !personal(file.kind)) return file;
      const count = Object.keys(file.mapped).length;
      const mapped = Object.fromEntries(Object.entries(file.mapped).map(([field, h]) => [field, PII_SHAPE.test(h) ? "***" : h]));
      return { ...file, mapped, header: maskHeadings(file.header, count), unmapped: maskHeadings(file.unmapped, count) };
    }),
    codes,
    findings: findings.slice(0, max).map((f) => {
      if (reveal || !personal(f.file) || !f.column || !PII_SHAPE.test(f.column)) return f;
      return { ...f, column: "***" };
    }),
    findings_not_shown: Math.max(0, findings.length - max),
    changes: plan.operations.slice(0, max).map(change),
    changes_not_shown: Math.max(0, plan.operations.length - max),
  };
}

// Cell text reaches a terminal, so control characters are shown rather than sent.
const printable = (text: string) =>
  text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

export function renderReportText(report: Report, locale: MoneyLocale = "en-CA"): string {
  const out: string[] = [
    "Import preview. Nothing has been written.",
    `Plan id: ${report.plan_id}`,
    report.preset_caveat,
    "",
  ];
  for (const file of report.files) {
    const c = report.counts[file.kind];
    out.push(
      `${file.kind} (${file.name}): ${c.rows} rows, ${c.create} create, ${c.update} update, ${c.unchanged} unchanged, ${c.blocked} blocked`,
      `  read as ${file.encoding}, delimiter ${JSON.stringify(file.delimiter)}`,
      `  columns: ${Object.entries(file.mapped).map(([field, header]) => `${field} <- "${header}"`).join(", ") || "none mapped"}`,
    );
    if (file.unmapped.length > 0) out.push(`  not imported: ${file.unmapped.map((h) => `"${h}"`).join(", ")}`);
  }
  const t = report.totals;
  out.push(
    "",
    "Totals from the source rows, to compare with the old system's report:",
    `  units on hand: ${t.units_on_hand}`,
    `  stock value at cost: ${fmtCad(t.stock_value_cents, locale)} (${t.rows_without_cost} rows without a cost)`,
    `  store credit: ${fmtCad(t.store_credit_cents, locale)}`,
    `  rows that could not be counted: ${t.rows_not_counted}`,
    "",
    `${report.errors} errors, ${report.warnings} warnings`,
  );
  for (const [code, n] of Object.entries(report.codes).sort()) out.push(`  ${code}: ${n}`);
  for (const f of report.findings) {
    const where = [f.file, f.line === undefined ? "" : `line ${f.line}`, f.column ? `column "${f.column}"` : ""].filter(Boolean).join(", ");
    out.push(`${f.severity.toUpperCase()} ${where} [${f.code}] ${f.message} Fix: ${f.fix}`);
  }
  if (report.findings_not_shown > 0) out.push(`... ${report.findings_not_shown} more findings not shown`);
  if (report.changes.length > 0) out.push("", "Changes:");
  for (const change of report.changes) {
    const fields = Object.entries(change.fields)
      .filter(([, v]) => change.action === "update" || v.after !== null)
      .map(([name, v]) =>
        change.action === "update" ? `${name}: ${JSON.stringify(v.before)} -> ${JSON.stringify(v.after)}` : `${name}=${JSON.stringify(v.after)}`,
      );
    out.push(`  ${change.action} ${change.entity} ${change.key} (line ${change.line}): ${fields.join("; ")}`);
  }
  if (report.changes_not_shown > 0) out.push(`... ${report.changes_not_shown} more changes not shown`);
  return out.map(printable).join("\n") + "\n";
}

const PLAIN_NUMBER = /^[+-]?\$?\d[\d\s.,]*\$?$/;

/** Stops a spreadsheet from running a cell as a formula. Plain numbers are left alone. */
export function neutralizeFormula(value: string): string {
  return /^[\s\ufeff]*[=+\-@]|^[\t\r]/.test(value) && !PLAIN_NUMBER.test(value) ? `'${value}` : value;
}

/** The rows that would not be imported, with their original values (not masked). */
export function rejectedCsv(plan: Plan): string {
  const headers = new Map(plan.files.map((f) => [f.kind, f.header]));
  // Columns are matched by heading across files; a repeated heading gets its own column.
  const labelled = (header: readonly string[]) => {
    const seen = new Map<string, number>();
    return header.map((h) => {
      const n = (seen.get(h) ?? 0) + 1;
      seen.set(h, n);
      return JSON.stringify([h, n]);
    });
  };
  const columns = [...new Set([...headers.values()].flatMap(labelled))];
  const extra = plan.blocked.reduce((max, b) => Math.max(max, b.raw.length - (headers.get(b.entity)?.length ?? 0)), 0);
  const rows = [["file", "line", "codes", ...columns.map((c) => (JSON.parse(c) as [string])[0]), ...Array.from({ length: extra }, (_, i) => `extra_${i + 1}`)]];
  for (const b of plan.blocked) {
    const header = headers.get(b.entity) ?? [];
    const cells = new Map(labelled(header).map((label, i) => [label, b.raw[i] ?? ""]));
    const overflow = b.raw.slice(header.length);
    rows.push([
      b.entity,
      String(b.line),
      b.codes.join(" "),
      ...columns.map((c) => cells.get(c) ?? ""),
      ...Array.from({ length: extra }, (_, i) => overflow[i] ?? ""),
    ]);
  }
  return writeCsv(rows.map((row) => row.map(neutralizeFormula)));
}
