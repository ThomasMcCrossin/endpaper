import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DisabledLlmProvider, parseLlmConfig, receiveBackgroundIntake } from "../src/ai.ts";
import type { BackgroundIntakeWebhook, ReceiveBackgroundIntakeInput, StagedIntakeSink } from "../src/ai.ts";
import { signWebhook } from "../src/crypto.ts";

const now = 1_800_000_000;

const proposal: BackgroundIntakeWebhook = {
  event: "intake.document_proposed",
  delivery_id: "3f1c2b9a-4d5e-4f6a-8b7c-9d0e1f2a3b4c",
  tenant: "example-books",
  occurred_at: "2026-01-15T12:00:00Z",
  source: { channel: "email" },
  document: {
    proposed_kind: "supplier_invoice",
    total_cents: 12345,
    lines: [{ isbn13: "9780306406157", quantity: 2 }],
    original: { filename: "invoice.pdf", content_type: "application/pdf", sha256: "a".repeat(64), byte_length: 9 },
  },
  extractor: { name: "example-extractor" },
  disposition: "staged",
};

function memorySink() {
  const staged = new Map<string, string>();
  const hashes: string[] = [];
  const sink: StagedIntakeSink = {
    async stage(incoming, raw_sha256) {
      hashes.push(raw_sha256);
      const key = `${incoming.tenant}/${incoming.delivery_id}`;
      const duplicate = staged.has(key);
      if (!duplicate) staged.set(key, `staged-${staged.size + 1}`);
      return { staged_id: staged.get(key)!, duplicate };
    },
  };
  return { sink, hashes };
}

async function deliver(
  body: unknown,
  sink: StagedIntakeSink,
  { signedWith = "secret", ...options }: Partial<ReceiveBackgroundIntakeInput> & { signedWith?: string } = {},
) {
  const rawBody = typeof body === "string" ? body : JSON.stringify(body);
  return receiveBackgroundIntake({
    rawBody,
    signatureHeader: await signWebhook(rawBody, signedWith, now),
    secret: "secret",
    nowSeconds: now,
    tenant: "example-books",
    sink,
    ...options,
  });
}

const on = { enabled: true };

describe("optional AI", () => {
  it("is off by default and the disabled provider never throws", async () => {
    expect(parseLlmConfig()).toEqual({ kind: "disabled" });
    expect(parseLlmConfig(null)).toEqual({ kind: "disabled" });
    const provider = new DisabledLlmProvider();
    expect(provider.enabled).toBe(false);
    expect(await provider.complete(undefined as never)).toEqual({ status: "disabled" });
  });

  it("allows a plain http endpoint only for a local model", () => {
    const http = { baseUrl: "http://localhost:11434", model: "m" };
    expect(parseLlmConfig({ kind: "local", ...http }).kind).toBe("local");
    for (const kind of ["openai_compatible", "anthropic", "gemini"]) {
      expect(() => parseLlmConfig({ kind, apiKey: "k", ...http }), kind).toThrow("https");
    }
  });
});

describe("background intake", () => {
  it("is off unless it is switched on", async () => {
    const { sink, hashes } = memorySink();
    expect(await deliver(proposal, sink)).toEqual({ status: "disabled" });
    expect(await deliver(proposal, sink, { enabled: false })).toEqual({ status: "disabled" });
    expect(hashes).toEqual([]);
  });

  it("checks the signature before reading the body", async () => {
    const { sink, hashes } = memorySink();
    const forged = { ...on, signedWith: "forged" };
    expect(await deliver("{not json", sink, forged)).toEqual({ status: "invalid_signature" });
    expect(await deliver(proposal, sink, forged)).toEqual({ status: "invalid_signature" });
    expect(await deliver("{not json", sink, on)).toMatchObject({ status: "invalid_payload" });
    expect(hashes).toEqual([]);
  });

  it("refuses a proposal for another tenant", async () => {
    const { sink, hashes } = memorySink();
    expect(await deliver({ ...proposal, tenant: "other-books" }, sink, on)).toEqual({ status: "wrong_tenant" });
    expect(hashes).toEqual([]);
  });

  it("refuses an EDI identity or any other extra key at every level", async () => {
    const { sink, hashes } = memorySink();
    const { document, source, extractor } = proposal;
    const extra = { interchange_control_number: "000000001" };
    for (const body of [
      { ...proposal, ...extra },
      { ...proposal, source: { ...source, ...extra } },
      { ...proposal, extractor: { ...extractor, ...extra } },
      { ...proposal, document: { ...document, ...extra } },
      { ...proposal, document: { ...document, lines: [{ ...document.lines[0], ...extra }] } },
      { ...proposal, document: { ...document, original: { ...document.original, ...extra } } },
    ]) {
      expect(await deliver(body, sink, on)).toMatchObject({ status: "invalid_payload" });
    }
    expect(hashes).toEqual([]);
  });

  it("only stages, and a redelivery returns the first staged record", async () => {
    const { sink, hashes } = memorySink();
    expect(await deliver({ ...proposal, disposition: "posted" }, sink, on)).toMatchObject({ status: "invalid_payload" });
    expect(await deliver(proposal, sink, on)).toEqual({ status: "staged", staged_id: "staged-1", duplicate: false });
    expect(await deliver(proposal, sink, on)).toEqual({ status: "staged", staged_id: "staged-1", duplicate: true });
    const sha256 = createHash("sha256").update(JSON.stringify(proposal)).digest("hex");
    expect(hashes).toEqual([sha256, sha256]);
  });
});
