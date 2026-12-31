// The Worker: works out which store a hostname belongs to and hands the request to that store's
// Durable Object. It holds no store data.
import { type Env, objects, TENANT_HEADER } from "./env.ts";
import { AppError } from "./errors.ts";
import { errorResponse, json, secure, unexpected } from "./http.ts";
import { checkRateLimit } from "./shop/rate-limit.ts";
import { cloudflareCustomHostnames } from "./tenancy/custom-hostnames.ts";
import { HostCache, isLocalHost, normalizeHostname } from "./tenancy/hosts.ts";
import { handlePlatform } from "./tenancy/platform.ts";
import { REGISTRY_NAME, remoteDirectory } from "./tenancy/registry-do.ts";

export { BusinessDO } from "./tenant/business-do.ts";
export type { SnapshotStore } from "./backup.ts";
export type { BackupArchive, Snapshot } from "./backup-storage.ts";
export type { SftpIdentity } from "./context.ts";
export { TenantRegistry } from "./tenancy/registry-do.ts";

const hosts = new HostCache();

async function route(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const { BusinessDO, TenantRegistry } = objects(ctx);
  const directory = remoteDirectory(TenantRegistry.get(TenantRegistry.idFromName(REGISTRY_NAME)));
  const tenant = (id: string) => BusinessDO.get(BusinessDO.idFromName(id));

  if (url.pathname === "/healthz") return secure(json({ ok: true }));
  const host = normalizeHostname(url.host);
  if (url.pathname.startsWith("/platform/")) {
    if (env.PLATFORM_HOSTNAME && (!host || host !== normalizeHostname(env.PLATFORM_HOSTNAME))) return secure(new Response("Not found", { status: 404 }));
    const answer = await handlePlatform(request, {
      token: env.PLATFORM_ADMIN_TOKEN || null,
      directory,
      tenant,
      customHostnames: env.SAAS_ZONE_ID && env.SAAS_API_TOKEN
        ? cloudflareCustomHostnames({ zone_id: env.SAAS_ZONE_ID, api_token: env.SAAS_API_TOKEN, fetch: (input, init) => fetch(input, init) }) : null,
      now: () => new Date(),
    });
    if (request.method !== "GET" && (answer.ok || answer.status >= 500)) hosts.clear(); // a hostname may have moved
    return secure(answer);
  }
  const found = host ? await hosts.resolve(host, (name) => directory.resolveHost(name)) : null;
  if (!found) return secure(new Response("No store uses this address.", { status: 404 }));
  const limited = await checkRateLimit(request, url, found.tenant_id, env);
  if (limited) return secure(limited);
  const forwarded = new Request(request, { redirect: "manual" });
  forwarded.headers.set(TENANT_HEADER, found.tenant_id);
  return tenant(found.tenant_id).fetch(forwarded);
}

const httpsRequired = (): AppError => new AppError(403, "https_required",
  "Nothing was done, because this was sent over plain HTTP, where others can read it. Use the https address, and replace any key that was sent this way.");

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const remote = !isLocalHost(url.hostname);
    // Refused before anything is looked up or read. The health check carries nothing secret.
    if (remote && url.protocol === "http:" && url.pathname !== "/healthz") {
      if (request.method !== "GET" && request.method !== "HEAD") return secure(errorResponse(url.pathname, httpsRequired()));
      url.protocol = "https:";
      return secure(new Response(null, { status: 308, headers: { location: url.href } }));
    }
    let response: Response;
    try {
      response = await route(request, env, ctx, url);
    } catch (error) {
      console.error("request failed", error);
      response = secure(errorResponse(url.pathname, unexpected()));
    }
    if (!remote || url.protocol !== "https:") return response;
    const answer = new Response(response.body, response); // an object's answer has fixed headers
    answer.headers.set("strict-transport-security", "max-age=31536000");
    return answer;
  },
} satisfies ExportedHandler<Env>;
