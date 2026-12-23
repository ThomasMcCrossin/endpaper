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
