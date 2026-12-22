// Payment provider contracts: durable attempts, capability discovery and normalized results.
import { z } from "zod";
import {
  CurrencyCode,
  HttpUrl,
  Identifier,
  IsoTimestamp,
  NonNegativeCents,
  PositiveCents,
  ProviderError,
} from "./common.ts";

export const PAYMENT_PROVIDER_KINDS = ["mock", "stripe", "stripe_connect"] as const;
export const PaymentProviderKind = z.enum(PAYMENT_PROVIDER_KINDS);
export type PaymentProviderKind = z.infer<typeof PaymentProviderKind>;

const ConnectedAccountId = z
  .string()
  .regex(/^acct_[A-Za-z0-9]+$/, "expected a connected account id such as acct_123");

// Messages name the expected prefix and never the value, which may be a secret.
const SecretKey = z.string().regex(/^(sk|rk)_/, "expected a secret key starting with sk_ or rk_");
const WebhookSecret = z.string().regex(/^whsec_/, "expected a webhook signing secret starting with whsec_");
const PublishableKey = z.string().regex(/^pk_/, "expected a publishable key starting with pk_");

/** Adapter configuration; credentials live here and never in requests or results. */
export const PaymentProviderConfig = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("mock") }),
  z.strictObject({
    kind: z.literal("stripe"),
    secret_key: SecretKey,
    webhook_secret: WebhookSecret,
    publishable_key: PublishableKey.optional(),
  }),
  z.strictObject({
    kind: z.literal("stripe_connect"),
    platform_secret_key: SecretKey,
    webhook_secret: WebhookSecret,
    connected_account_id: ConnectedAccountId,
    application_fee_bp: z.number().int().min(0).max(10_000).optional(),
  }),
]);
export type PaymentProviderConfig = z.infer<typeof PaymentProviderConfig>;

export const PaymentCapabilities = z.strictObject({
  online_checkout: z.boolean(),
  card_present: z.boolean(),
  interac_present: z.boolean(),
  manual_capture: z.boolean(),
  partial_refunds: z.boolean(),
});
export type PaymentCapabilities = z.infer<typeof PaymentCapabilities>;

/**
 * Basis-point fee in integer cents, rounded half-up. For example, 1 cent at 5000 bp is
 * 0.5 cents and rounds to 1 cent. The fee never exceeds the amount.
 */
export function applicationFeeCents(amount_cents: number, application_fee_bp: number): number {
  if (!Number.isSafeInteger(amount_cents) || amount_cents < 0) {
    throw new RangeError("amount_cents must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(application_fee_bp) || application_fee_bp < 0 || application_fee_bp > 10_000) {
    throw new RangeError("application_fee_bp must be an integer from 0 to 10000");
  }
  const numerator = BigInt(amount_cents) * BigInt(application_fee_bp);
  const fee = (numerator + 5_000n) / 10_000n;
  const capped = fee > BigInt(amount_cents) ? BigInt(amount_cents) : fee;
  return Number(capped);
}

export const PaymentOperation = z.enum(["checkout", "terminal", "capture", "cancel", "refund"]);
export type PaymentOperation = z.infer<typeof PaymentOperation>;

export const PaymentAttemptStatus = z.enum(["prepared", "submitted", "succeeded", "failed", "unknown"]);
export type PaymentAttemptStatus = z.infer<typeof PaymentAttemptStatus>;

export const PaymentAttemptSettledStatus = z.enum(["succeeded", "failed", "unknown"]);
export type PaymentAttemptSettledStatus = z.infer<typeof PaymentAttemptSettledStatus>;

/** Durable row written before any provider call. */
export const PaymentAttempt = z.strictObject({
  attempt_id: Identifier,
  order_ref: Identifier,
  operation: PaymentOperation,
  idempotency_key: Identifier,
  amount_cents: PositiveCents,
  currency: CurrencyCode,
  status: PaymentAttemptStatus,
  created_at: IsoTimestamp,
  provider_ref: Identifier.optional(),
});
export type PaymentAttempt = z.infer<typeof PaymentAttempt>;

/** Input accepted when preparing a new attempt; the store sets status to `prepared`. */
export const PaymentAttemptInput = z.strictObject({
  attempt_id: Identifier,
  order_ref: Identifier,
  operation: PaymentOperation,
  idempotency_key: Identifier,
  amount_cents: PositiveCents,
  currency: CurrencyCode,
  created_at: IsoTimestamp,
  provider_ref: Identifier.optional(),
});
export type PaymentAttemptInput = z.infer<typeof PaymentAttemptInput>;

export interface PaymentAttemptStore {
  /** Inserts the attempt, or returns the existing row with the same idempotency_key. */
  prepare(attempt: PaymentAttempt): Promise<PaymentAttempt>;
  /** Atomically moves `prepared` to `submitted` before the provider call; throws `conflict` otherwise. */
  markSubmitted(attempt_id: string): Promise<PaymentAttempt>;
  /** Saves the provider's reference on a still-pending attempt so it can be reconciled later. */
  recordProviderRef(attempt_id: string, provider_ref: string): Promise<PaymentAttempt>;
  /** Moves `submitted` or `unknown` to a settled status. `succeeded` and `failed` are final. */
  settle(
    attempt_id: string,
    status: PaymentAttemptSettledStatus,
    provider_ref?: string,
  ): Promise<PaymentAttempt>;
}

declare const preparedPaymentAttemptBrand: unique symbol;

/** A persisted attempt that is still `prepared`; obtainable only through preparePaymentAttempt. */
export type PreparedPaymentAttempt = PaymentAttempt & { readonly [preparedPaymentAttemptBrand]: true };

/**
 * Persists a prepared attempt and returns it branded. A duplicate idempotency key is only
 * returned when the stored row is still `prepared` and matches the same order, operation,
 * amount and currency; otherwise this throws a conflict so callers inspect the existing row
 * instead of submitting again.
 */
export async function preparePaymentAttempt(
  store: PaymentAttemptStore,
  input: PaymentAttemptInput,
): Promise<PreparedPaymentAttempt> {
  const parsed = PaymentAttemptInput.parse(input);
  const candidate = PaymentAttempt.parse({ ...parsed, status: "prepared" });
  const existing = await store.prepare(candidate);

  if (existing.idempotency_key !== candidate.idempotency_key) {
    throw new ProviderError(
      "conflict",
      "payment_attempt",
      "attempt store returned a row with a different idempotency key",
    );
  }
  const mismatched =
    existing.order_ref !== candidate.order_ref ||
    existing.operation !== candidate.operation ||
    existing.amount_cents !== candidate.amount_cents ||
    existing.currency !== candidate.currency;
  if (mismatched) {
    throw new ProviderError(
      "conflict",
      "payment_attempt",
      `idempotency key ${candidate.idempotency_key} was already used for a different payment`,
    );
  }
  if (existing.status !== "prepared") {
    throw new ProviderError(
      "conflict",
      "payment_attempt",
      `attempt ${existing.attempt_id} is already ${existing.status}; check its status instead of calling again`,
    );
  }
  return existing as PreparedPaymentAttempt;
}

export const PaymentCallStatus = z.enum(["succeeded", "failed", "pending", "requires_action", "unknown"]);
export type PaymentCallStatus = z.infer<typeof PaymentCallStatus>;

/** Minimal shape a mutating provider call must return for runPaymentAttempt to settle it. */
export interface PaymentCallOutcome {
  status: PaymentCallStatus;
  provider_ref?: string;
}

/**
 * Prepare, persist submission, call the provider once and settle. A result of
 * `pending`/`requires_action` leaves the attempt `submitted` with its provider reference saved. Provider errors other than
 * `unknown_outcome` settle `failed`; `unknown_outcome` and non-ProviderError exceptions settle
 * `unknown`. Every thrown error is re-thrown after settling.
 */
export async function runPaymentAttempt<T extends PaymentCallOutcome>(
  store: PaymentAttemptStore,
  input: PaymentAttemptInput,
  call: (attempt: PreparedPaymentAttempt) => Promise<T>,
): Promise<{ attempt: PaymentAttempt; result: T }> {
  const prepared = await preparePaymentAttempt(store, input);
  const submitted = await store.markSubmitted(prepared.attempt_id);

  let result: T;
  try {
    result = await call(prepared);
  } catch (error) {
    const status: PaymentAttemptSettledStatus =
      error instanceof ProviderError && error.code !== "unknown_outcome" ? "failed" : "unknown";
    await store.settle(prepared.attempt_id, status);
    throw error;
  }

  if (result.status === "pending" || result.status === "requires_action") {
    const attempt =
      result.provider_ref === undefined
        ? submitted
        : await store.recordProviderRef(prepared.attempt_id, result.provider_ref);
    return { attempt, result };
  }
  const settled = await store.settle(prepared.attempt_id, result.status, result.provider_ref);
  return { attempt: settled, result };
}

export const PaymentCaptureMethod = z.enum(["automatic", "manual"]);
export type PaymentCaptureMethod = z.infer<typeof PaymentCaptureMethod>;

export const PaymentMethodType = z.enum(["card_present", "interac_present"]);
export type PaymentMethodType = z.infer<typeof PaymentMethodType>;

export const PaymentLineItem = z.strictObject({
  description: Identifier,
  quantity: z.number().int().positive(),
  unit_amount_cents: NonNegativeCents,
});
export type PaymentLineItem = z.infer<typeof PaymentLineItem>;

export const CreateCheckoutRequest = z.strictObject({
  lines: z.array(PaymentLineItem).min(1),
  success_url: HttpUrl,
  cancel_url: HttpUrl,
  capture_method: PaymentCaptureMethod,
});
export type CreateCheckoutRequest = z.infer<typeof CreateCheckoutRequest>;

export const CheckoutSessionResult = z
  .strictObject({
    status: PaymentCallStatus,
    provider_ref: Identifier,
    redirect_url: HttpUrl.optional(),
    client_secret: z.string().min(1).optional(),
  })
  .refine(
    (value) =>
      (value.status !== "pending" && value.status !== "requires_action") ||
      value.redirect_url !== undefined ||
      value.client_secret !== undefined,
    { message: "an open checkout session needs redirect_url or client_secret", path: ["redirect_url"] },
  );
export type CheckoutSessionResult = z.infer<typeof CheckoutSessionResult>;

export const PaymentReader = z.strictObject({
  reader_id: Identifier,
  label: Identifier.optional(),
  status: z.enum(["online", "offline"]),
});
export type PaymentReader = z.infer<typeof PaymentReader>;

export const StartReaderPaymentRequest = z
  .strictObject({
    reader_id: Identifier,
    payment_method_types: z.array(PaymentMethodType).min(1),
    capture_method: PaymentCaptureMethod.default("automatic"),
  })
  .superRefine((value, ctx) => {
    if (value.capture_method === "manual" && value.payment_method_types.includes("interac_present")) {
      ctx.addIssue({
        code: "custom",
        message: "interac_present cannot be manually captured",
        path: ["capture_method"],
      });
    }
  });
export type StartReaderPaymentRequest = z.infer<typeof StartReaderPaymentRequest>;

export const StartReaderPaymentResult = z.strictObject({
  status: PaymentCallStatus,
  provider_ref: Identifier,
});
export type StartReaderPaymentResult = z.infer<typeof StartReaderPaymentResult>;

export const CancelReaderPaymentRequest = z.strictObject({
  reader_id: Identifier,
  payment_ref: Identifier,
});
export type CancelReaderPaymentRequest = z.infer<typeof CancelReaderPaymentRequest>;

export const CancelReaderPaymentResult = z.strictObject({
  status: PaymentCallStatus,
  provider_ref: Identifier,
});
export type CancelReaderPaymentResult = z.infer<typeof CancelReaderPaymentResult>;

export const CapturePaymentRequest = z.strictObject({
  payment_ref: Identifier,
});
export type CapturePaymentRequest = z.infer<typeof CapturePaymentRequest>;

export const CapturePaymentResult = z.strictObject({
  status: PaymentCallStatus,
  captured_amount_cents: NonNegativeCents,
  provider_ref: Identifier.optional(),
});
export type CapturePaymentResult = z.infer<typeof CapturePaymentResult>;

export const CancelPaymentRequest = z.strictObject({
  payment_ref: Identifier,
});
export type CancelPaymentRequest = z.infer<typeof CancelPaymentRequest>;

export const CancelPaymentResult = z.strictObject({
  status: PaymentCallStatus,
  provider_ref: Identifier.optional(),
});
export type CancelPaymentResult = z.infer<typeof CancelPaymentResult>;

/** State of the payment itself, as opposed to the outcome of one call. */
export const PaymentState = z.enum([
  "pending",
  "requires_action",
  "authorized",
  "succeeded",
  "canceled",
  "failed",
  "unknown",
]);
export type PaymentState = z.infer<typeof PaymentState>;

export const PaymentStatusResult = z.strictObject({
  status: PaymentState,
  provider_ref: Identifier,
});
export type PaymentStatusResult = z.infer<typeof PaymentStatusResult>;

/** The amount to refund, full or partial, is the attempt's amount_cents. */
export const RefundRequest = z.strictObject({
  payment_ref: Identifier,
  /** The reader to prompt when the original card must be present, as Interac refunds require. */
  reader_id: Identifier.optional(),
  reason: z.string().min(1).max(500).optional(),
});
export type RefundRequest = z.infer<typeof RefundRequest>;

export const RefundResult = z.strictObject({
  status: PaymentCallStatus,
  amount_cents: NonNegativeCents,
  /** Interac refunds may have to be completed with the original card present. */
  requires_card_present: z.boolean(),
  provider_ref: Identifier.optional(),
});
export type RefundResult = z.infer<typeof RefundResult>;

export const PaymentEventType = z.enum([
  "payment_authorized",
  "payment_succeeded",
  "payment_canceled",
  "payment_failed",
  "payment_pending",
  "payment_requires_action",
  "refund_succeeded",
  "refund_failed",
]);
export type PaymentEventType = z.infer<typeof PaymentEventType>;

/** Normalized webhook event; adapters verify signatures before returning one. */
export const PaymentEvent = z.strictObject({
  event_id: Identifier,
  type: PaymentEventType,
  provider_ref: Identifier,
  amount_cents: PositiveCents,
  currency: CurrencyCode,
  occurred_at: IsoTimestamp,
  order_ref: Identifier.optional(),
  idempotency_key: Identifier.optional(),
  attempt_id: Identifier.optional(),
});
export type PaymentEvent = z.infer<typeof PaymentEvent>;

/** Rejects an attempt prepared for another operation, or a checkout whose lines do not add up to it. */
export function assertAttemptMatches(
  attempt: PreparedPaymentAttempt,
  operation: PaymentOperation,
  lines?: readonly PaymentLineItem[],
): void {
  if (attempt.operation !== operation) {
    throw new ProviderError("invalid_request", "payment_attempt", `attempt is for ${attempt.operation}, not ${operation}`);
  }
  if (lines === undefined) return;
  const total = lines.reduce((sum, line) => sum + BigInt(line.quantity) * BigInt(line.unit_amount_cents), 0n);
  if (total !== BigInt(attempt.amount_cents)) {
    throw new ProviderError("invalid_request", "payment_attempt", `lines total ${total} cents, attempt is ${attempt.amount_cents}`);
  }
}

/**
 * Every mutating method takes a PreparedPaymentAttempt so an adapter cannot be called without
 * a persisted attempt written first; call assertAttemptMatches before contacting the provider.
 * The attempt's amount and currency are what is charged or refunded. `listReaders`, `getStatus` and
 * `findByIdempotencyKey` are read-only and do not.
 */
export interface PaymentProvider {
  readonly kind: PaymentProviderKind;
  readonly capabilities: PaymentCapabilities;
  createCheckout(
    attempt: PreparedPaymentAttempt,
    request: CreateCheckoutRequest,
  ): Promise<CheckoutSessionResult>;
  listReaders(): Promise<PaymentReader[]>;
  startReaderPayment(
    attempt: PreparedPaymentAttempt,
    request: StartReaderPaymentRequest,
  ): Promise<StartReaderPaymentResult>;
  cancelReaderPayment(
    attempt: PreparedPaymentAttempt,
    request: CancelReaderPaymentRequest,
  ): Promise<CancelReaderPaymentResult>;
  capture(attempt: PreparedPaymentAttempt, request: CapturePaymentRequest): Promise<CapturePaymentResult>;
  cancel(attempt: PreparedPaymentAttempt, request: CancelPaymentRequest): Promise<CancelPaymentResult>;
  getStatus(payment_ref: string): Promise<PaymentStatusResult>;
  /**
   * Reconciles a `checkout` or `terminal` attempt left `unknown` with no provider reference, as
   * after a timeout; with a reference, use getStatus. Null means nothing was found, which does not
   * prove nothing happened: keep the attempt `unknown` and never charge again on that alone.
   */
  findByIdempotencyKey(idempotencyKey: string): Promise<PaymentStatusResult | null>;
  refund(attempt: PreparedPaymentAttempt, request: RefundRequest): Promise<RefundResult>;
  /** Throws `authentication` on a bad signature; null for a genuine event this contract does not model. */
  verifyWebhook(rawBody: string, headers: Readonly<Record<string, string>>): Promise<PaymentEvent | null>;
}
