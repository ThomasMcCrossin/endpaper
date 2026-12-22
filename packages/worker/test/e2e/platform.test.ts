import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deploy, type Deployment, type Store } from "../support/deployment.ts";

describe("one Worker, many stores", () => {
  let app: Deployment, north: Store, south: Store;
  beforeAll(async () => {
    app = await deploy();
    north = await app.store("Northern Leaf Books", "north.test");
    south = await app.store("Harbour Page Books", "south.test");
  }, 60_000);
  afterAll(() => app?.dispose());

  it("answers only hostnames that belong to a store", async () => {
    expect((await app.fetch("https://nobody.test/")).status).toBe(404);
    expect((await app.fetch("https://north.test/")).text).toContain("Northern Leaf Books");
    expect((await app.fetch("https://NORTH.test./")).text).toContain("Northern Leaf Books");
    expect((await app.fetch("https://north.test/healthz")).body).toEqual({ ok: true });
  });

  it("serves the operator API on its own hostname and only with the token", async () => {
    const headers = { authorization: "Bearer test-platform-token" };
    expect((await app.fetch("https://north.test/platform/tenants", { headers })).status).toBe(404);
    expect((await app.fetch("https://platform.test/platform/tenants")).status).toBe(401);
    expect((await app.platform("GET", "/tenants")).body.items).toHaveLength(2);
    expect((await app.platform("POST", "/tenants", { name: "Copy", hostname: "north.test" })).status).toBe(409);
  });

  it("starts a new store empty", async () => {
    const { body } = await north.get("/edi/overview");
    expect(body).toMatchObject({ hold: null, attention: [], partners: [], recent_outbound: [], recent_inbound: [] });
    expect((await north.get("/setup")).body).toMatchObject({ current: "profile", profile: null, published_at: null });
  });

  it("does not accept one store's key or session at another", async () => {
    expect((await app.fetch("https://south.test/api/setup", { headers: { authorization: `Bearer ${north.owner_key}` } })).status).toBe(401);
    const form = { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ key: north.owner_key }).toString() };
    const signedIn = await app.fetch("https://north.test/admin/login", form);
    expect(signedIn.status).toBe(303);
    const cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;
    expect((await app.fetch("https://north.test/api/setup", { headers: { cookie } })).status).toBe(200);
    expect((await app.fetch("https://south.test/api/setup", { headers: { cookie } })).status).toBe(401);
    expect((await app.fetch("https://south.test/admin/login", form)).status).toBe(401);
  });

  it("ignores a tenant header sent by a client", async () => {
    const reply = await app.fetch("https://south.test/", { headers: { "x-endpaper-tenant": north.tenant_id } });
    expect(reply.text).toContain("Harbour Page Books");
  });

  it("refuses a cookie-authenticated change from another site", async () => {
    const login = await app.fetch("https://north.test/admin/login", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `key=${north.owner_key}` });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const post = (headers: Record<string, string>) => app.fetch("https://north.test/api/edi/hold", { method: "POST", headers: { cookie, "content-type": "application/json", ...headers }, body: "{\"note\":\"x\"}" });
    expect((await post({ origin: "https://evil.test" })).status).toBe(403);
    expect((await post({})).status).toBe(403);
    expect((await north.get("/edi/overview")).body.hold).toBeNull();
    expect((await post({ origin: "https://north.test" })).status).toBe(200);
    expect((await north.post("/edi/hold/release")).status).toBe(200);
  });

  it("suspends, resumes, closes and purges one store without touching another", async () => {
    const gone = await app.store("Brief Books", "brief.test");
    await app.platform("POST", `/tenants/${gone.tenant_id}/suspend`);
    expect((await gone.get("/setup")).status).toBe(403);
    await app.platform("POST", `/tenants/${gone.tenant_id}/resume`);
    expect((await gone.get("/setup")).status).toBe(200);
    expect((await app.platform("DELETE", `/tenants/${gone.tenant_id}`, { confirm: "Brief Books" })).status).toBe(409);
    await app.platform("POST", `/tenants/${gone.tenant_id}/close`);
    expect((await app.platform("DELETE", `/tenants/${gone.tenant_id}`, { confirm: "Brief Books" })).status).toBe(200);
    expect((await gone.get("/setup")).status).toBe(404);
    expect((await south.get("/setup")).status).toBe(200);
  });

  it("finishes a delete that stopped after the store was erased", async () => {
    const gone = await app.store("Brief Books", "brief2.test");
    await app.platform("POST", `/tenants/${gone.tenant_id}/close`);
    await app.sql(gone, "PURGE");
    expect((await app.platform("DELETE", `/tenants/${gone.tenant_id}`, { confirm: "Brief Books" })).status).toBe(200);
    expect((await app.platform("GET", `/tenants/${gone.tenant_id}`)).status).toBe(404);
  });

  it("rotates an owner key and drops the old one", async () => {
    const { body } = await app.platform("POST", `/tenants/${south.tenant_id}/rotate-owner-key`);
    expect((await south.get("/setup")).status).toBe(401);
    expect((await app.fetch("https://south.test/api/setup", { headers: { authorization: `Bearer ${body.owner_key}` } })).status).toBe(200);
  });
});
