import type { EmailMessage, EmailProvider, EmailProviderKind, EmailSendResult } from "@endpaper/contracts";
import { describe, expect, it } from "vitest";
import { readSetting, writeSetting } from "../src/db/store.ts";
import { attention, type DigestState } from "../src/edi/attention.ts";
import { activatePartner, createPartner } from "../src/edi/partners.ts";
import { nextDigestAt, sendDigest } from "../src/notifications/digest.ts";
import { createVault, sealCredential } from "../src/vault.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const ACCEPTED: EmailSendResult = { status: "accepted", provider_message_id: "m1" };
const CONFIGS = { resend: { api_key: "test-key" }, postmark: { server_token: "test-token" }, mock: {}, smtp: { host: "mail.test", port: 25, security: "tls" } };

/** Answers with each result in turn, then accepts. An Error is thrown. */
function outbox(...results: (EmailSendResult | Error)[]) {
  const sent: EmailMessage[] = [];
  const provider: EmailProvider = {
    kind: "mock",
    capabilities: { batch: false, max_batch_size: 1, attachments: false, max_message_bytes: 1_000_000, tags: false },
    async send(message) {
      sent.push(structuredClone(message));
      const result = results.shift() ?? ACCEPTED;
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return { sent, provider };
}

function profile(ctx: TestTenant, timezone = "America/Halifax") {
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
    province: "NS", timezone, contact_email: "owner@example.com",
  });
}

async function store(kind: keyof typeof CONFIGS & EmailProviderKind, results: (EmailSendResult | Error)[] = [], timezone?: string) {
  const mail = outbox(...results);
  const vault = await createVault(btoa("k".repeat(32)), "tenant_test");
  const ctx = testTenant({ email: mail.provider, vault });
  profile(ctx, timezone);
  writeSetting(ctx, "setup.providers", { email: { kind, settings: {} } });
  if (kind !== "mock") (await sealCredential(ctx, "provider:email", JSON.stringify({ kind, ...CONFIGS[kind] })))();
  return { ctx, sent: mail.sent };
}

const hold = (ctx: TestTenant, id = "file_1", filename = "stock.edi") => ctx.sql.run(
  `INSERT INTO files (id, direction, filename, byte_length, sha256, source, status, hold_reason, sender_id, receiver_id, isa13, findings, received_at)
   VALUES (?, 'inbound', ?, 1, ?, 'upload', 'held', 'The sender is not one of your suppliers.', 'A', 'B', '000000001', '[]', '2026-12-21T14:00:00.000Z')`,
  id, filename, id,
);
const state = (ctx: TestTenant) => readSetting<DigestState>(ctx.sql, "notify.digest");
const failures = (ctx: TestTenant) => attention(ctx).items.filter((item) => item.kind === "digest_failed");
/** Run the alarm at each wake time the digest asks for, while it is still today's retry. */
async function retries(ctx: TestTenant) {
  while (state(ctx)!.status === "retry") {
    ctx.at(nextDigestAt(ctx)!);
    await sendDigest(ctx);
  }
}

describe("the daily email", () => {
  it("sends one email a day to the store while something is waiting", async () => {
    const { ctx, sent } = await store("mock");
    hold(ctx);
    for (let n = 0; n < 3; n += 1) await sendDigest(ctx);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      message_id: "digest-tenant_test-2026-12-21", subject: "1 thing needs you at Northern Leaf Books",
      from: { email: "owner@example.com", name: "Northern Leaf Books" }, to: [{ email: "owner@example.com", name: "Northern Leaf Books" }],
    });
    expect(sent[0]!.text).toContain("Files not processed\n- stock.edi was not processed\n  The sender is not one of your suppliers.");
    expect(sent[0]!.text).toContain("open Overview");
    expect(state(ctx)).toMatchObject({ status: "sent", message: null });
    expect(nextDigestAt(ctx)).toBe("2026-12-22T12:00:00.000Z");

    hold(ctx, "file_2");
    ctx.at("2026-12-22T12:00:00.000Z");
    await sendDigest(ctx);
    await sendDigest(ctx);
    expect(sent.map((m) => m.subject)).toEqual(["1 thing needs you at Northern Leaf Books", "2 things need you at Northern Leaf Books"]);
  });

  it("sends nothing on a clear day, even if something turns up later", async () => {
    const { ctx, sent } = await store("mock");
    await sendDigest(ctx);
    hold(ctx);
    ctx.at("2026-12-21T20:00:00.000Z");
    await sendDigest(ctx);
    expect([sent.length, state(ctx)!.status]).toEqual([0, "clear"]);
  });

  it("sends once when two runs overlap", async () => {
    const { ctx, sent } = await store("mock");
    hold(ctx);
    await Promise.all([sendDigest(ctx), sendDigest(ctx)]);
    expect(sent).toHaveLength(1);
  });

  it("waits for 08:00 at the store, by the store's own date", async () => {
    const { ctx, sent } = await store("mock", [], "America/Toronto");
    hold(ctx);
    ctx.at("2026-12-21T12:59:59.000Z");
    expect(nextDigestAt(ctx)).toBe("2026-12-21T13:00:00.000Z");
    await sendDigest(ctx);
    expect(sent).toHaveLength(0);
    ctx.at("2026-12-21T13:00:00.000Z");
    await sendDigest(ctx);
    // Already the 22nd in UTC, still the 21st at the store.
    ctx.at("2026-12-22T04:00:00.000Z");
    await sendDigest(ctx);
    ctx.at("2026-12-22T12:59:00.000Z");
    await sendDigest(ctx);
    expect(sent).toHaveLength(1);
  });

  it("needs no alarm until a store profile and email are set up", async () => {
    const mail = outbox();
    const ctx = testTenant({ email: mail.provider });
    hold(ctx);
    expect(nextDigestAt(ctx)).toBeNull();
    profile(ctx);
    expect(nextDigestAt(ctx)).toBeNull();
    await sendDigest(ctx);
    expect([mail.sent.length, state(ctx)]).toEqual([0, null]);
  });

  it("retries a deferred send with the identical message", async () => {
    const { ctx, sent } = await store("postmark", [{ status: "deferred", code: "http_429", message: "Slow down.", retry_after_seconds: 900 }]);
    hold(ctx);
    await sendDigest(ctx);
    expect(nextDigestAt(ctx)).toBe("2026-12-21T15:15:00.000Z");
    hold(ctx, "file_2");
    await sendDigest(ctx);
    expect(sent).toHaveLength(1);
    await retries(ctx);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(state(ctx)!.status).toBe("sent");
  });

  it("gives up after five deferred attempts", async () => {
    const busy: EmailSendResult = { status: "deferred", code: "http_429", message: "Slow down." };
    const { ctx, sent } = await store("postmark", Array<EmailSendResult>(9).fill(busy));
    hold(ctx);
    await sendDigest(ctx);
    await retries(ctx);
    expect([sent.length, state(ctx)!.status, state(ctx)!.message]).toEqual([5, "failed", null]);
  });

  it("never resends an unknown outcome through a service that would duplicate it", async () => {
    for (const lost of [{ status: "unknown", message: "No answer." } as const, new Error("socket closed")]) {
      const { ctx, sent } = await store("postmark", [lost]);
      hold(ctx);
      await sendDigest(ctx);
      ctx.at("2026-12-21T23:00:00.000Z");
      await sendDigest(ctx);
      expect([sent.length, state(ctx)!.status]).toEqual([1, "review"]);
      expect(failures(ctx)).toMatchObject([{ title: "The daily email for 2026-12-21 may not have arrived", ref_id: "" }]);
    }
  });

  it("retries an unknown outcome through Resend, which drops duplicates", async () => {
    const { ctx, sent } = await store("resend", [{ status: "unknown", message: "No answer." }]);
    hold(ctx);
    await sendDigest(ctx);
    await retries(ctx);
    expect(sent.map((m) => m.message_id)).toEqual(Array(2).fill("digest-tenant_test-2026-12-21"));
    expect(state(ctx)!.status).toBe("sent");
  });

  it("shows a refused email until the day after, and leaves it out of the next email", async () => {
    const { ctx, sent } = await store("postmark", [{ status: "rejected", code: "postmark_300", message: "Sender not allowed." }]);
    hold(ctx);
    await sendDigest(ctx);
    expect(failures(ctx)).toMatchObject([{ title: "The daily email for 2026-12-21 was not sent", detail: "Sender not allowed." }]);
    ctx.at("2026-12-22T11:00:00.000Z");
    expect(failures(ctx)).toHaveLength(1);
    await sendDigest(ctx);
    ctx.at("2026-12-22T12:00:00.000Z");
    await sendDigest(ctx);
    expect(sent[1]!.subject).toBe("1 thing needs you at Northern Leaf Books");
    expect(failures(ctx)).toEqual([]);
  });

  it("still sends the next day's email when a service asks for a wait of days", async () => {
    const { ctx, sent } = await store("resend", [{ status: "deferred", code: "http_429", message: "Slow down", retry_after_seconds: 604_800 }]);
    hold(ctx);
    await sendDigest(ctx);
    expect(nextDigestAt(ctx)).toBe("2026-12-22T12:00:00.000Z");
    ctx.at("2026-12-22T12:00:00.000Z");
    await sendDigest(ctx);
    expect(sent.map((message) => message.message_id)).toEqual(["digest-tenant_test-2026-12-21", "digest-tenant_test-2026-12-22"]);
  });

  it("does not send again through another service when the first may have delivered it", async () => {
    const { ctx, sent } = await store("resend", [{ status: "unknown", message: "No answer" }]);
    hold(ctx);
    await sendDigest(ctx);
    expect(state(ctx)).toMatchObject({ status: "retry", service: "resend" });
    writeSetting(ctx, "setup.providers", { email: { kind: "mock", settings: {} } });
    ctx.at(nextDigestAt(ctx)!);
    await sendDigest(ctx);
    expect(state(ctx)).toMatchObject({ status: "review", message: null });
    expect(sent).toHaveLength(1);
  });

  it("treats a send that was never recorded as unknown", async () => {
    for (const [kind, expected] of [["postmark", "review"], ["resend", "retry"]] as const) {
      const { ctx, sent } = await store(kind);
      hold(ctx);
      await sendDigest(ctx);
      const message = sent[0]!;
      writeSetting(ctx, "notify.digest", { date: "2026-12-21", service: kind, status: "sending", attempts: 1, next_attempt_at: "2026-12-21T15:05:00.000Z", message, error: null });
      await sendDigest(ctx);
      expect(state(ctx)!.status).toBe("sending");
      ctx.at("2026-12-21T15:05:00.000Z");
      await sendDigest(ctx);
      expect([state(ctx)!.status, sent.length]).toEqual([expected, 1]);
    }
  });

  it("records why when the service is not supported or the credential cannot be opened", async () => {
    const unsupported = await store("smtp");
    const none: TestTenant = { ...unsupported.ctx, email: () => null };
    hold(none);
    await sendDigest(none);
    expect(state(none)).toMatchObject({ status: "failed", error: expect.stringContaining("not supported yet") });

    const locked = await store("resend");
    locked.ctx.sql.run("UPDATE credentials SET ciphertext = ? WHERE name = 'provider:email'", new Uint8Array(32));
    hold(locked.ctx);
    await sendDigest(locked.ctx);
    expect(locked.sent).toHaveLength(0);
    expect(state(locked.ctx)).toMatchObject({ status: "failed", error: "A saved credential could not be opened. Enter it again." });
  });

  it("gives up for the day when the email cannot be put together, instead of waking again at once", async () => {
    const { ctx, sent } = await store("mock");
    hold(ctx);
    ctx.sql.run("ALTER TABLE files RENAME TO files_away");
    await expect(sendDigest(ctx)).rejects.toThrow();
    expect(state(ctx)).toMatchObject({ date: "2026-12-21", status: "failed" });
    expect(nextDigestAt(ctx)).toBe("2026-12-22T12:00:00.000Z");
    ctx.sql.run("ALTER TABLE files_away RENAME TO files");
    expect(failures(ctx)).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it("escapes and trims what came from outside", async () => {
    const { ctx, sent } = await store("mock");
    hold(ctx, "file_1", `<img src=x onerror=alert(1)>\r\nBcc: a@b.test${"x".repeat(400)}`);
    await sendDigest(ctx);
    const { html, text } = sent[0]!;
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt; Bcc: a@b.test");
    expect(html).not.toContain("<img");
    expect(text).not.toContain("\r");
    expect(text).not.toContain("x".repeat(200));
  });

  it("says there is more when the list is cut short", async () => {
    const { ctx, sent } = await store("mock");
    for (let n = 0; n < 21; n += 1) hold(ctx, `file_${n}`);
    await sendDigest(ctx);
    expect(sent[0]!.subject).toBe("20 or more things need you at Northern Leaf Books");
    expect(sent[0]!.text).toContain("There are more items than are listed here.");
  });

  it("names a closed shop first and a till sale to check", async () => {
    const { ctx, sent } = await store("mock");
    hold(ctx);
    writeSetting(ctx, "setup.published_at", "2026-12-01T12:00:00.000Z");
    ctx.sql.run(
      `INSERT INTO sales (command_id, register_id, receipt_number, sold_at, business_date, tax_cents, total_cents, body, received_at, flag)
       VALUES ('sale-1', 'till-1', 'R-7', '2026-12-21T14:00:00.000Z', '2026-12-21', 0, 0, '{}', '2026-12-21T14:00:00.000Z', 'own_rates')`,
    );
    await sendDigest(ctx);
    expect(sent[0]!.subject).toBe("3 things need you at Northern Leaf Books");
    expect(sent[0]!.text).toMatch(/Shop and till closed\n- Your online shop and till are closed[\s\S]*Files not processed[\s\S]*Till sales to check\n- Check the tax on receipt R-7 of 2026-12-21/);
  });

  it("does not call a sale with a wrong date a tax problem", async () => {
    const { ctx, sent } = await store("mock");
    ctx.sql.run(
      `INSERT INTO sales (command_id, register_id, receipt_number, sold_at, business_date, tax_cents, total_cents, body, received_at, flag)
       VALUES ('sale-1', 'till-1', 'R-7', '2031-12-21T14:00:00.000Z', '2031-12-21', 0, 0, '{}', '2026-12-21T14:00:00.000Z', 'future_dated')`,
    );
    await sendDigest(ctx);
    expect(sent[0]!.text).toContain("Till sales to check\n- Check the date on receipt R-7 of 2031-12-21\n  The till's clock was ahead");
  });

  it("names a mailbox that keeps failing", async () => {
    const { ctx, sent } = await store("mock");
    const { id } = await createPartner(ctx, { name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: "virtual" } });
    await activatePartner(ctx, id);
    writeSetting(ctx, `edi.poll_down:${id}`, { checks: 3, since: "2026-12-21T09:00:00.000Z" });
    await sendDigest(ctx);
    expect(sent[0]!.text).toContain("Mailboxes that cannot be checked\n- The mailbox failed its last 3 checks (Maple Book Distribution)");
  });
});
