import { describe, expect, it } from "vitest";
import {
  ENTITLEMENT_FEATURES,
  EntitlementError,
  SelfHostedEntitlements,
  StaticPlanEntitlements,
  TenantEntitlements,
  canOpenTill,
  canSpendAiCredits,
  hasFeature,
  requireFeature,
} from "../src/entitlements.ts";
import type { EntitlementProvider } from "../src/entitlements.ts";

const FULL: TenantEntitlements = {
  max_tills: 3,
  managed_edi: true,
  wallet_passes: false,
  managed_feeds: true,
  custom_domain: false,
  ai_credits: 500,
};

const STARTER: TenantEntitlements = {
  max_tills: 1,
  managed_edi: false,
  wallet_passes: false,
  managed_feeds: true,
  custom_domain: false,
  ai_credits: 100,
};

const GROWTH: TenantEntitlements = {
  max_tills: 5,
  managed_edi: true,
  wallet_passes: true,
  managed_feeds: true,
  custom_domain: true,
  ai_credits: null,
};

describe("TenantEntitlements schema", () => {
  it("accepts bounded values and null unlimited values", () => {
    expect(TenantEntitlements.parse(FULL)).toEqual(FULL);
    const unlimited = { ...FULL, max_tills: null, ai_credits: null };
    expect(TenantEntitlements.parse(unlimited)).toEqual(unlimited);
  });

  it("rejects negative, zero, fractional, or non-finite integers", () => {
    expect(TenantEntitlements.safeParse({ ...FULL, max_tills: 0 }).success).toBe(false);
    expect(TenantEntitlements.safeParse({ ...FULL, max_tills: -1 }).success).toBe(false);
    expect(TenantEntitlements.safeParse({ ...FULL, max_tills: 1.5 }).success).toBe(false);
    expect(TenantEntitlements.safeParse({ ...FULL, max_tills: Number.NaN }).success).toBe(false);
    expect(TenantEntitlements.safeParse({ ...FULL, max_tills: Number.POSITIVE_INFINITY }).success).toBe(false);
    expect(TenantEntitlements.safeParse({ ...FULL, ai_credits: -1 }).success).toBe(false);
    expect(TenantEntitlements.safeParse({ ...FULL, ai_credits: 2.5 }).success).toBe(false);
    expect(TenantEntitlements.safeParse({ ...FULL, ai_credits: Number.NaN }).success).toBe(false);
  });

  it("requires every field and rejects unknown keys", () => {
    const missing = { ...FULL } as Record<string, unknown>;
    delete missing.managed_edi;
    expect(TenantEntitlements.safeParse(missing).success).toBe(false);
    expect(TenantEntitlements.safeParse({ ...FULL, extra: true }).success).toBe(false);
    expect(TenantEntitlements.safeParse({ ...FULL, managed_edi: "yes" }).success).toBe(false);
  });
});

describe("SelfHostedEntitlements", () => {
  it("unlocks everything by default", async () => {
    const provider = new SelfHostedEntitlements();
    expect(await provider.getEntitlements("tenant-a")).toEqual({
      max_tills: null,
      managed_edi: true,
      wallet_passes: true,
      managed_feeds: true,
      custom_domain: true,
      ai_credits: null,
    });
  });

  it("returns a fresh object each call so callers cannot mutate shared state", async () => {
    const provider = new SelfHostedEntitlements();
    const first = await provider.getEntitlements("tenant-a");
    const second = await provider.getEntitlements("tenant-a");
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    first.managed_edi = false;
    first.max_tills = 1;
    expect((await provider.getEntitlements("tenant-a")).managed_edi).toBe(true);
    expect((await provider.getEntitlements("tenant-a")).max_tills).toBeNull();
  });

  it("allows an operator to restrict defaults", async () => {
    const provider = new SelfHostedEntitlements({
      max_tills: 2,
      managed_edi: false,
      ai_credits: 100,
    });
    expect(await provider.getEntitlements("tenant-a")).toEqual({
      max_tills: 2,
      managed_edi: false,
      wallet_passes: true,
      managed_feeds: true,
      custom_domain: true,
      ai_credits: 100,
    });
  });

  it("validates overrides through the schema", () => {
    expect(() => new SelfHostedEntitlements({ max_tills: 0 })).toThrow();
    expect(() => new SelfHostedEntitlements({ ai_credits: -1 })).toThrow();
    expect(() => new SelfHostedEntitlements({ extra: true } as never)).toThrow();
  });
});

describe("entitlement helpers", () => {
  it("canOpenTill respects limited and unlimited plans", () => {
    const limited: TenantEntitlements = { ...FULL, max_tills: 2 };
    expect(canOpenTill(limited, 0)).toBe(true);
    expect(canOpenTill(limited, 1)).toBe(true);
    expect(canOpenTill(limited, 2)).toBe(false);
    expect(canOpenTill(limited, 3)).toBe(false);
    expect(canOpenTill({ ...FULL, max_tills: null }, 100)).toBe(true);
  });

  it("canOpenTill rejects NaN, negative, fractional, and invalid limits with RangeError", () => {
    expect(() => canOpenTill(FULL, Number.NaN)).toThrow(RangeError);
    expect(() => canOpenTill(FULL, -1)).toThrow(RangeError);
    expect(() => canOpenTill(FULL, 1.5)).toThrow(RangeError);
    expect(() => canOpenTill({ ...FULL, max_tills: 0 }, 0)).toThrow(RangeError);
    expect(() => canOpenTill({ ...FULL, max_tills: Number.NaN }, 0)).toThrow(RangeError);
  });

  it("canSpendAiCredits respects limits and exact boundaries", () => {
    const limited: TenantEntitlements = { ...FULL, ai_credits: 100 };
    expect(canSpendAiCredits(limited, 0, 100)).toBe(true);
    expect(canSpendAiCredits(limited, 60, 40)).toBe(true);
    expect(canSpendAiCredits(limited, 60, 41)).toBe(false);
    expect(canSpendAiCredits(limited, 101, 0)).toBe(false);
    expect(canSpendAiCredits({ ...FULL, ai_credits: 0 }, 0, 0)).toBe(true);
    expect(canSpendAiCredits({ ...FULL, ai_credits: 0 }, 0, 1)).toBe(false);
    expect(canSpendAiCredits({ ...FULL, ai_credits: null }, 1_000_000, 1_000_000)).toBe(true);
  });

  it("canSpendAiCredits rejects invalid integers with RangeError", () => {
    expect(() => canSpendAiCredits(FULL, Number.NaN, 0)).toThrow(RangeError);
    expect(() => canSpendAiCredits(FULL, -1, 0)).toThrow(RangeError);
    expect(() => canSpendAiCredits(FULL, 0.5, 0)).toThrow(RangeError);
    expect(() => canSpendAiCredits(FULL, 0, Number.NaN)).toThrow(RangeError);
    expect(() => canSpendAiCredits(FULL, 0, -1)).toThrow(RangeError);
    expect(() => canSpendAiCredits(FULL, 0, 1.5)).toThrow(RangeError);
    expect(() => canSpendAiCredits({ ...FULL, ai_credits: -1 }, 0, 0)).toThrow(RangeError);
  });

  it("hasFeature reads the boolean flags", () => {
    expect(ENTITLEMENT_FEATURES).toEqual(["managed_edi", "wallet_passes", "managed_feeds", "custom_domain"]);
    expect(hasFeature(FULL, "managed_edi")).toBe(true);
    expect(hasFeature(FULL, "wallet_passes")).toBe(false);
    expect(hasFeature(FULL, "managed_feeds")).toBe(true);
    expect(hasFeature(FULL, "custom_domain")).toBe(false);
  });

  it("requireFeature returns quietly when allowed and throws EntitlementError when missing", () => {
    expect(() => requireFeature(FULL, "managed_edi")).not.toThrow();
    let caught: unknown;
    try {
      requireFeature(FULL, "custom_domain");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EntitlementError);
    expect((caught as EntitlementError).entitlement).toBe("custom_domain");
    expect((caught as EntitlementError).name).toBe("EntitlementError");
  });
});

describe("StaticPlanEntitlements", () => {
  const tenants = new Map<string, string>([
    ["tenant-starter", "starter"],
    ["tenant-growth", "growth"],
  ]);

  it("looks up entitlements from the tenant's plan", async () => {
    const hosted = new StaticPlanEntitlements({ starter: STARTER, growth: GROWTH }, async (id) => tenants.get(id));
    expect(await hosted.getEntitlements("tenant-starter")).toEqual(STARTER);
    expect(await hosted.getEntitlements("tenant-growth")).toEqual(GROWTH);
  });

  it("accepts a Map of plans and returns fresh objects", async () => {
    const hosted = new StaticPlanEntitlements(new Map([["starter", STARTER]]), async () => "starter");
    const first = await hosted.getEntitlements("tenant-starter");
    first.managed_feeds = false;
    const second = await hosted.getEntitlements("tenant-starter");
    expect(second).toEqual(STARTER);
    expect(second).not.toBe(first);
  });

  it("fails closed with EntitlementError for an unknown or missing plan", async () => {
    const hosted = new StaticPlanEntitlements({ starter: STARTER }, async (id) => {
      if (id === "tenant-starter") return "starter";
      if (id === "tenant-unknown-plan") return "enterprise";
      return null;
    });
    for (const tenantId of ["tenant-unknown-plan", "tenant-missing-plan"]) {
      let caught: unknown;
      try {
        await hosted.getEntitlements(tenantId);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(EntitlementError);
      expect((caught as EntitlementError).entitlement).toBe("plan");
    }
  });

  it("validates plan entitlements at construction", () => {
    expect(() => new StaticPlanEntitlements({ broken: { ...STARTER, max_tills: 0 } }, async () => "broken")).toThrow();
  });

  it("can be swapped with SelfHostedEntitlements in the same calling function", async () => {
    async function canOpenAnotherTill(
      provider: EntitlementProvider,
      tenant_id: string,
      open_tills: number,
    ): Promise<boolean> {
      const entitlements = await provider.getEntitlements(tenant_id);
      return canOpenTill(entitlements, open_tills);
    }

    const hosted = new StaticPlanEntitlements({ starter: STARTER, growth: GROWTH }, async (id) => tenants.get(id));
    const selfHosted = new SelfHostedEntitlements({ max_tills: 2 });

    expect(await canOpenAnotherTill(selfHosted, "tenant-local", 1)).toBe(true);
    expect(await canOpenAnotherTill(selfHosted, "tenant-local", 2)).toBe(false);
    expect(await canOpenAnotherTill(hosted, "tenant-starter", 0)).toBe(true);
    expect(await canOpenAnotherTill(hosted, "tenant-starter", 1)).toBe(false);
    expect(await canOpenAnotherTill(hosted, "tenant-growth", 4)).toBe(true);
    expect(await canOpenAnotherTill(hosted, "tenant-growth", 5)).toBe(false);
  });
});
