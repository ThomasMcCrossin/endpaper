import { z } from "zod";
import {
  CanadianJurisdiction,
  Cents,
  CurrencyCode,
  FileName,
  IanaTimezone,
  Identifier,
  IsoDate,
  IsoTimestamp,
  Sha256Hex,
} from "./common.ts";
import { sha256Hex, verifyWebhook } from "./crypto.ts";

export const LLM_PROVIDER_KINDS = ["disabled", "openai_compatible", "anthropic", "gemini", "local"] as const;
export type LlmProviderKind = (typeof LLM_PROVIDER_KINDS)[number];

const HttpsUrl = z.url().refine((value) => {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}, "expected an https URL");

const LocalUrl = z.url().refine((value) => {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}, "expected an http or https URL");

const LlmApiKey = z.string().min(1);
const LlmModelName = z.string().trim().min(1);

export const LlmProviderConfig = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("disabled") }),
  z.strictObject({
    kind: z.literal("openai_compatible"),
    baseUrl: HttpsUrl,
    apiKey: LlmApiKey,
    model: LlmModelName,
  }),
  z.strictObject({
    kind: z.literal("anthropic"),
    apiKey: LlmApiKey,
    model: LlmModelName,
    baseUrl: HttpsUrl.optional(),
  }),
  z.strictObject({
    kind: z.literal("gemini"),
    apiKey: LlmApiKey,
    model: LlmModelName,
    baseUrl: HttpsUrl.optional(),
  }),
  z.strictObject({
    kind: z.literal("local"),
    baseUrl: LocalUrl,
    model: LlmModelName,
    apiKey: LlmApiKey.optional(),
  }),
]);
export type LlmProviderConfig = z.infer<typeof LlmProviderConfig>;

export const DEFAULT_LLM_CONFIG: LlmProviderConfig = Object.freeze({ kind: "disabled" as const });

export function parseLlmConfig(input: unknown = undefined): LlmProviderConfig {
  if (input === undefined || input === null) return DEFAULT_LLM_CONFIG;
  return LlmProviderConfig.parse(input);
}

export const StoreProfile = z.strictObject({
  store_name: z.string().trim().min(1),
  locale: z.enum(["en-CA", "fr-CA"]),
  timezone: IanaTimezone,
  jurisdiction: CanadianJurisdiction,
  website: z.url().optional(),
  tone: z.string().optional(),
  about: z.string().optional(),
});
export type StoreProfile = z.infer<typeof StoreProfile>;

// C0/C1 controls plus Unicode line/paragraph separators; runs become a single space.
const CONTROL_OR_LINE_BREAK = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

function singleLine(value: string): string {
  return value.replace(CONTROL_OR_LINE_BREAK, " ").trim();
}

export function renderStoreContext(profile: StoreProfile): string {
  const parsed = StoreProfile.parse(profile);
  const lines = [
    `Store: ${singleLine(parsed.store_name)}`,
    `Locale: ${singleLine(parsed.locale)}`,
    `Timezone: ${singleLine(parsed.timezone)}`,
    `Jurisdiction: ${singleLine(parsed.jurisdiction)}`,
  ];
  const append = (label: string, value: string | undefined): void => {
    if (value === undefined) return;
    const clean = singleLine(value);
    if (clean.length > 0) lines.push(`${label}: ${clean}`);
  };
  append("Website", parsed.website);
  append("Tone", parsed.tone);
  append("About", parsed.about);
  return lines.join("\n");
}

export const LlmMessage = z.strictObject({
  role: z.enum(["user", "assistant"]),
  content: z.string(),
});
export type LlmMessage = z.infer<typeof LlmMessage>;

export const LlmRequest = z.strictObject({
  task: Identifier,
  store: StoreProfile,
  system: z.string().optional(),
  messages: z.array(LlmMessage).min(1),
  max_output_tokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  json_schema: z.record(z.string(), z.unknown()).optional(),
});
export type LlmRequest = z.infer<typeof LlmRequest>;

export const LlmUsage = z.strictObject({
  input_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
});
export type LlmUsage = z.infer<typeof LlmUsage>;

export const LlmResult = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("ok"),
    text: z.string(),
    model: z.string().min(1),
    usage: LlmUsage.optional(),
  }),
  z.strictObject({ status: z.literal("disabled") }),
  z.strictObject({
    status: z.literal("error"),
    code: z.string().min(1),
    message: z.string(),
  }),
]);
export type LlmResult = z.infer<typeof LlmResult>;

export interface LlmProvider {
  readonly kind: LlmProviderKind;
  readonly enabled: boolean;
  complete(request: LlmRequest, options?: { signal?: AbortSignal }): Promise<LlmResult>;
}

export class DisabledLlmProvider implements LlmProvider {
  readonly kind = "disabled" as const;
  readonly enabled = false;

  async complete(_request: LlmRequest, _options?: { signal?: AbortSignal }): Promise<LlmResult> {
    return { status: "disabled" };
  }
}

const IntakeSource = z.strictObject({
  channel: z.enum(["email", "pdf", "upload", "other"]),
  message_ref: z.string().min(1).optional(),
  received_at: IsoTimestamp.optional(),
  sender: z.string().min(1).optional(),
});

const IntakeLine = z.strictObject({
  isbn13: z.string().regex(/^\d{13}$/, "expected 13 digits").optional(),
  description: z.string().optional(),
  quantity: z.number().int().optional(),
  unit_cost_cents: Cents.optional(),
  line_total_cents: Cents.optional(),
  purchase_order_ref: z.string().min(1).optional(),
});

const IntakeDocument = z.strictObject({
  proposed_kind: z.enum([
    "supplier_invoice",
    "packing_slip",
    "order_acknowledgement",
    "credit_note",
    "price_change",
    "unknown",
  ]),
  supplier_name: z.string().min(1).optional(),
  supplier_san: z.string().regex(/^\d{7}$/, "expected 7 digits").optional(),
  document_number: z.string().min(1).optional(),
  document_date: IsoDate.optional(),
  currency: CurrencyCode.optional(),
  total_cents: Cents.optional(),
  lines: z.array(IntakeLine),
  original: z.strictObject({
    filename: FileName,
    content_type: z.string().min(1),
    sha256: Sha256Hex,
    byte_length: z.number().int().nonnegative(),
  }),
});

const IntakeExtractor = z.strictObject({
  name: z.string().min(1),
  version: z.string().min(1).optional(),
  confidence: z.number().min(0).max(1).optional(),
});

export const BackgroundIntakeWebhook = z.strictObject({
  event: z.literal("intake.document_proposed"),
  delivery_id: z.uuid(),
  tenant: Identifier,
  occurred_at: IsoTimestamp,
  source: IntakeSource,
  document: IntakeDocument,
  extractor: IntakeExtractor,
  disposition: z.literal("staged"),
});
export type BackgroundIntakeWebhook = z.infer<typeof BackgroundIntakeWebhook>;

export interface StagedIntakeResult {
  staged_id: string;
  duplicate: boolean;
}

/**
 * Intake is a proposal-only path. This interface deliberately has no method to post, receive,
 * or edit EDI documents, so a receiver can never turn an untrusted upload into an accepted
 * supplier document or an outbound transmission.
 */
export interface StagedIntakeSink {
  /** Idempotent by tenant and delivery_id: a redelivery returns the first staged_id with duplicate true. */
  stage(proposal: BackgroundIntakeWebhook, raw_sha256: string): Promise<StagedIntakeResult>;
}

export interface ReceiveBackgroundIntakeInput {
  rawBody: string;
  signatureHeader: string;
  secret: string;
  nowSeconds: number;
  tenant: string;
  sink: StagedIntakeSink;
  enabled?: boolean;
}

export type BackgroundIntakeResult =
  | { status: "disabled" }
  | { status: "invalid_signature" }
  | { status: "invalid_payload"; issues: string[] }
  | { status: "wrong_tenant" }
  | { status: "staged"; staged_id: string; duplicate: boolean };

export async function receiveBackgroundIntake(input: ReceiveBackgroundIntakeInput): Promise<BackgroundIntakeResult> {
  const { rawBody, signatureHeader, secret, nowSeconds, tenant, sink, enabled } = input;
  if (enabled !== true) return { status: "disabled" };
  // Authenticate the exact received bytes before decoding any JSON.
  if (!(await verifyWebhook(rawBody, signatureHeader, secret, nowSeconds))) {
    return { status: "invalid_signature" };
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawBody);
  } catch {
    return { status: "invalid_payload", issues: ["body: invalid JSON"] };
  }
  const parsed = BackgroundIntakeWebhook.safeParse(decoded);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => {
      const path = issue.path.map(String).join(".");
      return path.length === 0 ? issue.message : `${path}: ${issue.message}`;
    });
    return { status: "invalid_payload", issues };
  }
  if (parsed.data.tenant !== tenant) return { status: "wrong_tenant" };
  const raw_sha256 = await sha256Hex(rawBody);
  const staged = await sink.stage(parsed.data, raw_sha256);
  return { status: "staged", staged_id: staged.staged_id, duplicate: staged.duplicate };
}
