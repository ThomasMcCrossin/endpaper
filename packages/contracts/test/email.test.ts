import { describe, expect, it } from "vitest";
import {
  EmailMessage,
  EmailProviderConfig,
  EmailSendResult,
  assertEmailSupported,
  nextOutboxAction,
} from "../src/email.ts";
import type {
  EmailCapabilities,
  EmailMessage as EmailMessageType,
  EmailOutboxPolicy,
  EmailSendResult as EmailSendResultType,
} from "../src/email.ts";
import { ProviderError } from "../src/common.ts";

const capabilities: EmailCapabilities = {
  batch: true,
  max_batch_size: 50,
  attachments: true,
  max_message_bytes: 10_000,
  tags: true,
};

const message: EmailMessageType = {
  message_id: "outbox_1001",
  from: { email: "orders@example.com", name: "Example Books" },
  to: [{ email: "reader@example.com", name: "Alex Reader" }],
  subject: "Your order from Example Books",
  text: "Thanks for your order.",
};

const policy: EmailOutboxPolicy = {
  max_attempts: 3,
  base_delay_seconds: 30,
  max_delay_seconds: 300,
  provider_deduplicates: false,
};

function errorFrom(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected function to throw");
}

describe("EmailProviderConfig", () => {
  it("parses every provider kind with realistic settings", () => {
    expect(EmailProviderConfig.parse({ kind: "resend", api_key: "re_123" })).toEqual({
      kind: "resend",
      api_key: "re_123",
    });
    expect(
      EmailProviderConfig.parse({
        kind: "ses",
        region: "ca-central-1",
        access_key_id: "AKIAEXAMPLE",
        secret_access_key: "secret",
        configuration_set: "orders",
      }),
    ).toEqual({
      kind: "ses",
      region: "ca-central-1",
      access_key_id: "AKIAEXAMPLE",
      secret_access_key: "secret",
      configuration_set: "orders",
    });
    expect(
      EmailProviderConfig.parse({
        kind: "smtp",
        host: "smtp.example.com",
        port: 587,
        security: "starttls",
        username: "mailer",
        password: "secret",
      }),
    ).toEqual({
      kind: "smtp",
      host: "smtp.example.com",
      port: 587,
      security: "starttls",
      username: "mailer",
      password: "secret",
    });
    expect(EmailProviderConfig.parse({ kind: "postmark", server_token: "pm_123" })).toEqual({
      kind: "postmark",
      server_token: "pm_123",
    });
    expect(EmailProviderConfig.parse({ kind: "mock" })).toEqual({ kind: "mock" });
  });

  it("requires smtp username and password together or neither", () => {
    const base = { kind: "smtp" as const, host: "smtp.example.com", port: 465, security: "tls" as const };
    expect(EmailProviderConfig.safeParse(base).success).toBe(true);
    expect(EmailProviderConfig.safeParse({ ...base, username: "mailer", password: "secret" }).success).toBe(true);
    expect(EmailProviderConfig.safeParse({ ...base, username: "mailer" }).success).toBe(false);
    expect(EmailProviderConfig.safeParse({ ...base, password: "secret" }).success).toBe(false);
  });

  it("rejects missing secrets, bad ports, bad security and unknown fields", () => {
    expect(EmailProviderConfig.safeParse({ kind: "resend" }).success).toBe(false);
    expect(EmailProviderConfig.safeParse({ kind: "resend", api_key: "" }).success).toBe(false);
    expect(
      EmailProviderConfig.safeParse({
        kind: "ses",
        region: "ca-central-1",
        access_key_id: "AKIAEXAMPLE",
      }).success,
    ).toBe(false);
    expect(
      EmailProviderConfig.safeParse({
        kind: "smtp",
        host: "smtp.example.com",
        port: 0,
        security: "tls",
      }).success,
    ).toBe(false);
    expect(
      EmailProviderConfig.safeParse({
        kind: "smtp",
        host: "smtp.example.com",
        port: 70_000,
        security: "tls",
      }).success,
    ).toBe(false);
    expect(
      EmailProviderConfig.safeParse({
        kind: "smtp",
        host: "smtp.example.com",
        port: 25,
        security: "ssl",
      }).success,
    ).toBe(false);
    expect(EmailProviderConfig.safeParse({ kind: "postmark" }).success).toBe(false);
    expect(EmailProviderConfig.safeParse({ kind: "mock", api_key: "secret" }).success).toBe(false);
  });
});

describe("EmailMessage", () => {
  it("accepts text, html, or both and requires at least one body", () => {
    expect(EmailMessage.parse(message)).toEqual(message);
    expect(EmailMessage.safeParse({ ...message, text: undefined, html: "<p>Hello</p>" }).success).toBe(true);
    expect(EmailMessage.safeParse({ ...message, text: undefined }).success).toBe(false);
    expect(
      EmailMessage.safeParse({
        ...message,
        text: undefined,
        html: undefined,
      }).success,
    ).toBe(false);
  });

  it("rejects CR or LF in subjects and mailbox names", () => {
    expect(EmailMessage.safeParse({ ...message, subject: "Order\r\nBcc: other@example.com" }).success).toBe(false);
    expect(EmailMessage.safeParse({ ...message, subject: "Order\nsecond line" }).success).toBe(false);
    expect(
      EmailMessage.safeParse({
        ...message,
        from: { email: "orders@example.com", name: "Example Books\r\nBcc: x@example.com" },
      }).success,
    ).toBe(false);
    expect(EmailMessage.safeParse({ ...message, to: [] }).success).toBe(false);
    expect(EmailMessage.safeParse({ ...message, to: [{ email: "not-an-email" }] }).success).toBe(false);
  });

  it("validates attachment filenames, types and base64 content", () => {
    const attachment = {
      filename: "receipt.pdf",
      content_type: "application/pdf",
      content_base64: "AQIDBA==",
    };
    expect(EmailMessage.safeParse({ ...message, attachments: [attachment] }).success).toBe(true);
    expect(
      EmailMessage.safeParse({
        ...message,
        attachments: [{ ...attachment, content_id: "receipt@example.com" }],
      }).success,
    ).toBe(true);

    for (const filename of ["dir/receipt.pdf", "dir\\receipt.pdf", "receipt\n.pdf", "receipt\u0000.pdf", ""]) {
      expect(EmailMessage.safeParse({ ...message, attachments: [{ ...attachment, filename }] }).success).toBe(false);
    }
    expect(
      EmailMessage.safeParse({
        ...message,
        attachments: [{ ...attachment, content_type: "pdf" }],
      }).success,
    ).toBe(false);
    for (const contentBase64 of ["not base64!", "AQIDBA=", ""]) {
      expect(
        EmailMessage.safeParse({ ...message, attachments: [{ ...attachment, content_base64: contentBase64 }] }).success,
      ).toBe(false);
    }
  });

  it("rejects unknown fields and invalid tag values", () => {
    expect(EmailMessage.safeParse({ ...message, extra: "nope" }).success).toBe(false);
    expect(EmailMessage.safeParse({ ...message, tags: { category: "receipt" } }).success).toBe(true);
    expect(EmailMessage.safeParse({ ...message, tags: { category: 7 } }).success).toBe(false);
  });
});

describe("EmailSendResult", () => {
  it("parses each status and rejects inconsistent payloads", () => {
    expect(EmailSendResult.parse({ status: "accepted", provider_message_id: "msg_1" })).toEqual({
      status: "accepted",
      provider_message_id: "msg_1",
    });
    expect(
      EmailSendResult.parse({ status: "rejected", code: "invalid_recipient", message: "Mailbox does not exist" }),
    ).toEqual({ status: "rejected", code: "invalid_recipient", message: "Mailbox does not exist" });
    expect(
      EmailSendResult.parse({
        status: "deferred",
        code: "rate_limited",
        message: "Slow down",
        retry_after_seconds: 45,
      }),
    ).toEqual({
      status: "deferred",
      code: "rate_limited",
      message: "Slow down",
      retry_after_seconds: 45,
    });
    expect(EmailSendResult.parse({ status: "unknown", message: "Timeout after send" })).toEqual({
      status: "unknown",
      message: "Timeout after send",
    });

    expect(EmailSendResult.safeParse({ status: "rejected", message: "No code" }).success).toBe(false);
    expect(
      EmailSendResult.safeParse({
        status: "deferred",
        code: "rate_limited",
        message: "Slow down",
        retry_after_seconds: -1,
      }).success,
    ).toBe(false);
    expect(EmailSendResult.safeParse({ status: "accepted" }).success).toBe(false);
    expect(
      EmailSendResult.safeParse({ status: "unknown", message: "Timeout", provider_message_id: "msg_1" }).success,
    ).toBe(false);
  });
});

describe("assertEmailSupported", () => {
  it("returns normally when the provider supports the message", () => {
    expect(() => assertEmailSupported(capabilities, message)).not.toThrow();
    expect(() =>
      assertEmailSupported(capabilities, {
        ...message,
        attachments: [{ filename: "receipt.txt", content_type: "text/plain", content_base64: "AQID" }],
        tags: { category: "receipt" },
      }),
    ).not.toThrow();
  });

  it("throws unsupported for attachments and tags the provider cannot carry", () => {
    const noAttachments: EmailCapabilities = { ...capabilities, attachments: false };
    const attachmentError = errorFrom(() =>
      assertEmailSupported(noAttachments, {
        ...message,
        attachments: [{ filename: "receipt.txt", content_type: "text/plain", content_base64: "AQID" }],
      }),
    );
    expect(attachmentError).toBeInstanceOf(ProviderError);
    expect((attachmentError as ProviderError).code).toBe("unsupported");
    expect(() => assertEmailSupported(noAttachments, { ...message, attachments: [] })).not.toThrow();

    const noTags: EmailCapabilities = { ...capabilities, tags: false };
    const tagError = errorFrom(() =>
      assertEmailSupported(noTags, { ...message, tags: { category: "receipt" } }),
    );
    expect(tagError).toBeInstanceOf(ProviderError);
    expect((tagError as ProviderError).code).toBe("unsupported");
    expect(() => assertEmailSupported(noTags, { ...message, tags: {} })).not.toThrow();
  });

  it("counts UTF-8 text and html bytes plus base64 attachment length", () => {
    const tight: EmailCapabilities = { ...capabilities, max_message_bytes: 4 };
    expect(() => assertEmailSupported(tight, { ...message, text: "éé" })).not.toThrow();
    const utf8Error = errorFrom(() => assertEmailSupported(tight, { ...message, text: "ééx" }));
    expect(utf8Error).toBeInstanceOf(ProviderError);
    expect((utf8Error as ProviderError).code).toBe("unsupported");

    const withAttachment: EmailMessageType = {
      ...message,
      text: "12345",
      attachments: [{ filename: "a.txt", content_type: "text/plain", content_base64: "AQID" }],
    };
    const sizeLimit: EmailCapabilities = { ...capabilities, max_message_bytes: 10 };
    expect(() => assertEmailSupported(sizeLimit, withAttachment)).not.toThrow();
    const overLimit = errorFrom(() =>
      assertEmailSupported(sizeLimit, {
        ...withAttachment,
        attachments: [{ filename: "a.txt", content_type: "text/plain", content_base64: "AQIDBA==" }],
      }),
    );
    expect(overLimit).toBeInstanceOf(ProviderError);
    expect((overLimit as ProviderError).code).toBe("unsupported");
  });
});

describe("nextOutboxAction", () => {
  const accepted: EmailSendResultType = { status: "accepted", provider_message_id: "msg_1" };
  const rejected: EmailSendResultType = {
    status: "rejected",
    code: "invalid_recipient",
    message: "Mailbox does not exist",
  };
  const deferred: EmailSendResultType = {
    status: "deferred",
    code: "rate_limited",
    message: "Slow down",
  };
  const unknown: EmailSendResultType = { status: "unknown", message: "Timeout after send" };

  it("marks accepted sent and rejected failed", () => {
    expect(nextOutboxAction(accepted, 1, policy)).toEqual({ action: "sent" });
    expect(nextOutboxAction(rejected, 1, policy)).toEqual({ action: "failed" });
    expect(nextOutboxAction(rejected, 3, policy)).toEqual({ action: "failed" });
  });

  it("retries deferred sends with exponential backoff capped at max delay", () => {
    expect(nextOutboxAction(deferred, 1, policy)).toEqual({ action: "retry", delay_seconds: 30 });
    expect(nextOutboxAction(deferred, 2, policy)).toEqual({ action: "retry", delay_seconds: 60 });
    expect(nextOutboxAction(deferred, 2, { ...policy, max_delay_seconds: 50 })).toEqual({
      action: "retry",
      delay_seconds: 50,
    });
  });

  it("honours retry_after_seconds above the exponential delay", () => {
    const withRetryAfter: EmailSendResultType = { ...deferred, retry_after_seconds: 120 };
    expect(nextOutboxAction(withRetryAfter, 1, policy)).toEqual({ action: "retry", delay_seconds: 120 });
    expect(nextOutboxAction({ ...deferred, retry_after_seconds: 10 }, 1, policy)).toEqual({
      action: "retry",
      delay_seconds: 30,
    });
    expect(nextOutboxAction({ ...deferred, retry_after_seconds: 500 }, 2, policy)).toEqual({
      action: "retry",
      delay_seconds: 500,
    });
  });

  it("fails deferred sends at max attempts", () => {
    expect(nextOutboxAction(deferred, 3, policy)).toEqual({ action: "failed" });
    expect(nextOutboxAction(deferred, 4, policy)).toEqual({ action: "failed" });
    expect(nextOutboxAction({ ...deferred, retry_after_seconds: 60 }, 3, policy)).toEqual({ action: "failed" });
  });

  it("reviews unknown outcomes unless the provider deduplicates", () => {
    expect(nextOutboxAction(unknown, 1, policy)).toEqual({ action: "review" });
    expect(nextOutboxAction(unknown, 3, policy)).toEqual({ action: "review" });

    const deduplicating: EmailOutboxPolicy = { ...policy, provider_deduplicates: true };
    expect(nextOutboxAction(unknown, 1, deduplicating)).toEqual({ action: "retry", delay_seconds: 30 });
    expect(nextOutboxAction(unknown, 2, deduplicating)).toEqual({ action: "retry", delay_seconds: 60 });
    expect(nextOutboxAction(unknown, 3, deduplicating)).toEqual({ action: "review" });
  });

  it("rejects invalid attempt counts and policies", () => {
    expect(() => nextOutboxAction(deferred, 0, policy)).toThrow(RangeError);
    expect(() => nextOutboxAction(deferred, -1, policy)).toThrow(RangeError);
    expect(() => nextOutboxAction(deferred, 1.5, policy)).toThrow(RangeError);
    expect(() => nextOutboxAction(deferred, 1, { ...policy, max_attempts: 0 })).toThrow();
  });
});
