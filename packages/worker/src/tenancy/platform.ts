// The operator API under /platform/: create stores, give them hostnames, suspend and delete them.
import type { Page } from "@endpaper/admin";
import { z } from "zod";
import { hashKey } from "../auth.ts";
import { type PageRequest, pageLimit } from "../db/store.ts";
import { AppError, conflict, notFound } from "../errors.ts";
import type { CustomHostnames } from "./custom-hostnames.ts";
import { isLocalHost, normalizeHostname } from "./hosts.ts";
import {
  type HostnameRecord, type HostnameStatus, hostnameTaken, type ResolvedHost, type TenantRecord,
  type TenantStatus, type TenantWithHostnames,
} from "./registry.ts";

/** registry.ts, seen from outside its database. */
export interface Directory {
  resolveHost(hostname: string): Promise<ResolvedHost | null>;
  createTenant(input: { id: string; name: string; now: string }): Promise<void>;
  getTenant(id: string): Promise<TenantWithHostnames | null>;
  listTenants(request: PageRequest): Promise<Page<TenantRecord>>;
  addHostname(input: { tenant_id: string; hostname: string; status: HostnameStatus; external_id: string | null; now: string }): Promise<void>;
  removeHostname(tenant_id: string, hostname: string): Promise<void>;
  setHostnameStatus(tenant_id: string, hostname: string, status: HostnameStatus): Promise<void>;
  setTenantStatus(id: string, status: TenantStatus, now: string): Promise<void>;
  beginDeletion(id: string, now: string): Promise<void>;
  deleteTenant(id: string): Promise<void>;
}

export interface TenantObject {
  provision(input: { tenant_id: string; name: string; owner_key_hash: string }): Promise<void>;
  setStatus(status: TenantStatus): Promise<void>;
  setOwnerKey(hash: string): Promise<void>;
  purge(): Promise<void>;
}

export interface PlatformDeps {
  token: string | null;
  directory: Directory;
  tenant(tenant_id: string): TenantObject;
  customHostnames: CustomHostnames | null;
  now(): Date;
}

const BODY_LIMIT = 16 * 1024;

const reply = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

const failure = (status: number, code: string, message: string, fields: Record<string, string> = {}, headers?: Record<string, string>): Response =>
  reply(status, { error: { code, message, fields } }, headers);

async function authorize(request: Request, token: string): Promise<boolean> {
  const given = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  // Digests have one length, so the comparison reveals nothing about the token.
  const [a, b] = await Promise.all([hashKey(given ?? ""), hashKey(token)]);
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return given !== undefined && difference === 0;
}

/** Reads at most the limit, whatever Content-Length claims. */
async function readBody(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > BODY_LIMIT) {
      await reader.cancel();
      throw new AppError(413, "too_large", "The request is too large. Send less than 16 KB.");
    }
    text += decoder.decode(value, { stream: true });
  }
  try {
    return JSON.parse(text + decoder.decode());
  } catch {
    throw new AppError(400, "invalid_json", "The request body must be JSON.");
  }
}

async function parse<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  const result = schema.safeParse(await readBody(request));
  if (result.success) return result.data;
  const fields: Record<string, string> = {};
  for (const issue of result.error.issues) fields[String(issue.path[0] ?? "body")] ??= issue.message;
  throw new AppError(422, "invalid", "Some fields need attention.", fields);
}

const hostname = z.string({ error: "Enter a hostname." }).transform((value, ctx) => {
  const host = normalizeHostname(value.trim());
  if (host) return host;
  ctx.addIssue({ code: "custom", message: "Enter a domain name such as books.example.com." });
  return z.NEVER;
});
const name = z.string({ error: "Enter the store name." }).trim().min(1, "Enter the store name.").max(120, "Use 120 characters or fewer.");

const CreateTenant = z.object({ name, hostname });
const AddHostname = z.object({ hostname });
const Confirm = z.object({ confirm: z.string({ error: "Type the store name to confirm." }) });

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const newTenantId = (): string =>
  `t_${[...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
const newOwnerKey = (): string => `epk_${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;

async function findTenant(deps: PlatformDeps, id: string): Promise<TenantWithHostnames> {
  const tenant = await deps.directory.getTenant(id);
  if (!tenant) throw notFound("The tenant");
  return tenant;
}

async function findHostname(deps: PlatformDeps, id: string, host: string): Promise<HostnameRecord> {
  const record = (await findTenant(deps, id)).hostnames.find((h) => h.hostname === host);
  if (!record) throw notFound("The hostname");
  return record;
}

function adapterFor(deps: PlatformDeps): CustomHostnames {
  if (deps.customHostnames) return deps.customHostnames;
  throw new AppError(503, "custom_hostnames_unavailable", "Custom hostnames are not configured. Set the Cloudflare zone and API token first.");
}

/** Registers the hostname with Cloudflare, then points it at the tenant. Undoes the first if the second fails. */
async function attachHostname(deps: PlatformDeps, tenantId: string, host: string): Promise<void> {
  const adapter = host === "localhost" ? null : deps.customHostnames;
  const made = adapter ? await adapter.create(host) : null;
  try {
    await deps.directory.addHostname({
      tenant_id: tenantId, hostname: host, external_id: made?.external_id ?? null,
      status: !made || made.active ? "active" : "pending", now: deps.now().toISOString(),
    });
  } catch (error) {
    if (adapter && made) await attempt(() => adapter.remove(made.external_id));
    throw error;
  }
}

/** Cleanup after a failure: log what could not be undone and keep the first error. */
async function attempt(undo: () => Promise<void>): Promise<void> {
  try {
    await undo();
  } catch (error) {
    console.error("platform cleanup failed", error);
  }
}

async function createStore(request: Request, deps: PlatformDeps): Promise<Response> {
  const input = await parse(request, CreateTenant);
  if (await deps.directory.resolveHost(input.hostname)) throw hostnameTaken();
  const id = newTenantId();
  const ownerKey = newOwnerKey();
  const owner_key_hash = await hashKey(ownerKey);
  const object = deps.tenant(id);
  await deps.directory.createTenant({ id, name: input.name, now: deps.now().toISOString() });
  try {
    // Provisioned before the hostname exists, so no hostname can reach an empty store.
    await object.provision({ tenant_id: id, name: input.name, owner_key_hash });
    await attachHostname(deps, id, input.hostname);
  } catch (error) {
    await attempt(() => object.setStatus("closed")); // only a closed store can be erased
    await attempt(() => object.purge());
    await attempt(async () => {
      await deps.directory.setTenantStatus(id, "closed", deps.now().toISOString());
      await deps.directory.deleteTenant(id);
    });
    throw error;
  }
  // A store on this machine is reached the way this request was: there is no certificate or port 443 there.
  const { protocol, port } = new URL(request.url);
  const origin = isLocalHost(input.hostname) ? `${protocol}//${input.hostname}${port ? `:${port}` : ""}` : `https://${input.hostname}`;
  return reply(201, { tenant: await findTenant(deps, id), owner_key: ownerKey, admin_url: `${origin}/admin` });
}

async function deleteStore(request: Request, deps: PlatformDeps, id: string): Promise<Response> {
  const { confirm } = await parse(request, Confirm);
  const tenant = await findTenant(deps, id);
  if (tenant.status !== "closed") throw conflict("tenant_not_closed", "Close the store before deleting it.");
  if (confirm !== tenant.name)
    throw new AppError(422, "invalid", "The name does not match.", { confirm: "Type the store name exactly." });
  if (tenant.hostnames.some((h) => h.external_id)) adapterFor(deps); // fail before beginning what cannot finish
  // From here the store stays closed and takes no new hostname until it is gone.
  await deps.directory.beginDeletion(id, deps.now().toISOString());
  // Read again: one may have been added before the line above.
  const { hostnames } = await findTenant(deps, id);
  const adapter = hostnames.some((h) => h.external_id) ? adapterFor(deps) : null;
  // Hostnames go first, so a failure later never leaves one pointing at a purged store.
  for (const { hostname: host, external_id } of hostnames) {
    if (external_id) await adapter!.remove(external_id);
    await deps.directory.removeHostname(id, host);
  }
  // A resume sent before the store was closed may only now have reached it, so close it again: the object
  // erases nothing else, and repeating the delete must always be able to finish.
  const object = deps.tenant(id);
  await object.setStatus("closed");
  await object.purge();
  await deps.directory.deleteTenant(id);
  return reply(200, { deleted: id });
}

const ACTIONS: Record<string, TenantStatus> = { suspend: "suspended", resume: "active", close: "closed" };

async function setStatus(deps: PlatformDeps, id: string, status: TenantStatus): Promise<Response> {
  await findTenant(deps, id);
  const store = () => deps.tenant(id).setStatus(status);
  const directory = () => deps.directory.setTenantStatus(id, status, deps.now().toISOString());
  // Closing stops the store first, so it serves nothing even if the second write fails. Opening and
  // suspending ask the directory first, which refuses a store being deleted before the store changes.
  // Either way, repeating the request finishes a half-made change.
  for (const write of status === "closed" ? [store, directory] : [directory, store]) await write();
  return reply(200, { tenant: await findTenant(deps, id) });
}

async function rotateOwnerKey(deps: PlatformDeps, id: string): Promise<Response> {
  const tenant = await findTenant(deps, id);
  const ownerKey = newOwnerKey();
  await deps.tenant(id).setOwnerKey(await hashKey(ownerKey));
  return reply(200, { tenant, owner_key: ownerKey });
}

async function addStoreHostname(request: Request, deps: PlatformDeps, id: string): Promise<Response> {
  const input = await parse(request, AddHostname);
  await findTenant(deps, id);
  if (await deps.directory.resolveHost(input.hostname)) throw hostnameTaken();
  await attachHostname(deps, id, input.hostname);
  return reply(201, { tenant: await findTenant(deps, id) });
}

async function removeStoreHostname(deps: PlatformDeps, id: string, host: string): Promise<Response> {
  const { external_id } = await findHostname(deps, id, host);
  if (external_id) await adapterFor(deps).remove(external_id);
  await deps.directory.removeHostname(id, host);
  return reply(200, { tenant: await findTenant(deps, id) });
}

async function refreshHostname(deps: PlatformDeps, id: string, host: string): Promise<Response> {
  const { external_id } = await findHostname(deps, id, host);
  if (external_id) {
    const active = await adapterFor(deps).status(external_id);
    await deps.directory.setHostnameStatus(id, host, active ? "active" : "pending");
  }
  return reply(200, { tenant: await findTenant(deps, id) });
}

type Handlers = Record<string, () => Promise<Response>>;

function pathHost(segment: string): string {
  let decoded = "";
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // Falls through to not found.
  }
  const host = normalizeHostname(decoded);
  if (!host) throw notFound("The hostname");
  return host;
}

/** The methods each path answers, or null for a path that does not exist. */
function route(request: Request, url: URL, deps: PlatformDeps): Handlers | null {
  const [root, collection, id, part, value, action, ...rest] = url.pathname.split("/").slice(1);
  if (root !== "platform" || collection !== "tenants" || rest.length) return null;
  if (id === undefined) {
    return {
      GET: async () => {
        const limit = url.searchParams.get("limit");
        const page = { cursor: url.searchParams.get("cursor"), ...(limit === null ? {} : { limit: Number(limit) }) };
        pageLimit(page);
        return reply(200, await deps.directory.listTenants(page));
      },
      POST: () => createStore(request, deps),
    };
  }
  if (!id) return null;
  if (part === undefined) {
    return {
      GET: async () => reply(200, { tenant: await findTenant(deps, id) }),
      DELETE: () => deleteStore(request, deps, id),
    };
  }
  if (part === "hostnames") {
    if (value === undefined) return { POST: () => addStoreHostname(request, deps, id) };
    if (!value) return null;
    if (action === undefined) return { DELETE: async () => removeStoreHostname(deps, id, pathHost(value)) };
    return action === "refresh" ? { POST: async () => refreshHostname(deps, id, pathHost(value)) } : null;
  }
  if (value !== undefined) return null;
  if (part === "rotate-owner-key") return { POST: () => rotateOwnerKey(deps, id) };
  return Object.hasOwn(ACTIONS, part) ? { POST: () => setStatus(deps, id, ACTIONS[part]!) } : null;
}

export async function handlePlatform(request: Request, deps: PlatformDeps): Promise<Response> {
  try {
    if (!deps.token) return failure(503, "platform_unavailable", "The operator API is off. Set a platform token to use it.");
    if (!await authorize(request, deps.token))
      return failure(401, "unauthorized", "Sign in with the platform token.", {}, { "www-authenticate": "Bearer" });
    const handlers = route(request, new URL(request.url), deps);
    if (!handlers) return failure(404, "not_found", "That address was not found.");
    const handler = Object.hasOwn(handlers, request.method) ? handlers[request.method] : undefined;
    if (!handler) return failure(405, "method_not_allowed", "That method is not allowed here.", {}, { allow: Object.keys(handlers).join(", ") });
    return await handler();
  } catch (error) {
    if (error instanceof AppError) return failure(error.status, error.code, error.message, error.fields);
    console.error("platform request failed", error);
    return failure(500, "internal", "Something went wrong. Try again.");
  }
}
