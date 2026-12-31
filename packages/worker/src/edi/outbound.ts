// The outbound queue. An interchange's bytes are fixed when frozen and never re-rendered, and a
// send that may have arrived is never repeated without a person saying so.
import type { AckStatus, Environment, OutboundInterchange, OutboundStatus, Page, Partner, StoreProfile } from "@endpaper/admin";
import {
  assertOutbound, build850Body, type FunctionalAckBody, NotSentError, render997, renderX12Group, sentGroups, x12DateTime,
} from "@endpaper/edi";
import { z } from "zod";
import { type TenantContext, nowIso } from "../context.ts";
import { cursorId, deleteSetting, groupCounter, isaCounter, type PageRequest, pageLimit, putBytes, readBytes, readSetting, sha256, takeNumbers, toPage, writeSetting } from "../db/store.ts";
import { AppError, conflict, notFound } from "../errors.ts";
import { getSendHold, refuseIfMayHaveBeenSent, restoresSettled, settleMayHaveBeenSent } from "./holds.ts";
import { edi850Order, orderLines, type PreparedBefore, preparedBefore, readOrderRow } from "./orders.ts";
import { getPartner, parseInput, storeIdentity } from "./partners.ts";
import { CALL_MS, openTransport, TimedOut, within } from "./transports.ts";

const MAX_ORDERS = 50;
const BACKOFF_MINUTES = [1, 5, 15, 60, 240];
const SENDING_TIMEOUT_MS = 5 * 60_000;
/** A send connects, checks, writes and renames, so it gets longer than one call. Must stay below SENDING_TIMEOUT_MS. */
const PUT_MS = 2 * 60_000;
const LATE = "The supplier's server did not answer in time.";

export interface OutboundRow {
  id: string; partner_id: string; kind: "850" | "997"; environment: Environment; file_id: string; filename: string;
  byte_length: number; sha256: string; isa13: number; gs06: number; refs: string; status: OutboundStatus; attempts: number;
  next_attempt_at: string | null; last_error: string | null; ack_status: AckStatus; ack_issues: string; created_at: string;
  sent_at: string | null; acknowledged_at: string | null;
}
type NamedRow = OutboundRow & { partner_name: string };
const NAMED = "SELECT *, (SELECT name FROM partners WHERE partners.id = outbound.partner_id) AS partner_name FROM outbound";

function mapOutbound(ctx: TenantContext, row: NamedRow): OutboundInterchange {
  return {
    id: row.id, partner_id: row.partner_id, partner_name: row.partner_name, kind: row.kind, environment: row.environment,
    file_id: row.file_id, filename: row.filename, byte_length: row.byte_length, sha256: row.sha256, isa13: row.isa13,
    gs06: row.gs06, references: JSON.parse(row.refs) as string[], status: row.status, attempts: row.attempts,
    next_attempt_at: row.next_attempt_at, last_error: row.last_error, ack_status: row.ack_status,
    ack_issues: JSON.parse(row.ack_issues) as string[], created_at: row.created_at, sent_at: row.sent_at,
    acknowledged_at: row.acknowledged_at, may_have_arrived: row.status === "unknown" || mayHaveReached(ctx, row.id),
  };
}

function readRow(ctx: TenantContext, id: string): NamedRow {
  const row = ctx.sql.get<NamedRow>(`${NAMED} WHERE id = ?`, id);
  if (!row) throw notFound("The outbound file");
  return row;
}

export function getOutbound(ctx: TenantContext, id: string): OutboundInterchange {
  return mapOutbound(ctx, readRow(ctx, id));
}

export function listOutbound(ctx: TenantContext, page: PageRequest): Page<OutboundInterchange> {
  const limit = pageLimit(page);
  const rows = ctx.sql.all<NamedRow>(`${NAMED} WHERE id < ? ORDER BY id DESC LIMIT ?`, cursorId(page), limit + 1);
  return toPage(rows, limit, (row) => mapOutbound(ctx, row));
}

// --- Freezing ----------------------------------------------------------------------------------

interface Numbers { isa13: number; gs06: number }

/**
 * After a restore the counters are behind what partners have seen, so no new file may be numbered.
 * Returns how many restores have been settled: a number reserved before one is no good after it.
 */
function requireTrustedNumbers(ctx: TenantContext): number {
  if (getSendHold(ctx)?.reason === "restore")
    throw conflict("restore_hold", "Data was restored, so control numbers cannot be trusted yet. Release the hold first; it asks for each supplier's last number.");
  return restoresSettled(ctx);
}
function requireSameNumbers(ctx: TenantContext, epoch: number): void {
  if (requireTrustedNumbers(ctx) !== epoch) throw changed();
}
const changed = () => conflict("changed", "The orders, supplier or control numbers changed while the file was being prepared. Try again.");

/** Taken in their own transaction before rendering. A number lost to a failure is never reused. */
function reserveNumbers(ctx: TenantContext, partnerId: string, count: number): Numbers[] {
  return ctx.sql.tx(() => {
    const isa13 = takeNumbers(ctx.sql, isaCounter(partnerId), count);
    const gs06 = takeNumbers(ctx.sql, groupCounter(partnerId), count);
    return Array.from({ length: count }, (_, i) => ({ isa13: isa13 + i, gs06: gs06 + i }));
  });
}

interface Rendered extends Numbers {
  kind: "850" | "997";
  text: string;
  refs: string[];
  orders: { id: string; st02: string }[];
}

function envelope(store: StoreProfile, partner: Partner, numbers: Numbers, at: Date) {
  return {
    sender_id: store.mailbox_id, receiver_id: partner.mailbox_id, ...numbers,
    usage: partner.environment === "production" ? "P" as const : "T" as const, ...x12DateTime(at),
  };
}

/** Turn renderer and capability failures into a message the person freezing can act on. */
function checked<T>(build: () => T): T {
  try {
    return build();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(422, "invalid", `The file could not be prepared: ${reasonOf(error)}`);
  }
}

function assertFits(bytes: Uint8Array, partner: Partner): void {
  checked(() => assertOutbound(bytes, {
    supportsMultiSt: partner.supports_multi_st, supportedDocuments: partner.documents, environment: partner.environment,
  }));
}

/** Store one rendered interchange. Call inside a transaction. */
function insert(
  ctx: TenantContext, partner: Partner, item: Rendered, bytes: Uint8Array, hash: string, status: "frozen" | "queued" | "manual",
): string {
  const id = ctx.id("out");
  const fileId = ctx.id("file");
  const at = nowIso(ctx);
  const group = sentGroups(bytes)[0]!;
  const isa = String(item.isa13).padStart(9, "0");
  // The environment letter keeps sandbox and production names apart on a shared server.
  const filename = `${item.kind}-${group.sender_id}-${group.receiver_id}-${partner.environment === "production" ? "P" : "T"}${isa}.edi`;
  ctx.sql.run(
    `INSERT INTO files (id, direction, partner_id, filename, byte_length, sha256, source, status, sender_id, receiver_id, isa13, findings, received_at)
     VALUES (?, 'outbound', ?, ?, ?, ?, 'generated', 'outbound', ?, ?, ?, '[]', ?)`,
    fileId, partner.id, filename, bytes.length, hash, group.sender_id, group.receiver_id, isa, at,
  );
  putBytes(ctx.sql, fileId, bytes);
  ctx.sql.run(
    `INSERT INTO outbound (id, partner_id, kind, environment, file_id, filename, byte_length, sha256, isa13, gs06, refs, sent_group, status, next_attempt_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, partner.id, item.kind, partner.environment, fileId, filename, bytes.length, hash, item.isa13, item.gs06,
    JSON.stringify(item.refs), JSON.stringify(group), status, status === "queued" ? at : null, at,
  );
  return id;
}

const freezeSchema = z.object({
  partner_id: z.string({ error: "Choose a trading partner." }),
  order_ids: z.array(z.string(), { error: "Choose the orders to send." })
    .min(1, "Choose the orders to send.").max(MAX_ORDERS, `Choose at most ${MAX_ORDERS} orders at a time.`)
    .refine((ids) => new Set(ids).size === ids.length, "An order is listed twice."),
  confirm_not_received: z.boolean({ error: "Choose yes or no." }).default(false),
});

function draftsOf(ctx: TenantContext, partnerId: string, ids: string[]) {
  return ids.map((id) => {
    const order = readOrderRow(ctx, id);
    if (order.partner_id !== partnerId) throw conflict("wrong_partner", `PO ${order.po_number} is for another trading partner.`);
    if (order.status !== "draft") throw conflict("order_not_draft", `PO ${order.po_number} has already been prepared for sending.`);
    const sent = readSetting<PreparedBefore>(ctx.sql, preparedBefore(id));
    if (sent)
      throw conflict("prepared_before_restore", `Before data was restored, this order was prepared for ${sent.supplier} as PO ${sent.po_number}, so they may have it. Ask them. If they have it, delete this draft. If not, give it a new PO number, then send it.`);
    return order;
  });
}

export async function freezeOrders(ctx: TenantContext, input: unknown): Promise<OutboundInterchange[]> {
  const { partner_id, order_ids, confirm_not_received } = parseInput(freezeSchema, input);
  const epoch = requireTrustedNumbers(ctx);
  const chosen = draftsOf(ctx, partner_id, order_ids);
  if (!confirm_not_received) refuseIfMayHaveBeenSent(ctx, chosen);
  storeIdentity(ctx);
  const multi = getPartner(ctx, partner_id).supports_multi_st;
  const batches = multi ? [order_ids] : order_ids.map((id) => [id]);
  const numbers = reserveNumbers(ctx, partner_id, batches.length);
  const at = ctx.now();

  // Synchronous, so it can be run again inside the final transaction and compared.
  const build = () => {
    const partner = getPartner(ctx, partner_id);
    const store = storeIdentity(ctx);
    const items = batches.map((ids, batch): Rendered => {
      const orders = draftsOf(ctx, partner_id, ids);
      const transactions = orders.map((order, i) => ({
        st01: "850", st02: String(i + 1).padStart(4, "0"),
        body: checked(() => build850Body(edi850Order(order, orderLines(ctx, order.id), store.san, partner))),
      }));
      return {
        ...numbers[batch]!,
        kind: "850",
        text: checked(() => renderX12Group({ ...envelope(store, partner, numbers[batch]!, at), qualifier: partner.qualifier, functional_id: "PO", transactions })),
        refs: orders.map((order) => order.po_number),
        orders: orders.map((order, i) => ({ id: order.id, st02: transactions[i]!.st02 })),
      };
    });
    return { partner, items };
  };

  const prepared = build();
  const files: { bytes: Uint8Array; hash: string }[] = [];
  for (const item of prepared.items) {
    const bytes = new TextEncoder().encode(item.text);
    assertFits(bytes, prepared.partner);
    files.push({ bytes, hash: await sha256(bytes) });
  }

  const ids = ctx.sql.tx(() => {
    requireSameNumbers(ctx, epoch);
    const { partner, items } = build();
    if (items.some((item, i) => item.text !== prepared.items[i]!.text)) throw changed();
    if (!confirm_not_received) refuseIfMayHaveBeenSent(ctx, draftsOf(ctx, partner_id, order_ids));
    settleMayHaveBeenSent(ctx, order_ids);
    return items.map((item, i) => {
      assertFits(files[i]!.bytes, partner);
      const id = insert(ctx, partner, item, files[i]!.bytes, files[i]!.hash, "frozen");
      for (const order of item.orders)
        ctx.sql.run("UPDATE orders SET status = 'frozen', outbound_id = ?, st02 = ?, updated_at = ? WHERE id = ?", id, order.st02, nowIso(ctx), order.id);
      return id;
    });
  });
  return ids.map((id) => getOutbound(ctx, id));
}

// --- 997 ---------------------------------------------------------------------------------------

interface ObligationRow { partner_id: string; group_code: string; group_control: string; body: string; status: string }

function dueObligation(ctx: TenantContext, id: string): { obligation: ObligationRow; partner: Partner } {
  const obligation = ctx.sql.get<ObligationRow>("SELECT partner_id, group_code, group_control, body, status FROM ack_obligations WHERE id = ?", id);
  if (!obligation) throw notFound("The acknowledgement");
  if (obligation.status !== "due") throw conflict("ack_not_due", "This acknowledgement is no longer waiting to be sent.");
  const partner = getPartner(ctx, obligation.partner_id);
  requireActive(partner);
  return { obligation, partner };
}

export async function queueAck(ctx: TenantContext, obligationId: string): Promise<OutboundInterchange> {
  const epoch = requireTrustedNumbers(ctx);
  storeIdentity(ctx);
  const [numbers] = reserveNumbers(ctx, dueObligation(ctx, obligationId).partner.id, 1);
  const at = ctx.now();
  const build = () => {
    const { obligation, partner } = dueObligation(ctx, obligationId);
    const item: Rendered = {
      ...numbers!,
      kind: "997",
      text: checked(() => render997(
        { ...envelope(storeIdentity(ctx), partner, numbers!, at), qualifier: partner.qualifier, st02: "0001" }, JSON.parse(obligation.body) as FunctionalAckBody,
      )),
      refs: [`${obligation.group_code} ${obligation.group_control}`],
      orders: [],
    };
    return { partner, item };
  };
  const prepared = build();
  const bytes = new TextEncoder().encode(prepared.item.text);
  assertFits(bytes, prepared.partner);
  const hash = await sha256(bytes);
  const id = ctx.sql.tx(() => {
    requireSameNumbers(ctx, epoch);
    const { partner, item } = build();
    if (item.text !== prepared.item.text) throw changed();
    assertFits(bytes, partner);
    const out = insert(ctx, partner, item, bytes, hash, partner.transport.kind === "manual" ? "manual" : "queued");
    ctx.sql.run("UPDATE ack_obligations SET status = 'queued', outbound_id = ? WHERE id = ?", out, obligationId);
    return out;
  });
  return getOutbound(ctx, id);
}

// --- What a person does with a queued file -----------------------------------------------------

/** Set while an earlier try of this file may have reached the partner, whatever its status is now. */
const doubtKey = (id: string): string => `edi.may_have_arrived:${id}`;
export const mayHaveReached = (ctx: TenantContext, id: string): boolean => readSetting(ctx.sql, doubtKey(id)) !== null;
export const noteMayHaveReached = (ctx: TenantContext, id: string): void => writeSetting(ctx, doubtKey(id), true);
const settleDoubt = (ctx: TenantContext, id: string): void => deleteSetting(ctx.sql, doubtKey(id));

function requireActive(partner: Partner): void {
  if (partner.status === "active") return;
  const what = partner.status === "paused" ? "is paused. Resume this supplier" : "is not switched on yet. Switch this supplier on";
  throw conflict("partner_not_active", `${partner.name} ${what} under Suppliers, then send.`);
}

function requireStatus(row: NamedRow, allowed: OutboundStatus[], action: string): void {
  if (!allowed.includes(row.status)) throw conflict("wrong_status", `This file is ${row.status}, so it cannot be ${action}.`);
}

/** A file moved by hand has no later check, so after a restore it waits for the hold to be released. */
function requireNoRestore(ctx: TenantContext): void {
  if (getSendHold(ctx)?.reason === "restore")
    throw conflict("restore_hold", "Data was restored, so this supplier may already have this file. The owner must release the hold first.");
}

/** Put a file back in line, or hand it to a person when the partner's files are moved by hand. */
function enqueue(ctx: TenantContext, row: NamedRow): void {
  const partner = getPartner(ctx, row.partner_id);
  requireActive(partner);
  const manual = partner.transport.kind === "manual";
  if (manual) requireNoRestore(ctx);
  ctx.sql.run(
    "UPDATE outbound SET status = ?, next_attempt_at = ?, attempts = 0, last_error = NULL WHERE id = ?",
    manual ? "manual" : "queued", manual ? null : nowIso(ctx), row.id,
  );
}

/** Run one checked state change and return the file as it now is. */
function change(ctx: TenantContext, id: string, apply: (row: NamedRow) => void): OutboundInterchange {
  ctx.sql.tx(() => apply(readRow(ctx, id)));
  return getOutbound(ctx, id);
}

export function releaseOutbound(ctx: TenantContext, id: string): OutboundInterchange {
  return change(ctx, id, (row) => {
    requireStatus(row, ["frozen"], "released");
    enqueue(ctx, row);
  });
}

export function retryOutbound(ctx: TenantContext, id: string): OutboundInterchange {
  return change(ctx, id, (row) => {
    requireStatus(row, ["failed"], "retried");
    enqueue(ctx, row);
  });
}

export function resolveUnknown(ctx: TenantContext, id: string, resolution: unknown, input: unknown = {}): OutboundInterchange {
  const choice = parseInput(z.enum(["delivered", "resend"], { error: "Choose delivered or send again." }), resolution);
  const { confirm_not_received } = parseInput(confirmSchema, input);
  return change(ctx, id, (row) => {
    requireStatus(row, ["unknown"], "resolved");
    if (choice === "delivered") markSent(ctx, id);
    else {
      // After a restore its orders may also have gone in a file this store has lost.
      const orders = ctx.sql.all<{ id: string; po_number: string }>("SELECT id, po_number FROM orders WHERE outbound_id = ?", id);
      if (confirm_not_received) settleMayHaveBeenSent(ctx, orders.map((order) => order.id));
      else refuseIfMayHaveBeenSent(ctx, orders);
      noteMayHaveReached(ctx, id); // sending again does not say the earlier copy never arrived
      enqueue(ctx, row); // same bytes, same control numbers
    }
  });
}

export function markDelivered(ctx: TenantContext, id: string): OutboundInterchange {
  return change(ctx, id, (row) => {
    // A file waiting to go again may turn out to be with them already.
    requireStatus(row, mayHaveReached(ctx, id) ? ["manual", "queued"] : ["manual"], "marked delivered");
    requireNoRestore(ctx);
    markSent(ctx, id);
  });
}

const confirmSchema = z.object({ confirm_not_received: z.boolean({ error: "Choose yes or no." }).default(false) });

export function cancelOutbound(ctx: TenantContext, id: string, input: unknown = {}): OutboundInterchange {
  const { confirm_not_received } = parseInput(confirmSchema, input);
  return change(ctx, id, (row) => {
    requireStatus(row, ["frozen", "queued", "manual", "failed"], "cancelled");
    requireNoRestore(ctx); // it may have gone after the backup, and a cancelled file is never asked about
    if (mayHaveReached(ctx, id) && !confirm_not_received) throw conflict("may_have_arrived",
      `${row.partner_name} may already have this file. Ask them. If they have it, mark it delivered. If they do not, cancel it again and confirm they have not received it.`);
    settleDoubt(ctx, id);
    ctx.sql.run("UPDATE outbound SET status = 'cancelled', next_attempt_at = NULL WHERE id = ?", id);
    ctx.sql.run(
      "UPDATE orders SET status = 'draft', outbound_id = NULL, st02 = NULL, ack_result = NULL, updated_at = ? WHERE outbound_id = ?",
      nowIso(ctx), id,
    );
    ctx.sql.run("UPDATE ack_obligations SET status = 'due', outbound_id = NULL WHERE outbound_id = ? AND status = 'queued'", id);
  });
}

/** The partner has it. Call inside a transaction. */
function markSent(ctx: TenantContext, id: string): void {
  const at = nowIso(ctx);
  settleDoubt(ctx, id);
  ctx.sql.run("UPDATE outbound SET status = 'sent', sent_at = ?, next_attempt_at = NULL, last_error = NULL WHERE id = ?", at, id);
  ctx.sql.run("UPDATE orders SET status = 'sent', updated_at = ? WHERE outbound_id = ? AND status = 'frozen'", at, id);
  ctx.sql.run("UPDATE ack_obligations SET status = 'sent' WHERE outbound_id = ? AND status = 'queued'", id);
}

/** A document from the partner proves this file arrived. */
export function markOutboundDelivered(ctx: TenantContext, id: string): void {
  ctx.sql.tx(() => {
    const row = ctx.sql.get<{ status: OutboundStatus }>("SELECT status FROM outbound WHERE id = ?", id);
    if (row && row.status !== "sent" && row.status !== "cancelled") markSent(ctx, id);
  });
}

// --- Sending -----------------------------------------------------------------------------------

export interface FlushResult { sent: number; retried: number; failed: number; unknown: number }

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 400);
const mayHaveArrived = (reason: string): string =>
  `${reason} The partner may have this file. Ask them, then mark it delivered or send it again.`;

/** Rows stuck in `sending` were interrupted between the send and recording its result. */
function sweepInterrupted(ctx: TenantContext): number {
  const before = new Date(ctx.now().getTime() - SENDING_TIMEOUT_MS).toISOString();
  return ctx.sql.tx(() => {
    // The IN list repeats the partial index's WHERE, so only open rows are read.
    const swept = ctx.sql.all<{ id: string }>(
      `UPDATE outbound SET status = 'unknown', next_attempt_at = NULL, last_error = ?
       WHERE status IN ('frozen', 'sending', 'manual', 'failed', 'unknown') AND status = 'sending' AND next_attempt_at <= ? RETURNING id`,
      mayHaveArrived("The send was interrupted."), before,
    );
    for (const { id } of swept) noteMayHaveReached(ctx, id);
    return swept.length;
  });
}

/** A hold, or a store that is suspended or closed, stops every send. */
function sendingStopped(ctx: TenantContext): boolean {
  return getSendHold(ctx) !== null || (readSetting<{ status: string }>(ctx.sql, "tenant")?.status ?? "active") !== "active";
}

/** Take the next due file, so no other request can send it too. */
function claim(ctx: TenantContext): NamedRow | null {
  return ctx.sql.tx(() => {
    for (;;) {
      if (sendingStopped(ctx)) return null;
      const due = ctx.sql.get<{ id: string }>(
        "SELECT id FROM outbound WHERE status = 'queued' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT 1", nowIso(ctx),
      );
      if (!due) return null;
      const row = readRow(ctx, due.id);
      if (getPartner(ctx, row.partner_id).status !== "active") {
        ctx.sql.run("UPDATE outbound SET next_attempt_at = NULL WHERE id = ?", row.id);
        continue;
      }
      ctx.sql.run("UPDATE outbound SET status = 'sending', next_attempt_at = ?, attempts = attempts + 1 WHERE id = ?", nowIso(ctx), row.id);
      return readRow(ctx, row.id);
    }
  });
}

const sameClaim = (row: NamedRow, claimed: NamedRow): boolean =>
  row.status === "sending" && row.attempts === claimed.attempts && row.next_attempt_at === claimed.next_attempt_at;

/** The settings a transport is opened with. */
const exchange = (partner: Partner): string => JSON.stringify([partner.transport, partner.documents, partner.supports_multi_st]);

/**
 * Opening a transport waits, and a hold, a pause or an edit may have come in meanwhile. Unless the
 * file may still go exactly as claimed, put it back without using up an attempt.
 */
function mayStillGo(ctx: TenantContext, claimed: NamedRow, partner: Partner): boolean {
  return ctx.sql.tx(() => {
    if (!sameClaim(readRow(ctx, claimed.id), claimed)) return false;
    const current = getPartner(ctx, claimed.partner_id);
    const active = current.status === "active", manual = current.transport.kind === "manual";
    if (active && !sendingStopped(ctx) && exchange(current) === exchange(partner)) return true;
    ctx.sql.run(
      "UPDATE outbound SET status = ?, next_attempt_at = ?, attempts = attempts - 1 WHERE id = ?",
      manual ? "manual" : "queued", manual || !active ? null : nowIso(ctx), claimed.id,
    );
    return false;
  });
}

/** Read the stored bytes and hand them to the partner's transport. False when the file may no longer go. */
async function transmit(ctx: TenantContext, row: NamedRow): Promise<boolean> {
  const partner = getPartner(ctx, row.partner_id);
  let transport;
  let payload;
  try {
    payload = readBytes(ctx.sql, row.file_id);
    transport = await within(CALL_MS, () => openTransport(ctx, partner), LATE);
  } catch (error) {
    throw new NotSentError(reasonOf(error));
  }
  // mayStillGo puts the file back when it says no, so it is never asked again after that.
  let stopped = false;
  const mayGo = (): boolean => !stopped && !(stopped = !mayStillGo(ctx, row, partner));
  if (!mayGo()) return false;
  try {
    // Once this gives up the claim is settled, so mayGo stops a late send that has not finished.
    await within(PUT_MS, () => {
      // It may still arrive after that, so a restore goes on waiting for it.
      const job = ctx.id("put");
      ctx.running.add(job);
      return transport.put({ filename: row.filename, payload, mayGo }).finally(() => ctx.running.delete(job));
    }, LATE);
  } catch (error) {
    if (stopped) return false;
    throw error;
  }
  return true;
}

function record(ctx: TenantContext, claimed: NamedRow, outcome: { error: unknown } | null): keyof FlushResult | null {
  return ctx.sql.tx(() => {
    const row = readRow(ctx, claimed.id);
    if (!outcome) {
      // Success is proof, even if the row was meanwhile given up as unknown or queued to go again.
      markOutboundDelivered(ctx, row.id);
      return "sent";
    }
    // Something else settled this claim while the send was running; leave its answer.
    if (!sameClaim(row, claimed)) return null;
    if (!(outcome.error instanceof NotSentError)) {
      noteMayHaveReached(ctx, row.id);
      ctx.sql.run(
        "UPDATE outbound SET status = 'unknown', next_attempt_at = NULL, last_error = ? WHERE id = ?",
        mayHaveArrived(`The send failed: ${reasonOf(outcome.error)}`), row.id,
      );
      return "unknown";
    }
    const partner = getPartner(ctx, row.partner_id);
    if (partner.transport.kind === "manual") { // switched while the send was running
      ctx.sql.run("UPDATE outbound SET status = 'manual', next_attempt_at = NULL, attempts = 0, last_error = NULL WHERE id = ?", row.id);
      return null;
    }
    const wait = BACKOFF_MINUTES[row.attempts - 1];
    const active = partner.status === "active";
    // "failed" says it certainly did not arrive, which an earlier try may have.
    const spent = mayHaveReached(ctx, row.id) ? "unknown" : "failed";
    ctx.sql.run(
      "UPDATE outbound SET status = ?, next_attempt_at = ?, last_error = ? WHERE id = ?",
      wait === undefined ? spent : "queued",
      wait === undefined || !active ? null : new Date(ctx.now().getTime() + wait * 60_000).toISOString(),
      wait === undefined && spent === "unknown" ? mayHaveArrived(reasonOf(outcome.error)) : reasonOf(outcome.error), row.id,
    );
    return wait === undefined ? spent : "retried";
  });
}

export async function flushOutbound(ctx: TenantContext, limit = 10): Promise<FlushResult> {
  const result: FlushResult = { sent: 0, retried: 0, failed: 0, unknown: 0 };
  result.unknown = sweepInterrupted(ctx); // sends nothing, so a hold does not stop it
  if (sendingStopped(ctx)) return result;
  for (let i = 0; i < limit; i += 1) {
    const row = claim(ctx);
    if (!row) break;
    // However long it takes, a restore waits for it: a file that arrives afterwards would be unknown here.
    // Each send has its own name, since a file given up as unknown can be sent again while the first try still runs.
    const job = ctx.id("send");
    ctx.running.add(job);
    try {
      let outcome: { error: unknown } | null = null;
      try {
        if (!await transmit(ctx, row)) continue;
      } catch (error) {
        outcome = { error };
      }
      const kind = record(ctx, row, outcome);
      if (kind) result[kind] += 1;
      // The rest are still due, and the next wake is a fresh start for them.
      if (outcome?.error instanceof TimedOut || (outcome?.error as { timedOut?: boolean } | null)?.timedOut) break;
    } finally {
      ctx.running.delete(job);
    }
  }
  return result;
}

/** When the object next needs to wake: a due send, a stuck send to give up on, or a mailbox check. */
export function nextWake(ctx: TenantContext): string | null {
  const times: string[] = [];
  // Under a hold nothing queued is sent, so waking for it would only loop.
  if (!getSendHold(ctx)) {
    const queued = ctx.sql.get<{ at: string }>(
      "SELECT next_attempt_at AS at FROM outbound WHERE status = 'queued' AND next_attempt_at IS NOT NULL ORDER BY next_attempt_at LIMIT 1",
    );
    if (queued) times.push(queued.at);
  }
  // Swept even under a hold, and no longer "sending" afterwards, so this wakes once.
  const sending = ctx.sql.get<{ at: string | null }>(
    "SELECT min(next_attempt_at) AS at FROM outbound WHERE status IN ('frozen', 'sending', 'manual', 'failed', 'unknown') AND status = 'sending'",
  );
  if (sending?.at) times.push(new Date(Date.parse(sending.at) + SENDING_TIMEOUT_MS).toISOString());
  // Files moved by hand are never collected, so their check times are no reason to wake.
  const poll = ctx.sql.get<{ at: string }>(
    "SELECT next_poll_at AS at FROM partners WHERE next_poll_at IS NOT NULL AND json_extract(transport, '$.kind') <> 'manual' ORDER BY next_poll_at LIMIT 1",
  );
  if (poll) times.push(poll.at);
  return times.sort()[0] ?? null;
}
