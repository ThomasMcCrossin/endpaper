import { describe, expect, it } from "vitest";
import { ProviderError } from "../src/common.ts";
import {
  CheckoutSessionResult,
  CreateCheckoutRequest,
  PaymentProviderConfig,
  StartReaderPaymentRequest,
  assertAttemptMatches,
  preparePaymentAttempt,
  runPaymentAttempt,
} from "../src/payments.ts";
import type { PaymentAttempt, PaymentAttemptInput, PaymentAttemptStore, PaymentCallOutcome } from "../src/payments.ts";

function memoryStore() {
  const rows = new Map<string, PaymentAttempt>();
  const update = (id: string, change: Partial<PaymentAttempt>) => {
    const row = { ...rows.get(id)!, ...change };
    rows.set(id, row);
    return { ...row };
  };
  const store: PaymentAttemptStore = {
    async prepare(attempt) {
      const existing = [...rows.values()].find((row) => row.idempotency_key === attempt.idempotency_key);
      if (existing) return { ...existing };
      rows.set(attempt.attempt_id, { ...attempt });
      return { ...attempt };
    },
    async markSubmitted(id) {
      if (rows.get(id)!.status !== "prepared") throw new ProviderError("conflict", "memory", "already submitted");
      return update(id, { status: "submitted" });
    },
    async recordProviderRef(id, provider_ref) {
      return update(id, { provider_ref });
    },
    async settle(id, status, provider_ref) {
      return update(id, { status, ...(provider_ref === undefined ? {} : { provider_ref }) });
    },
  };
  return { store, row: () => rows.get("att_1") };
}

const input: PaymentAttemptInput = {
  attempt_id: "att_1",
  order_ref: "order_1",
  operation: "checkout",
  idempotency_key: "idem_1",
  amount_cents: 2500,
  currency: "CAD",
  created_at: "2026-03-10T15:30:00Z",
};

describe("payment attempts", () => {
  it("stores the attempt as submitted before calling the provider, then settles it", async () => {
    const { store, row } = memoryStore();
    let during: string | undefined;
    const { attempt } = await runPaymentAttempt(store, input, async () => {
      during = row()?.status;
      return { status: "succeeded", provider_ref: "pay_1" };
    });
    expect(during).toBe("submitted");
    expect(attempt).toMatchObject({ status: "succeeded", provider_ref: "pay_1" });
  });

  it("calls the provider once for one idempotency key, even when two callers race", async () => {
    const { store } = memoryStore();
    let calls = 0;
    const call = async (): Promise<PaymentCallOutcome> => {
      calls += 1;
      return { status: "succeeded" };
    };
    expect((await preparePaymentAttempt(store, input)).attempt_id).toBe("att_1");
    expect((await preparePaymentAttempt(store, { ...input, attempt_id: "att_2" })).attempt_id).toBe("att_1");

    await Promise.allSettled([runPaymentAttempt(store, input, call), runPaymentAttempt(store, input, call)]);
    await expect(runPaymentAttempt(store, input, call)).rejects.toMatchObject({ code: "conflict" });
    await expect(preparePaymentAttempt(store, input)).rejects.toMatchObject({ code: "conflict" });
    expect(calls).toBe(1);
  });

  it("refuses a key that was used for a different payment", async () => {
    const { store } = memoryStore();
    await preparePaymentAttempt(store, input);
    for (const other of [
      { order_ref: "order_2" },
      { operation: "refund" },
      { amount_cents: 2501 },
      { currency: "USD" },
    ] as const) {
      await expect(preparePaymentAttempt(store, { ...input, ...other })).rejects.toThrow("different payment");
    }
  });

  it("settles a definite refusal as failed and anything uncertain as unknown", async () => {
    for (const [error, status] of [
      [new ProviderError("declined", "mock", "card declined"), "failed"],
      [new ProviderError("unknown_outcome", "mock", "timed out"), "unknown"],
      [new Error("socket closed"), "unknown"],
    ] as const) {
      const { store, row } = memoryStore();
      await expect(runPaymentAttempt(store, input, () => Promise.reject(error))).rejects.toBe(error);
      expect(row()?.status).toBe(status);
    }
  });

  it("stores a payment the provider reports as failed or unknown that way", async () => {
    for (const status of ["failed", "unknown"] as const) {
      const { store, row } = memoryStore();
      await runPaymentAttempt(store, input, async () => ({ status }));
      expect(row()?.status).toBe(status);
    }
  });

  it("never calls the provider for anything but a positive whole number of cents", async () => {
    let calls = 0;
    for (const amount_cents of [0, -2500, 10.5]) {
      const { store } = memoryStore();
      const call = async (): Promise<PaymentCallOutcome> => {
        calls += 1;
        return { status: "succeeded" };
      };
      await expect(runPaymentAttempt(store, { ...input, amount_cents }, call)).rejects.toThrow();
    }
    expect(calls).toBe(0);
  });

  it("keeps a pending payment open with its provider reference", async () => {
    for (const status of ["pending", "requires_action"] as const) {
      const { store, row } = memoryStore();
      await runPaymentAttempt(store, input, async () => ({ status, provider_ref: "pay_9" }));
      expect(row()).toMatchObject({ status: "submitted", provider_ref: "pay_9" });
    }
  });

  it("refuses an attempt for another operation or lines that do not add up to it", async () => {
    const attempt = await preparePaymentAttempt(memoryStore().store, input);
    const line = { description: "Book", quantity: 2, unit_amount_cents: 1250 };
    expect(() => assertAttemptMatches(attempt, "checkout", [line])).not.toThrow();
    expect(() => assertAttemptMatches(attempt, "refund")).toThrow("not refund");
    expect(() => assertAttemptMatches(attempt, "checkout", [{ ...line, unit_amount_cents: 1249 }])).toThrow("2498");
  });
});

describe("payment requests and results", () => {
  it("refuses manual capture for Interac", () => {
    const reader = { reader_id: "r1", capture_method: "manual" };
    const parse = (type: string) => StartReaderPaymentRequest.safeParse({ ...reader, payment_method_types: [type] });
    expect(parse("card_present").success).toBe(true);
    expect(parse("interac_present").success).toBe(false);
  });

  it("requires an open checkout to have a way to continue", () => {
    const open = { provider_ref: "cs_1", status: "requires_action" };
    expect(CheckoutSessionResult.safeParse(open).success).toBe(false);
    expect(CheckoutSessionResult.safeParse({ ...open, status: "pending" }).success).toBe(false);
    expect(CheckoutSessionResult.safeParse({ ...open, client_secret: "s" }).success).toBe(true);
    expect(CheckoutSessionResult.safeParse({ ...open, status: "failed" }).success).toBe(true);
  });

  it("refuses script URLs for checkout redirects", () => {
    const url = "javascript:alert(1)";
    const result = { status: "pending", provider_ref: "cs_1", redirect_url: url };
    expect(CheckoutSessionResult.safeParse(result).success).toBe(false);
    const request = {
      lines: [{ description: "Book", quantity: 1, unit_amount_cents: 100 }],
      success_url: "https://example.com/ok",
      cancel_url: "https://example.com/no",
      capture_method: "automatic",
    };
    expect(CreateCheckoutRequest.safeParse(request).success).toBe(true);
    expect(CreateCheckoutRequest.safeParse({ ...request, success_url: url }).success).toBe(false);
    expect(CreateCheckoutRequest.safeParse({ ...request, cancel_url: url }).success).toBe(false);
  });

  it("rejects a key with the wrong prefix without repeating it", () => {
    const stripe = { kind: "stripe", secret_key: "sk_test_1", webhook_secret: "whsec_1" };
    const connect = {
      kind: "stripe_connect",
      platform_secret_key: "sk_test_1",
      webhook_secret: "whsec_1",
      connected_account_id: "acct_1",
    };
    for (const config of [
      { ...stripe, secret_key: "pk_live_leaked" },
      { ...stripe, webhook_secret: "sk_live_leaked" },
      { ...stripe, publishable_key: "sk_live_leaked" },
      { ...connect, platform_secret_key: "pk_live_leaked" },
      { ...connect, webhook_secret: "live_leaked" },
    ]) {
      const result = PaymentProviderConfig.safeParse(config);
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).not.toContain("leaked");
    }
  });

  it("marks a provider error retryable only when the provider certainly did nothing", () => {
    const retryable = (code: ConstructorParameters<typeof ProviderError>[0]) =>
      new ProviderError(code, "mock", "x").retryable;
    expect(retryable("rate_limited")).toBe(true);
    expect(retryable("unavailable")).toBe(true);
    expect(retryable("unknown_outcome")).toBe(false);
    expect(retryable("declined")).toBe(false);
  });
});
