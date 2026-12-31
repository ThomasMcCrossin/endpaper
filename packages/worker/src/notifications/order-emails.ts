// Online order emails: order received (shopper), new online order (shop), and ready for pickup (shopper).
// Queued synchronously in the order transaction so an email failure never refuses or delays an order.
import { type BrandSettings, html, type ShopOrder, type ShopOrderEmailKind, type ShopOrderEmailStatus, type StoreProfile } from "@endpaper/admin";
import { type EmailMessage, type EmailSendResult, nextOutboxAction } from "@endpaper/contracts";
import { type TenantContext, nowIso } from "../context.ts";
import { readSetting } from "../db/store.ts";
import { conflict, notFound } from "../errors.ts";
import { deliverEmail, readEmailSetup } from "./deliver.ts";

const SENDING_TIMEOUT_MS = 5 * 60_000;
const MAX_PER_WAKE = 20;

interface EmailRow {
  id: string;
  order_id: string;
  kind: ShopOrderEmailKind;
  recipient: string;
  locale: string;
  service: string | null;
  status: ShopOrderEmailStatus;
  attempts: number;
  /** 1 once any attempt ended without an answer: the message may have arrived. */
  maybe_sent: number;
  next_attempt_at: string | null;
  message_json: string;
  error: string | null;
  created_at: string;
  updated_at: string;
  sent_at: string | null;
}

/** Strip control characters and line separators from external strings before using them in headers or body. */
const clean = (text: string, max = 200): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, max);

function formatMoney(cents: number, locale: "en-CA" | "fr-CA"): string {
  return new Intl.NumberFormat(locale, { style: "currency", currency: "CAD" }).format(cents / 100);
}

function storeDisplayName(ctx: TenantContext, profile: StoreProfile): string {
  return clean(readSetting<BrandSettings>(ctx.sql, "setup.brand")?.display_name || profile.store_name);
}

function storeAddressLine(profile: StoreProfile): string | null {
  const parts = [profile.street, profile.city, profile.province, profile.postal_code].map((p) => (p ? clean(p, 100) : "")).filter(Boolean);
  return parts.length ? parts.join(", ") : null;
}

function composeOrderReceived(ctx: TenantContext, profile: StoreProfile, order: ShopOrder): EmailMessage {
  const fr = order.locale === "fr-CA";
  const name = storeDisplayName(ctx, profile);
  const ref = clean(order.reference, 40);
  const total = formatMoney(order.total_cents, order.locale);
  const address = storeAddressLine(profile);
  const phone = profile.phone ? clean(profile.phone, 40) : null;

  const subject = fr ? `Commande reçue (${ref}) — ${name}` : `Order received (${ref}) — ${name}`;
  // Omit the shopper-typed name from shopper emails so checkout cannot relay arbitrary text to a stranger.
  const greeting = fr ? "Bonjour," : "Hello,";
  const intro = fr
    ? `Merci pour votre commande chez ${name}. Votre numéro de commande est ${ref}.`
    : `Thank you for your order with ${name}. Your order reference is ${ref}.`;
  const lines = order.lines.map((l) => {
    const title = clean(l.title);
    const note = l.held_quantity >= l.quantity
      ? (fr ? "réservé pour ramassage" : "held for pickup")
      : l.held_quantity > 0
        ? (fr ? `${l.held_quantity} réservé(s), reste sur commande spéciale` : `${l.held_quantity} held, rest special order`)
        : (fr ? "sur commande spéciale" : "special order");
    return { text: `- ${l.quantity} × ${title} (${note})`, title, qty: l.quantity, note };
  });
  const totalLine = fr ? `Total\u00a0: ${total}` : `Total: ${total}`;
  const paymentNote = fr
    ? "Les exemplaires en stock sont réservés pour le ramassage. Vous payez en librairie au moment de venir chercher votre commande — aucun paiement n’a été pris en ligne."
    : "In-stock copies are held for pickup. Pay at the shop when you collect — no payment was taken online.";
  const nextStep = fr
    ? "Nous vous écrirons dès que votre commande sera prête pour le ramassage."
    : "We will email you again when your order is ready for pickup.";
  const contactParts = [address, phone].filter((v): v is string => Boolean(v));

  const text = [
    greeting,
    intro,
    lines.map((l) => l.text).join("\n"),
    totalLine,
    paymentNote,
    nextStep,
    ...(contactParts.length ? [contactParts.join(" · ")] : []),
  ].join("\n\n");

  const page = html`<p>${greeting}</p><p>${intro}</p><ul>${lines.map((l) =>
    html`<li>${l.qty} × ${l.title} (${l.note})</li>`)}</ul><p><strong>${totalLine}</strong></p><p>${paymentNote}</p><p>${nextStep}</p>${contactParts.length ? html`<p>${contactParts.join(" · ")}</p>` : ""}`;

  const store = { email: profile.contact_email, name };
  return {
    message_id: `shop-order-${ctx.tenant_id}-${order.id}-order_received`,
    from: store,
    reply_to: store,
    to: [{ email: order.customer.email }],
    subject,
    text,
    html: page.toString(),
  };
}

function composeReadyForPickup(ctx: TenantContext, profile: StoreProfile, order: ShopOrder): EmailMessage {
  const fr = order.locale === "fr-CA";
  const name = storeDisplayName(ctx, profile);
  const ref = clean(order.reference, 40);
  const total = formatMoney(order.total_cents, order.locale);
  const address = storeAddressLine(profile);
  const phone = profile.phone ? clean(profile.phone, 40) : null;

  const subject = fr ? `Prête pour le ramassage (${ref}) — ${name}` : `Ready for pickup (${ref}) — ${name}`;
  const greeting = fr ? "Bonjour," : "Hello,";
  const intro = fr
    ? `Votre commande ${ref} est prête pour le ramassage chez ${name}.`
    : `Your order ${ref} is ready for pickup at ${name}.`;
  const lines = order.lines.map((l) => ({ title: clean(l.title), qty: l.quantity }));
  const totalLine = fr ? `Total à payer en librairie\u00a0: ${total}` : `Total to pay at the shop: ${total}`;
  const contactParts = [address, phone].filter((v): v is string => Boolean(v));

  const text = [
    greeting,
    intro,
    lines.map((l) => `- ${l.qty} × ${l.title}`).join("\n"),
    totalLine,
    ...(contactParts.length ? [contactParts.join(" · ")] : []),
  ].join("\n\n");

  const page = html`<p>${greeting}</p><p>${intro}</p><ul>${lines.map((l) =>
    html`<li>${l.qty} × ${l.title}</li>`)}</ul><p><strong>${totalLine}</strong></p>${contactParts.length ? html`<p>${contactParts.join(" · ")}</p>` : ""}`;

  const store = { email: profile.contact_email, name };
  return {
    message_id: `shop-order-${ctx.tenant_id}-${order.id}-ready_for_pickup`,
    from: store,
    reply_to: store,
    to: [{ email: order.customer.email }],
    subject,
    text,
    html: page.toString(),
  };
}

function composeShopNewOrder(ctx: TenantContext, profile: StoreProfile, order: ShopOrder): EmailMessage {
  const locale: "en-CA" | "fr-CA" = profile.province === "QC" ? "fr-CA" : "en-CA";
  const fr = locale === "fr-CA";
  const name = storeDisplayName(ctx, profile);
  const customerName = clean(order.customer.name);
  const customerEmail = clean(order.customer.email);
  const customerPhone = order.customer.phone ? clean(order.customer.phone, 40) : null;
  const ref = clean(order.reference, 40);
  const total = formatMoney(order.total_cents, locale);

  const subject = fr ? `Nouvelle commande en ligne ${ref} — ${customerName}` : `New online order ${ref} — ${customerName}`;
  const intro = fr
    ? `Une nouvelle commande en ligne (${ref}) a été passée chez ${name}.`
    : `A new online order (${ref}) was placed at ${name}.`;
  const customerLine = fr
    ? `Client\u00a0: ${customerName} (${customerEmail}${customerPhone ? `, ${customerPhone}` : ""})`
    : `Customer: ${customerName} (${customerEmail}${customerPhone ? `, ${customerPhone}` : ""})`;
  const lines = order.lines.map((l) => {
    const title = clean(l.title);
    const status = l.held_quantity >= l.quantity
      ? (fr ? "réservé" : "held")
      : l.held_quantity > 0
        ? (fr ? `${l.held_quantity} réservé(s), reste sur commande spéciale` : `${l.held_quantity} held, rest special order`)
        : (fr ? "commande spéciale" : "special order");
    return { qty: l.quantity, title, isbn13: l.isbn13, status };
  });
  const totalLine = fr ? `Total\u00a0: ${total}` : `Total: ${total}`;
  const next = fr
    ? "Ouvrez Commandes en ligne dans votre espace d’administration pour préparer cette commande."
    : "Open Online orders in your store admin to set the books aside and mark the order ready for pickup.";

  const text = [
    intro,
    customerLine,
    lines.map((l) => `- ${l.qty} × ${l.title} (${l.isbn13}) — ${l.status}`).join("\n"),
    totalLine,
    next,
  ].join("\n\n");

  const page = html`<h1>${subject}</h1><p>${intro}</p><p>${customerLine}</p><ul>${lines.map((l) =>
    html`<li>${l.qty} × ${l.title} (<code>${l.isbn13}</code>) — ${l.status}</li>`)}</ul><p><strong>${totalLine}</strong></p><p>${next}</p>`;

  const store = { email: profile.contact_email, name };
  return {
    message_id: `shop-order-${ctx.tenant_id}-${order.id}-shop_new_order`,
    from: store,
    to: [store],
    subject,
    text,
    html: page.toString(),
  };
}

function enqueue(ctx: TenantContext, orderId: string, kind: ShopOrderEmailKind, locale: string, message: EmailMessage): void {
  const setup = readEmailSetup(ctx);
  const now = nowIso(ctx);
  const status: ShopOrderEmailStatus = setup ? "queued" : "unconfigured";
  const nextAttemptAt = setup ? now : null;
  const error = setup ? null : "No email service is set up.";
  const recipient = message.to[0]!.email;
  // Unique (order_id, kind) guarantees pressing twice or replaying checkout never queues a duplicate.
  ctx.sql.run(
    `INSERT OR IGNORE INTO shop_order_emails
     (id, order_id, kind, recipient, locale, service, status, attempts, next_attempt_at, message_json, error, created_at, updated_at, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, NULL)`,
    ctx.id("em"), orderId, kind, recipient, locale, setup?.kind ?? null, status, nextAttemptAt,
    JSON.stringify(message), error, now, now,
  );
}

/** Queue "order received" (shopper) and "new online order" (shop) inside the order-placement transaction. */
export function queueOrderPlacedEmails(ctx: TenantContext, order: ShopOrder): void {
  const profile = readSetting<StoreProfile>(ctx.sql, "setup.profile");
  if (!profile) return;
  const shopLocale = profile.province === "QC" ? "fr-CA" : "en-CA";
  enqueue(ctx, order.id, "order_received", order.locale, composeOrderReceived(ctx, profile, order));
  enqueue(ctx, order.id, "shop_new_order", shopLocale, composeShopNewOrder(ctx, profile, order));
}

/** Queue "ready for pickup" (shopper) inside the mark-ready transaction. Pressing twice queues once. */
export function queueReadyForPickupEmail(ctx: TenantContext, order: ShopOrder): void {
  const profile = readSetting<StoreProfile>(ctx.sql, "setup.profile");
  if (!profile) return;
  enqueue(ctx, order.id, "ready_for_pickup", order.locale, composeReadyForPickup(ctx, profile, order));
}

/** "Order received" promises a later email, so it only makes sense while the order is still open. */
const stillWanted = (kind: ShopOrderEmailKind, status: string | undefined): boolean =>
  kind === "shop_new_order" || status === (kind === "ready_for_pickup" ? "ready" : "open");

/**
 * The stored message with the store's current addresses. A changed message gets a new id, so the
 * service does not mistake it for the one it refused.
 */
function readdressed(ctx: TenantContext, row: EmailRow, now: string): { recipient: string; message_json: string } {
  const profile = readSetting<StoreProfile>(ctx.sql, "setup.profile");
  if (!profile) return row;
  const message = JSON.parse(row.message_json) as EmailMessage;
  const store = { email: profile.contact_email, name: storeDisplayName(ctx, profile) };
  const next: EmailMessage = {
    ...message,
    from: store,
    ...(message.reply_to && { reply_to: store }),
    ...(row.kind === "shop_new_order" && { to: [store] }),
  };
  if (JSON.stringify(next) === JSON.stringify(message)) return row;
  next.message_id = `shop-order-${ctx.tenant_id}-${row.order_id}-${row.kind}-${Date.parse(now)}`;
  return { recipient: next.to[0]!.email, message_json: JSON.stringify(next) };
}

/** Re-queue a failed or unconfigured email on an order. Never re-sends a sent or uncertain (review) email. */
export function retryOrderEmail(ctx: TenantContext, orderId: string, emailId: string): void {
  const setup = readEmailSetup(ctx);
  if (!setup) throw conflict("email_not_configured", "Set up an email service in Setup before retrying emails.");
  ctx.sql.tx(() => {
    const row = ctx.sql.get<EmailRow>("SELECT * FROM shop_order_emails WHERE id = ? AND order_id = ?", emailId, orderId);
    if (!row) throw notFound("The order email");
    const order = ctx.sql.get<{ status: string }>("SELECT status FROM shop_orders WHERE id = ?", orderId);
    if (!stillWanted(row.kind, order?.status)) throw conflict("order_closed", "The order has moved on, so this email is out of date and was not sent.");
    if (row.status === "sent") throw conflict("email_already_sent", "This email has already been sent.");
    if (row.status === "review") throw conflict("email_uncertain", "This email may already have arrived, so it cannot be resent automatically.");
    if (row.status === "queued" || row.status === "sending" || row.status === "retry") return;
    const now = nowIso(ctx);
    const { recipient, message_json } = readdressed(ctx, row, now);
    ctx.sql.run(
      "UPDATE shop_order_emails SET status = 'queued', service = ?, recipient = ?, message_json = ?, attempts = 0, next_attempt_at = ?, error = NULL, updated_at = ? WHERE id = ?",
      setup.kind, recipient, message_json, now, now, row.id,
    );
  });
}

/** Dismiss a failed or uncertain email alert on an order so it leaves the overview queue. */
export function dismissOrderEmail(ctx: TenantContext, orderId: string, emailId: string): void {
  ctx.sql.tx(() => {
    const row = ctx.sql.get<EmailRow>("SELECT * FROM shop_order_emails WHERE id = ? AND order_id = ?", emailId, orderId);
    if (!row) throw notFound("The order email");
    if (row.status !== "failed" && row.status !== "review") return;
    ctx.sql.run(
      "UPDATE shop_order_emails SET status = 'dismissed', next_attempt_at = NULL, updated_at = ? WHERE id = ?",
      nowIso(ctx), row.id,
    );
  });
}

function settleRow(ctx: TenantContext, row: EmailRow, result: EmailSendResult): void {
  const now = nowIso(ctx);
  const next = nextOutboxAction(result, row.attempts, {
    max_attempts: 5,
    base_delay_seconds: 60,
    max_delay_seconds: 1800,
    provider_deduplicates: row.service === "resend",
  });
  const reason = result.status === "accepted" ? null : result.message;
  if (result.status === "unknown") ctx.sql.run("UPDATE shop_order_emails SET maybe_sent = 1 WHERE id = ?", row.id);
  // A later refusal does not settle an earlier attempt that may have arrived.
  const action = next.action === "failed" && (row.maybe_sent || result.status === "unknown") ? "review" : next.action;
  if (next.action === "retry") {
    const at = new Date(ctx.now().getTime() + next.delay_seconds * 1000).toISOString();
    ctx.sql.run(
      "UPDATE shop_order_emails SET status = 'retry', next_attempt_at = ?, error = ?, updated_at = ? WHERE id = ?",
      at, reason, now, row.id,
    );
    return;
  }
  if (next.action === "sent") {
    ctx.sql.run(
      "UPDATE shop_order_emails SET status = 'sent', next_attempt_at = NULL, error = NULL, sent_at = ?, updated_at = ? WHERE id = ?",
      now, now, row.id,
    );
    return;
  }
  const error = action === "review"
    ? `We could not tell whether it arrived, so it was not sent again. ${reason}`
    : reason;
  ctx.sql.run(
    "UPDATE shop_order_emails SET status = ?, next_attempt_at = NULL, error = ?, updated_at = ? WHERE id = ?",
    action, error, now, row.id,
  );
}

/** Send any due online order emails. Safe to call concurrently: each row is claimed inside a transaction. */
export async function flushOrderEmails(ctx: TenantContext): Promise<number> {
  const setup = readEmailSetup(ctx);
  if (!setup) return 0;
  let processed = 0;

  for (let i = 0; i < MAX_PER_WAKE; i += 1) {
    const claimed = ctx.sql.tx((): EmailRow | null => {
      const now = nowIso(ctx);
      const due = ctx.sql.get<EmailRow>(
        `SELECT * FROM shop_order_emails INDEXED BY shop_order_emails_due
         WHERE status IN ('queued', 'retry', 'sending') AND next_attempt_at <= ?
         ORDER BY next_attempt_at ASC LIMIT 1`,
        now,
      );
      if (!due) return null;
      if (due.status === "sending") {
        settleRow(ctx, due, { status: "unknown", message: "Sending was interrupted." });
        return null;
      }
      const order = ctx.sql.get<{ status: string }>("SELECT status FROM shop_orders WHERE id = ?", due.order_id);
      if (!stillWanted(due.kind, order?.status)) {
        ctx.sql.run(
          "UPDATE shop_order_emails SET status = 'dismissed', next_attempt_at = NULL, error = NULL, updated_at = ? WHERE id = ?",
          now, due.id,
        );
        return null;
      }
      if (due.status === "retry" && due.service && due.service !== setup.kind) {
        ctx.sql.run(
          `UPDATE shop_order_emails SET status = 'review', next_attempt_at = NULL,
           error = 'The email service was changed before we knew whether it arrived, so it was not sent again.', updated_at = ?
           WHERE id = ?`,
          now, due.id,
        );
        return null;
      }
      const nextTimeout = new Date(ctx.now().getTime() + SENDING_TIMEOUT_MS).toISOString();
      const attempts = due.attempts + 1;
      ctx.sql.run(
        "UPDATE shop_order_emails SET status = 'sending', service = ?, attempts = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?",
        setup.kind, attempts, nextTimeout, now, due.id,
      );
      return { ...due, status: "sending", service: setup.kind, attempts, next_attempt_at: nextTimeout };
    });

    if (!claimed) {
      // Check if another due row remains (e.g. after settling an interrupted/switched row), else stop.
      const more = ctx.sql.get<{ id: string }>(
        `SELECT id FROM shop_order_emails INDEXED BY shop_order_emails_due
         WHERE status IN ('queued', 'retry', 'sending') AND next_attempt_at <= ?
         ORDER BY next_attempt_at ASC LIMIT 1`,
        nowIso(ctx),
      );
      if (!more) break;
      continue;
    }

    let message: EmailMessage;
    try {
      message = JSON.parse(claimed.message_json) as EmailMessage;
    } catch {
      ctx.sql.tx(() => {
        settleRow(ctx, claimed, { status: "rejected", code: "invalid_message", message: "The stored email could not be read." });
      });
      continue;
    }
    const result = await deliverEmail(ctx, setup, message);
    ctx.sql.tx(() => {
      const current = ctx.sql.get<EmailRow>("SELECT * FROM shop_order_emails WHERE id = ?", claimed.id);
      if (!current || current.status !== "sending" || current.attempts !== claimed.attempts) return;
      settleRow(ctx, current, result);
    });
    processed += 1;
  }

  return processed;
}

/** When the object next needs to wake for an online order email. Null when none are pending. */
export function nextOrderEmailAt(ctx: TenantContext): string | null {
  if (!readEmailSetup(ctx)) return null;
  const row = ctx.sql.get<{ next_attempt_at: string | null }>(
    `SELECT next_attempt_at FROM shop_order_emails INDEXED BY shop_order_emails_due
     WHERE status IN ('queued', 'retry', 'sending') AND next_attempt_at IS NOT NULL
     ORDER BY next_attempt_at ASC LIMIT 1`,
  );
  return row?.next_attempt_at ?? null;
}
