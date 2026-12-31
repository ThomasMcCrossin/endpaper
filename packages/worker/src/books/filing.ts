// Filing a day's journal. A filed revision keeps its exact bytes; a correction is the next revision.
import type { JournalDay, JournalNotice, JournalRevision, JournalStatus } from "@endpaper/admin";
import { computePayloadSha256, type PostingBatch } from "@endpaper/contracts";
import { z } from "zod";
import { nowIso, type TenantContext } from "../context.ts";
import { parseInput } from "../edi/partners.ts";
import { AppError, conflict, notFound } from "../errors.ts";
import { drawerDay } from "../pos/drawers.ts";
import { storedValueDay } from "../pos/stored-value.ts";
import { buildJournal, isProvisional, requireDate } from "./journal.ts";
import { clearLateSales, lateDays } from "./late-sales.ts";

const filingSchema = z.strictObject({
  date: z.string({ error: "Choose the day to file." }),
  reason: z.string({ error: "Say why you are filing this day." }).trim().min(1, "Say why you are filing this day.")
    .max(200, "Use 200 characters or fewer.").regex(/^[^\u0000-\u001f\u007f]*$/, "Use one line of plain text."),
  command_id: z.string({ error: "Reload the page and try again." }).regex(/^[A-Za-z0-9_-]{1,80}$/, "Reload the page and try again."),
  confirm_provisional: z.boolean({ error: "Choose yes or no." }).optional(),
  /** The draft the person looked at. Anything else on file by now is not filed. */
  draft_sha256: z.string({ error: "Reload the page and try again." }).regex(/^[0-9a-f]{64}$/, "Reload the page and try again.").optional(),
});

const SELECT = `SELECT f.business_date, f.revision, f.batch_id, f.payload_sha256, f.reason, f.filed_at, f.body,
  n.status AS notice_status, n.at AS notice_at, n.error AS notice_error
  FROM journal_filings f LEFT JOIN journal_notices n ON n.business_date = f.business_date AND n.revision = f.revision`;

interface Row extends Omit<JournalRevision, "status" | "notice"> {
  body: string;
  notice_status: JournalNotice["status"] | null;
  notice_at: string | null;
  notice_error: string | null;
}

const toRevision = ({ body: _body, notice_status, notice_at, notice_error, ...row }: Row): JournalRevision => ({
  ...row,
  status: "filed",
  notice: notice_status === null ? null : { status: notice_status, at: notice_at!, error: notice_error },
});

/** Newest first. */
export function listRevisions(ctx: TenantContext, date: string): JournalRevision[] {
  return ctx.sql.all<Row>(`${SELECT} WHERE f.business_date = ? ORDER BY f.revision DESC`, date).map(toRevision);
}

/** One filed revision, or the latest. Needs no export settings, so filed days stay readable. */
export function readFiled(ctx: TenantContext, date: string, revision: number | null): { filing: JournalRevision; body: string } | null {
  const row = revision === null
    ? ctx.sql.get<Row>(`${SELECT} WHERE f.business_date = ? ORDER BY f.revision DESC LIMIT 1`, date)
    : ctx.sql.get<Row>(`${SELECT} WHERE f.business_date = ? AND f.revision = ?`, date, revision);
  return row ? { filing: toRevision(row), body: row.body } : null;
}

export async function fileJournal(ctx: TenantContext, input: unknown): Promise<{ status: 200 | 201; filing: JournalRevision }> {
  const { date, reason, command_id, confirm_provisional, draft_sha256 } = parseInput(filingSchema, input);
  const replay = () => {
    const stored = ctx.sql.get<{ business_date: string; revision: number; reason: string }>(
      "SELECT business_date, revision, reason FROM journal_filings WHERE command_id = ?", command_id,
    );
    if (!stored) return null;
    if (stored.business_date !== date || stored.reason !== reason) {
      throw conflict("idempotency_conflict", "This form was already used to file something else. Reload the page and try again.");
    }
    return { status: 200 as const, filing: readFiled(ctx, date, stored.revision)!.filing };
  };
  // A repeat is answered first, so it still succeeds after settings or the day have changed.
  const answered = replay();
  if (answered) return answered;

  if (isProvisional(ctx, date) && confirm_provisional !== true) {
    const message = "Today is not over yet. Confirm that you want to file it now; later sales, refunds, cash drawer changes and gift card or store credit corrections will need a new revision.";
    throw new AppError(409, "day_not_over", message, { confirm_provisional: message });
  }
  const { batch, sale_count, refund_count, drawer, stored_value } = await buildJournal(ctx, date, true);
  if (draft_sha256 !== undefined && draft_sha256 !== await computePayloadSha256({ ...batch, final: false })) {
    throw conflict("amounts_changed", "The amounts changed since you opened this day, so nothing was filed. Check them again, then file.");
  }
  const result = ctx.sql.tx(() => {
    const raced = replay();
    if (raced) return raced;
    // Otherwise a slower filing could store fewer sales or refunds as the newer revision.
    if (
      ctx.sql.get<{ count: number }>("SELECT count(*) AS count FROM sales WHERE business_date = ?", date)!.count !== sale_count
      || ctx.sql.get<{ count: number }>("SELECT count(*) AS count FROM refunds WHERE business_date = ?", date)!.count !== refund_count
    ) {
      throw conflict("sales_arrived", "More sales or refunds arrived while this day was being filed. Check the amounts, then file it again.");
    }
    if (JSON.stringify(drawerDay(ctx, date)) !== JSON.stringify(drawer)) {
      throw conflict("drawer_changed", "A cash drawer changed while this day was being filed. Check the amounts, then file it again.");
    }
    if (JSON.stringify(storedValueDay(ctx, date)) !== JSON.stringify(stored_value)) {
      throw conflict("stored_value_changed", "Stored value changed while this day was being filed. Check the amounts, then file it again.");
    }
    const latest = readFiled(ctx, date, null)?.filing;
    if (latest?.payload_sha256 === batch.payload_sha256) {
      // The rebuilt day is what was filed, so it is no longer to be filed again, as when late changes cancel out.
      // Refused outside the transaction, which would otherwise roll this back.
      clearLateSales(ctx, date);
      return { unchanged: latest.revision };
    }
    // A new id is a new batch to BorealBooks, not a correction, and both would be posted.
    if (latest && latest.batch_id !== batch.batch_id) {
      throw conflict("identity_changed", "This day was filed under a different store identifier or legal entity. Filing it again would count it twice in BorealBooks. Ask your bookkeeper before changing it.");
    }
    const revision = (latest?.revision ?? 0) + 1;
    ctx.sql.run(
      "INSERT INTO journal_filings (business_date, revision, command_id, batch_id, payload_sha256, reason, filed_at, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      date, revision, command_id, batch.batch_id, batch.payload_sha256, reason, nowIso(ctx), JSON.stringify(batch),
    );
    clearLateSales(ctx, date);
    return { status: 201 as const, filing: readFiled(ctx, date, revision)!.filing };
  });
  if ("unchanged" in result) {
    throw conflict("nothing_changed", `Nothing has changed since revision ${result.unchanged}, so there is nothing new to file.`);
  }
  return result;
}

export async function journalDay(ctx: TenantContext, date: string, shown: { draft: boolean; revision: number | null }): Promise<JournalDay> {
  const { batch: draft, sale_count, collected_orders } = await buildJournal(ctx, date, false);
  const revisions = listRevisions(ctx, date);
  const latest = revisions[0];
  // A filed batch differs from the draft only in `final`, which is inside the hash.
  const changed_since_filed = latest !== undefined && latest.payload_sha256 !== await computePayloadSha256({ ...draft, final: true });
  const listed = lateDays(ctx).some((day) => day.date === date);
  const common = {
    date, provisional: isProvisional(ctx, date), revisions, changed_since_filed, sale_count, collected_orders,
    ...(listed && { listed_to_file_again: true }),
  };
  if (shown.draft || (shown.revision === null && !latest)) return { ...common, status: "draft", revision: null, batch: draft };
  const filed = readFiled(ctx, date, shown.revision);
  if (!filed) throw notFound("That revision of the journal");
  return { ...common, status: "filed", revision: filed.filing.revision, batch: JSON.parse(filed.body) as PostingBatch };
}

const CSV_COLUMNS = "business_date,status,revision,batch_id,line_key,role,category,side,debit,credit,memo,tax_kind,jurisdiction,tax_rule,tax_class,tax_base,tax_gross,tax_rebate,tax_collected";

const quoted = (value: string): string => (/[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
/** A spreadsheet would run text that starts like a formula. */
const text = (value: string): string => quoted(/^[=+\-@]/.test(value) ? `'${value}` : value);

function toCsv(batch: PostingBatch, status: JournalStatus, revision: number | null): string {
  const rows = batch.lines.map((line) => [
    ...[batch.business_date, status, String(revision ?? ""), batch.batch_id, line.key, line.role, line.category ?? "", line.side].map(text),
    line.side === "debit" ? line.amount : "",
    line.side === "credit" ? line.amount : "",
    ...[line.memo, line.tax?.tax_kind ?? "", line.tax?.jurisdiction ?? "", line.tax?.rule ?? "", line.tax?.tax_class ?? ""].map(text),
    line.tax?.base ?? "", line.tax?.gross ?? "", line.tax?.rebate ?? "", line.tax?.collected ?? "",
  ].join(","));
  return `${[CSV_COLUMNS, ...rows].join("\r\n")}\r\n`;
}

const badQuery = (message: string): AppError => new AppError(400, "bad_query", message);

function queryDate(url: URL): string {
  const date = url.searchParams.get("date");
  if (!date) throw badQuery("Add the day, such as date=2026-01-31.");
  requireDate(date);
  return date;
}

export async function journalResponse(ctx: TenantContext, url: URL): Promise<Response> {
  const date = queryDate(url);
  const wantsDraft = url.searchParams.has("draft");
  const asked = url.searchParams.get("revision");
  const format = url.searchParams.get("format") ?? "json";
  if (wantsDraft && asked !== null) throw badQuery("Ask for the draft or for a filed revision, not both.");
  if (asked !== null && !/^[1-9]\d{0,5}$/.test(asked)) throw badQuery("A revision is a whole number such as 1.");
  if (format !== "json" && format !== "csv" && format !== "envelope") throw badQuery("The format can be json, csv or envelope.");

  let filing: JournalRevision | null = null;
  let body: string;
  if (wantsDraft) body = JSON.stringify((await buildJournal(ctx, date, false)).batch);
  else {
    const filed = readFiled(ctx, date, asked === null ? null : Number(asked));
    if (!filed) {
      if (asked !== null) throw notFound("That revision of the journal");
      throw new AppError(404, "not_filed", "This day has not been filed. File it first, or add draft=1 to see the draft.");
    }
    ({ filing, body } = filed);
  }
  const batch = JSON.parse(body) as PostingBatch;
  const status: JournalStatus = filing ? "filed" : "draft";
  const revision = filing?.revision ?? null;

  // The default answer is the bare batch, a filed one byte for byte: the receiving ledger rejects unknown
  // fields and hashes the body again, so nothing may be added. Its status is `final`, inside the hash.
  let out = body;
  if (format === "csv") out = toCsv(batch, status, revision);
  if (format === "envelope") {
    const head = { status, revision, filed_at: filing?.filed_at ?? null, reason: filing?.reason ?? null, payload_sha256: batch.payload_sha256 };
    // The stored text is spliced in, so the batch inside is still the filed bytes.
    out = `${JSON.stringify(head).slice(0, -1)},"batch":${body}}`;
  }
  const extension = format === "csv" ? "csv" : "json";
  return new Response(out, {
    headers: {
      "content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="journal-${date}-${revision === null ? "draft" : `r${revision}`}.${extension}"`,
      "x-journal-status": status,
      "x-journal-payload-sha256": batch.payload_sha256,
      "x-journal-batch-id": batch.batch_id,
      ...(revision === null ? {} : { "x-journal-revision": String(revision) }),
    },
  });
}

export function revisionsResponse(ctx: TenantContext, url: URL): { date: string; items: JournalRevision[] } {
  const date = queryDate(url);
  return { date, items: listRevisions(ctx, date) };
}
