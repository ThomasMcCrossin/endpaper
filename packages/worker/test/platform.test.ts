import { beforeEach, describe, expect, it, vi } from "vitest";
import { hashKey } from "../src/auth.ts";
import { Sql } from "../src/db/sql.ts";
import { cloudflareCustomHostnames, type CustomHostnames } from "../src/tenancy/custom-hostnames.ts";
import { type Directory, handlePlatform, type PlatformDeps, type TenantObject } from "../src/tenancy/platform.ts";
import * as registry from "../src/tenancy/registry.ts";
import { NodeSqlDriver } from "./support/tenant.ts";

let sql: Sql;
let calls: string[];
let object: TenantObject;
let adapter: CustomHostnames;
let deps: PlatformDeps;

function directory(): Directory {
  return {
    resolveHost: async (h) => registry.resolveHost(sql, h),
    createTenant: async (input) => registry.createTenant(sql, input),
    getTenant: async (id) => registry.getTenant(sql, id),
    listTenants: async (page) => registry.listTenants(sql, page),
    addHostname: async (input) => { calls.push("addHostname"); registry.addHostname(sql, input); },
    removeHostname: async (id, h) => { calls.push("removeHostname"); registry.removeHostname(sql, id, h); },
    setHostnameStatus: async (id, h, s) => registry.setHostnameStatus(sql, id, h, s),
    setTenantStatus: async (id, s, now) => { calls.push(`directory:${s}`); registry.setTenantStatus(sql, id, s, now); },
    deleteTenant: async (id) => registry.deleteTenant(sql, id),
  };
}

beforeEach(() => {
  sql = new Sql(new NodeSqlDriver());
  registry.migrateRegistry(sql);
  calls = [];
  object = {
    provision: vi.fn(async () => { calls.push("provision"); }),
    setStatus: vi.fn(async (s) => { calls.push(`object:${s}`); }),
    setOwnerKey: vi.fn(async () => {}),
    purge: vi.fn(async () => { calls.push("purge"); }),
  };
  adapter = {
    create: vi.fn(async () => ({ external_id: "ch_1", active: false })),
    status: vi.fn(async () => true),
    remove: vi.fn(async () => { calls.push("cf:remove"); }),
  };
  deps = { token: "operator-token", directory: directory(), tenant: () => object, customHostnames: adapter, now: () => new Date("2026-12-21T15:00:00Z") };
});

async function call(method: string, path: string, body?: unknown, token: string | null = "operator-token") {
  const response = await handlePlatform(new Request(`https://platform.example${path}`, {
    method,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  }), deps);
  return { status: response.status, headers: response.headers, body: await response.json() as any };
}
const create = (hostname = "books.example.com") => call("POST", "/platform/tenants", { name: "Northern Leaf Books", hostname });
const count = () => registry.listTenants(sql, {}).items.length;

describe("platform API", () => {
  it("is off without a token and refuses a wrong one", async () => {
    deps.token = null;
    expect((await call("GET", "/platform/tenants")).status).toBe(503);
    deps.token = "operator-token";
    expect((await call("GET", "/platform/tenants", undefined, null)).status).toBe(401);
    expect((await call("GET", "/platform/tenants", undefined, "operator-toke")).status).toBe(401);
    expect((await call("GET", "/platform/nothing", undefined, "wrong")).status).toBe(401);
  });

  it("creates a store, provisioning it before the hostname points at it", async () => {
    const { status, body } = await create("Books.Example.com.");
    expect(status).toBe(201);
    expect(body.tenant.id).toMatch(/^t_[0-9a-f]{32}$/);
    expect(body.owner_key).toMatch(/^epk_[A-Za-z0-9_-]{43}$/);
    expect(body.admin_url).toBe("https://books.example.com/admin");
    expect(body.tenant.hostnames).toMatchObject([{ hostname: "books.example.com", status: "pending", external_id: "ch_1" }]);
    expect(object.provision).toHaveBeenCalledWith({ tenant_id: body.tenant.id, name: "Northern Leaf Books", owner_key_hash: await hashKey(body.owner_key) });
    expect(calls).toEqual(["provision", "addHostname"]);
    expect(JSON.stringify((await call("GET", `/platform/tenants/${body.tenant.id}`)).body)).not.toContain("epk_");
  });

  it("refuses a hostname in use before doing any work", async () => {
    await create();
    calls = [];
    const again = await create();
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("hostname_taken");
    expect(calls).toEqual([]);
    expect(count()).toBe(1);
  });

  it.each(["provision", "cloudflare", "directory"])("undoes a create that fails at %s, leaving the hostname free", async (step) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const boom = async (): Promise<never> => { throw new Error("secret detail"); };
    const add = deps.directory.addHostname;
    if (step === "provision") vi.mocked(object.provision).mockImplementationOnce(boom);
    if (step === "cloudflare") vi.mocked(adapter.create).mockImplementationOnce(boom);
    if (step === "directory") deps.directory.addHostname = boom;
    const failed = await create();
    expect(failed.status).toBe(500);
    expect(JSON.stringify(failed.body)).not.toContain("secret detail");
    expect(object.purge).toHaveBeenCalled();
    expect(count()).toBe(0);
    expect(adapter.remove).toHaveBeenCalledTimes(step === "directory" ? 1 : 0);
    deps.directory.addHostname = add;
    expect((await create()).status).toBe(201);
  });

  it("validates input, size, path and method", async () => {
    const invalid = await call("POST", "/platform/tenants", { name: " ", hostname: "10.0.0.1" });
    expect(invalid.status).toBe(422);
    expect(Object.keys(invalid.body.error.fields)).toEqual(["name", "hostname"]);
    expect((await call("POST", "/platform/tenants", "{")).status).toBe(400);
    expect((await call("POST", "/platform/tenants", "x".repeat(17_000))).status).toBe(413);
    expect((await call("GET", "/platform/tenants?limit=abc")).status).toBe(400);
    expect((await call("GET", "/platform/tenants/t_none")).status).toBe(404);
    expect((await call("GET", "/platform/nothing")).status).toBe(404);
    expect((await call("POST", "/platform/tenants/t_x/toString")).status).toBe(404);
    const method = await call("PUT", "/platform/tenants");
    expect(method.status).toBe(405);
    expect(method.headers.get("allow")).toBe("GET, POST");
  });

  it("adds, refreshes and removes hostnames", async () => {
    const id = (await create()).body.tenant.id;
    const base = `/platform/tenants/${id}/hostnames`;
    vi.mocked(adapter.create).mockResolvedValueOnce({ external_id: "ch_2", active: false });
    expect((await call("POST", base, { hostname: "shop.example.com" })).status).toBe(201);
    expect((await call("POST", base, { hostname: "shop.example.com" })).status).toBe(409);
    const refreshed = await call("POST", `${base}/shop.example.com/refresh`);
    expect(refreshed.body.tenant.hostnames[1]).toMatchObject({ hostname: "shop.example.com", status: "active" });
    expect(adapter.status).toHaveBeenCalledWith("ch_2");
    expect((await call("DELETE", `${base}/shop.example.com`)).body.tenant.hostnames).toHaveLength(1);
    expect(adapter.remove).toHaveBeenCalledWith("ch_2");
    expect((await call("DELETE", `${base}/shop.example.com`)).status).toBe(404);
    expect((await call("DELETE", `${base}/%E0%A4%A`)).status).toBe(404);
  });

  it("changes status on the store first and rotates the key", async () => {
    const id = (await create()).body.tenant.id;
    calls = [];
    expect((await call("POST", `/platform/tenants/${id}/suspend`)).body.tenant.status).toBe("suspended");
    expect((await call("POST", `/platform/tenants/${id}/resume`)).body.tenant.status).toBe("active");
    expect(calls).toEqual(["object:suspended", "directory:suspended", "object:active", "directory:active"]);
    const rotated = await call("POST", `/platform/tenants/${id}/rotate-owner-key`);
    expect(object.setOwnerKey).toHaveBeenCalledWith(await hashKey(rotated.body.owner_key));
  });

  it("deletes only a closed store whose name is confirmed, hostnames first", async () => {
    const id = (await create()).body.tenant.id;
    const remove = (confirm: string) => call("DELETE", `/platform/tenants/${id}`, { confirm });
    expect((await remove("Northern Leaf Books")).status).toBe(409);
    await call("POST", `/platform/tenants/${id}/close`);
    expect((await remove("northern leaf books")).status).toBe(422);
    expect(object.purge).not.toHaveBeenCalled();
    calls = [];
    expect((await remove("Northern Leaf Books")).status).toBe(200);
    expect(calls).toEqual(["cf:remove", "removeHostname", "purge"]);
    expect(count()).toBe(0);
  });
});

describe("Cloudflare custom hostnames", () => {
  const token = "cf-secret-token";
  const make = (...answers: Array<Response | Error>) => {
    const send = vi.fn(async (..._args: Parameters<typeof fetch>) => {
      const answer = answers.shift()!;
      if (answer instanceof Error) throw answer;
      return answer;
    });
    return { send, api: cloudflareCustomHostnames({ zone_id: "zone1", api_token: token, fetch: send as typeof fetch }) };
  };
  const result = (status: string) => Response.json({ success: true, result: { id: "ch_1", status } });
  const url = "https://api.cloudflare.com/client/v4/zones/zone1/custom_hostnames";

  it("creates with HTTP validation, reads status and removes", async () => {
    const { send, api } = make(result("pending"), result("active"), Response.json({ id: "ch_1" }), new Response("", { status: 404 }));
    expect(await api.create("books.example.com")).toEqual({ external_id: "ch_1", active: false });
    expect(send.mock.calls[0]![0]).toBe(url);
    expect(JSON.parse(send.mock.calls[0]![1]!.body as string)).toEqual({ hostname: "books.example.com", ssl: { method: "http", type: "dv" } });
    expect(await api.status("ch_1")).toBe(true);
    await api.remove("ch_1");
    expect(send.mock.calls[2]![0]).toBe(`${url}/ch_1`);
    expect(send.mock.calls[2]![1]!.method).toBe("DELETE");
    await api.remove("ch_1");
  });

  it("reports failures without the token", async () => {
    const refused = () => Response.json({ success: false, errors: [{ code: 9109, message: token }] }, { status: 403 });
    const { api } = make(refused(), new Error(token), refused(), Response.json({ success: false, errors: [{ code: 1406, message: "" }] }, { status: 409 }));
    for (const attempt of [() => api.create("a.example.com"), () => api.status("ch_1"), () => api.remove("ch_1")]) {
      const error = await attempt().then(() => null, (e: Error) => e);
      expect(error?.message).toContain("Cloudflare could not");
      expect(JSON.stringify([error, error?.message, error?.stack])).not.toContain(token);
    }
    await expect(api.create("a.example.com")).rejects.toMatchObject({ status: 409, code: "hostname_taken" });
  });
});
