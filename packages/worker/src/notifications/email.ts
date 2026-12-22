// The email services a store can choose. Each makes one attempt; the caller decides about retries.
import {
  assertEmailSupported, type EmailCapabilities, type EmailMailbox, EmailMessage, type EmailProvider, type EmailProviderConfig,
  type EmailSendResult, Identifier,
} from "@endpaper/contracts";
import type { TenantContext } from "../context.ts";

const CAPABILITIES: EmailCapabilities = { batch: false, max_batch_size: 1, attachments: false, max_message_bytes: 5_000_000, tags: false };
const TIMEOUT_MS = 15_000;

interface Service {
  kind: "resend" | "postmark";
  url: string;
  key: string;
  headers(message: EmailMessage): Record<string, string>;
  body(message: EmailMessage): unknown;
  /** The service's id for an accepted message, if the reply has one. */
  accepted(reply: Record<string, unknown>): unknown;
  /** What the reply says went wrong, if it says anything. */
  refused(reply: Record<string, unknown>): { code?: string; message?: unknown };
}

const address = ({ email, name }: EmailMailbox): string => (name ? `"${name.replace(/["\\]/g, "\\$&")}" <${email}>` : email);

function serviceFor(config: Extract<EmailProviderConfig, { kind: "resend" | "postmark" }>): Service {
  if (config.kind === "resend") return {
    kind: "resend", url: "https://api.resend.com/emails", key: config.api_key,
    headers: (m) => ({ Authorization: `Bearer ${config.api_key}`, "Idempotency-Key": m.message_id }),
    body: (m) => ({
      from: address(m.from), to: m.to.map(address), cc: m.cc?.map(address), bcc: m.bcc?.map(address),
      reply_to: m.reply_to && address(m.reply_to), subject: m.subject, text: m.text, html: m.html,
    }),
    accepted: (reply) => reply.id,
    refused: (reply) => ({ message: reply.message }),
  };
  return {
    kind: "postmark", url: "https://api.postmarkapp.com/email", key: config.server_token,
    headers: () => ({ "X-Postmark-Server-Token": config.server_token }),
    body: (m) => ({
      From: address(m.from), To: m.to.map(address).join(", "), Cc: m.cc?.map(address).join(", "), Bcc: m.bcc?.map(address).join(", "),
      ReplyTo: m.reply_to && address(m.reply_to), Subject: m.subject, TextBody: m.text, HtmlBody: m.html, MessageStream: config.message_stream,
    }),
    accepted: (reply) => (reply.ErrorCode === 0 ? reply.MessageID : undefined),
    refused: (reply) => (typeof reply.ErrorCode === "number" && reply.ErrorCode !== 0 ? { code: `postmark_${reply.ErrorCode}`, message: reply.Message } : {}),
  };
}

async function readReply(response: Response): Promise<Record<string, unknown>> {
  try {
    const reply: unknown = await response.json();
    return typeof reply === "object" && reply !== null ? reply as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

async function post(service: Service, fetch: TenantContext["fetch"], message: EmailMessage): Promise<EmailSendResult> {
  let response: Response;
  try {
    response = await fetch(service.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", ...service.headers(message) },
      body: JSON.stringify(service.body(message)),
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    // The error is not repeated: it may quote the request, key and all.
    return { status: "unknown", message: "The email service did not answer." };
  }
  const reply = await readReply(response);
  const refused = service.refused(reply);
  const said = typeof refused.message === "string"
    ? refused.message.replaceAll(service.key, "***").replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 200)
    : "";
  const failure = { code: refused.code ?? `http_${response.status}`, message: said || `The email service refused the message (${response.status}).` };
  if (response.status === 429) {
    const after = response.headers.get("retry-after") ?? "";
    const seconds = /^\d{1,9}$/.test(after) ? { retry_after_seconds: Number(after) } : {};
    return { status: "deferred", ...failure, ...seconds };
  }
  // Resend's answer while an earlier request with the same key is still running, which may yet succeed.
  if (response.status === 409) return { status: "unknown", message: failure.message };
  if (response.status >= 400 && response.status < 500) return { status: "rejected", ...failure };
  if (response.ok) {
    if (refused.code) return { status: "rejected", ...failure };
    const id = Identifier.safeParse(service.accepted(reply));
    if (id.success) return { status: "accepted", provider_message_id: id.data };
    return { status: "unknown", message: "The email service gave an answer that could not be read." };
  }
  return { status: "unknown", message: `The email service had a problem (${response.status}).` };
}

/** Null for a kind that is not built in yet. */
export function createEmailProvider(config: EmailProviderConfig, fetch: TenantContext["fetch"]): EmailProvider | null {
  if (config.kind === "ses" || config.kind === "smtp") return null;
  const service = config.kind === "mock" ? null : serviceFor(config);
  return {
    kind: config.kind,
    capabilities: CAPABILITIES,
    async send(input) {
      const parsed = EmailMessage.safeParse(input);
      if (!parsed.success) return { status: "rejected", code: "invalid_message", message: "The message was not valid, so it was not sent." };
      assertEmailSupported(CAPABILITIES, parsed.data);
      return service ? post(service, fetch, parsed.data) : { status: "accepted", provider_message_id: `mock-${parsed.data.message_id}` };
    },
  };
}
