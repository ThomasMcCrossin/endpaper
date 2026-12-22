// Files coming in, by upload or from a partner's mailbox. The exact bytes are stored before anything
// else can fail, and in the same transaction as what was filed from them.
import type {
  AckObligation, EdiFileDetail, EdiFileSummary, EdiTransactionSummary, FileStatus, Finding, Page, Partner,
} from "@endpaper/admin";
import { acknowledgeGroup, inboundUsageAccepted, MAX_X12_BYTES, stageInterchanges, type StagedFile, type StagedGroup, type StagedTransaction } from "@endpaper/edi";
import { type TenantContext, nowIso } from "../context.ts";
import { cursorId, pageLimit, type PageRequest, putBytes, readBytes, sha256, toPage } from "../db/store.ts";
import { AppError, conflict, notFound } from "../errors.ts";
import { applyDocument, type DocumentInput, recordTransaction } from "./documents.ts";
import { queueAck } from "./outbound.ts";
import { findPartnerByMailbox, getPartner, storeIdentity } from "./partners.ts";
import { openTransport } from "./transports.ts";

export interface IngestInput {
  bytes: Uint8Array;
  filename: string;
  source: "upload" | "transport";
  transport_object_id?: string;
  partner_id?: string;
}
export interface IngestResult { file_id: string; duplicate: boolean; status: FileStatus }

const MAX_POLL_FILES = 25;
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 500);

interface Route { partner: Partner | null; reason: string | null }

/** Who sent a file, or why nobody can be trusted to have. */
function route(ctx: TenantContext, staged: StagedFile, partner_id: string | undefined): Route {
  const held = (reason: string, partner: Partner | null = null): Route => ({ partner, reason });
  const interchanges = staged.groups.map((g) => g.interchange);
  if (!staged.transactions.length)
    return held("This file cannot be read as X12 EDI. Check that it is the right file, or ask the supplier to send it again.");
  // A 997 can report damage inside a group. Damage outside every group may mean part of the file is missing.
  const outside = staged.findings.find((f) => f.severity === "error" && !staged.groups.some(({ group }) => f.offset !== null && f.offset >= group.start && f.offset < group.end));
  if (outside) return held(`This file is damaged or cut short: ${outside.message} Ask the supplier to send it again.`);
  const mailbox = storeIdentity(ctx).mailbox_id;
  const wrong = interchanges.find((ic) => ic.receiver_id !== mailbox);
  if (wrong) return held(`This file is addressed to ${wrong.receiver_id}, not to the store's mailbox ${mailbox}. Check the store SAN, or tell the sender.`);
  if (new Set(interchanges.map((ic) => `${ic.sender_id}/${ic.usage}`)).size > 1)
    return held("This file mixes more than one sender or both test and live data. Ask the supplier to send them separately.");
  const { sender_id, usage } = interchanges[0]!;
  if (usage !== "P" && usage !== "T") return held("This file does not say whether it is test or live data. Ask the supplier to correct it.");
  // Practice partners may mark their replies P, so sandbox takes P too. Production never takes T.
  // The partner a file was collected for wins; otherwise production comes first,
  // unless it is still being set up and has sent nothing to be answered.
  const found = (["production", "sandbox"] as const)
    .filter((environment) => inboundUsageAccepted(environment, usage))
    .map((environment) => findPartnerByMailbox(ctx, sender_id, environment))
    .filter((p) => !!p);
  const partner = found.find((p) => p.id === partner_id) ?? found.find((p) => p.status !== "setup") ?? found[0];
  if (!partner) {
    const kind = usage === "P" ? "live" : "test";
    return held(`No trading partner is set up for ${kind} files from ${sender_id}. Add or update the partner, then process the file again.`);
  }
  if (partner_id && partner_id !== partner.id)
    return held(`This file is from ${partner.name}, not the partner it was received for. Upload it under ${partner.name}.`);
  return { partner, reason: null };
}

/** File every transaction of a routed file and note each 997 owed. Returns the obligation ids. */
function fileDocuments(ctx: TenantContext, file_id: string, partner: Partner, staged: StagedFile, received_at: string): string[] {
  const owed: string[] = [];
  for (const group of staged.groups) {
    for (const tx of group.transactions) fileOne(ctx, inputFor(ctx.id("tx"), file_id, partner, staged, group, tx, received_at));
    const ack = acknowledgeGroup(group);
    if (!ack) continue;
    const id = ctx.id("ack");
    ctx.sql.run(
      `INSERT INTO ack_obligations (id, file_id, partner_id, group_code, group_control, result, accepted, received, body, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'due', ?)`,
      id, file_id, partner.id, ack.group_code, ack.group_control, ack.result, ack.counts.accepted, ack.counts.received, JSON.stringify(ack), received_at,
    );
    owed.push(id);
  }
  return owed;
}

function inputFor(
  transaction_id: string, file_id: string, partner: Partner, staged: StagedFile,
  group: StagedGroup, tx: StagedTransaction, received_at: string,
): DocumentInput {
  const framing = staged.findings.filter((f) => f.offset !== null && f.offset >= tx.transaction.start && f.offset < tx.transaction.end);
  return { transaction_id, file_id, partner, group, staged: tx, framing, received_at };
}

/** One document that cannot be filed is held on its own; its neighbours carry on. */
function fileOne(ctx: TenantContext, input: DocumentInput): void {
  try {
    ctx.sql.tx(() => applyDocument(ctx, input));
  } catch (error) {
    const reason = `This document could not be filed: ${message(error)} Dismiss it, or report the problem.`;
    recordTransaction(ctx, input, { status: "held", hold_reason: reason }, input.staged.po_references[0] ?? input.staged.st02, input.staged.po_references, []);
  }
}

/** Queue the 997s for a partner who gets them automatically. A failure leaves them due. */
async function sendAcks(ctx: TenantContext, partner: Partner | null, owed: readonly string[]): Promise<void> {
  if (!partner?.auto_997 || partner.status !== "active") return;
  for (const id of owed) {
    try {
      await queueAck(ctx, id);
    } catch (error) {
      console.error("997 not queued", id, message(error));
    }
  }
}

export async function ingestFile(ctx: TenantContext, input: IngestInput): Promise<IngestResult> {
  const { bytes } = input;
  if (!bytes.length) throw new AppError(400, "empty_file", "The file is empty.");
  if (bytes.length > MAX_X12_BYTES) throw new AppError(413, "too_large", "The file is larger than 8 MB. Ask the supplier to split it.");
  const digest = await sha256(bytes);
  const existing = ctx.sql.get<{ id: string; status: FileStatus }>("SELECT id, status FROM files WHERE direction = 'inbound' AND sha256 = ?", digest);
  if (existing) return { file_id: existing.id, duplicate: true, status: existing.status };

  const staged = stageInterchanges(bytes);
  const first = staged.groups[0]?.interchange;
  const file_id = ctx.id("file");
  const received_at = nowIso(ctx);
  const store = (partner_id: string | null, status: FileStatus, reason: string | null) => {
    ctx.sql.run(
      `INSERT INTO files (id, direction, partner_id, filename, byte_length, sha256, source, transport_object_id, status, hold_reason,
         sender_id, receiver_id, isa13, findings, received_at)
       VALUES (?, 'inbound', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      file_id, partner_id, input.filename.slice(0, 255), bytes.length, digest, input.source, input.transport_object_id ?? null, status, reason,
      first?.sender_id ?? "", first?.receiver_id ?? "", first?.isa13 ?? "", JSON.stringify(staged.findings), received_at,
    );
    putBytes(ctx.sql, file_id, bytes);
  };

  let done: { status: FileStatus; partner: Partner | null; owed: string[] };
  try {
    done = ctx.sql.tx(() => {
      const { partner, reason } = route(ctx, staged, input.partner_id);
      const status: FileStatus = reason ? "held" : "processed";
      store(partner?.id ?? null, status, reason);
      return { status, partner, owed: reason ? [] : fileDocuments(ctx, file_id, partner!, staged, received_at) };
    });
  } catch (error) {
    ctx.sql.tx(() => store(null, "held", `This file could not be processed: ${message(error)} Try processing it again.`));
    return { file_id, duplicate: false, status: "held" };
  }
  await sendAcks(ctx, done.partner, done.owed);
  return { file_id, duplicate: false, status: done.status };
}

interface FileRow extends EdiFileSummary { findings: string }
const FILE = `SELECT f.id, f.direction, f.partner_id, p.name AS partner_name, f.filename, f.byte_length, f.sha256, f.source, f.status,
  f.hold_reason, f.sender_id, f.receiver_id, f.isa13, f.findings, f.received_at FROM files f LEFT JOIN partners p ON p.id = f.partner_id`;

function fileRow(ctx: TenantContext, id: string): FileRow {
  const row = ctx.sql.get<FileRow>(`${FILE} WHERE f.id = ?`, id);
  if (!row) throw notFound("The file");
  return row;
}

function heldFile(ctx: TenantContext, id: string): FileRow {
  const row = fileRow(ctx, id);
  if (row.direction !== "inbound" || row.status !== "held") throw conflict("not_held", "Only a held file can be processed or dismissed.");
  return row;
}

export async function reprocessFile(ctx: TenantContext, file_id: string): Promise<IngestResult> {
  const done = ctx.sql.tx(() => {
    const row = heldFile(ctx, file_id);
    const staged = stageInterchanges(readBytes(ctx.sql, file_id));
    const { partner, reason } = route(ctx, staged, undefined);
    const status: FileStatus = reason ? "held" : "processed";
    ctx.sql.run("UPDATE files SET partner_id = ?, status = ?, hold_reason = ? WHERE id = ?", partner?.id ?? null, status, reason, file_id);
    return { status, partner, owed: reason ? [] : fileDocuments(ctx, file_id, partner!, staged, row.received_at) };
  });
  await sendAcks(ctx, done.partner, done.owed);
  return { file_id, duplicate: false, status: done.status };
}

export function dismissFile(ctx: TenantContext, file_id: string): void {
  ctx.sql.tx(() => {
    heldFile(ctx, file_id);
    ctx.sql.run("UPDATE files SET status = 'processed' WHERE id = ?", file_id);
  });
}

interface TransactionRow extends Omit<EdiTransactionSummary, "po_numbers" | "findings"> {
  partner_id: string;
  wire_key: string;
  po_numbers: string;
  findings: string;
  received_at: string;
}

function transactionRow(ctx: TenantContext, id: string): TransactionRow {
  const row = ctx.sql.get<TransactionRow>("SELECT * FROM transactions WHERE id = ?", id);
  if (!row) throw notFound("The document");
  return row;
}

function heldTransaction(ctx: TenantContext, id: string): TransactionRow {
  const row = transactionRow(ctx, id);
  if (row.status !== "held") throw conflict("not_held", "Only a held document can be accepted or dismissed.");
  return row;
}

const summary = (row: TransactionRow): EdiTransactionSummary => ({
  id: row.id, file_id: row.file_id, st01: row.st01, st02: row.st02, gs06: row.gs06, status: row.status, hold_reason: row.hold_reason,
  reference: row.reference, po_numbers: JSON.parse(row.po_numbers) as string[], findings: JSON.parse(row.findings) as Finding[],
});

export const getTransaction = (ctx: TenantContext, id: string): EdiTransactionSummary => summary(transactionRow(ctx, id));

/** File a held document after a person has read its findings. Refused changes leave it as it was. */
export function applyHeld(ctx: TenantContext, transaction_id: string): EdiTransactionSummary {
  return ctx.sql.tx(() => {
    const row = heldTransaction(ctx, transaction_id);
    if (!["855", "856", "810"].includes(row.st01))
      throw conflict("cannot_apply", "Only an acknowledgement, shipment notice or invoice can be accepted by hand.");
    const partner = getPartner(ctx, row.partner_id);
    const staged = stageInterchanges(readBytes(ctx.sql, row.file_id));
    const group = staged.groups.find((g) => g.transactions.some((t) => `${partner.id}/${t.key}` === row.wire_key));
    const tx = group?.transactions.find((t) => `${partner.id}/${t.key}` === row.wire_key);
    if (!group || !tx) throw conflict("cannot_apply", "The document could not be found in the stored file.");

    ctx.sql.run("DELETE FROM transactions WHERE id = ?", row.id);
    ctx.sql.run("DELETE FROM transaction_orders WHERE transaction_id = ?", row.id);
    ctx.sql.run("DELETE FROM invoices WHERE transaction_id = ?", row.id);
    const result = applyDocument(ctx, { ...inputFor(row.id, row.file_id, partner, staged, group, tx, row.received_at), accept: true });
    // Throwing rolls the deletes back.
    if (result.status !== "applied") throw conflict("cannot_apply", result.hold_reason ?? "This document cannot be accepted.");
    return getTransaction(ctx, row.id);
  });
}

export function dismissTransaction(ctx: TenantContext, transaction_id: string): void {
  ctx.sql.tx(() => {
    heldTransaction(ctx, transaction_id);
    ctx.sql.run("UPDATE transactions SET status = 'dismissed' WHERE id = ?", transaction_id);
    ctx.sql.run("DELETE FROM invoices WHERE transaction_id = ?", transaction_id);
  });
}

export function waiveObligation(ctx: TenantContext, obligation_id: string): void {
  ctx.sql.tx(() => {
    const row = ctx.sql.get<{ status: string }>("SELECT status FROM ack_obligations WHERE id = ?", obligation_id);
    if (!row) throw notFound("The acknowledgement");
    if (row.status !== "due") throw conflict("not_due", "Only an acknowledgement that is still due can be waived.");
    ctx.sql.run("UPDATE ack_obligations SET status = 'waived' WHERE id = ?", obligation_id);
  });
}

export async function pollPartner(ctx: TenantContext, partner_id: string): Promise<{ fetched: number; duplicates: number; held: number; errors: string[] }> {
  const partner = getPartner(ctx, partner_id);
  if (partner.status !== "active") throw conflict("not_active", "Activate the trading partner before checking its mailbox.");
  if (partner.transport.kind === "manual") {
    // A check left over from when it had a mailbox would come due for ever.
    ctx.sql.run("UPDATE partners SET next_poll_at = NULL WHERE id = ?", partner_id);
    throw conflict("manual_partner", "This partner has no mailbox to check. Upload its files instead.");
  }

  const out = { fetched: 0, duplicates: 0, held: 0, errors: [] as string[] };
  try {
    const transport = await openTransport(ctx, partner);
    const waiting = (await transport.list()).filter((o) => o.direction === "inbound").slice(0, MAX_POLL_FILES);
    for (const object of waiting) {
      try {
        const bytes = await transport.get(object.id);
        const result = await ingestFile(ctx, { bytes, filename: object.filename, source: "transport", transport_object_id: object.id, partner_id });
        out.fetched += 1;
        if (result.duplicate) out.duplicates += 1;
        else if (result.status === "held") out.held += 1;
        // Settled only once stored: a crash before this fetches the file again, which is harmless.
        await transport.settle(object.id, { outcome: result.status === "held" ? "archived" : "accepted" });
      } catch (error) {
        out.errors.push(`${object.filename}: ${message(error)}`);
      }
    }
  } catch (error) {
    out.errors.push(message(error));
  }

  const current = getPartner(ctx, partner_id);
  const next = current.status === "active" && current.poll_minutes
    ? new Date(ctx.now().getTime() + current.poll_minutes * 60_000).toISOString() : null;
  ctx.sql.run(
    "UPDATE partners SET last_polled_at = ?, last_error = ?, next_poll_at = ? WHERE id = ?",
    nowIso(ctx), out.errors.join(" ").slice(0, 1000) || null, next, partner_id,
  );
  return out;
}

export const duePolls = (ctx: TenantContext): string[] =>
  ctx.sql.all<{ id: string }>("SELECT id FROM partners WHERE next_poll_at IS NOT NULL AND next_poll_at <= ?", nowIso(ctx)).map((r) => r.id);

const fileSummary = ({ findings: _findings, ...row }: FileRow): EdiFileSummary => row;

export function listFiles(ctx: TenantContext, request: PageRequest & { direction?: "inbound" | "outbound" } = {}): Page<EdiFileSummary> {
  const limit = pageLimit(request);
  const rows = request.direction
    ? ctx.sql.all<FileRow>(`${FILE} WHERE f.direction = ? AND f.id < ? ORDER BY f.id DESC LIMIT ?`, request.direction, cursorId(request), limit + 1)
    : ctx.sql.all<FileRow>(`${FILE} WHERE f.id < ? ORDER BY f.id DESC LIMIT ?`, cursorId(request), limit + 1);
  return toPage(rows, limit, fileSummary);
}

export function getFile(ctx: TenantContext, file_id: string): EdiFileDetail {
  const row = fileRow(ctx, file_id);
  const transactions = ctx.sql.all<TransactionRow>("SELECT * FROM transactions WHERE file_id = ? ORDER BY id", file_id).map(summary);
  const obligations = ctx.sql.all<AckObligation>(
    "SELECT id, file_id, partner_id, group_code, group_control, result, accepted, received, status, outbound_id, created_at FROM ack_obligations WHERE file_id = ? ORDER BY id",
    file_id,
  );
  return { ...fileSummary(row), findings: JSON.parse(row.findings) as Finding[], transactions, obligations };
}

export function fileBytes(ctx: TenantContext, file_id: string): { filename: string; bytes: Uint8Array } {
  const { filename } = fileRow(ctx, file_id);
  return { filename, bytes: readBytes(ctx.sql, file_id) };
}
