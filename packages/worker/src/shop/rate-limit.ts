// Edge rate limiting for public storefront endpoints (checkout, search, sitemap) in both languages.
// Runs in the Worker before the store's Durable Object so floods incur zero DO invocations or row reads.
import type { Env, RateLimiter } from "../env.ts";

export type RateLimitKind = "checkout" | "search" | "sitemap";

const RETRY_AFTER_SECONDS = 60;

/** Identify which public endpoint a request targets, or null if not rate-limited here. */
export function classifyRateLimit(method: string, pathname: string): RateLimitKind | null {
  const collapsed = pathname.replace(/\/+/g, "/");
  const path = collapsed.length > 1 && collapsed.endsWith("/") ? collapsed.slice(0, -1) : collapsed;
  if (path === "/sitemap.xml" && (method === "GET" || method === "HEAD")) return "sitemap";
  const bare = /^\/(?:en|fr)(\/.*)$/.exec(path)?.[1] ?? path;
  if (bare === "/checkout" && method === "POST") return "checkout";
  if (bare === "/search" && (method === "GET" || method === "HEAD")) return "search";
  return null;
}

function limiterFor(env: Env, kind: RateLimitKind): RateLimiter | undefined {
  if (kind === "checkout") return env.LIMIT_CHECKOUT;
  if (kind === "search") return env.LIMIT_SEARCH;
  return env.LIMIT_SITEMAP;
}

function isFrench(request: Request, pathname: string): boolean {
  if (/^\/fr(\/|$)/.test(pathname)) return true;
  if (/^\/en(\/|$)/.test(pathname)) return false;
  const accept = request.headers.get("accept-language") ?? "";
  return /^\s*fr\b/i.test(accept);
}

/** Expand IPv6 and keep only its /64 prefix so rotating addresses in one /64 share one bucket. */
export function normalizeVisitorAddress(raw: string): string {
  const ip = raw.trim().toLowerCase();
  if (!ip.includes(":")) return ip;
  const clean = ip.replace(/^\[|\]$/g, "").split("%")[0]!;
  const [head = "", tail] = clean.split("::");
  const headParts = head ? head.split(":") : [];
  const tailParts = tail ? tail.split(":") : [];
  let groups: string[];
  if (tail !== undefined) {
    const missing = Math.max(0, 8 - headParts.length - tailParts.length);
    groups = [...headParts, ...Array<string>(missing).fill("0"), ...tailParts];
  } else {
    groups = headParts;
  }
  if (groups.length < 4) return clean;
  return `${groups.slice(0, 4).map((g) => g.padStart(4, "0")).join(":")}::/64`;
}

/** One-way hashed visitor key scoped to the store and endpoint; never stores raw IP addresses. */
async function visitorKey(tenantId: string, kind: RateLimitKind, request: Request): Promise<string> {
  // Trust only Cloudflare's edge-set header, never client-spoofable X-Forwarded-For.
  const raw = request.headers.get("cf-connecting-ip")?.trim() || "local";
  const normalized = normalizeVisitorAddress(raw);
  const bytes = new TextEncoder().encode(`${tenantId}:${kind}:${normalized}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hex = [...digest.subarray(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${tenantId}:${kind}:${hex}`;
}

export function rateLimitedResponse(request: Request, pathname: string): Response {
  const fr = isFrench(request, pathname);
  const lang = fr ? "fr-CA" : "en-CA";
  // Only a language the address already names: a shop without French has no /fr page to go back to.
  const prefix = /^\/(en|fr)(\/|$)/.exec(pathname)?.[1];
  const home = prefix ? `/${prefix}` : "/";
  const title = fr ? "Trop de demandes" : "Too many requests";
  const body = fr
    ? "Vous avez envoyé trop de demandes en peu de temps. Veuillez patienter une minute avant de réessayer."
    : "You have sent too many requests in a short time. Please wait a minute and try again.";
  const html = `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${title}</title><style>body{font-family:system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1.25rem;line-height:1.6}h1{font-size:1.5rem;margin:0 0 .75rem}</style></head><body><main><h1>${title}</h1><p>${body}</p><p><a href="${home}">${fr ? "Retour à la boutique" : "Back to the shop"}</a></p></main></body></html>`;
  return new Response(request.method === "HEAD" ? null : html, {
    status: 429,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "retry-after": String(RETRY_AFTER_SECONDS),
      "cache-control": "no-store",
    },
  });
}

/** Check edge rate limits for one store request. Returns a 429 Response when exceeded, else null. */
export async function checkRateLimit(request: Request, url: URL, tenantId: string, env: Env): Promise<Response | null> {
  const kind = classifyRateLimit(request.method, url.pathname);
  if (!kind) return null;
  const limiter = limiterFor(env, kind);
  if (!limiter) return null;
  const key = await visitorKey(tenantId, kind, request);
  const { success } = await limiter.limit({ key });
  return success ? null : rateLimitedResponse(request, url.pathname);
}
