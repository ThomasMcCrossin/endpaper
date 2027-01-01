// The failure and retry queue: everything that is waiting for a person, from indexes that hold only
// open work. Reads are bounded however much history a store has.
import type { AttentionItem, EdiOverview, OrderStatus, StoreProfile, TaxSettings } from "@endpaper/admin";
import type { EmailMessage } from "@endpaper/contracts";
import { backupAttention } from "../backup.ts";
import { lateDays } from "../books/late-sales.ts";
import type { TenantContext } from "../context.ts";
import { readSetting } from "../db/store.ts";
import { localInstant, nextDate } from "../local-time.ts";
import { gstRegistered } from "../setup/steps.ts";
import { shopOrderAttention } from "../shop/orders.ts";
import { localDate } from "../setup/tax-preview.ts";
import { getSendHold } from "./holds.ts";
import { failedFiles, listFiles, mailboxDown, skippedFiles } from "./inbound.ts";
import { listOutbound } from "./outbound.ts";
import { listPartners } from "./partners.ts";
import { closedCopies, lineProgress, receivedCopies, substitutesToCome } from "./reconcile.ts";

const EACH = 20;
const ACK_OVERDUE_MS = 24 * 3_600_000;
const REPLY_OVERDUE_MS = 72 * 3_600_000;
/** Longer than ground delivery takes anywhere the books are likely to come from. */
const DELIVERY_OVERDUE_MS = 14 * 86_400_000;
const DELIVERY_DROPPED_MS = 90 * 86_400_000;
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
    detail: `${flag === "store_settings" ? "The till went by another province or GST/HST registration (or QST number) than your store has now." : "The till used other tax rates than this version of Endpaper."} Update that till by reopening it online, and have whoever does the books check the tax.`,
  };
}

export interface Undelivered { id: string; partner_id: string; po_number: string; status: OrderStatus; updated_at: string }

/**
 * Orders with nothing new for two weeks where copies the supplier said would come have not been counted or
 * closed short. Copies on backorder have no date to be late for, a bill for more than was counted is already
 * a difference, and a practice supplier sends no books. Still dropped after three months if left unclosed.
 */
export function undeliveredOrders(ctx: TenantContext): Undelivered[] {
  const now = ctx.now().getTime();
  // One statement for all of them, as this runs on every page. A later confirmation can lower an earlier one,
  // so what it finds is then checked against the answer that stands. Closed copies cap what is still expected
  // from the supplier without double-subtracting copies the supplier already left out of its confirmation.
  const rows = ctx.sql.all<Undelivered>(
    `SELECT id, partner_id, po_number, status, updated_at FROM orders INDEXED BY orders_receivable
     WHERE counted = 0 AND status IN ('sent', 'acknowledged', 'shipping', 'invoiced') AND status <> 'sent' AND updated_at < ? AND updated_at >= ?
       AND exceptions NOT LIKE '%"INVOICED_OVER_SHIPPED"%' AND exceptions NOT LIKE '%"INVOICED_NOT_SHIPPED"%' AND exceptions NOT LIKE '%"INVOICED_CLOSED"%'
       AND partner_id NOT IN (SELECT id FROM partners WHERE environment = 'sandbox')
       AND EXISTS (SELECT 1 FROM order_facts f WHERE f.order_id = orders.id AND f.isbn13 IS NOT NULL
         GROUP BY f.isbn13 HAVING min(
           max(sum(f.shipping), sum(f.shipped), sum(f.invoiced)),
           max(0, coalesce((SELECT sum(l.qty) FROM order_lines l WHERE l.order_id = orders.id AND l.isbn13 = f.isbn13)
             - coalesce((SELECT closed FROM order_closed c WHERE c.order_id = orders.id AND c.isbn13 = f.isbn13), 0), 999999999))
         ) > coalesce((SELECT received FROM order_received r WHERE r.order_id = orders.id AND r.isbn13 = f.isbn13), 0))
     ORDER BY id DESC LIMIT ?`,
    new Date(now - DELIVERY_OVERDUE_MS).toISOString(), new Date(now - DELIVERY_DROPPED_MS).toISOString(), 2 * EACH);
  return rows.filter((row) => {
    const received = receivedCopies(ctx, row.id);
    const closed = closedCopies(ctx, row.id);
    const ordered = new Map<string, number>();
    const lines = ctx.sql.all<{ isbn13: string; qty: number }>("SELECT isbn13, qty FROM order_lines WHERE order_id = ?", row.id);
    for (const line of lines) {
      ordered.set(line.isbn13, (ordered.get(line.isbn13) ?? 0) + line.qty);
    }
    const progress = lineProgress(ctx, row.id);
    // A replacement's ISBN is not on the order. It is no longer expected once closing has taken the substitutes off.
    const replacementsClosed = substitutesToCome(lines, progress, received, closed) === 0 && substitutesToCome(lines, progress, received) > 0;
    return [...progress].some(([isbn13, line]) => {
      const qty = ordered.get(isbn13);
      const cap = qty === undefined ? (replacementsClosed ? 0 : Infinity) : Math.max(0, qty - (closed.get(isbn13) ?? 0));
      return Math.min(Math.max(line.acknowledged ?? 0, line.shipped, line.invoiced), cap) > (received.get(isbn13) ?? 0);
    });
  });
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
  const backup = backupAttention(ctx);
  if (backup) items.push(backup);
  const digest = digestProblem(ctx);
  if (digest) items.push(digest);
  const shopAttention = shopOrderAttention(ctx);
  if (shopAttention.truncated) truncated = true;
  items.push(...shopAttention.items);
  take(sql.all<{ command_id: string; receipt_number: string; business_date: string; received_at: string; flag: string }>(
    "SELECT command_id, receipt_number, business_date, received_at, flag FROM sales WHERE flag IS NOT NULL AND received_at >= ? ORDER BY received_at DESC LIMIT ?",
    new Date(ctx.now().getTime() - RECENT_MS).toISOString(), EACH + 1), (row) => ({
    kind: "sale_flagged", ...flagged(row.flag, `receipt ${row.receipt_number} of ${row.business_date}`),
    ref_id: row.command_id, partner_name: null, since: row.received_at,
  }));
  take(lateDays(ctx), ({ date, since, sales, refunds, drawer, stored_value }) => {
    const changed = [stored_value && "gift card or store credit balances", drawer && "a cash drawer"].filter(Boolean).join(" and ");
    return {
      kind: "books_changed",
      title: !sales && !refunds ? `${changed.charAt(0).toUpperCase()}${changed.slice(1)} changed for ${date} after it was filed`
        : !refunds ? `More sales arrived for ${date} after it was filed`
        : sales ? `More sales and refunds arrived for ${date} after it was filed`
        : `Refunds were recorded for ${date} after it was filed`,
      detail: !sales && !refunds ? "The filed journal does not include the change, so check the day and file it again."
        : `${!refunds ? "As when a till was offline. The filed journal is short by them" : "The filed journal does not include them"}${changed ? `, and ${changed} changed too` : ""}, so check the day and file it again.`,
      ref_id: date, partner_name: null, since,
    };
  });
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
  take(undeliveredOrders(ctx), (row) => ({
    kind: "delivery_overdue", title: `Books on ${row.po_number} have not been counted`,
    detail: `The supplier ${row.status === "acknowledged" ? "confirmed them" : row.status === "shipping" ? "said they shipped" : "billed for them"} more than two weeks ago. If they came, count them against the order. If not, ask where they are, and do not pay for them yet.`,
    ref_id: row.id, partner_name: partner(row.partner_id), since: row.updated_at,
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
  // The mailbox-down warning already says checks are failing; no need to repeat it per file.
  const downPartners = new Set(down.map((row) => row.partner.id));
  const reachable = (p: { id: string; status: string; transport: { kind: string } }) =>
    p.status === "active" && p.transport.kind !== "manual" && !downPartners.has(p.id);
  const skipped = partners.filter(reachable).flatMap((p) => {
    const state = skippedFiles(ctx, p.id);
    return state ? [{ ...state, partner: p }] : [];
  });
  take(skipped, (row) => ({
    kind: "mailbox_failing", title: `${row.count} ${row.count === 1 ? "file" : "files"} in the mailbox could not be collected`,
    detail: `${row.shown.join("; ")}${row.more ? `; and ${row.more} more` : ""}`.slice(0, 1000),
    ref_id: row.partner.id, partner_name: row.partner.name, since: row.since,
  }));
  const failing = partners.filter(reachable).flatMap((p) =>
    failedFiles(ctx, p.id)
      .filter((file) => (file.failures ?? 0) >= MAILBOX_CHECKS)
      .map((file) => ({ ...file, partner: p })));
  take(failing, (row) => {
    const name = row.filename ?? row.id;
    const checks = row.failures ?? MAILBOX_CHECKS;
    const cause = row.error ?? row.partner.last_error ?? "";
    if (row.stage === "settle") {
      return {
        kind: "mailbox_failing",
        title: `${name} was collected but could not be moved after ${checks} checks`,
        detail: `The file is stored, so it does not need sending again. Moving it out of the mailbox failed. ${cause}`.trim(),
        ref_id: row.partner.id, partner_name: row.partner.name, since: row.since ?? row.partner.last_polled_at ?? row.partner.created_at,
      };
    }
    if (row.stage === "reject") {
      return {
        kind: "mailbox_failing",
        title: `${name} was rejected but could not be moved after ${checks} checks`,
        detail: `Its contents were not stored. Moving it out of the mailbox failed. ${cause}`.trim(),
        ref_id: row.partner.id, partner_name: row.partner.name, since: row.since ?? row.partner.last_polled_at ?? row.partner.created_at,
      };
    }
    return {
      kind: "mailbox_failing",
      title: `${name} could not be collected after ${checks} checks`,
      detail: `The mailbox check failed on this file. ${cause}`.trim(),
      ref_id: row.partner.id, partner_name: row.partner.name, since: row.since ?? row.partner.last_polled_at ?? row.partner.created_at,
    };
  });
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
    "SELECT id, partner_id, po_number, exception_count, updated_at FROM orders WHERE exception_count > 0 AND status NOT IN ('complete', 'closed', 'rejected') ORDER BY id DESC LIMIT ?", EACH + 1), (row) => ({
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
