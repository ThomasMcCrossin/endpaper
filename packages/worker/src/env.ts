import type { BusinessDO } from "./tenant/business-do.ts";
import type { TenantRegistry } from "./tenancy/registry-do.ts";

export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** Bindings from cloudflare.config.ts. Every one is optional except where a comment says so. */
export interface Env {
  /** Bearer token for `/platform/*`. Provisioning is off without it. */
  PLATFORM_ADMIN_TOKEN?: string;
  /** Serve `/platform/*` on this hostname only. Set it when stores have their own hostnames. */
  PLATFORM_HOSTNAME?: string;
  /** 32 random bytes in base64. Seals supplier and provider credentials; without it none are stored. */
  CREDENTIAL_KEY?: string;
  /** Cloudflare for SaaS zone and token, for stores that bring their own domain. */
  SAAS_ZONE_ID?: string;
  SAAS_API_TOKEN?: string;
  /** Private R2 bucket for automatic daily backups, one prefix per store. */
  BACKUPS?: R2Bucket;
  /** Edge rate limiters for public storefront endpoints. */
  LIMIT_CHECKOUT?: RateLimiter;
  LIMIT_SEARCH?: RateLimiter;
  LIMIT_SITEMAP?: RateLimiter;
}

/** Durable Object classes this Worker exports, as `ctx.exports` presents them. */
export interface Objects {
  BusinessDO: DurableObjectNamespace<BusinessDO>;
  TenantRegistry: DurableObjectNamespace<TenantRegistry>;
}
export const objects = (ctx: { exports: unknown }): Objects => ctx.exports as Objects;

/** Set by the Worker after it has resolved the hostname, and removed from anything a client sends. */
export const TENANT_HEADER = "x-endpaper-tenant";
