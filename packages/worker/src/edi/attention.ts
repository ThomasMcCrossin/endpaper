// The failure and retry queue: everything that is waiting for a person, from indexes that hold only
// open work. Reads are bounded however much history a store has.
import type { AttentionItem, EdiOverview } from "@endpaper/admin";
import type { TenantContext } from "../context.ts";
import { getSendHold } from "./holds.ts";
import { listFiles } from "./inbound.ts";
import { listOutbound } from "./outbound.ts";
import { listPartners } from "./partners.ts";

const EACH = 20;
const ACK_OVERDUE_MS = 24 * 3_600_000;
const RECENT_MS = 7 * 86_400_000;

export function attention(ctx: TenantContext): { items: AttentionItem[]; truncated: boolean } {
  const { sql } = ctx;
  const names = new Map(listPartners(ctx).map((partner) => [partner.id, partner.name]));
  const items: AttentionItem[] = [];
  let truncated = false;
  const take = <R>(rows: R[], map: (row: R) => AttentionItem | null) => {
    if (rows.length > EACH) truncated = true;
    for (const row of rows.slice(0, EACH)) { const item = map(row); if (item) items.push(item); }
  };
  type Sent = { id: string; partner_id: string; filename: string; refs: string; last_error: string | null; ack_status: string; created_at: string; sent_at: string | null; acknowledged_at: string | null };
  const partner = (id: string | null) => (id ? names.get(id) ?? null : null);
  const refs = (row: Sent) => (JSON.parse(row.refs) as string[]).join(", ");
  // Those three statuses share a partial index, which SQLite uses only when its whole condition is repeated.
  const columns = "id, partner_id, filename, refs, last_error, ack_status, created_at, sent_at, acknowledged_at";

  take(sql.all<Sent>(`SELECT ${columns} FROM outbound WHERE status IN ('frozen', 'sending', 'manual', 'failed', 'unknown') AND status = 'unknown' ORDER BY id LIMIT ?`, EACH + 1), (row) => ({
    kind: "send_unknown", title: `${refs(row)} may or may not have arrived`, detail: row.last_error ?? "The connection was lost while sending.",
    ref_id: row.id, partner_name: partner(row.partner_id), since: row.created_at,
  }));
  take(sql.all<Sent>(`SELECT ${columns} FROM outbound WHERE status IN ('frozen', 'sending', 'manual', 'failed', 'unknown') AND status = 'failed' ORDER BY id LIMIT ?`, EACH + 1), (row) => ({
    kind: "send_failed", title: `${refs(row)} was not sent`, detail: row.last_error ?? "Every attempt failed.",
    ref_id: row.id, partner_name: partner(row.partner_id), since: row.created_at,
  }));
  take(sql.all<Sent>(`SELECT ${columns} FROM outbound WHERE status IN ('frozen', 'sending', 'manual', 'failed', 'unknown') AND status = 'manual' ORDER BY id LIMIT ?`, EACH + 1), (row) => ({
    kind: "manual_delivery", title: `Upload ${row.filename} to the supplier`, detail: refs(row),
    ref_id: row.id, partner_name: partner(row.partner_id), since: row.created_at,
  }));
  take(sql.all<{ id: string; partner_id: string; po_number: string; outbound_id: string | null; updated_at: string }>(
    "SELECT id, partner_id, po_number, outbound_id, updated_at FROM orders WHERE status = 'rejected' ORDER BY id LIMIT ?", EACH + 1), (row) => ({
    kind: "ack_rejected", title: `The supplier's system rejected ${row.po_number}`, detail: "Nothing was ordered. Reopen the order, fix it and send it again.",
    ref_id: row.outbound_id ?? row.id, partner_name: partner(row.partner_id), since: row.updated_at,
  }));
  const since = new Date(ctx.now().getTime() - RECENT_MS).toISOString();
  take(sql.all<Sent>(
    `SELECT ${columns} FROM outbound WHERE ack_status IN ('errors', 'partial', 'rejected', 'unreported') ORDER BY id DESC LIMIT ?`, EACH), (row) =>
    row.ack_status === "rejected" || row.ack_status === "partial" || (row.acknowledged_at ?? "") < since ? null : {
      kind: "ack_rejected", title: `${refs(row)} was received with problems`, detail: "The supplier's receipt (997) reports errors. Open it to see which.",
      ref_id: row.id, partner_name: partner(row.partner_id), since: row.acknowledged_at ?? row.created_at,
    });
  take(sql.all<Sent>(
    `SELECT ${columns} FROM outbound WHERE kind = '850' AND status = 'sent' AND ack_status = 'none' AND sent_at < ? ORDER BY sent_at LIMIT ?`,
    new Date(ctx.now().getTime() - ACK_OVERDUE_MS).toISOString(), EACH + 1), (row) => ({
    kind: "ack_overdue", title: `No receipt yet for ${refs(row)}`, detail: "Suppliers usually confirm within a day. Ask whether the order arrived.",
    ref_id: row.id, partner_name: partner(row.partner_id), since: row.sent_at ?? row.created_at,
  }));
  take(sql.all<{ id: string; partner_id: string | null; filename: string; hold_reason: string | null; received_at: string }>(
    "SELECT id, partner_id, filename, hold_reason, received_at FROM files WHERE status = 'held' ORDER BY id LIMIT ?", EACH + 1), (row) => ({
    kind: "file_held", title: `${row.filename} was not processed`, detail: row.hold_reason ?? "", ref_id: row.id, partner_name: partner(row.partner_id), since: row.received_at,
  }));
  take(sql.all<{ id: string; file_id: string; partner_id: string | null; st01: string; reference: string; hold_reason: string | null; received_at: string }>(
    "SELECT id, file_id, partner_id, st01, reference, hold_reason, received_at FROM transactions WHERE status = 'held' ORDER BY id LIMIT ?", EACH + 1), (row) => ({
    kind: "document_held", title: `${row.st01} ${row.reference} needs a decision`.replace("  ", " "), detail: row.hold_reason ?? "",
    ref_id: row.file_id, partner_name: partner(row.partner_id), since: row.received_at,
  }));
  take(sql.all<{ id: string; partner_id: string; group_code: string; group_control: string; created_at: string }>(
    "SELECT id, partner_id, group_code, group_control, created_at FROM ack_obligations WHERE status = 'due' ORDER BY id LIMIT ?", EACH + 1), (row) => ({
    kind: "ack_due", title: `Receipt (997) owed for ${row.group_code} ${row.group_control}`, detail: "The supplier is waiting to hear that this file arrived.",
    ref_id: row.id, partner_name: partner(row.partner_id), since: row.created_at,
  }));
  take(sql.all<{ id: string; partner_id: string; po_number: string; status: string; exception_count: number; updated_at: string }>(
    "SELECT id, partner_id, po_number, status, exception_count, updated_at FROM orders WHERE exception_count > 0 ORDER BY id DESC LIMIT ?", EACH + 1), (row) =>
    row.status === "complete" || row.status === "rejected" ? null : {
      kind: "order_exceptions", title: `${row.po_number} has ${row.exception_count} ${row.exception_count === 1 ? "difference" : "differences"} to check`,
      detail: "What the supplier confirmed, shipped or billed does not match the order.", ref_id: row.id, partner_name: partner(row.partner_id), since: row.updated_at,
    });
  return { items, truncated };
}

export function overview(ctx: TenantContext): EdiOverview {
  const { items, truncated } = attention(ctx);
  return {
    hold: getSendHold(ctx),
    attention: items,
    attention_truncated: truncated,
    partners: listPartners(ctx),
    recent_outbound: listOutbound(ctx, { limit: 8 }).items,
    recent_inbound: listFiles(ctx, { direction: "inbound", limit: 8 }).items,
  };
}
