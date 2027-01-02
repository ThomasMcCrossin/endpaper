// Files coming in, by upload or from a partner's mailbox. The exact bytes are stored before anything
// else can fail, and in the same transaction as what was filed from them.
import {
  type AckObligation, type EdiFileDetail, type EdiFileSummary, type EdiTransactionSummary, type FileStatus, type Finding, NOT_STORED, type Page, type Partner,
} from "@endpaper/admin";
import { acknowledgeGroup, type EdiTransportObject, inboundUsageAccepted, MAX_X12_BYTES, stageInterchanges, type StagedFile, type StagedGroup, type StagedTransaction } from "@endpaper/edi";
import { type TenantContext, nowIso } from "../context.ts";
import { cursorId, deleteSetting, pageLimit, type PageRequest, putBytes, readBytes, readSetting, sha256, toPage, writeSetting } from "../db/store.ts";
import { AppError, conflict, notFound } from "../errors.ts";
import { applyDocument, type DocumentInput, LaterFiled, recordTransaction } from "./documents.ts";
import { queueAck } from "./outbound.ts";
import { downKey, failedKey, findPartnerByMailbox, getPartner, skippedKey, storeIdentity } from "./partners.ts";
import { CALL_MS, openTransport, TimedOut, within } from "./transports.ts";

export interface IngestInput {
  bytes: Uint8Array;
  filename: string;
  source: "upload" | "transport";
  transport_object_id?: string;
  partner_id?: string;
}
export interface IngestResult { file_id: string; duplicate: boolean; status: FileStatus }

const MAX_POLL_FILES = 25;
const POLL_MS = 120_000;
const UNREADABLE_TRIES = 3;
const MAX_FAILED = 1_000;
const MAX_SKIPPED_SHOWN = 5;
const MAX_DUE_POLLS = 5;
const LATE = "The mailbox did not answer in time. It will be tried again at the next check.";
const TRUNCATED_856_CODES = new Set(["HL_LIMIT", "ITEM_LIMIT", "EVIDENCE_LIMIT"]);
/** A SQLite row holds 2 MB, and a damaged file must still be stored. */
const MAX_FINDINGS_BYTES = 1_000_000;
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 500);

interface Route { partner: Partner | null; reason: string | null }

/** The partners a sender's file could belong to. Practice partners may mark replies P, so sandbox takes P too; production never takes T. */
function sendersOf(ctx: TenantContext, sender_id: string, usage: string): Partner[] {
  return (["production", "sandbox"] as const)
    .filter((environment) => inboundUsageAccepted(environment, usage))
    .map((environment) => findPartnerByMailbox(ctx, sender_id, environment))
    .filter((p) => !!p);
}

/** The findings as stored: the first ones that fit, and a note when the rest did not. */
function findingsJson(findings: readonly Finding[]): string {
  const encoder = new TextEncoder();
  let bytes = 0, kept = 0;
  for (const finding of findings) {
    bytes += encoder.encode(JSON.stringify(finding)).length + 1;
    if (bytes > MAX_FINDINGS_BYTES) break;
    kept += 1;
  }
  if (kept === findings.length) return JSON.stringify(findings);
  const cut: Finding = {
    severity: "warning", code: "FINDINGS_CUT", offset: null,
    message: `Only the first ${kept} of ${findings.length} problems are stored. Ask the sender for a corrected file.`,
  };
  return JSON.stringify([...findings.slice(0, kept), cut]);
}

/**
 * A supplier's live and practice sides share a mailbox and each count their files from 1, so a receipt
 * uploaded by hand can fit a file of either. Every other document names a PO, which only one of them has.
 * Returns the practice side when only it can be meant, or the question when either can.
 */
function whoseReceipt(ctx: TenantContext, staged: StagedFile, found: readonly Partner[]): Partner | string | null {
  const live = found.find((p) => p.environment === "production");
  const practice = found.find((p) => p.environment === "sandbox" && p.transport.kind !== "virtual"); // the built-in one never needs an upload
  if (!live || !practice) return null;
  const sent = (partner: Partner, gs06: number) => ctx.sql.get<{ ack_status: string }>(
    "SELECT ack_status FROM outbound WHERE partner_id = ? AND kind = '850' AND gs06 = ?", partner.id, gs06,
  );
  const fits: number[] = [];
  let either = false;
  for (const { document } of staged.transactions) {
    if (document.type !== "997" || !/^\d{1,9}$/.test(document.value.group_control)) continue;
    const number = Number(document.value.group_control);
    const waiting = sent(practice, number);
    // A file cancelled here may have reached them all the same, so its receipt can still come.
    if (waiting && waiting.ack_status === "none") fits.push(number);
    if (sent(live, number)) either = true;
  }
  if (!fits.length) return null;
  return either
    ? `This receipt answers order file ${fits[0]}, and it may be for ${live.name} (live) or for ${practice.name} (practice). If it is for the practice file, dismiss it. If it is for the live one, process this file again to file it there.`
    : practice;
}

/** Who sent a file, or why nobody can be trusted to have. `told` is what a person read before asking again. */
function route(ctx: TenantContext, staged: StagedFile, partner_id: string | undefined, told: string | null = null): Route {
  const held = (reason: string, partner: Partner | null = null): Route => ({ partner, reason });
  const interchanges = staged.groups.map((g) => g.interchange);
  if (!staged.transactions.length)
    return held("This file cannot be read as X12 EDI. Check that it is the right file, or ask the supplier to send it again.");
  // A 997 can report damage inside a group. Damage outside every group may mean part of the file is missing.
  // A wrong ISA12 is no damage: its groups already carry syntax code 2, so each document is held and a rejecting 997 is owed.
  const outside = staged.findings.find((f) => f.severity === "error" && f.code !== "ISA12" && !staged.groups.some(({ group }) => f.offset !== null && f.offset >= group.start && f.offset < group.end));
  if (outside) return held(`This file is damaged or cut short: ${outside.message} Ask the supplier to send it again.`);
  const mailbox = storeIdentity(ctx).mailbox_id;
  const wrong = interchanges.find((ic) => ic.receiver_id !== mailbox);
  if (wrong) return held(`This file is addressed to ${wrong.receiver_id}, not to the store's mailbox ${mailbox}. Check the store SAN, or tell the sender.`);
  if (new Set(interchanges.map((ic) => `${ic.sender_id}/${ic.usage}`)).size > 1)
    return held("This file mixes more than one sender or both test and live data. Ask the supplier to send them separately.");
  const { sender_id, usage } = interchanges[0]!;
  if (usage !== "P" && usage !== "T") return held("This file does not say whether it is test or live data. Ask the supplier to correct it.");
  // The partner a file was collected for wins. An uploaded file marked live is the live side's when there is
  // one, set up or not. A practice side on its own takes it, because a supplier's test system may mark files
  // live (inboundUsageAccepted). The exception is a receipt that fits no live order file, below. Failing
  // that, production comes first, unless it is still being set up and has sent nothing to be answered.
  const found = sendersOf(ctx, sender_id, usage);
  const uploadedLive = !partner_id && usage === "P" ? found.find((p) => p.environment === "production") : undefined;
  const partner = uploadedLive ?? found.find((p) => p.id === partner_id) ?? found.find((p) => p.status !== "setup") ?? found[0];
  if (!partner) {
    const kind = usage === "P" ? "live" : "test";
    return held(`No trading partner is set up for ${kind} files from ${sender_id}. Add or update the partner, then process the file again.`);
  }
  const whose = partner_id ? null : whoseReceipt(ctx, staged, found);
  if (typeof whose === "string") return whose === told ? { partner: found.find((p) => p.environment === "production")!, reason: null } : held(whose);
  if (whose) return { partner: whose, reason: null };
  if (partner_id && partner_id !== partner.id)
    return held(`This file is from ${partner.name}, not the partner it was collected for. Have it put in ${partner.name}'s own mailbox and check that mailbox, or dismiss it and ask ${partner.name} to send it again.`);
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

/**
 * Whether the first copy of a file came the wrong way and this one did not. Nothing may have been filed
 * from the first. A dismissed file keeps its reason to be held; one that was read has none.
 */
function strayed(ctx: TenantContext, first: { id: string; partner_id: string | null; hold_reason: string | null }, staged: StagedFile, partner_id: string | undefined): boolean {
  const interchange = staged.groups[0]?.interchange;
  const was = first.partner_id;
  if (!interchange || was === (partner_id ?? null)) return false;
  const found = sendersOf(ctx, interchange.sender_id, interchange.usage), senders = found.map((p) => p.id);
  if (partner_id ? !senders.includes(partner_id) : !senders.length) return false;
  if (first.hold_reason !== null) return !(was && senders.includes(was));
  // Read under the supplier's other side, live or practice, which knew none of its orders, not even as
  // drafts. An upload names no side, so it only ever moves a file to the live one, set up or not, as `route`
  // would. A test file has no live sender.
  const toLive = found.some((p) => p.environment === "production" && p.id !== was);
  return (!!partner_id || toLive) && !ctx.sql.get(
    `SELECT t.id FROM transactions t WHERE t.file_id = ? AND (t.status NOT IN ('held', 'dismissed')
       OR EXISTS (SELECT 1 FROM transaction_orders o WHERE o.transaction_id = t.id)
       OR EXISTS (SELECT 1 FROM json_each(t.po_numbers) CROSS JOIN orders ON orders.po_number = json_each.value WHERE orders.partner_id = ?)) LIMIT 1`, first.id, was,
  );
}

export async function ingestFile(ctx: TenantContext, input: IngestInput): Promise<IngestResult> {
  const { bytes } = input;
  if (!bytes.length) throw new AppError(400, "empty_file", "The file is empty.");
  if (bytes.length > MAX_X12_BYTES) throw new AppError(413, "too_large", "The file is larger than 8 MB. Ask the supplier to split it.");
  const digest = await sha256(bytes);
  const existing = ctx.sql.get<{ id: string; status: FileStatus; partner_id: string | null; hold_reason: string | null }>(
    "SELECT id, status, partner_id, hold_reason FROM files WHERE direction = 'inbound' AND sha256 = ?", digest,
  );
  const staged = stageInterchanges(bytes);
  if (existing) {
    const { id, status } = existing;
    if (strayed(ctx, existing, staged, input.partner_id)) return reprocess(ctx, id, { partner_id: input.partner_id });
    return { file_id: id, duplicate: true, status };
  }

  const first = staged.groups[0]?.interchange;
  const file_id = ctx.id("file");
  const received_at = nowIso(ctx);
  // The partner a file was collected for stays on it, held or not.
  const store = (status: FileStatus, reason: string | null, sender: Partner | null = null, findings = findingsJson(staged.findings)) => {
    ctx.sql.run(
      `INSERT INTO files (id, direction, partner_id, filename, byte_length, sha256, source, transport_object_id, status, hold_reason,
         sender_id, receiver_id, isa13, findings, received_at)
       VALUES (?, 'inbound', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      file_id, input.partner_id ?? sender?.id ?? null, input.filename.slice(0, 255), bytes.length, digest, input.source, input.transport_object_id ?? null, status, reason,
      first?.sender_id ?? "", first?.receiver_id ?? "", first?.isa13 ?? "", findings, received_at,
    );
    putBytes(ctx.sql, file_id, bytes);
  };

  let done: { status: FileStatus; partner: Partner | null; owed: string[] };
  try {
    done = ctx.sql.tx(() => {
      const { partner, reason } = route(ctx, staged, input.partner_id);
      const status: FileStatus = reason ? "held" : "processed";
      store(status, reason, partner);
      return { status, partner, owed: reason ? [] : fileDocuments(ctx, file_id, partner!, staged, received_at) };
    });
  } catch (error) {
    ctx.sql.tx(() => store("held", `This file could not be processed: ${message(error)} Try processing it again.`, null, "[]"));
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

export const reprocessFile = (ctx: TenantContext, file_id: string): Promise<IngestResult> => reprocess(ctx, file_id);

/** Read a held file again, under the partner it was collected for. `moved` is where a stray, dismissed or not, has turned up since. */
async function reprocess(ctx: TenantContext, file_id: string, moved?: { partner_id: string | undefined }): Promise<IngestResult> {
  const done = ctx.sql.tx(() => {
    const row = moved ? fileRow(ctx, file_id) : heldFile(ctx, file_id);
    if (row.sha256.startsWith(NOT_STORED))
      throw conflict("not_stored", "The contents of this file were never stored. Ask the supplier to send it again, or dismiss it.");
    const staged = stageInterchanges(readBytes(ctx.sql, file_id));
    const collected = moved ? moved.partner_id : row.partner_id ?? undefined;
    const { partner, reason } = route(ctx, staged, collected, row.hold_reason);
    if (moved) {
      ctx.sql.run("UPDATE transactions SET status = 'dismissed', hold_reason = 'This file was filed again from the right mailbox.' WHERE file_id = ? AND status = 'held'", file_id);
      ctx.sql.run("DELETE FROM invoices WHERE transaction_id IN (SELECT id FROM transactions WHERE file_id = ?)", file_id);
      ctx.sql.run("UPDATE ack_obligations SET status = 'waived' WHERE file_id = ? AND status = 'due'", file_id);
    }
    const status: FileStatus = reason ? "held" : "processed";
    ctx.sql.run("UPDATE files SET partner_id = ?, status = ?, hold_reason = ? WHERE id = ?", collected ?? partner?.id ?? null, status, reason, file_id);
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
  try {
    return ctx.sql.tx(() => fileHeld(ctx, transaction_id));
  } catch (error) {
    if (!(error instanceof LaterFiled)) throw error;
    // Kept on the document, so accepting it again means they have read it.
    ctx.sql.run("UPDATE transactions SET hold_reason = coalesce(hold_reason || ' ', '') || ? WHERE id = ?", error.message, transaction_id);
    throw conflict("newer_filed", error.message);
  }
}

function fileHeld(ctx: TenantContext, transaction_id: string): EdiTransactionSummary {
  const row = heldTransaction(ctx, transaction_id);
  if (!["997", "855", "856", "810"].includes(row.st01))
    throw conflict("cannot_apply", "Only an acknowledgement, shipment notice or invoice can be accepted by hand.");
  const partner = getPartner(ctx, row.partner_id);
  const staged = stageInterchanges(readBytes(ctx.sql, row.file_id));
  // An accepted reuse of a control number carries "\n" + its id after the key.
  const key = row.wire_key.replace(`\n${row.id}`, "");
  const group = staged.groups.find((g) => g.transactions.some((t) => `${partner.id}/${t.key}` === key));
  const tx = group?.transactions.find((t) => `${partner.id}/${t.key}` === key);
  if (!group || !tx) throw conflict("cannot_apply", "The document could not be found in the stored file.");
  if ((tx.document.type === "855" || tx.document.type === "810") && tx.document.value.findings.some((f) => f.code === "TOO_MANY_LINES"))
    throw conflict("cannot_apply", "This document has more than 2,000 lines, so later lines were not read. Ask the supplier to split it into smaller documents.");
  if (tx.document.type === "856" && (!tx.document.value.complete || tx.document.value.findings.some((f) => TRUNCATED_856_CODES.has(f.code))))
    throw conflict("cannot_apply", "This shipment notice was cut off, so later contents were not read. Ask the supplier to split it into smaller shipment notices and send them again.");

  ctx.sql.run("DELETE FROM transactions WHERE id = ?", row.id);
  ctx.sql.run("DELETE FROM transaction_orders WHERE transaction_id = ?", row.id);
  ctx.sql.run("DELETE FROM invoices WHERE transaction_id = ?", row.id);
  const result = applyDocument(ctx, { ...inputFor(row.id, row.file_id, partner, staged, group, tx, row.received_at), accept: true, told: row.hold_reason });
  // Throwing rolls the deletes back.
  if (result.status !== "applied") throw conflict("cannot_apply", result.hold_reason ?? "This document cannot be accepted.");
  return getTransaction(ctx, row.id);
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

/** A file that failed at an earlier check. `tries` counts the checks that found it unreadable. */
export interface FailedFile {
  id: string;
  byte_length: number;
  received_at: string;
  tries: number;
  /** Failed checks of any kind since the file was last read or changed. */
  failures?: number;
  filename?: string;
  error?: string;
  since?: string;
  /** Where the last attempt failed. "settle" = stored; "reject" = set aside unread. Older records have no stage and failed at "collect". */
  stage?: "collect" | "settle" | "reject";
}
export const failedFiles = (ctx: TenantContext, partner_id: string): FailedFile[] => readSetting<FailedFile[]>(ctx.sql, failedKey(partner_id)) ?? [];

/** The latest files a mailbox listed but could not collect, cleared once a check lists none. */
export interface SkippedFiles { count: number; shown: string[]; more: number; since: string }
export const skippedFiles = (ctx: TenantContext, partner_id: string): SkippedFiles | null => readSetting<SkippedFiles>(ctx.sql, skippedKey(partner_id));

/** Consecutive checks of a mailbox that failed, and when the first did. */
export interface MailboxDown { checks: number; since: string }
export const mailboxDown = (ctx: TenantContext, partner_id: string): MailboxDown | null => readSetting<MailboxDown>(ctx.sql, downKey(partner_id));

/** A held row, without bytes, for a file about to be set aside. Returns false when it is on record already. */
function recordSetAside(ctx: TenantContext, partner_id: string, object: EdiTransportObject, byte_length: number, why: string): boolean {
  const marker = NOT_STORED + JSON.stringify([partner_id, object.id, object.byte_length, object.received_at]);
  if (ctx.sql.get("SELECT id FROM files WHERE direction = 'inbound' AND sha256 = ?", marker)) return false;
  const again = byte_length > MAX_X12_BYTES ? "ask the supplier to split it and send it again" : "ask the supplier to send it again";
  ctx.sql.run(
    `INSERT INTO files (id, direction, partner_id, filename, byte_length, sha256, source, transport_object_id, status, hold_reason,
       sender_id, receiver_id, isa13, findings, received_at)
     VALUES (?, 'inbound', ?, ?, ?, ?, 'transport', ?, 'held', ?, '', '', '', '[]', ?)`,
    ctx.id("file"), partner_id, object.filename.slice(0, 255), byte_length, marker, object.id,
    `${why} It was rejected after ${UNREADABLE_TRIES} checks and its contents were not stored. Unless it has arrived whole since, ${again}. Then dismiss this.`, nowIso(ctx),
  );
  return true;
}

export async function pollPartner(ctx: TenantContext, partner_id: string): Promise<{ fetched: number; duplicates: number; held: number; errors: string[] }> {
  const partner = getPartner(ctx, partner_id);
  if (partner.status !== "active") throw conflict("not_active", "Activate the trading partner before checking its mailbox.");
  const key = failedKey(partner_id);
  if (partner.transport.kind === "manual") {
    ctx.sql.run("UPDATE partners SET next_poll_at = NULL WHERE id = ?", partner_id);
    deleteSetting(ctx.sql, key);
    deleteSetting(ctx.sql, skippedKey(partner_id));
    deleteSetting(ctx.sql, downKey(partner_id));
    throw conflict("manual_partner", "This partner has no mailbox to check. Upload its files instead.");
  }
  // Scheduled before connecting, so a check that crashes or hangs does not put this partner first again.
  const next = partner.poll_minutes ? new Date(ctx.now().getTime() + partner.poll_minutes * 60_000).toISOString() : null;
  ctx.sql.run("UPDATE partners SET next_poll_at = ? WHERE id = ?", next, partner_id);

  const out = { fetched: 0, duplicates: 0, held: 0, errors: [] as string[] };
  const ends = Date.now() + POLL_MS;
  let unreached = false, tried = 0, taken = 0;
  let listedOk = false;
  let skippedSummary: SkippedFiles | null = null;
  const call = <T>(run: () => Promise<T>) => within(Math.min(CALL_MS, ends - Date.now()), run, LATE);
  // Oldest attempt first, so that failed files take turns.
  let failed = readSetting<FailedFile[]>(ctx.sql, key) ?? [];
  const save = () => (failed.length ? writeSetting(ctx, key, failed.slice(-MAX_FAILED)) : deleteSetting(ctx.sql, key));
  try {
    const transport = await call(() => openTransport(ctx, partner));
    const skipped: string[] = [];
    let unshown = 0;
    const objects = await call(() => transport.list((filename, reason) => {
      if (skipped.length < MAX_SKIPPED_SHOWN) skipped.push(`${filename.slice(0, 100)}: ${reason.slice(0, 200)}`);
      else unshown += 1;
    }));
    listedOk = true;
    const listed = objects.filter((o) => o.direction === "inbound");
    out.errors.push(...skipped);
    if (unshown) out.errors.push(`${unshown} more files could not be collected. Check the partner's folder.`);
    if (skipped.length || unshown) {
      const before = skippedFiles(ctx, partner_id);
      skippedSummary = {
        count: skipped.length + unshown, shown: skipped, more: unshown, since: before?.since ?? nowIso(ctx),
      } satisfies SkippedFiles;
    }

    // Forget files that have gone or changed; a changed file starts again.
    const byId = new Map(listed.map((o) => [o.id, o]));
    failed = failed.filter((f) => byId.get(f.id)?.byte_length === f.byte_length && byId.get(f.id)?.received_at === f.received_at);
    save();
    const turn = new Map(failed.map((f, i) => [f.id, i]));
    const waiting = [...listed].sort((a, b) => (turn.get(a.id) ?? -1) - (turn.get(b.id) ?? -1)).slice(0, MAX_POLL_FILES);
    for (const object of waiting) {
      if (Date.now() >= ends) {
        out.errors.push("Checking the mailbox took too long. The other files will be collected at the next check.");
        break;
      }
      tried += 1;
      const previous = failed.find((f) => f.id === object.id);
      let tries = previous?.tries ?? 0;
      let failures = previous?.failures ?? 0;
      let since = previous?.since;
      let lastError = previous?.error;
      // Keep "settle" once a file is stored, and "reject" once it is set aside, so a later failed retry never misstates it.
      let stage: NonNullable<FailedFile["stage"]> = previous?.stage === "settle" || previous?.stage === "reject" ? previous.stage : "collect";
      const forget = () => { failed = failed.filter((f) => f.id !== object.id); };
      const note = () => {
        forget();
        failed.push({
          id: object.id, byte_length: object.byte_length, received_at: object.received_at, tries, failures, filename: object.filename,
          ...(since ? { since } : {}), ...(lastError ? { error: lastError } : {}), ...(stage !== "collect" ? { stage } : {}),
        });
        save();
      };
      note(); // before it is read: a file that kills the check must not come first again
      try {
        const bytes = object.byte_length > MAX_X12_BYTES ? null : await call(() => transport.get(object.id));
        if (!bytes?.length || bytes.length > MAX_X12_BYTES) {
          const why = bytes && !bytes.length ? "The file is empty." : "The file is larger than 8 MB.";
          // Never at once: an empty file may still be uploading.
          if (++tries < UNREADABLE_TRIES) throw new Error(`${why} It will be looked at again at the next check.`);
          // Recorded before it is moved away, so it is never gone without a trace.
          if (recordSetAside(ctx, partner_id, object, bytes?.length ?? object.byte_length, why)) out.held += 1;
          taken += 1;
          stage = "reject";
          await call(() => transport.settle(object.id, { outcome: "rejected", note: why }));
          out.errors.push(`${object.filename}: ${why} It was set aside as rejected after ${tries} checks. Ask the supplier to send it again.`);
        } else {
          const result = await ingestFile(ctx, { bytes, filename: object.filename, source: "transport", transport_object_id: object.id, partner_id });
          out.fetched += 1;
          taken += 1;
          if (result.duplicate) out.duplicates += 1;
          else if (result.status === "held") out.held += 1;
          // Settled only once stored: a crash before this fetches the file again, which is harmless.
          stage = "settle";
          await call(() => transport.settle(object.id, { outcome: result.status === "held" ? "archived" : "accepted" }));
        }
        forget();
        save();
      } catch (error) {
        failures += 1;
        since ??= nowIso(ctx);
        lastError = message(error);
        note();
        out.errors.push(`${object.filename}: ${lastError}`);
        if (error instanceof TimedOut) break;
      }
    }
  } catch (error) {
    unreached = true;
    out.errors.push(message(error));
  }

  // next_poll_at is left alone, so a pause or schedule change made during the check stands.
  ctx.sql.tx(() => {
    if (listedOk) {
      if (skippedSummary) writeSetting(ctx, skippedKey(partner_id), skippedSummary);
      else deleteSetting(ctx.sql, skippedKey(partner_id));
    }
    if (unreached || (tried && !taken)) {
      const before = mailboxDown(ctx, partner_id);
      writeSetting(ctx, downKey(partner_id), { checks: (before?.checks ?? 0) + 1, since: before?.since ?? nowIso(ctx) } satisfies MailboxDown);
    } else deleteSetting(ctx.sql, downKey(partner_id));
    ctx.sql.run(
      "UPDATE partners SET last_polled_at = ?, last_error = ? WHERE id = ?",
      nowIso(ctx), out.errors.join(" ").slice(0, 1000) || null, partner_id,
    );
  });
  return out;
}

/** A few at a time, longest overdue first, so a long list of due mailboxes does not hold up the rest of the alarm. The rest stay due. */
export const duePolls = (ctx: TenantContext): string[] =>
  ctx.sql.all<{ id: string }>(
    `SELECT id FROM partners WHERE next_poll_at IS NOT NULL AND next_poll_at <= ? AND json_extract(transport, '$.kind') <> 'manual'
     ORDER BY next_poll_at, id LIMIT ?`,
    nowIso(ctx), MAX_DUE_POLLS,
  ).map((r) => r.id);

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
