import type { EmailMessage, EmailProvider, EmailProviderConfig, EmailSendResult } from "@endpaper/contracts";
import { describe, expect, it } from "vitest";
import { readSetting, writeSetting } from "../src/db/store.ts";
import type { DigestState } from "../src/edi/attention.ts";
import { nextDigestAt, sendDigest } from "../src/notifications/digest.ts";
import { createEmailProvider } from "../src/notifications/email.ts";
import { createVault, sealCredential } from "../src/vault.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const CONFIGS = { resend: { api_key: "test-key" }, postmark: { server_token: "test-token" } };

/** A store with email set up, whose service answers with each result in turn, then accepts. */
async function store(kind: keyof typeof CONFIGS, results: EmailSendResult[] = []) {
  const sent: EmailMessage[] = [];
  const provider: EmailProvider = {
    kind: "mock",
    capabilities: { batch: false, max_batch_size: 1, attachments: false, max_message_bytes: 1_000_000, tags: false },
    async send(message) {
      sent.push(structuredClone(message));
      return results.shift() ?? { status: "accepted", provider_message_id: "m1" };
    },
  };
  const ctx = testTenant({ email: provider, vault: await createVault(btoa("k".repeat(32)), "tenant_test") });
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
    province: "NS", timezone: "America/Halifax", contact_email: "owner@example.com",
  });
  writeSetting(ctx, "setup.providers", { email: { kind, settings: {} } });
  (await sealCredential(ctx, "provider:email", JSON.stringify({ kind, ...CONFIGS[kind] })))();
  return { ctx, sent };
}
/** Something waiting for a person: a file that was not processed. */
const hold = (ctx: TestTenant, id = "file_1", filename = "stock.edi") => ctx.sql.run(
  `INSERT INTO files (id, direction, filename, byte_length, sha256, source, status, hold_reason,
  sender_id, receiver_id, isa13, findings, received_at)
   VALUES (?, 'inbound', ?, 1, ?, 'upload', 'held', 'The sender is not one of your suppliers.',
   'A', 'B', '000000001', '[]', '2026-12-21T14:00:00.000Z')`,
  id, filename, id,
);
const state = (ctx: TestTenant) => readSetting<DigestState>(ctx.sql, "notify.digest")!;
async function retries(ctx: TestTenant) {
  while (state(ctx).status === "retry") {
    ctx.at(nextDigestAt(ctx)!);
    await sendDigest(ctx);
  }
}

describe("the daily email", () => {
  it("goes once a day to the store while something is waiting, even when runs overlap", async () => {
    const { ctx, sent } = await store("resend");
    hold(ctx);
    await Promise.all([sendDigest(ctx), sendDigest(ctx)]);
    await sendDigest(ctx);
    expect(sent).toHaveLength(1);
    expect(sent[0])
      .toMatchObject({ subject: "1 thing needs you at Northern Leaf Books", to: [{ email: "owner@example.com" }] });
    expect(sent[0]!.text).toContain("stock.edi was not processed");
    ctx.at("2026-12-22T12:00:00.000Z");
    await sendDigest(ctx);
    expect(sent).toHaveLength(2);
  });

  it("waits for 08:00 at the store, and skips a day with nothing waiting then", async () => {
    const { ctx, sent } = await store("resend");
    hold(ctx);
    ctx.at("2026-12-21T11:59:59.000Z");
    expect(nextDigestAt(ctx)).toBe("2026-12-21T12:00:00.000Z");
    await sendDigest(ctx);
    expect(sent).toHaveLength(0);
    ctx.at("2026-12-21T12:00:00.000Z");
    await sendDigest(ctx);
    expect(sent).toHaveLength(1);

    const clear = await store("resend");
    clear.ctx.at("2026-12-21T12:00:00.000Z");
    await sendDigest(clear.ctx);
    hold(clear.ctx);
    clear.ctx.at("2026-12-21T20:00:00.000Z");
    await sendDigest(clear.ctx);
    expect(clear.sent).toHaveLength(0);
  });

  it("retries a deferred send with the identical message, five times at most", async () => {
    const { ctx, sent } = await store("postmark",
      [{ status: "deferred", code: "http_429", message: "Slow down.", retry_after_seconds: 900 }]);
    hold(ctx);
    await sendDigest(ctx);
    expect(nextDigestAt(ctx)).toBe("2026-12-21T15:15:00.000Z");
    hold(ctx, "file_2");
    await sendDigest(ctx);
    expect(sent).toHaveLength(1);
    await retries(ctx);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(state(ctx).status).toBe("sent");

    const busy: EmailSendResult = { status: "deferred", code: "http_429", message: "Slow down." };
    const always = await store("postmark", Array<EmailSendResult>(9).fill(busy));
    hold(always.ctx);
    await sendDigest(always.ctx);
    await retries(always.ctx);
    expect([always.sent.length, state(always.ctx).status]).toEqual([5, "failed"]);
  });

  it("resends an unknown outcome only through the same service, and only if it drops duplicates", async () => {
    for (const [kind, times, status] of [["postmark", 1, "review"], ["resend", 2, "sent"]] as const) {
      const { ctx, sent } = await store(kind, [{ status: "unknown", message: "No answer." }]);
      hold(ctx);
      await sendDigest(ctx);
      await retries(ctx);
      expect([sent.length, state(ctx).status]).toEqual([times, status]);
      expect(new Set(sent.map((message) => message.message_id)).size).toBe(1);
    }

    const switched = await store("resend", [{ status: "unknown", message: "No answer." }]);
    hold(switched.ctx);
    await sendDigest(switched.ctx);
    writeSetting(switched.ctx, "setup.providers", { email: { kind: "postmark", settings: {} } });
    await retries(switched.ctx);
    expect([switched.sent.length, state(switched.ctx).status]).toEqual([1, "review"]);
  });

  it("treats a send interrupted before its answer was recorded as unknown", async () => {
    const { ctx, sent } = await store("postmark");
    hold(ctx);
    await sendDigest(ctx);
    writeSetting(ctx, "notify.digest", { ...state(ctx),
      status: "sending", next_attempt_at: "2026-12-21T15:05:00.000Z", message: sent[0]
    });
    ctx.at("2026-12-21T15:05:00.000Z");
    await sendDigest(ctx);
    expect([sent.length, state(ctx).status]).toEqual([1, "review"]);
  });

  it("escapes what came from outside", async () => {
    const { ctx, sent } = await store("resend");
    hold(ctx, "file_1", "<img src=x>\r\nBcc: a@b.test");
    await sendDigest(ctx);
    expect(sent[0]!.html).toContain("&lt;img src=x&gt; Bcc: a@b.test");
    expect(sent[0]!.html).not.toContain("<img");
    expect(sent[0]!.text).not.toContain("\r");
  });
});

describe("email services", () => {
  const RESEND: EmailProviderConfig = { kind: "resend", api_key: "secret-key" };
  const POSTMARK: EmailProviderConfig = { kind: "postmark", server_token: "secret-token", message_stream: "outbound" };
  const message: EmailMessage = {
    message_id: "digest-1", from: { email: "owner@example.com", name: 'The "Leaf"' },
      to: [{ email: "owner@example.com" }], subject: "Hello", text: "Hi",
  };
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers });

  async function send(config: EmailProviderConfig, answer: Response | Error) {
    const calls: { url: string; init: RequestInit }[] = [];
    const provider = createEmailProvider(config, async (url, init) => {
      calls.push({ url, init });
      if (answer instanceof Error) throw answer;
      return answer;
    })!;
    return { result: await provider.send(message), calls };
  }

  it("posts to Resend once, keyed by the message", async () => {
    const { result, calls } = await send(RESEND, json(200, { id: "re_1" }));
    expect(result).toEqual({ status: "accepted", provider_message_id: "re_1" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.resend.com/emails");
    expect(calls[0]!.init).toMatchObject({ method: "POST", redirect: "manual",
      headers: { Authorization: "Bearer secret-key", "Idempotency-Key": "digest-1" }
    });
    expect(JSON.parse(calls[0]!.init.body as string))
      .toMatchObject({ from: '"The \\"Leaf\\"" <owner@example.com>', to: ["owner@example.com"], text: "Hi" });
  });

  it("posts to Postmark with its token and stream", async () => {
    const { result, calls } = await send(POSTMARK, json(200, { ErrorCode: 0, MessageID: "pm-1" }));
    expect(result).toEqual({ status: "accepted", provider_message_id: "pm-1" });
    expect(calls[0]!.url).toBe("https://api.postmarkapp.com/email");
    expect(calls[0]!.init.headers).toMatchObject({ "X-Postmark-Server-Token": "secret-token" });
    expect(JSON.parse(calls[0]!.init.body as string))
      .toMatchObject({ To: "owner@example.com", Subject: "Hello", MessageStream: "outbound" });
  });

  it("sorts failures by whether the message may have gone, without repeating the key", async () => {
    expect((await send(RESEND, json(429, {}, { "retry-after": "30" }))).result)
      .toMatchObject({ status: "deferred", retry_after_seconds: 30 });
    expect((await send(RESEND, json(403, {}))).result).toMatchObject({ status: "rejected", code: "http_403" });
    expect((await send(POSTMARK, json(200, { ErrorCode: 300 }))).result)
      .toMatchObject({ status: "rejected", code: "postmark_300" });
    for (const answer of [json(500, {}), json(302, {}), json(409, {}), json(200, {}), new Error("timed out")])
      expect((await send(RESEND, answer)).result.status).toBe("unknown");
    for (const answer of [json(401, { message: "Bad key secret-key" }), new Error("secret-key")])
      expect(JSON.stringify((await send(RESEND, answer)).result)).not.toContain("secret-key");
  });

  it("sends nothing over the network for practice email", async () => {
    let calls = 0;
    const practice = createEmailProvider({ kind: "mock" }, async () => {
      calls += 1;
      return json(500, {});
    })!;
    expect(await practice.send(message)).toMatchObject({ status: "accepted" });
    expect(calls).toBe(0);
  });
});
