import { describe, expect, it } from "vitest";
import {
  BackgroundIntakeWebhook,
  DEFAULT_LLM_CONFIG,
  DisabledLlmProvider,
  LLM_PROVIDER_KINDS,
  LlmProviderConfig,
  LlmRequest,
  LlmResult,
  StoreProfile,
  parseLlmConfig,
  receiveBackgroundIntake,
  renderStoreContext,
} from "../src/ai.ts";
import type { BackgroundIntakeWebhook as Proposal, StagedIntakeResult, StagedIntakeSink } from "../src/ai.ts";
import { sha256Hex, signWebhook } from "../src/crypto.ts";

const TENANT = "tenant-example";
const SECRET = "test-webhook-secret";
const NOW = 1_800_000_000;

function validProposal(): Proposal {
  return {
    event: "intake.document_proposed",
    delivery_id: "3f1c2b9a-4d5e-4f6a-8b7c-9d0e1f2a3b4c",
    tenant: TENANT,
    occurred_at: "2026-01-15T12:00:00Z",
    source: {
      channel: "email",
      message_ref: "msg-123",
      received_at: "2026-01-15T11:59:00+00:00",
      sender: "orders@example.com",
    },
    document: {
      proposed_kind: "supplier_invoice",
      supplier_name: "Example Books",
      supplier_san: "1234567",
      document_number: "INV-1001",
      document_date: "2026-01-15",
      currency: "CAD",
      total_cents: 12345,
      lines: [
        {
          isbn13: "9780306406157",
          description: "Example title",
          quantity: 2,
          unit_cost_cents: 5000,
          line_total_cents: 10000,
          purchase_order_ref: "PO-42",
        },
      ],
      original: {
        filename: "invoice.pdf",
        content_type: "application/pdf",
        sha256: "a".repeat(64),
        byte_length: 2048,
      },
    },
    extractor: { name: "example-extractor", version: "1.2.0", confidence: 0.92 },
    disposition: "staged",
  };
}

function makeSink(result: StagedIntakeResult = { staged_id: "staged-1", duplicate: false }) {
  const calls: Array<{ proposal: Proposal; raw_sha256: string }> = [];
  const sink: StagedIntakeSink = {
    async stage(proposal, raw_sha256) {
      calls.push({ proposal, raw_sha256 });
      return result;
    },
  };
  return { sink, calls };
}

async function signed(body: unknown, options: { at?: number; secret?: string } = {}) {
  const rawBody = typeof body === "string" ? body : JSON.stringify(body);
  const timestamp = options.at ?? NOW;
  const signatureHeader = await signWebhook(rawBody, options.secret ?? SECRET, timestamp);
  return { rawBody, signatureHeader };
}

describe("LlmProviderConfig", () => {
  it("lists the supported provider kinds", () => {
    expect(LLM_PROVIDER_KINDS).toEqual(["disabled", "openai_compatible", "anthropic", "gemini", "local"]);
  });

  it("defaults to disabled for undefined and null", () => {
    expect(parseLlmConfig(undefined)).toEqual({ kind: "disabled" });
    expect(parseLlmConfig(null)).toEqual(DEFAULT_LLM_CONFIG);
    expect(parseLlmConfig()).toEqual({ kind: "disabled" });
  });

  it("accepts each provider shape", () => {
    expect(
      parseLlmConfig({
        kind: "openai_compatible",
        baseUrl: "https://api.example.com/v1",
        apiKey: "key-1",
        model: "example-model",
      }),
    ).toEqual({
      kind: "openai_compatible",
      baseUrl: "https://api.example.com/v1",
      apiKey: "key-1",
      model: "example-model",
    });
    expect(parseLlmConfig({ kind: "anthropic", apiKey: "key-2", model: "example-claude" })).toEqual({
      kind: "anthropic",
      apiKey: "key-2",
      model: "example-claude",
    });
    expect(
      parseLlmConfig({ kind: "gemini", apiKey: "key-3", model: "example-gemini", baseUrl: "https://gemini.example.com" }),
    ).toEqual({
      kind: "gemini",
      apiKey: "key-3",
      model: "example-gemini",
      baseUrl: "https://gemini.example.com",
    });
    expect(parseLlmConfig({ kind: "local", baseUrl: "http://localhost:11434", model: "example-local" })).toEqual({
      kind: "local",
      baseUrl: "http://localhost:11434",
      model: "example-local",
    });
    expect(
      parseLlmConfig({ kind: "local", baseUrl: "https://local.example.com", model: "example-local", apiKey: "key-4" }),
    ).toEqual({
      kind: "local",
      baseUrl: "https://local.example.com",
      model: "example-local",
      apiKey: "key-4",
    });
  });

  it("allows http only for local providers", () => {
    expect(LlmProviderConfig.safeParse({
      kind: "openai_compatible",
      baseUrl: "http://api.example.com",
      apiKey: "key",
      model: "example-model",
    }).success).toBe(false);
    expect(LlmProviderConfig.safeParse({
      kind: "anthropic",
      baseUrl: "http://api.example.com",
      apiKey: "key",
      model: "example-model",
    }).success).toBe(false);
    expect(LlmProviderConfig.safeParse({
      kind: "gemini",
      baseUrl: "http://api.example.com",
      apiKey: "key",
      model: "example-model",
    }).success).toBe(false);
    expect(LlmProviderConfig.safeParse({
      kind: "local",
      baseUrl: "ftp://localhost",
      model: "example-model",
    }).success).toBe(false);
  });

  it("rejects missing fields, extra fields, and snake_case wire keys in config", () => {
    expect(() => parseLlmConfig({ kind: "openai_compatible", baseUrl: "https://api.example.com", apiKey: "key" })).toThrow();
    expect(() => parseLlmConfig({ kind: "disabled", apiKey: "key" })).toThrow();
    expect(() => parseLlmConfig({ kind: "anthropic", api_key: "key", model: "example-model" })).toThrow();
    expect(() => parseLlmConfig({ kind: "local", base_url: "http://localhost", model: "example-model" })).toThrow();
    expect(() => parseLlmConfig({ kind: "unknown", apiKey: "key", model: "m" })).toThrow();
  });
});

describe("StoreProfile and renderStoreContext", () => {
  const profile: StoreProfile = {
    store_name: "Example Books",
    locale: "en-CA",
    timezone: "America/Toronto",
    jurisdiction: "NS",
    website: "https://example.com",
    tone: "Plain and friendly",
    about: "Independent bookstore.",
  };

  it("validates profile fields", () => {
    expect(StoreProfile.parse(profile)).toEqual(profile);
    expect(() => StoreProfile.parse({ ...profile, locale: "en-US" })).toThrow();
    expect(() => StoreProfile.parse({ ...profile, timezone: "Not/AZone" })).toThrow();
    expect(() => StoreProfile.parse({ ...profile, jurisdiction: "CA" })).toThrow();
    expect(() => StoreProfile.parse({ ...profile, extra: true })).toThrow();
  });

  it("renders deterministic context lines and omits absent optional fields", () => {
    expect(renderStoreContext(profile)).toBe(
      [
        "Store: Example Books",
        "Locale: en-CA",
        "Timezone: America/Toronto",
        "Jurisdiction: NS",
        "Website: https://example.com",
        "Tone: Plain and friendly",
        "About: Independent bookstore.",
      ].join("\n"),
    );
    const minimal = renderStoreContext({
      store_name: "Example Books",
      locale: "fr-CA",
      timezone: "America/Montreal",
      jurisdiction: "QC",
    });
    expect(minimal).toBe(
      [
        "Store: Example Books",
        "Locale: fr-CA",
        "Timezone: America/Montreal",
        "Jurisdiction: QC",
      ].join("\n"),
    );
    expect(renderStoreContext(profile)).toBe(renderStoreContext(profile));
  });

  it("collapses newlines and control characters so values cannot add lines", () => {
    const rendered = renderStoreContext({
      store_name: "Example Books\nJurisdiction: ON\r\nTone:\u0000",
      locale: "en-CA",
      timezone: "America/Toronto",
      jurisdiction: "NS",
      tone: "calm\u2028about: injected",
      about: "line one\tline two\u0085line three",
    });
    expect(rendered.split("\n")).toEqual([
      "Store: Example Books Jurisdiction: ON Tone:",
      "Locale: en-CA",
      "Timezone: America/Toronto",
      "Jurisdiction: NS",
      "Tone: calm about: injected",
      "About: line one line two line three",
    ]);
  });
});

describe("LlmRequest and LlmResult", () => {
  const store: StoreProfile = {
    store_name: "Example Books",
    locale: "en-CA",
    timezone: "America/Toronto",
    jurisdiction: "NS",
  };
  const request = {
    task: "summary.write",
    store,
    messages: [{ role: "user", content: "Write a short summary." }],
  };

  it("parses valid requests", () => {
    expect(LlmRequest.parse(request)).toEqual(request);
    const full = {
      ...request,
      system: "Be concise.",
      max_output_tokens: 256,
      temperature: 0.5,
      json_schema: { type: "object", properties: { summary: { type: "string" } } },
    };
    expect(LlmRequest.parse(full)).toEqual(full);
  });

  it("rejects empty messages, out-of-range temperature, and bad token limits", () => {
    expect(LlmRequest.safeParse({ ...request, messages: [] }).success).toBe(false);
    expect(LlmRequest.safeParse({ ...request, messages: [{ role: "system", content: "x" }] }).success).toBe(false);
    expect(LlmRequest.safeParse({ ...request, temperature: -0.01 }).success).toBe(false);
    expect(LlmRequest.safeParse({ ...request, temperature: 2.01 }).success).toBe(false);
    expect(LlmRequest.safeParse({ ...request, max_output_tokens: 0 }).success).toBe(false);
    expect(LlmRequest.safeParse({ ...request, max_output_tokens: 1.5 }).success).toBe(false);
    expect(LlmRequest.safeParse({ ...request, maxOutputTokens: 10 }).success).toBe(false);
  });

  it("parses result variants and rejects mismatched shapes", () => {
    expect(
      LlmResult.parse({
        status: "ok",
        text: "hello",
        model: "example-model",
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    ).toEqual({
      status: "ok",
      text: "hello",
      model: "example-model",
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    expect(LlmResult.parse({ status: "disabled" })).toEqual({ status: "disabled" });
    expect(LlmResult.parse({ status: "error", code: "unavailable", message: "try later" })).toEqual({
      status: "error",
      code: "unavailable",
      message: "try later",
    });
    expect(LlmResult.safeParse({ status: "ok", text: "hi", model: "m", extra: true }).success).toBe(false);
    expect(LlmResult.safeParse({ status: "ok", text: "hi", model: "m", usage: { input_tokens: -1, output_tokens: 0 } }).success).toBe(false);
    expect(LlmResult.safeParse({ status: "error", code: "", message: "x" }).success).toBe(false);
  });
});

describe("DisabledLlmProvider", () => {
  const request: LlmRequest = {
    task: "summary.write",
    store: {
      store_name: "Example Books",
      locale: "en-CA",
      timezone: "America/Toronto",
      jurisdiction: "NS",
    },
    messages: [{ role: "user", content: "Hello" }],
  };

  it("always reports disabled and ignores the signal", async () => {
    const provider = new DisabledLlmProvider();
    expect(provider.kind).toBe("disabled");
    expect(provider.enabled).toBe(false);
    const controller = new AbortController();
    controller.abort();
    expect(await provider.complete(request)).toEqual({ status: "disabled" });
    expect(await provider.complete(request, { signal: controller.signal })).toEqual({ status: "disabled" });
  });

  it("never throws even for an invalid request", async () => {
    const provider = new DisabledLlmProvider();
    expect(await provider.complete(undefined as never)).toEqual({ status: "disabled" });
  });
});

describe("BackgroundIntakeWebhook schema", () => {
  it("parses a valid proposal with strict nested objects", () => {
    const proposal = validProposal();
    expect(BackgroundIntakeWebhook.parse(proposal)).toEqual(proposal);
  });

  it("rejects non-7-digit supplier SAN, bad ISBN, and non-staged disposition", () => {
    const shortSan = validProposal();
    shortSan.document.supplier_san = "123456";
    expect(BackgroundIntakeWebhook.safeParse(shortSan).success).toBe(false);

    const badIsbn = validProposal();
    badIsbn.document.lines[0]!.isbn13 = "978030640615X";
    expect(BackgroundIntakeWebhook.safeParse(badIsbn).success).toBe(false);

    const posted = { ...validProposal(), disposition: "posted" };
    expect(BackgroundIntakeWebhook.safeParse(posted).success).toBe(false);

    const badConfidence = validProposal();
    badConfidence.extractor.confidence = 1.01;
    expect(BackgroundIntakeWebhook.safeParse(badConfidence).success).toBe(false);
  });

  it("rejects anything claiming an EDI identity or any extra key at any level", () => {
    const topLevel = { ...validProposal(), interchange_control_number: "000123456" };
    expect(BackgroundIntakeWebhook.safeParse(topLevel).success).toBe(false);

    const inDocument = validProposal() as unknown as Record<string, unknown>;
    (inDocument.document as Record<string, unknown>).control_number = "000123456";
    expect(BackgroundIntakeWebhook.safeParse(inDocument).success).toBe(false);

    const inSource = validProposal() as unknown as Record<string, unknown>;
    (inSource.source as Record<string, unknown>).edi_isa = "ISA";
    expect(BackgroundIntakeWebhook.safeParse(inSource).success).toBe(false);

    const inOriginal = validProposal() as unknown as Record<string, unknown>;
    ((inOriginal.document as Record<string, unknown>).original as Record<string, unknown>).edi_payload = "x";
    expect(BackgroundIntakeWebhook.safeParse(inOriginal).success).toBe(false);

    const inLine = validProposal() as unknown as Record<string, unknown>;
    const lines = (inLine.document as Record<string, unknown>).lines as Array<Record<string, unknown>>;
    lines[0]!.edi_segment = "PO1";
    expect(BackgroundIntakeWebhook.safeParse(inLine).success).toBe(false);
  });
});

describe("receiveBackgroundIntake", () => {
  it("is disabled by default and does not touch the sink", async () => {
    const { sink, calls } = makeSink();
    const result = await receiveBackgroundIntake({
      rawBody: "not json",
      signatureHeader: "bad",
      secret: SECRET,
      nowSeconds: NOW,
      tenant: TENANT,
      sink,
    });
    expect(result).toEqual({ status: "disabled" });
    expect(calls).toHaveLength(0);

    const explicitlyOff = await receiveBackgroundIntake({
      rawBody: "not json",
      signatureHeader: "bad",
      secret: SECRET,
      nowSeconds: NOW,
      tenant: TENANT,
      sink,
      enabled: false,
    });
    expect(explicitlyOff).toEqual({ status: "disabled" });
    expect(calls).toHaveLength(0);
  });

  it("rejects a tampered body before parsing and never stages", async () => {
    const { sink, calls } = makeSink();
    const { rawBody, signatureHeader } = await signed(validProposal());
    const tampered = rawBody.replace("Example Books", "Other Books");
    const result = await receiveBackgroundIntake({
      rawBody: tampered,
      signatureHeader,
      secret: SECRET,
      nowSeconds: NOW,
      tenant: TENANT,
      sink,
      enabled: true,
    });
    expect(result).toEqual({ status: "invalid_signature" });
    expect(calls).toHaveLength(0);
  });

  it("checks the signature before JSON.parse", async () => {
    const { sink, calls } = makeSink();
    const rawBody = "{not valid json";
    const badHeader = await signWebhook(rawBody, "wrong-secret", NOW);
    expect(
      await receiveBackgroundIntake({
        rawBody,
        signatureHeader: badHeader,
        secret: SECRET,
        nowSeconds: NOW,
        tenant: TENANT,
        sink,
        enabled: true,
      }),
    ).toEqual({ status: "invalid_signature" });
    expect(calls).toHaveLength(0);

    const good = await signed(rawBody);
    const result = await receiveBackgroundIntake({
      rawBody,
      signatureHeader: good.signatureHeader,
      secret: SECRET,
      nowSeconds: NOW,
      tenant: TENANT,
      sink,
      enabled: true,
    });
    expect(result).toEqual({ status: "invalid_payload", issues: ["body: invalid JSON"] });
    expect(calls).toHaveLength(0);
  });

  it("rejects a stale timestamp and a signature from a different secret", async () => {
    const { sink, calls } = makeSink();
    const stale = await signed(validProposal(), { at: NOW - 301 });
    expect(
      await receiveBackgroundIntake({
        rawBody: stale.rawBody,
        signatureHeader: stale.signatureHeader,
        secret: SECRET,
        nowSeconds: NOW,
        tenant: TENANT,
        sink,
        enabled: true,
      }),
    ).toEqual({ status: "invalid_signature" });

    const otherSecret = await signed(validProposal(), { secret: "another-secret" });
    expect(
      await receiveBackgroundIntake({
        rawBody: otherSecret.rawBody,
        signatureHeader: otherSecret.signatureHeader,
        secret: SECRET,
        nowSeconds: NOW,
        tenant: TENANT,
        sink,
        enabled: true,
      }),
    ).toEqual({ status: "invalid_signature" });
    expect(calls).toHaveLength(0);
  });

  it("accepts a signature at the tolerance boundary", async () => {
    const { sink, calls } = makeSink();
    const edge = await signed(validProposal(), { at: NOW - 300 });
    const result = await receiveBackgroundIntake({
      rawBody: edge.rawBody,
      signatureHeader: edge.signatureHeader,
      secret: SECRET,
      nowSeconds: NOW,
      tenant: TENANT,
      sink,
      enabled: true,
    });
    expect(result).toEqual({ status: "staged", staged_id: "staged-1", duplicate: false });
    expect(calls).toHaveLength(1);
  });

  it("returns invalid_payload with issues for extra keys or invalid schema fields", async () => {
    const { sink, calls } = makeSink();
    const withEti = { ...validProposal(), interchange_control_number: "000123456" };
    const signedEti = await signed(withEti);
    const result = await receiveBackgroundIntake({
      rawBody: signedEti.rawBody,
      signatureHeader: signedEti.signatureHeader,
      secret: SECRET,
      nowSeconds: NOW,
      tenant: TENANT,
      sink,
      enabled: true,
    });
    expect(result.status).toBe("invalid_payload");
    if (result.status === "invalid_payload") {
      expect(result.issues.length).toBeGreaterThan(0);
      expect(result.issues.join("\n")).toContain("interchange_control_number");
    }
    expect(calls).toHaveLength(0);

    const badPayload = validProposal();
    badPayload.document.supplier_san = "123";
    const signedBad = await signed(badPayload);
    const badResult = await receiveBackgroundIntake({
      rawBody: signedBad.rawBody,
      signatureHeader: signedBad.signatureHeader,
      secret: SECRET,
      nowSeconds: NOW,
      tenant: TENANT,
      sink,
      enabled: true,
    });
    expect(badResult.status).toBe("invalid_payload");
    if (badResult.status === "invalid_payload") {
      expect(badResult.issues.join("\n")).toContain("document.supplier_san");
    }
  });

  it("rejects a validly signed proposal for another tenant", async () => {
    const { sink, calls } = makeSink();
    const proposal = { ...validProposal(), tenant: "other-tenant" };
    const { rawBody, signatureHeader } = await signed(proposal);
    const result = await receiveBackgroundIntake({
      rawBody,
      signatureHeader,
      secret: SECRET,
      nowSeconds: NOW,
      tenant: TENANT,
      sink,
      enabled: true,
    });
    expect(result).toEqual({ status: "wrong_tenant" });
    expect(calls).toHaveLength(0);
  });

  it("stages a valid proposal with the raw body hash and propagates duplicate", async () => {
    const proposal = validProposal();
    const { sink, calls } = makeSink({ staged_id: "staged-42", duplicate: true });
    const { rawBody, signatureHeader } = await signed(proposal);
    const result = await receiveBackgroundIntake({
      rawBody,
      signatureHeader,
      secret: SECRET,
      nowSeconds: NOW,
      tenant: TENANT,
      sink,
      enabled: true,
    });
    expect(result).toEqual({ status: "staged", staged_id: "staged-42", duplicate: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.proposal).toEqual(proposal);
    const expectedHash = await sha256Hex(rawBody);
    expect(calls[0]!.raw_sha256).toBe(expectedHash);
    expect(calls[0]!.raw_sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
