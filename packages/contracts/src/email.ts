// Email provider contracts: message validation, capabilities and outbox decisions.
import { z } from "zod";
import { Base64, FileName, Identifier, ProviderError, SingleLineText } from "./common.ts";

export const EMAIL_PROVIDER_KINDS = ["resend", "ses", "smtp", "postmark", "mock"] as const;
export const EmailProviderKind = z.enum(EMAIL_PROVIDER_KINDS);
export type EmailProviderKind = z.infer<typeof EmailProviderKind>;

/** Adapter configuration; credentials live here and never in messages or results. */
export const EmailProviderConfig = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("resend"),
    api_key: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal("ses"),
    region: z.string().min(1),
    access_key_id: z.string().min(1),
    secret_access_key: z.string().min(1),
    /** Present for temporary credentials issued by an IAM role or STS. */
    session_token: z.string().min(1).optional(),
    configuration_set: z.string().min(1).optional(),
  }),
  z
    .strictObject({
      kind: z.literal("smtp"),
      host: z.string().min(1),
      port: z.number().int().min(1).max(65_535),
      security: z.enum(["tls", "starttls", "none"]),
      username: z.string().min(1).optional(),
      password: z.string().min(1).optional(),
    })
    .superRefine((value, ctx) => {
      if ((value.username === undefined) !== (value.password === undefined)) {
        ctx.addIssue({
          code: "custom",
          message: "username and password must be supplied together or omitted together",
          path: [value.username === undefined ? "username" : "password"],
        });
      }
    }),
  z.strictObject({
    kind: z.literal("postmark"),
    server_token: z.string().min(1),
    message_stream: z.string().min(1).optional(),
  }),
  z.strictObject({ kind: z.literal("mock") }),
]);
export type EmailProviderConfig = z.infer<typeof EmailProviderConfig>;

export const EmailCapabilities = z.strictObject({
  batch: z.boolean(),
  max_batch_size: z.number().int().positive(),
  attachments: z.boolean(),
  max_message_bytes: z.number().int().positive(),
  tags: z.boolean(),
});
export type EmailCapabilities = z.infer<typeof EmailCapabilities>;

export const EmailMailbox = z.strictObject({
  email: z.email(),
  name: SingleLineText.min(1).max(255).optional(),
});
export type EmailMailbox = z.infer<typeof EmailMailbox>;

// A value takes any spaces before the next ";", so after one only a tab may start a separate gap.
// Letting both take the spaces backtracks exponentially.
const MIME_TOKEN = "[A-Za-z0-9!#$&^_.+-]+";
const MIME_PARAMETER = `[ \\t]*${MIME_TOKEN}=[^;\\u0000-\\u001f\\u007f]+`;
const MIME_TYPE = new RegExp(
  `^${MIME_TOKEN}/${MIME_TOKEN}(?:[ \\t]*;${MIME_PARAMETER}(?:(?:\\t[ \\t]*)?;${MIME_PARAMETER})*)?$`,
);

const ContentType = z
  .string()
  .min(1)
  .max(255)
  .regex(MIME_TYPE, "expected a MIME content type such as application/pdf");

export const EmailAttachment = z.strictObject({
  filename: FileName,
  content_type: ContentType,
  content_base64: Base64,
  content_id: Identifier.optional(),
});
export type EmailAttachment = z.infer<typeof EmailAttachment>;

export const EmailMessage = z
  .strictObject({
    /** Outbox row id, also used as the provider idempotency key. */
    message_id: Identifier,
    from: EmailMailbox,
    to: z.array(EmailMailbox).min(1),
    cc: z.array(EmailMailbox).optional(),
    bcc: z.array(EmailMailbox).optional(),
    reply_to: EmailMailbox.optional(),
    subject: SingleLineText,
    text: z.string().optional(),
    html: z.string().optional(),
    attachments: z.array(EmailAttachment).optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.text === undefined && value.html === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "message must contain text, html, or both",
        path: ["text"],
      });
    }
  });
export type EmailMessage = z.infer<typeof EmailMessage>;

export const EmailSendResult = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("accepted"),
    provider_message_id: Identifier,
  }),
  z.strictObject({
    status: z.literal("rejected"),
    code: Identifier,
    message: z.string(),
  }),
  z.strictObject({
    status: z.literal("deferred"),
    code: Identifier,
    message: z.string(),
    retry_after_seconds: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    status: z.literal("unknown"),
    message: z.string(),
  }),
]);
export type EmailSendResult = z.infer<typeof EmailSendResult>;

/**
 * Providers make exactly one attempt per send. Retry, backoff and deduplication live in the
 * outbox (nextOutboxAction), so adapters must not retry internally.
 */
export interface EmailProvider {
  readonly kind: EmailProviderKind;
  readonly capabilities: EmailCapabilities;
  send(message: EmailMessage): Promise<EmailSendResult>;
  /** Optional batch path; returns one result per message, in input order. */
  sendBatch?(messages: EmailMessage[]): Promise<EmailSendResult[]>;
}

const utf8 = new TextEncoder();

function estimatedMessageBytes(message: EmailMessage): number {
  let bytes = 0;
  if (message.text !== undefined) bytes += utf8.encode(message.text).length;
  if (message.html !== undefined) bytes += utf8.encode(message.html).length;
  for (const attachment of message.attachments ?? []) {
    bytes += attachment.content_base64.length;
  }
  return bytes;
}

/** Throws ProviderError `unsupported` for unsupported attachments, tags or oversized messages. */
export function assertEmailSupported(capabilities: EmailCapabilities, message: EmailMessage): void {
  if ((message.attachments?.length ?? 0) > 0 && !capabilities.attachments) {
    throw new ProviderError("unsupported", "email", "provider does not support attachments");
  }
  if (message.tags !== undefined && Object.keys(message.tags).length > 0 && !capabilities.tags) {
    throw new ProviderError("unsupported", "email", "provider does not support tags");
  }
  const bytes = estimatedMessageBytes(message);
  if (bytes > capabilities.max_message_bytes) {
    throw new ProviderError(
      "unsupported",
      "email",
      `message is about ${bytes} bytes, over the provider limit of ${capabilities.max_message_bytes}`,
    );
  }
}

export const EmailOutboxPolicy = z.strictObject({
  max_attempts: z.number().int().positive(),
  base_delay_seconds: z.number().int().nonnegative(),
  max_delay_seconds: z.number().int().positive(),
  /** True only when resending the same message_id cannot duplicate a delivered message. */
  provider_deduplicates: z.boolean(),
});
export type EmailOutboxPolicy = z.infer<typeof EmailOutboxPolicy>;

export const EmailOutboxAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("sent") }),
  z.strictObject({ action: z.literal("failed") }),
  z.strictObject({ action: z.literal("review") }),
  z.strictObject({
    action: z.literal("retry"),
    delay_seconds: z.number().int().nonnegative(),
  }),
]);
export type EmailOutboxAction = z.infer<typeof EmailOutboxAction>;

function backoffSeconds(policy: EmailOutboxPolicy, attempts: number): number {
  const exponential = policy.base_delay_seconds * 2 ** Math.min(attempts - 1, 30);
  return Math.min(policy.max_delay_seconds, exponential);
}

/**
 * Decide the outbox's next step after one provider attempt. `attempts` counts this attempt as
 * one. Deferred sends retry with capped exponential backoff, never sooner than the provider's
 * retry_after_seconds, and fail at max_attempts. Unknown outcomes need manual review unless
 * the provider deduplicates by message_id, in which case retrying is safe up to max_attempts.
 */
export function nextOutboxAction(
  rawResult: EmailSendResult,
  attempts: number,
  policy: EmailOutboxPolicy,
): EmailOutboxAction {
  if (!Number.isSafeInteger(attempts) || attempts < 1) {
    throw new RangeError("attempts must be a positive integer");
  }
  const parsed = EmailOutboxPolicy.parse(policy);
  const result = EmailSendResult.parse(rawResult);

  switch (result.status) {
    case "accepted":
      return { action: "sent" };
    case "rejected":
      return { action: "failed" };
    case "deferred": {
      if (attempts >= parsed.max_attempts) return { action: "failed" };
      const backoff = backoffSeconds(parsed, attempts);
      const delay = Math.max(backoff, result.retry_after_seconds ?? 0);
      return { action: "retry", delay_seconds: delay };
    }
    case "unknown": {
      // Never "failed": the message may have been delivered.
      if (!parsed.provider_deduplicates || attempts >= parsed.max_attempts) return { action: "review" };
      return { action: "retry", delay_seconds: backoffSeconds(parsed, attempts) };
    }
  }
}
