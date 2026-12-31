import { beforeEach, describe, expect, it, vi } from "vitest";
import { Sql } from "../src/db/sql.ts";
import { cloudflareCustomHostnames, type CustomHostnames } from "../src/tenancy/custom-hostnames.ts";
import { HostCache, isLocalHost, normalizeHostname } from "../src/tenancy/hosts.ts";
import { type Directory, handlePlatform, type PlatformDeps, type TenantObject } from "../src/tenancy/platform.ts";
import * as registry from "../src/tenancy/registry.ts";
import { NodeSqlDriver } from "./support/tenant.ts";

let sql: Sql;
let calls: string[];
let object: TenantObject;
let adapter: CustomHostnames;
let deps: PlatformDeps;

beforeEach(() => {
  sql = new Sql(new NodeSqlDriver());
  registry.migrateRegistry(sql);
  calls = [];
  object = {
    provision: vi.fn(async () => {}),
    setStatus: vi.fn(async (status) => { calls.push(`object:${status}`); }),
    setOwnerKey: vi.fn(async () => {}),
    purge: vi.fn(async () => { calls.push("purge"); }),
  };
  adapter = {
    create: vi.fn(async () => ({ external_id: "ch_1", active: false })),
    status: vi.fn(async () => true),
    remove: vi.fn(async () => { calls.push("cf:remove"); }),
  };
  const directory: Directory = {
    resolveHost: async (h) => registry.resolveHost(sql, h),
    createTenant: async (input) => registry.createTenant(sql, input),
    getTenant: async (id) => registry.getTenant(sql, id),
    listTenants: async (page) => registry.listTenants(sql, page),
    addHostname: async (input) => registry.addHostname(sql, input),
    removeHostname: async (id, h) => { calls.push("removeHostname"); registry.removeHostname(sql, id, h); },
    setHostnameStatus: async (id, h, s) => registry.setHostnameStatus(sql, id, h, s),
    setTenantStatus: async (id, s, now) => registry.setTenantStatus(sql, id, s, now),
    beginDeletion: async (id, now) => registry.beginDeletion(sql, id, now),
    deleteTenant: async (id) => registry.deleteTenant(sql, id),
  };
  deps = { token: "operator-token", directory, tenant: () => object, customHostnames: adapter, now: () => new Date("2026-12-21T15:00:00Z") };
});

async function call(method: string, path: string, body?: unknown, token: string | null = "operator-token") {
  const response = await handlePlatform(new Request(`https://platform.example${path}`, {
    method, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), deps);
  return { status: response.status, body: await response.json() as any };
}
const create = (hostname = "books.example.com") => call("POST", "/platform/tenants", { name: "Northern Leaf Books", hostname });
const count = () => registry.listTenants(sql, {}).items.length;
const closedStore = async () => {
  const id = (await create()).body.tenant.id as string;
  await call("POST", `/platform/tenants/${id}/close`);
  calls = [];
  return id;
};
const remove = (id: string, confirm = "Northern Leaf Books") => call("DELETE", `/platform/tenants/${id}`, { confirm });

describe("hostnames", () => {
  it("belong to one store and never move", async () => {
    const first = (await create()).body.tenant.id;
    expect((await create()).body.error.code).toBe("hostname_taken");
    expect(count()).toBe(1);
    const second = (await create("other.example.com")).body.tenant.id;
    const hostname = { tenant_id: second, hostname: "books.example.com", status: "active" as const, external_id: null, now: "x" };
    expect(() => registry.addHostname(sql, hostname)).toThrow("already in use");
    expect(() => registry.removeHostname(sql, second, "books.example.com")).toThrow("not found");
    expect(registry.resolveHost(sql, "books.example.com")?.tenant_id).toBe(first);
  });

  it("are matched without regard to case, port or a trailing dot, and local only for this machine", () => {
    expect(normalizeHostname("Books.Example.COM.:8787")).toBe("books.example.com");
    // An IP address or a non-ASCII look-alike is no hostname.
    for (const bad of ["127.0.0.1", "\u212A.example.com", "books.example.com..", "user@example.com"]) expect(normalizeHostname(bad)).toBeNull();
    for (const host of ["localhost", "books.localhost", "127.0.0.1", "[::1]"]) expect(isLocalHost(host), host).toBe(true);
    for (const host of ["localhost.example.com", "notlocalhost", "127.0.0.1.example.com"]) expect(isLocalHost(host), host).toBe(false);
  });

  it("are cached briefly, and never across a clear", async () => {
    let now = 0;
    const cache = new HostCache(() => now);
    const found = { tenant_id: "t_a", status: "active" as const };
    const load = vi.fn(async (host: string) => (host === "a.example" ? found : null));
    const both = async () => { await cache.resolve("a.example", load); await cache.resolve("b.example", load); };
    await both();
    now = 9_999;
    await both();
    expect(load).toHaveBeenCalledTimes(2);
    now = 10_000;
    await both();
    expect(load).toHaveBeenCalledTimes(3);
    now = 60_000;
    await cache.resolve("a.example", load);
    expect(load).toHaveBeenCalledTimes(4);
    cache.clear();
    await cache.resolve("a.example", async () => { cache.clear(); return found; });
    await cache.resolve("a.example", load);
    expect(load).toHaveBeenCalledTimes(5);
  });
});

describe("operator API", () => {
  it("is off without a token and refuses a wrong one", async () => {
    deps.token = null;
    expect((await call("GET", "/platform/tenants")).status).toBe(503);
    deps.token = "operator-token";
    for (const token of [null, "operator-toke", "wrong"]) expect((await call("GET", "/platform/tenants", undefined, token)).status).toBe(401);
  });

  it("undoes a create that fails part way, leaving the hostname free", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const add = deps.directory.addHostname;
    deps.directory.addHostname = async () => { throw new Error("down"); };
    expect((await create()).status).toBe(500);
    expect(calls).toEqual(["cf:remove", "object:closed", "purge"]);
    expect(count()).toBe(0);
    deps.directory.addHostname = add;
    expect((await create()).status).toBe(201);
  });

  it("deletes only a closed store whose name is confirmed, hostnames first", async () => {
    const id = (await create()).body.tenant.id;
    expect((await remove(id)).status).toBe(409);
    expect(() => registry.deleteTenant(sql, id)).toThrow("Close the store");
    await call("POST", `/platform/tenants/${id}/close`);
    expect((await remove(id, "northern leaf books")).status).toBe(422);
    expect(object.purge).not.toHaveBeenCalled();
    calls = [];
    expect((await remove(id)).status).toBe(200);
    expect(calls).toEqual(["cf:remove", "removeHostname", "object:closed", "purge"]);
    expect(count()).toBe(0);
  });

  it("keeps a store closed while it is being deleted, and finishes an interrupted delete", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const id = await closedStore();
    const during: string[] = [];
    vi.mocked(adapter.remove).mockImplementationOnce(async () => {
      for (const action of ["resume", "suspend"]) during.push((await call("POST", `/platform/tenants/${id}/${action}`)).body.error.code);
      during.push((await call("POST", `/platform/tenants/${id}/hostnames`, { hostname: "late.example.com" })).body.error.code);
    });
    vi.mocked(object.purge).mockRejectedValueOnce(new Error("down"));
    expect((await remove(id)).status).toBe(500);
    expect(during).toEqual(["tenant_deleting", "tenant_deleting", "tenant_deleting"]);
    expect(calls).not.toContain("object:active");
    expect((await call("GET", `/platform/tenants/${id}`)).body.tenant).toMatchObject({ status: "closed", deleting: true });
    expect((await call("POST", `/platform/tenants/${id}/resume`)).body.error.code).toBe("tenant_deleting");
    expect((await remove(id)).status).toBe(200);
    expect(count()).toBe(0);
  });

  it("never puts the Cloudflare token in an error", async () => {
    const token = "cf-secret-token";
    const send = async () => Response.json({ success: false, errors: [{ code: 9109, message: token }] }, { status: 403 });
    const api = cloudflareCustomHostnames({ zone_id: "zone1", api_token: token, fetch: send as typeof fetch });
    const error = await api.create("a.example.com").then(() => null, (e: Error) => e);
    expect(error?.message).toContain("code 9109");
    expect(JSON.stringify([error, error?.message, error?.stack])).not.toContain(token);
  });
});
