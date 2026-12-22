// The failure and retry queue: everything that is waiting for a person, from indexes that hold only
// open work. Reads are bounded however much history a store has.
import type { AttentionItem, EdiOverview, StoreProfile, TaxSettings } from "@endpaper/admin";
import type { EmailMessage } from "@endpaper/contracts";
import type { TenantContext } from "../context.ts";
import { readSetting } from "../db/store.ts";
import { localInstant, nextDate } from "../local-time.ts";
import { gstRegistered } from "../setup/steps.ts";
import { localDate } from "../setup/tax-preview.ts";
import { getSendHold } from "./holds.ts";
import { listFiles, mailboxDown } from "./inbound.ts";
import { listOutbound } from "./outbound.ts";
import { listPartners } from "./partners.ts";

const EACH = 20;
const ACK_OVERDUE_MS = 24 * 3_600_000;
const REPLY_OVERDUE_MS = 72 * 3_600_000;
const RECENT_MS = 7 * 86_400_000;
/** One or two failed checks are often a passing outage. */
const MAILBOX_CHECKS = 3;

/** The day's progress of the daily email. Kept here because digest.ts imports this module. */
export const DIGEST_KEY = "notify.digest";
export interface DigestState {
  date: string;
  /** The email service that made the attempts. */
  service: string;
  status: "clear" | "sending" | "retry" | "sent" | "failed" | "review";
  attempts: number;
  next_attempt_at: string | null;
  message: EmailMessage | null;
  error: string | null;
}

/** Today's or yesterday's daily email, when it did not get through. */
function digestProblem(ctx: TenantContext): AttentionItem | null {
  const state = readSetting<DigestState>(ctx.sql, DIGEST_KEY);
  if (state?.status !== "failed" && state?.status !== "review") return null;
  const profile = readSetting<StoreProfile>(ctx.sql, "setup.profile");
  if (!profile) return null;
  const today = localDate(ctx.now(), profile.timezone);
  if (state.date !== today && nextDate(state.date) !== today) return null;
  return {
    kind: "digest_failed", title: `The daily email for ${state.date} ${state.status === "failed" ? "was not sent" : "may not have arrived"}`,
    detail: state.error ?? "", ref_id: "", partner_name: null, since: localInstant(state.date, 8, profile.timezone).toISOString(),
  };
}

/** What to check on a sale the till sent with something out of place. */
function flagged(flag: string, receipt: string): { title: string; detail: string } {
  if (flag === "future_dated") return {
    title: `Check the date on ${receipt}`,
    detail: "The till's clock was ahead, so this sale is dated later than it was received. Correct the clock on that till, and have whoever does the books check the day and the tax.",
  };
  return {
    title: `Check the tax on ${receipt}`,
    detail: `${flag === "store_settings" ? "The till went by another province or GST/HST registration than your store has now." : "The till used other tax rates than this version of Endpaper."} Update that till by reopening it online, and have whoever does the books check the tax.`,
  };
}

/** A published store that has not answered about GST/HST sells nothing, and nothing else says so. */
function taxNotSet(ctx: TenantContext): AttentionItem | null {
  const published = readSetting<string>(ctx.sql, "setup.published_at");
  if (!published || gstRegistered(readSetting<TaxSettings>(ctx.sql, "setup.tax")) !== null) return null;
  return {
    kind: "tax_not_set", title: "Your online shop and till are closed", ref_id: "", partner_name: null, since: published,
    detail: "The store has not said whether it is registered for GST/HST, so sales tax cannot be worked out. Saving the sales tax step opens them again.",
  };
}

export function attention(ctx: TenantContext): { items: AttentionItem[]; truncated: boolean } {
  const { sql } = ctx;
  const partners = listPartners(ctx);
  const names = new Map(partners.map((partner) => [partner.id, partner.name]));
  const items: AttentionItem[] = [];
  let truncated = false;
  const take = <R>(rows: R[], map: (row: R) => AttentionItem) => {
    if (rows.length > EACH) truncated = true;
    items.push(...rows.slice(0, EACH).map(map));
  };
  type Sent = { id: string; partner_id: string; filename: string; refs: string; last_error: string | null; ack_status: string; created_at: string; sent_at: string | null; acknowledged_at: string | null };
  const partner = (id: string | null) => (id ? names.get(id) ?? null : null);
  const refs = (row: Sent) => (JSON.parse(row.refs) as string[]).join(", ");
  const closed = taxNotSet(ctx);
  if (closed) items.push(closed);
  const digest = digestProblem(ctx);
  if (digest) items.push(digest);
  take(sql.all<{ command_id: string; receipt_number: string; business_date: string; received_at: string; flag: string }>(
    "SELECT command_id, receipt_number, business_date, received_at, flag FROM sales WHERE flag IS NOT NULL AND received_at >= ? ORDER BY received_at DESC LIMIT ?",
    new Date(ctx.now().getTime() - RECENT_MS).toISOString(), EACH + 1), (row) => ({
    kind: "sale_flagged", ...flagged(row.flag, `receipt ${row.receipt_number} of ${row.business_date}`),
    ref_id: row.command_id, partner_name: null, since: row.received_at,
  }));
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
  take(sql.all<Sent>(
    `SELECT ${columns} FROM outbound WHERE ack_status IN ('errors', 'unreported') AND acknowledged_at >= ? ORDER BY acknowledged_at DESC LIMIT ?`,
    new Date(ctx.now().getTime() - RECENT_MS).toISOString(), EACH + 1), (row) => ({
    kind: "ack_rejected", title: `${refs(row)} was received with problems`, detail: "The supplier's receipt (997) reports errors. Open it to see which.",
    ref_id: row.id, partner_name: partner(row.partner_id), since: row.acknowledged_at ?? row.created_at,
  }));
  take(sql.all<Sent>(
    `SELECT ${columns} FROM outbound WHERE kind = '850' AND status = 'sent' AND ack_status = 'none' AND sent_at < ? ORDER BY sent_at LIMIT ?`,
    new Date(ctx.now().getTime() - ACK_OVERDUE_MS).toISOString(), EACH + 1), (row) => ({
    kind: "ack_overdue", title: `No receipt yet for ${refs(row)}`, detail: "Suppliers usually confirm within a day. Ask whether the order arrived.",
    ref_id: row.id, partner_name: partner(row.partner_id), since: row.sent_at ?? row.created_at,
  }));
  // Only suppliers who send a confirmation or a shipping notice can be late with one. A file with no
  // receipt at all is already listed above.
  const replying = partners.filter((p) => p.documents.includes("855") || p.documents.includes("856")).map((p) => p.id);
  take(sql.all<{ partner_id: string; po_number: string; outbound_id: string; sent_at: string }>(
    `SELECT orders.partner_id, orders.po_number, orders.outbound_id, outbound.sent_at
     FROM json_each(?) CROSS JOIN orders INDEXED BY orders_partner_status ON orders.partner_id = json_each.value AND orders.status = 'sent'
     CROSS JOIN outbound ON outbound.id = orders.outbound_id
     WHERE outbound.status = 'sent' AND outbound.ack_status <> 'none' AND outbound.sent_at < ? ORDER BY orders.id LIMIT ?`,
    JSON.stringify(replying), new Date(ctx.now().getTime() - REPLY_OVERDUE_MS).toISOString(), EACH + 1), (row) => ({
    kind: "reply_overdue", title: `No reply yet to ${row.po_number}`, detail: "It was sent more than three days ago. Ask the supplier when to expect it.",
    ref_id: row.outbound_id, partner_name: partner(row.partner_id), since: row.sent_at,
  }));
  // A paused supplier is not checked, and one who moved to uploads has no mailbox.
  const down = partners.filter((p) => p.status === "active" && p.transport.kind !== "manual").flatMap((p) => {
    const state = mailboxDown(ctx, p.id);
    return state && state.checks >= MAILBOX_CHECKS ? [{ ...state, partner: p }] : [];
  });
  take(down, (row) => ({
    kind: "mailbox_failing", title: `The mailbox failed its last ${row.checks} checks`,
    detail: `Confirmations, shipping notices and invoices may be waiting there. ${row.partner.last_error ?? ""}`.trim(),
    ref_id: row.partner.id, partner_name: row.partner.name, since: row.since,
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
  take(sql.all<{ id: string; partner_id: string; po_number: string; exception_count: number; updated_at: string }>(
    "SELECT id, partner_id, po_number, exception_count, updated_at FROM orders WHERE exception_count > 0 AND status NOT IN ('complete', 'rejected') ORDER BY id DESC LIMIT ?", EACH + 1), (row) => ({
    kind: "order_exceptions", title: `${row.po_number} has ${row.exception_count} ${row.exception_count === 1 ? "difference" : "differences"} to check`,
    detail: "What was confirmed, shipped, billed or counted does not match the order.", ref_id: row.id, partner_name: partner(row.partner_id), since: row.updated_at,
  }));
  // One line for all of them, counted only far enough to say "more than".
  const unclassed = sql.all("SELECT id FROM catalogue_items WHERE tax_class = 'needs_review' ORDER BY id LIMIT ?", EACH + 1).length;
  if (unclassed) items.push({
    kind: "tax_review",
    title: unclassed > EACH ? `More than ${EACH} items need a tax class` : `${unclassed} ${unclassed === 1 ? "item needs" : "items need"} a tax class`,
    detail: "The till and online store leave them out until each has one.", ref_id: "", partner_name: null, since: ctx.now().toISOString(),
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
