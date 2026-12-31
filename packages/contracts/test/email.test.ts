import { describe, expect, it } from "vitest";
import { EmailMessage, assertEmailSupported, nextOutboxAction } from "../src/email.ts";
import type { EmailOutboxPolicy, EmailSendResult } from "../src/email.ts";

const message: EmailMessage = {
  message_id: "outbox_1",
  from: { email: "orders@example.com", name: "Example Books" },
  to: [{ email: "reader@example.com" }],
  subject: "Your order",
  text: "Thanks.",
};
const attachment = { filename: "receipt.pdf", content_type: "application/pdf", content_base64: "AQIDBA==" };
const accepts = (change: object) => EmailMessage.safeParse({ ...message, ...change }).success;

describe("email messages", () => {
  it("refuses line breaks in the subject or a sender name", () => {
    expect(accepts({})).toBe(true);
    expect(accepts({ subject: "Order\r\nBcc: x@example.com" })).toBe(false);
    expect(accepts({ from: { email: "orders@example.com", name: "Books\nBcc: x@example.com" } })).toBe(false);
  });

  it("refuses path-like attachment names and header injection in the content type", () => {
    const attach = (change: object) => accepts({ attachments: [{ ...attachment, ...change }] });
    expect(attach({ content_type: "text/plain; charset=utf-8" })).toBe(true);
    for (const filename of ["../a.pdf", "a\\b.pdf", "..", "a\nb.pdf"]) {
      expect(attach({ filename }), filename).toBe(false);
    }
    expect(attach({ content_type: "text/plain;\r\n x=y" })).toBe(false);
  });

  it("refuses a message the provider is too small for or cannot attach", () => {
    const capabilities = { batch: false, max_batch_size: 1, attachments: true, max_message_bytes: 14, tags: false };
    // 4 bytes of UTF-8 text, 2 of HTML and 8 of base64.
    const full = { ...message, text: "éé", html: "hi", attachments: [attachment] };
    expect(() => assertEmailSupported(capabilities, full)).not.toThrow();
    expect(() => assertEmailSupported({ ...capabilities, max_message_bytes: 13 }, full)).toThrow("provider limit");
    expect(() => assertEmailSupported({ ...capabilities, attachments: false }, full)).toThrow("attachments");
  });
});

describe("email outbox", () => {
  const policy: EmailOutboxPolicy = {
    max_attempts: 4,
    base_delay_seconds: 30,
    max_delay_seconds: 100,
    provider_deduplicates: false,
  };
  const deferred: EmailSendResult = { status: "deferred", code: "rate_limited", message: "slow" };
  const unknown: EmailSendResult = { status: "unknown", message: "timeout" };

  it("finishes an accepted send and fails a rejected one", () => {
    const accepted: EmailSendResult = { status: "accepted", provider_message_id: "m1" };
    expect(nextOutboxAction(accepted, 1, policy)).toEqual({ action: "sent" });
    expect(nextOutboxAction({ status: "rejected", code: "bad", message: "no" }, 1, policy)).toEqual({
      action: "failed",
    });
  });

  it("retries a deferred send with capped backoff, waiting at least retry-after, then fails", () => {
    expect(nextOutboxAction(deferred, 1, policy)).toEqual({ action: "retry", delay_seconds: 30 });
    expect(nextOutboxAction(deferred, 2, policy)).toEqual({ action: "retry", delay_seconds: 60 });
    expect(nextOutboxAction(deferred, 3, policy)).toEqual({ action: "retry", delay_seconds: 100 });
    expect(nextOutboxAction({ ...deferred, retry_after_seconds: 500 }, 1, policy)).toEqual({
      action: "retry",
      delay_seconds: 500,
    });
    expect(nextOutboxAction(deferred, 4, policy)).toEqual({ action: "failed" });
  });

  it("sends an unknown outcome to review unless the provider deduplicates", () => {
    expect(nextOutboxAction(unknown, 1, policy)).toEqual({ action: "review" });
    const dedup = { ...policy, provider_deduplicates: true };
    expect(nextOutboxAction(unknown, 2, dedup)).toEqual({ action: "retry", delay_seconds: 60 });
    expect(nextOutboxAction(unknown, 4, dedup)).toEqual({ action: "review" });
  });
});
