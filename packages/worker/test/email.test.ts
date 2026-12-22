import type { EmailMessage, EmailProviderConfig } from "@endpaper/contracts";
import { describe, expect, it } from "vitest";
import { createEmailProvider } from "../src/notifications/email.ts";

const RESEND: EmailProviderConfig = { kind: "resend", api_key: "secret-key" };
const POSTMARK: EmailProviderConfig = { kind: "postmark", server_token: "secret-token", message_stream: "outbound" };
const message: EmailMessage = {
  message_id: "digest-1", from: { email: "owner@example.com", name: 'The "Leaf"' }, to: [{ email: "owner@example.com" }], subject: "Hello", text: "Hi",
};

async function send(config: EmailProviderConfig, answer: Response | Error) {
  const calls: { url: string; init: RequestInit }[] = [];
  const provider = createEmailProvider(config, async (url, init) => {
    calls.push({ url, init });
    if (answer instanceof Error) throw answer;
    return answer;
  })!;
  return { result: await provider.send(message), calls };
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

describe("email services", () => {
  it("posts to Resend once, keyed by the message", async () => {
    const { result, calls } = await send(RESEND, json(200, { id: "re_1" }));
    expect(result).toEqual({ status: "accepted", provider_message_id: "re_1" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.resend.com/emails");
    expect(calls[0]!.init).toMatchObject({ method: "POST", redirect: "manual", headers: { Authorization: "Bearer secret-key", "Idempotency-Key": "digest-1" } });
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({ from: '"The \\"Leaf\\"" <owner@example.com>', to: ["owner@example.com"], text: "Hi" });
  });

  it("posts to Postmark with its token and stream", async () => {
    const { result, calls } = await send(POSTMARK, json(200, { ErrorCode: 0, MessageID: "pm-1" }));
    expect(result).toEqual({ status: "accepted", provider_message_id: "pm-1" });
    expect(calls[0]!.url).toBe("https://api.postmarkapp.com/email");
    expect(calls[0]!.init.headers).toMatchObject({ "X-Postmark-Server-Token": "secret-token" });
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({ To: "owner@example.com", Subject: "Hello", MessageStream: "outbound" });
  });

  it("sorts failures by whether the message may have gone", async () => {
    expect((await send(RESEND, json(429, {}, { "retry-after": "30" }))).result).toMatchObject({ status: "deferred", retry_after_seconds: 30 });
    expect((await send(RESEND, json(429, {}, { "retry-after": "Wed, 01 Jan 2027 00:00:00 GMT" }))).result).not.toHaveProperty("retry_after_seconds");
    expect((await send(RESEND, json(403, { message: "Domain not verified" }))).result).toEqual({ status: "rejected", code: "http_403", message: "Domain not verified" });
    expect((await send(POSTMARK, json(422, { ErrorCode: 300, Message: "Invalid address" }))).result).toEqual({ status: "rejected", code: "postmark_300", message: "Invalid address" });
    for (const answer of [json(500, {}), json(302, {}), json(200, {}), new Response("<html>", { status: 200 }), new Error("timed out secret-key")])
      expect((await send(RESEND, answer)).result.status).toBe("unknown");
    expect((await send(POSTMARK, json(200, { MessageID: "pm-1" }))).result.status).toBe("unknown");
    expect((await send(RESEND, json(409, { message: "A request with this key is in progress" }))).result.status).toBe("unknown");
  });

  it("never repeats the key in an error", async () => {
    for (const answer of [json(401, { message: "Bad key secret-key" }), new Error("secret-key")])
      expect(JSON.stringify((await send(RESEND, answer)).result)).not.toContain("secret-key");
  });

  it("sends nothing for practice email or a message that is not valid", async () => {
    const offline = () => Promise.reject(new Error("no network"));
    expect(await createEmailProvider({ kind: "mock" }, offline)!.send(message)).toMatchObject({ status: "accepted" });
    expect(await createEmailProvider(RESEND, offline)!.send({ ...message, subject: "a\nb" })).toMatchObject({ status: "rejected" });
  });

  it("has no sender for services that are not built in", () => {
    const offline = () => Promise.reject(new Error("no network"));
    expect(createEmailProvider({ kind: "smtp", host: "mail.test", port: 25, security: "tls" }, offline)).toBeNull();
    expect(createEmailProvider({ kind: "ses", region: "ca-central-1", access_key_id: "a", secret_access_key: "b" }, offline)).toBeNull();
  });
});
