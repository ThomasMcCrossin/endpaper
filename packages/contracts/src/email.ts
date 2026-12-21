// Email provider contracts: message validation, capabilities and outbox decisions.
import { z } from "zod";
import { Identifier, ProviderError } from "./common.ts";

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

const NoNewlines = (label: string) =>
  z.string().refine((value) => !/[\r\n]/.test(value), `${label} must not contain CR or LF`);

const MailboxName = z
  .string()
  .min(1)
  .max(255)
  .refine((value) => !/[\r\n]/.test(value), "name must not contain CR or LF");

export const EmailMailbox = z.strictObject({
  email: z.email(),
  name: MailboxName.optional(),
});
export type EmailMailbox = z.infer<typeof EmailMailbox>;

const AttachmentFilename = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (value) => !value.includes("/") && !value.includes("\\") && !/[\u0000-\u001f\u007f]/.test(value),
    "filename must not contain slashes or control characters",
  );

const ContentType = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (value) =>
      /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:\s*;\s*[A-Za-z0-9!#$&^_.+-]+=[^;\r\n]+)*$/.test(
        value,
      ),
    "expected a MIME content type such as application/pdf",
  );

const Base64Content = z
  .string()
  .min(1)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/, "expected standard base64");

export const EmailAttachment = z.strictObject({
  filename: AttachmentFilename,
  content_type: ContentType,
  content_base64: Base64Content,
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
    subject: NoNewlines("subject"),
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
 * the provider deduplicates by message_id, in which case retrying is safe.
 */
export function nextOutboxAction(
  result: EmailSendResult,
  attempts: number,
  policy: EmailOutboxPolicy,
): EmailOutboxAction {
  if (!Number.isSafeInteger(attempts) || attempts < 1) {
    throw new RangeError("attempts must be a positive integer");
  }
  const parsed = EmailOutboxPolicy.parse(policy);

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
      if (!parsed.provider_deduplicates) return { action: "review" };
      if (attempts >= parsed.max_attempts) return { action: "failed" };
      return { action: "retry", delay_seconds: backoffSeconds(parsed, attempts) };
    }
  }
}
