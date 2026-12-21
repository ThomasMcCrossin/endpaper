import { z } from "zod";

export const TenantEntitlements = z.strictObject({
  max_tills: z.number().int().positive().nullable(),
  managed_edi: z.boolean(),
  wallet_passes: z.boolean(),
  managed_feeds: z.boolean(),
  custom_domain: z.boolean(),
  ai_credits: z.number().int().nonnegative().nullable(),
});
export type TenantEntitlements = z.infer<typeof TenantEntitlements>;

export interface EntitlementProvider {
  getEntitlements(tenant_id: string): Promise<TenantEntitlements>;
}

export class EntitlementError extends Error {
  readonly entitlement: string;

  constructor(entitlement: string, message: string) {
    super(message);
    this.name = "EntitlementError";
    this.entitlement = entitlement;
  }
}

export const ENTITLEMENT_FEATURES = ["managed_edi", "wallet_passes", "managed_feeds", "custom_domain"] as const;
export type EntitlementFeature = (typeof ENTITLEMENT_FEATURES)[number];

function assertNonNegativeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer`);
  }
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
}

export class SelfHostedEntitlements implements EntitlementProvider {
  readonly #entitlements: TenantEntitlements;

  constructor(overrides: Partial<TenantEntitlements> = {}) {
    this.#entitlements = TenantEntitlements.parse({
      max_tills: null,
      managed_edi: true,
      wallet_passes: true,
      managed_feeds: true,
      custom_domain: true,
      ai_credits: null,
      ...overrides,
    });
  }

  async getEntitlements(_tenant_id: string): Promise<TenantEntitlements> {
    return TenantEntitlements.parse(this.#entitlements);
  }
}

export function canOpenTill(entitlements: TenantEntitlements, open_tills: number): boolean {
  assertNonNegativeInteger(open_tills, "open_tills");
  if (entitlements.max_tills === null) return true;
  assertPositiveInteger(entitlements.max_tills, "max_tills");
  return open_tills < entitlements.max_tills;
}

export function canSpendAiCredits(entitlements: TenantEntitlements, used: number, requested: number): boolean {
  assertNonNegativeInteger(used, "used");
  assertNonNegativeInteger(requested, "requested");
  if (entitlements.ai_credits === null) return true;
  assertNonNegativeInteger(entitlements.ai_credits, "ai_credits");
  return used <= entitlements.ai_credits && requested <= entitlements.ai_credits - used;
}

export function hasFeature(entitlements: TenantEntitlements, feature: EntitlementFeature): boolean {
  return entitlements[feature] === true;
}

export function requireFeature(entitlements: TenantEntitlements, feature: EntitlementFeature): void {
  if (!hasFeature(entitlements, feature)) {
    throw new EntitlementError(feature, `Feature "${feature}" is not enabled for this tenant`);
  }
}

export type TenantPlanLookup = (tenant_id: string) => Promise<string | null | undefined>;

export type EntitlementPlanMap =
  | ReadonlyMap<string, TenantEntitlements>
  | Record<string, TenantEntitlements>;

// Example hosted billing adapter: plan lookup is injected, no billing SDK is pulled in.
export class StaticPlanEntitlements implements EntitlementProvider {
  readonly #plans: ReadonlyMap<string, TenantEntitlements>;
  readonly #planFor: TenantPlanLookup;

  constructor(plans: EntitlementPlanMap, planFor: TenantPlanLookup) {
    const parsedPlans = new Map<string, TenantEntitlements>();
    if (plans instanceof Map) {
      for (const [plan, entitlements] of plans) {
        parsedPlans.set(plan, TenantEntitlements.parse(entitlements));
      }
    } else {
      for (const [plan, entitlements] of Object.entries(plans)) {
        parsedPlans.set(plan, TenantEntitlements.parse(entitlements));
      }
    }
    this.#plans = parsedPlans;
    this.#planFor = planFor;
  }

  async getEntitlements(tenant_id: string): Promise<TenantEntitlements> {
    const plan = await this.#planFor(tenant_id);
    const entitlements = plan === null || plan === undefined ? undefined : this.#plans.get(plan);
    if (entitlements === undefined) {
      const label = plan === null || plan === undefined ? "(none)" : plan;
      throw new EntitlementError("plan", `Unknown plan "${label}" for tenant "${tenant_id}"`);
    }
    return TenantEntitlements.parse(entitlements);
  }
}
