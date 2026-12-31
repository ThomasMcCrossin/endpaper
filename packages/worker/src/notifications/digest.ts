// The daily email: at 08:00 at the store, what is waiting for a person. One setting holds the day's
// progress, claimed before sending, so a day is never composed or sent twice.
import { type AttentionItem, type AttentionKind, html, type ProviderSettings, type StoreProfile } from "@endpaper/admin";
import { type EmailMessage, EmailProviderConfig, type EmailSendResult, nextOutboxAction } from "@endpaper/contracts";
import type { TenantContext } from "../context.ts";
import { readSetting, writeSetting } from "../db/store.ts";
import { attention, DIGEST_KEY, type DigestState } from "../edi/attention.ts";
import { AppError } from "../errors.ts";
import { localInstant, nextDate } from "../local-time.ts";
import { localDate } from "../setup/tax-preview.ts";
import { readCredential } from "../vault.ts";

const HOUR = 8;
const SENDING_TIMEOUT_MS = 5 * 60_000;

const HEADINGS: Record<Exclude<AttentionKind, "digest_failed">, string> = {
  tax_not_set: "Shop and till closed",
  send_failed: "Not sent",
  send_unknown: "May not have arrived",
  manual_delivery: "To upload by hand",
  ack_overdue: "No receipt from the supplier",
  reply_overdue: "No reply from the supplier",
  delivery_overdue: "Books that have not been counted",
  ack_rejected: "Rejected or received with problems",
  mailbox_failing: "Mailboxes that cannot be checked",
  file_held: "Files not processed",
  document_held: "Documents that need a decision",
  ack_due: "Receipts to send",
  order_exceptions: "Orders that differ",
  tax_review: "Tax classes",
  sale_flagged: "Till sales to check",
  books_changed: "Days to file again",
  backup_problem: "Backups",
};

interface Setup { profile: StoreProfile; kind: string; settings: Record<string, string> }

function readSetup(ctx: TenantContext): Setup | null {
  const profile = readSetting<StoreProfile>(ctx.sql, "setup.profile");
  const email = readSetting<ProviderSettings>(ctx.sql, "setup.providers")?.email;
  return profile && email ? { profile, kind: email.kind, settings: email.settings } : null;
}

/** File names and hold reasons come from outside. */
const clean = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, 200);

function compose(ctx: TenantContext, profile: StoreProfile, date: string): EmailMessage | null {
  const { items, truncated } = attention(ctx);
  const waiting = items.filter((item): item is AttentionItem & { kind: keyof typeof HEADINGS } => item.kind !== "digest_failed");
  if (!waiting.length) return null;
  const count = waiting.length;
  const subject = truncated
    ? `${count} or more things need you at ${profile.store_name}`
    : `${count} ${count === 1 ? "thing needs" : "things need"} you at ${profile.store_name}`;
  const groups = Object.entries(HEADINGS)
    .map(([kind, heading]) => ({
      heading,
      lines: waiting.filter((item) => item.kind === kind)
        .map((item) => ({ title: clean(item.title), supplier: item.partner_name && clean(item.partner_name), detail: clean(item.detail) })),
    }))
    .filter((group) => group.lines.length);
  const more = truncated ? "There are more items than are listed here." : null;
  const next = "Sign in to your store admin and open Overview to deal with these.";

  const text = [
    subject,
    ...groups.map(({ heading, lines }) => [
      heading,
      ...lines.map((line) => `- ${line.title}${line.supplier ? ` (${line.supplier})` : ""}${line.detail ? `\n  ${line.detail}` : ""}`),
    ].join("\n")),
    ...(more ? [more] : []),
    next,
  ].join("\n\n");
  const page = html`<h1>${subject}</h1>${groups.map(({ heading, lines }) => html`<h2>${heading}</h2><ul>${lines.map((line) =>
    html`<li><strong>${line.title}</strong>${line.supplier ? ` (${line.supplier})` : ""}<br>${line.detail}</li>`)}</ul>`)}${more ? html`<p>${more}</p>` : ""}<p>${next}</p>`;

  const store = { email: profile.contact_email, name: profile.store_name };
  return { message_id: `digest-${ctx.tenant_id}-${date}`, from: store, to: [store], subject, text, html: page.toString() };
}

/** What one attempt means for the day. */
function settle(ctx: TenantContext, state: DigestState, result: EmailSendResult): DigestState {
  const next = nextOutboxAction(result, state.attempts, {
    max_attempts: 5, base_delay_seconds: 300, max_delay_seconds: 3600, provider_deduplicates: state.service === "resend",
  });
  const reason = result.status === "accepted" ? null : result.message;
  if (next.action === "retry") {
    const at = new Date(ctx.now().getTime() + next.delay_seconds * 1000).toISOString();
    return { ...state, status: "retry", next_attempt_at: at, error: reason };
  }
  const error = next.action === "review" ? `We could not tell whether it arrived, so it was not sent again. ${reason}` : reason;
  return { ...state, status: next.action, next_attempt_at: null, message: null, error };
}

/** Take today's next attempt. Synchronous, so two runs cannot both take it. */
function claim(ctx: TenantContext, { profile, kind }: Setup): DigestState | null {
  return ctx.sql.tx(() => {
    const now = ctx.now();
    const date = localDate(now, profile.timezone);
    const state = readSetting<DigestState>(ctx.sql, DIGEST_KEY);
    const due = state?.next_attempt_at != null && Date.parse(state.next_attempt_at) <= now.getTime();
    const sending = (message: EmailMessage, attempts: number): DigestState => {
      const claimed: DigestState = {
        date, service: kind, status: "sending", attempts, next_attempt_at: new Date(now.getTime() + SENDING_TIMEOUT_MS).toISOString(), message, error: null,
      };
      writeSetting(ctx, DIGEST_KEY, claimed);
      return claimed;
    };
    if (state?.date === date) {
      if (state.status === "retry" && due) {
        if (state.service === kind) return sending(state.message!, state.attempts + 1);
        // The old service may have delivered it, and the new one cannot know.
        writeSetting(ctx, DIGEST_KEY, {
          ...state, status: "review", next_attempt_at: null, message: null, error: "The email service was changed before we knew whether it arrived, so it was not sent again.",
        } satisfies DigestState);
        return null;
      }
      // Interrupted between sending and recording the answer.
      if (state.status === "sending" && due)
        writeSetting(ctx, DIGEST_KEY, settle(ctx, state, { status: "unknown", message: "Sending was interrupted." }));
      return null;
    }
    if (now < localInstant(date, HOUR, profile.timezone)) return null;
    const message = compose(ctx, profile, date);
    if (message) return sending(message, 1);
    writeSetting(ctx, DIGEST_KEY, { date, service: kind, status: "clear", attempts: 0, next_attempt_at: null, message: null, error: null } satisfies DigestState);
    return null;
  });
}

const refusal = (message: string): EmailSendResult => ({ status: "rejected", code: "not_sent", message });

/** Never throws for a credential or provider problem: the outcome is what gets recorded. */
async function deliver(ctx: TenantContext, { kind, settings }: Setup, message: EmailMessage): Promise<EmailSendResult> {
  let provider;
  try {
    const sealed = await readCredential(ctx, "provider:email");
    const config = EmailProviderConfig.safeParse(sealed === null ? { kind, ...settings } : JSON.parse(sealed));
    if (!config.success) return refusal("The saved email settings are incomplete. Enter them again in setup.");
    provider = ctx.email(config.data);
  } catch (error) {
    return refusal(error instanceof AppError ? error.message : "The email settings could not be used. Enter them again in setup.");
  }
  if (!provider) return refusal("This kind of email service is not supported yet. Choose Resend, Postmark or practice email in setup.");
  try {
    return await provider.send(message);
  } catch {
    return { status: "unknown", message: "The email service failed unexpectedly." };
  }
}

export async function sendDigest(ctx: TenantContext): Promise<void> {
  const setup = readSetup(ctx);
  if (!setup) return;
  let claimed: DigestState | null;
  try {
    claimed = claim(ctx, setup);
  } catch (error) {
    // Close the day, or the alarm would come straight back to the same fault.
    const date = localDate(ctx.now(), setup.profile.timezone);
    writeSetting(ctx, DIGEST_KEY, { date, service: setup.kind, status: "failed", attempts: 0, next_attempt_at: null, message: null, error: "The email could not be put together." } satisfies DigestState);
    throw error;
  }
  if (!claimed) return;
  const result = await deliver(ctx, setup, claimed.message!);
  ctx.sql.tx(() => {
    const state = readSetting<DigestState>(ctx.sql, DIGEST_KEY);
    if (state?.status !== "sending" || state.date !== claimed.date || state.attempts !== claimed.attempts) return;
    writeSetting(ctx, DIGEST_KEY, settle(ctx, state, result));
  });
}

/** When the object next needs to wake for the daily email. Null until email is set up. */
export function nextDigestAt(ctx: TenantContext): string | null {
  const setup = readSetup(ctx);
  if (!setup) return null;
  const { timezone } = setup.profile;
  const date = localDate(ctx.now(), timezone);
  const state = readSetting<DigestState>(ctx.sql, DIGEST_KEY);
  if (state?.date !== date) return new Date(Math.max(localInstant(date, HOUR, timezone).getTime(), ctx.now().getTime())).toISOString();
  // A service may ask for a wait of days, which must not skip tomorrow's email.
  const tomorrow = localInstant(nextDate(date), HOUR, timezone).toISOString();
  return state.next_attempt_at !== null && state.next_attempt_at < tomorrow ? state.next_attempt_at : tomorrow;
}
