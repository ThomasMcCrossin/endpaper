import { describe, expect, it } from "vitest";
import {
  CheckoutSessionResult,
  PaymentAttempt,
  PaymentEvent,
  PaymentProviderConfig,
  RefundRequest,
  RefundResult,
  StartReaderPaymentRequest,
  applicationFeeCents,
  assertAttemptMatches,
  preparePaymentAttempt,
  runPaymentAttempt,
} from "../src/payments.ts";
import type {
  PaymentAttemptInput,
  PaymentAttemptStore,
  PaymentAttemptSettledStatus,
  PaymentProvider,
  PreparedPaymentAttempt,
} from "../src/payments.ts";
import { ProviderError } from "../src/common.ts";

class MemoryAttemptStore implements PaymentAttemptStore {
  readonly rows = new Map<string, PaymentAttempt>();
  readonly calls: string[] = [];

  async prepare(attempt: PaymentAttempt): Promise<PaymentAttempt> {
    this.calls.push(`prepare:${attempt.idempotency_key}`);
    for (const row of this.rows.values()) {
      if (row.idempotency_key === attempt.idempotency_key) return { ...row };
    }
    this.rows.set(attempt.attempt_id, { ...attempt });
    return { ...attempt };
  }

  async markSubmitted(attempt_id: string): Promise<PaymentAttempt> {
    this.calls.push(`markSubmitted:${attempt_id}`);
    const row = this.rows.get(attempt_id);
    if (!row) throw new Error(`missing attempt ${attempt_id}`);
    if (row.status !== "prepared") throw new ProviderError("conflict", "memory", `attempt is ${row.status}`);
    const updated: PaymentAttempt = { ...row, status: "submitted" };
    this.rows.set(attempt_id, updated);
    return { ...updated };
  }

  async recordProviderRef(attempt_id: string, provider_ref: string): Promise<PaymentAttempt> {
    this.calls.push(`recordProviderRef:${attempt_id}:${provider_ref}`);
    const row = this.rows.get(attempt_id);
    if (!row) throw new Error(`missing attempt ${attempt_id}`);
    const updated: PaymentAttempt = { ...row, provider_ref };
    this.rows.set(attempt_id, updated);
    return { ...updated };
  }

  async settle(
    attempt_id: string,
    status: PaymentAttemptSettledStatus,
    provider_ref?: string,
  ): Promise<PaymentAttempt> {
    this.calls.push(`settle:${attempt_id}:${status}`);
    const row = this.rows.get(attempt_id);
    if (!row) throw new Error(`missing attempt ${attempt_id}`);
    const updated: PaymentAttempt = {
      ...row,
      status,
      ...(provider_ref === undefined ? {} : { provider_ref }),
    };
    this.rows.set(attempt_id, updated);
    return { ...updated };
  }

  get(attempt_id: string): PaymentAttempt | undefined {
    return this.rows.get(attempt_id);
  }
}

const baseInput: PaymentAttemptInput = {
  attempt_id: "att_1001",
  order_ref: "order_5001",
  operation: "checkout",
  idempotency_key: "idem_5001",
  amount_cents: 2500,
  currency: "CAD",
  created_at: "2026-03-10T15:30:00Z",
};

function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected function to throw");
}

describe("applicationFeeCents", () => {
  it("rounds basis points half-up to whole cents", () => {
    expect(applicationFeeCents(2500, 250)).toBe(63);
    expect(applicationFeeCents(1000, 250)).toBe(25);
    expect(applicationFeeCents(1, 5000)).toBe(1);
    expect(applicationFeeCents(1, 4999)).toBe(0);
    expect(applicationFeeCents(3, 5000)).toBe(2);
    expect(applicationFeeCents(12345, 1234)).toBe(1523);
    expect(applicationFeeCents(2500, 0)).toBe(0);
    expect(applicationFeeCents(0, 250)).toBe(0);
  });

  it("never exceeds the amount and stays exact for large safe integers", () => {
    expect(applicationFeeCents(999, 10_000)).toBe(999);
    const amount = Number.MAX_SAFE_INTEGER;
    const fee = applicationFeeCents(amount, 5000);
    expect(Number.isSafeInteger(fee)).toBe(true);
    expect(fee).toBeLessThanOrEqual(amount);
    expect(fee).toBe(4_503_599_627_370_496);
  });

  it("rejects bad amounts and rates with RangeError", () => {
    for (const [amount, basisPoints] of [
      [-1, 100],
      [100, -1],
      [100, 10_001],
      [100.5, 100],
      [100, 12.5],
      [Number.NaN, 100],
      [100, Number.NaN],
      [Number.POSITIVE_INFINITY, 100],
      [100, Number.POSITIVE_INFINITY],
    ] as const) {
      expect(() => applicationFeeCents(amount, basisPoints)).toThrow(RangeError);
    }
  });
});

describe("PaymentProviderConfig", () => {
  it("parses each provider kind and rejects invalid credentials or fields", () => {
    expect(PaymentProviderConfig.parse({ kind: "mock" })).toEqual({ kind: "mock" });
    expect(
      PaymentProviderConfig.parse({
        kind: "stripe",
        secret_key: "sk_test_123",
        webhook_secret: "whsec_123",
        publishable_key: "pk_test_123",
      }),
    ).toEqual({
      kind: "stripe",
      secret_key: "sk_test_123",
      webhook_secret: "whsec_123",
      publishable_key: "pk_test_123",
    });
    expect(
      PaymentProviderConfig.parse({
        kind: "stripe_connect",
        platform_secret_key: "sk_platform",
        webhook_secret: "whsec_platform",
        connected_account_id: "acct_123ABC",
        application_fee_bp: 250,
      }),
    ).toEqual({
      kind: "stripe_connect",
      platform_secret_key: "sk_platform",
      webhook_secret: "whsec_platform",
      connected_account_id: "acct_123ABC",
      application_fee_bp: 250,
    });

    expect(PaymentProviderConfig.safeParse({ kind: "mock", secret_key: "x" }).success).toBe(false);
    expect(PaymentProviderConfig.safeParse({ kind: "stripe", secret_key: "sk_x", webhook_secret: "" }).success).toBe(
      false,
    );
    expect(PaymentProviderConfig.safeParse({ kind: "stripe", secret_key: "sk_x" }).success).toBe(false);
    expect(
      PaymentProviderConfig.safeParse({
        kind: "stripe_connect",
        platform_secret_key: "sk_x",
        webhook_secret: "whsec_x",
        connected_account_id: "acct_",
      }).success,
    ).toBe(false);
    expect(
      PaymentProviderConfig.safeParse({
        kind: "stripe_connect",
        platform_secret_key: "sk_x",
        webhook_secret: "whsec_x",
        connected_account_id: "acct-123",
      }).success,
    ).toBe(false);
    expect(
      PaymentProviderConfig.safeParse({
        kind: "stripe_connect",
        platform_secret_key: "sk_x",
        webhook_secret: "whsec_x",
        connected_account_id: "acct_123",
        application_fee_bp: 10_001,
      }).success,
    ).toBe(false);
    expect(
      PaymentProviderConfig.safeParse({
        kind: "stripe_connect",
        platform_secret_key: "sk_x",
        webhook_secret: "whsec_x",
        connected_account_id: "acct_123",
        application_fee_bp: 1.5,
      }).success,
    ).toBe(false);
  });

  it("checks key prefixes without repeating the value", () => {
    const stripe = { kind: "stripe", secret_key: "rk_test_1", webhook_secret: "whsec_1", publishable_key: "pk_test_1" };
    expect(PaymentProviderConfig.safeParse(stripe).success).toBe(true);
    const connect = { kind: "stripe_connect", platform_secret_key: "sk_test_1", webhook_secret: "whsec_1", connected_account_id: "acct_1" };
    const cases = [
      { ...stripe, publishable_key: "sk_live_leaked" },
      { ...stripe, secret_key: "pk_live_leaked" },
      { ...stripe, webhook_secret: "sk_live_leaked" },
      { ...connect, platform_secret_key: "pk_live_leaked" },
      { ...connect, webhook_secret: "live_leaked" },
    ];
    for (const config of cases) {
      const result = PaymentProviderConfig.safeParse(config);
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).not.toContain("leaked");
    }
  });
});

describe("preparePaymentAttempt", () => {
  it("persists a prepared row and returns the existing row for an identical duplicate", async () => {
    const store = new MemoryAttemptStore();
    const first = await preparePaymentAttempt(store, baseInput);
    expect(first.status).toBe("prepared");
    expect(store.get(baseInput.attempt_id)).toEqual({
      ...baseInput,
      status: "prepared",
    });

    const second = await preparePaymentAttempt(store, baseInput);
    expect(second).toEqual(first);
    expect(store.rows.size).toBe(1);
    expect(store.calls).toEqual(["prepare:idem_5001", "prepare:idem_5001"]);
  });

  it("rejects the same idempotency key used for a different payment", async () => {
    const mismatches: Partial<PaymentAttemptInput>[] = [
      { order_ref: "order_9999" },
      { operation: "refund" },
      { amount_cents: 2501 },
      { currency: "USD" },
    ];
    for (const mismatch of mismatches) {
      const store = new MemoryAttemptStore();
      await preparePaymentAttempt(store, baseInput);
      const error = await preparePaymentAttempt(store, { ...baseInput, ...mismatch }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ProviderError);
      expect((error as ProviderError).code).toBe("conflict");
    }
  });

  it("refuses to hand back an attempt that is no longer prepared", async () => {
    for (const status of ["submitted", "succeeded", "failed", "unknown"] as const) {
      const store = new MemoryAttemptStore();
      const prepared = await preparePaymentAttempt(store, baseInput);
      if (status === "submitted") {
        await store.markSubmitted(prepared.attempt_id);
      } else {
        await store.settle(prepared.attempt_id, status);
      }
      const error = await preparePaymentAttempt(store, baseInput).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ProviderError);
      expect((error as ProviderError).code).toBe("conflict");
    }
  });

  it("brands only attempts obtained through preparePaymentAttempt", async () => {
    const store = new MemoryAttemptStore();
    const prepared = await preparePaymentAttempt(store, baseInput);
    expect(prepared.attempt_id).toBe(baseInput.attempt_id);
    // @ts-expect-error a plain persisted row is not a PreparedPaymentAttempt
    const unbranded: PreparedPaymentAttempt = store.get(baseInput.attempt_id)!;
    expect(unbranded.attempt_id).toBe(baseInput.attempt_id);
  });
});

describe("runPaymentAttempt", () => {
  it("persists submission before calling the provider and settles success", async () => {
    const store = new MemoryAttemptStore();
    let sawStatusDuringCall: string | undefined;

    const outcome = await runPaymentAttempt(store, baseInput, async (attempt) => {
      sawStatusDuringCall = store.get(attempt.attempt_id)?.status;
      expect(store.calls).toEqual(["prepare:idem_5001", "markSubmitted:att_1001"]);
      return { status: "succeeded" as const, provider_ref: "pay_123" };
    });

    expect(sawStatusDuringCall).toBe("submitted");
    expect(store.calls).toEqual(["prepare:idem_5001", "markSubmitted:att_1001", "settle:att_1001:succeeded"]);
    expect(outcome.result).toEqual({ status: "succeeded", provider_ref: "pay_123" });
    expect(outcome.attempt.status).toBe("succeeded");
    expect(outcome.attempt.provider_ref).toBe("pay_123");
    expect(store.get(baseInput.attempt_id)?.status).toBe("succeeded");
  });

  it("leaves pending and requires_action attempts submitted", async () => {
    for (const status of ["pending", "requires_action"] as const) {
      const store = new MemoryAttemptStore();
      const outcome = await runPaymentAttempt(store, baseInput, async () => ({ status }));
      expect(outcome.attempt.status).toBe("submitted");
      expect(store.get(baseInput.attempt_id)?.status).toBe("submitted");
      expect(store.calls).toEqual(["prepare:idem_5001", "markSubmitted:att_1001"]);
      expect(store.calls.some((call) => call.startsWith("settle:"))).toBe(false);
    }
  });

  it("settles failed result as failed and unknown result as unknown", async () => {
    for (const status of ["failed", "unknown"] as const) {
      const store = new MemoryAttemptStore();
      await runPaymentAttempt(store, baseInput, async () => ({ status }));
      expect(store.get(baseInput.attempt_id)?.status).toBe(status);
      expect(store.calls.at(-1)).toBe(`settle:att_1001:${status}`);
    }
  });

  it("settles unknown_outcome errors as unknown and rethrows the same error", async () => {
    const store = new MemoryAttemptStore();
    const timeout = new ProviderError("unknown_outcome", "mock", "provider timed out");
    const error = await runPaymentAttempt(store, baseInput, async () => {
      throw timeout;
    }).catch((e: unknown) => e);
    expect(error).toBe(timeout);
    expect(store.get(baseInput.attempt_id)?.status).toBe("unknown");
    expect(store.calls.at(-1)).toBe("settle:att_1001:unknown");
  });

  it("settles unexpected exceptions as unknown and rethrows them", async () => {
    const store = new MemoryAttemptStore();
    const failure = new Error("socket closed");
    const error = await runPaymentAttempt(store, baseInput, async () => {
      throw failure;
    }).catch((e: unknown) => e);
    expect(error).toBe(failure);
    expect(store.get(baseInput.attempt_id)?.status).toBe("unknown");
  });

  it("settles other provider errors as failed and rethrows them", async () => {
    const store = new MemoryAttemptStore();
    const declined = new ProviderError("declined", "mock", "card declined");
    const error = await runPaymentAttempt(store, baseInput, async () => {
      throw declined;
    }).catch((e: unknown) => e);
    expect(error).toBe(declined);
    expect(store.get(baseInput.attempt_id)?.status).toBe("failed");
    expect(store.calls.at(-1)).toBe("settle:att_1001:failed");
  });

  it("does not call the provider again for a settled duplicate key", async () => {
    const store = new MemoryAttemptStore();
    let calls = 0;
    await runPaymentAttempt(store, baseInput, async () => {
      calls += 1;
      return { status: "succeeded" as const, provider_ref: "pay_1" };
    });
    const error = await runPaymentAttempt(store, baseInput, async () => {
      calls += 1;
      return { status: "succeeded" as const, provider_ref: "pay_2" };
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).code).toBe("conflict");
    expect(calls).toBe(1);
    expect(store.rows.size).toBe(1);
    expect(store.get(baseInput.attempt_id)?.provider_ref).toBe("pay_1");
  });
});

describe("payment request and result schemas", () => {
  it("rejects manual capture for Interac on a reader", () => {
    const manualInterac = StartReaderPaymentRequest.safeParse({
      reader_id: "reader_1",
      payment_method_types: ["interac_present"],
      capture_method: "manual",
    });
    expect(manualInterac.success).toBe(false);

    const manualCard = StartReaderPaymentRequest.parse({
      reader_id: "reader_1",
      payment_method_types: ["card_present"],
      capture_method: "manual",
    });
    expect(manualCard.capture_method).toBe("manual");

    expect(
      StartReaderPaymentRequest.safeParse({
        reader_id: "reader_1",
        payment_method_types: ["interac_present"],
        capture_method: "automatic",
      }).success,
    ).toBe(true);

    expect(
      StartReaderPaymentRequest.safeParse({
        reader_id: "reader_1",
        payment_method_types: ["interac_present"],
      }).success,
    ).toBe(true);

    expect(
      StartReaderPaymentRequest.safeParse({
        reader_id: "reader_1",
        payment_method_types: [],
      }).success,
    ).toBe(false);
  });

  it("requires a checkout redirect URL or client secret", () => {
    expect(
      CheckoutSessionResult.safeParse({
        status: "requires_action",
        provider_ref: "cs_1",
      }).success,
    ).toBe(false);
    expect(
      CheckoutSessionResult.parse({
        status: "requires_action",
        provider_ref: "cs_1",
        redirect_url: "https://example.com/checkout/cs_1",
      }).redirect_url,
    ).toBe("https://example.com/checkout/cs_1");
    expect(
      CheckoutSessionResult.safeParse({
        status: "requires_action",
        provider_ref: "cs_1",
        client_secret: "cs_1_secret",
      }).success,
    ).toBe(true);
    expect(
      CheckoutSessionResult.safeParse({
        status: "requires_action",
        provider_ref: "cs_1",
        redirect_url: "https://example.com/checkout/cs_1",
        extra: true,
      }).success,
    ).toBe(false);
  });

  it("models partial refunds and Interac card-present refunds", () => {
    expect(RefundRequest.parse({ payment_ref: "pay_1" })).toEqual({ payment_ref: "pay_1" });
    // The amount comes only from the persisted attempt, so a second source is rejected.
    expect(RefundRequest.safeParse({ payment_ref: "pay_1", amount_cents: 500 }).success).toBe(false);

    expect(
      RefundResult.parse({
        status: "requires_action",
        amount_cents: 500,
        requires_card_present: true,
      }),
    ).toEqual({
      status: "requires_action",
      amount_cents: 500,
      requires_card_present: true,
    });
    expect(
      RefundResult.safeParse({ status: "succeeded", amount_cents: 500 }).success,
    ).toBe(false);
  });

  it("normalizes payment events and rejects malformed rows", () => {
    const event = PaymentEvent.parse({
      event_id: "evt_1",
      type: "payment_succeeded",
      provider_ref: "pay_1",
      amount_cents: 2500,
      currency: "CAD",
      occurred_at: "2026-03-10T15:31:00Z",
      order_ref: "order_5001",
    });
    expect(event.type).toBe("payment_succeeded");
    expect(
      PaymentEvent.safeParse({
        event_id: "evt_1",
        type: "payment_succeeded",
        provider_ref: "pay_1",
        amount_cents: 2500,
        currency: "cad",
        occurred_at: "2026-03-10T15:31:00Z",
      }).success,
    ).toBe(false);
    expect(
      PaymentEvent.safeParse({
        event_id: "evt_1",
        type: "charge_succeeded",
        provider_ref: "pay_1",
        amount_cents: 2500,
        currency: "CAD",
        occurred_at: "2026-03-10T15:31:00Z",
      }).success,
    ).toBe(false);
    expect(PaymentAttempt.safeParse({ ...baseInput, status: "prepared", amount_cents: 0 }).success).toBe(false);
  });

  it("accepts a provider implementation that takes only prepared attempts", async () => {
    const provider: PaymentProvider = {
      kind: "mock",
      capabilities: {
        online_checkout: true,
        card_present: true,
        interac_present: true,
        manual_capture: false,
        partial_refunds: true,
      },
      async createCheckout(attempt, request) {
        expect(attempt.status).toBe("prepared");
        expect(request.capture_method).toBe("automatic");
        return {
          status: "requires_action",
          provider_ref: "cs_1",
          redirect_url: "https://example.com/checkout/cs_1",
        };
      },
      async listReaders() {
        return [{ reader_id: "reader_1", status: "online" }];
      },
      async startReaderPayment(_attempt, request) {
        return { status: "pending", provider_ref: request.reader_id };
      },
      async cancelReaderPayment(_attempt, request) {
        return { status: "succeeded", provider_ref: request.payment_ref };
      },
      async capture(_attempt, request) {
        return { status: "succeeded", captured_amount_cents: 2500, provider_ref: request.payment_ref };
      },
      async cancel(_attempt, request) {
        return { status: "succeeded", provider_ref: request.payment_ref };
      },
      async getStatus(payment_ref) {
        return { status: "succeeded", provider_ref: payment_ref };
      },
      async findByIdempotencyKey(key) {
        return key === baseInput.idempotency_key ? { status: "succeeded", provider_ref: "pay_1" } : null;
      },
      async refund(attempt, request) {
        return {
          status: "succeeded",
          amount_cents: attempt.amount_cents,
          requires_card_present: false,
          provider_ref: request.payment_ref,
        };
      },
      async verifyWebhook() {
        return {
          event_id: "evt_1",
          type: "payment_succeeded",
          provider_ref: "pay_1",
          amount_cents: 2500,
          currency: "CAD",
          occurred_at: "2026-03-10T15:31:00Z",
        };
      },
    };

    const store = new MemoryAttemptStore();
    const prepared = await preparePaymentAttempt(store, baseInput);
    const session = await provider.createCheckout(prepared, {
      lines: [{ description: "Book", quantity: 2, unit_amount_cents: 1250 }],
      success_url: "https://example.com/ok",
      cancel_url: "https://example.com/cancel",
      capture_method: "automatic",
    });
    expect(session.provider_ref).toBe("cs_1");
    expect(await provider.listReaders()).toEqual([{ reader_id: "reader_1", status: "online" }]);
    expect(await provider.getStatus("pay_1")).toEqual({ status: "succeeded", provider_ref: "pay_1" });
    // An attempt that timed out has only its key to be looked up by.
    expect(await provider.findByIdempotencyKey(prepared.idempotency_key)).toEqual({ status: "succeeded", provider_ref: "pay_1" });
    expect(await provider.findByIdempotencyKey("never-sent")).toBeNull();
  });

  it("saves the provider reference while a payment is still pending", async () => {
    const store = new MemoryAttemptStore();
    const { attempt } = await runPaymentAttempt(store, baseInput, async () => ({ status: "pending", provider_ref: "pay_9" }));
    expect(attempt).toMatchObject({ status: "submitted", provider_ref: "pay_9" });
    expect(store.get(baseInput.attempt_id)).toMatchObject({ status: "submitted", provider_ref: "pay_9" });
  });

  it("calls the provider once when two callers race on one idempotency key", async () => {
    const store = new MemoryAttemptStore();
    let calls = 0;
    const call = async () => {
      calls += 1;
      return { status: "succeeded" as const, provider_ref: "pay_1" };
    };
    const outcomes = await Promise.allSettled([runPaymentAttempt(store, baseInput, call), runPaymentAttempt(store, baseInput, call)]);
    expect(calls).toBe(1);
    expect(outcomes.map((o) => o.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  it("rejects an attempt for another operation or a cart that does not add up", async () => {
    const attempt = await preparePaymentAttempt(new MemoryAttemptStore(), { ...baseInput, amount_cents: 2500 });
    const lines = [{ description: "Book", quantity: 2, unit_amount_cents: 1250 }];
    expect(() => assertAttemptMatches(attempt, "checkout", lines)).not.toThrow();
    expect(thrownBy(() => assertAttemptMatches(attempt, "refund"))).toMatchObject({ code: "invalid_request" });
    expect(thrownBy(() => assertAttemptMatches(attempt, "checkout", [...lines, ...lines]))).toMatchObject({ code: "invalid_request" });
  });

  it("surfaces thrown RangeError from fee helpers", () => {
    expect(thrownBy(() => applicationFeeCents(-1, 100))).toBeInstanceOf(RangeError);
  });
});
