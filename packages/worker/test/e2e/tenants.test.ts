// One Worker, many stores: who gets in where, and what the operator can do to one without touching another.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deploy, type Deployment, ok, PLATFORM_TOKEN, type Store } from "../support/deployment.ts";

const FORM = { "content-type": "application/x-www-form-urlencoded" };

describe("one Worker, many stores", () => {
  let app: Deployment, north: Store, south: Store;
  const bearer = (key: string) => ({ headers: { authorization: `Bearer ${key}` } });
  const signIn = (store: Store, key: string) =>
    app.fetch(`${store.origin}/admin/login`, { method: "POST", headers: FORM, body: `key=${key}` });
  const cookieOf = async (store: Store) =>
    (await signIn(store, store.owner_key)).headers.get("set-cookie")!.split(";")[0]!;

  beforeAll(async () => {
    app = await deploy();
    north = await app.store("Northern Leaf Books", "north.test");
    south = await app.store("Harbour Page Books", "south.test");
  }, 60_000);
  afterAll(() => app?.dispose());

  it("lets in only the current owner key", async () => {
    const store = await app.store("Brief Books", "keys.test");
    expect((await app.fetch(`${store.origin}/api/setup`)).status).toBe(401);
    expect((await signIn(store, "wrong")).status).toBe(401);
    expect((await app.fetch(`${store.origin}/admin/edi`)).headers.get("location")).toBe("/admin/login");
    const cookie = await cookieOf(store);
    const { owner_key } = ok(await app.platform("POST", `/tenants/${store.tenant_id}/rotate-owner-key`));
    expect((await store.get("/setup")).status).toBe(401);
    expect((await app.fetch(`${store.origin}/api/setup`, { headers: { cookie } })).status).toBe(401);
    expect((await app.fetch(`${store.origin}/api/setup`, bearer(owner_key))).status).toBe(200);
  });

  it("does not accept one store's key or session at another", async () => {
    expect((await app.fetch(`${south.origin}/api/setup`, bearer(north.owner_key))).status).toBe(401);
    expect((await signIn(south, north.owner_key)).status).toBe(401);
    const cookie = await cookieOf(north);
    expect((await app.fetch(`${north.origin}/api/setup`, { headers: { cookie } })).status).toBe(200);
    expect((await app.fetch(`${south.origin}/api/setup`, { headers: { cookie } })).status).toBe(401);
  });

  it("ignores a store id sent by the client", async () => {
    const reply = await app.fetch(`${south.origin}/`, { headers: { "x-endpaper-tenant": north.tenant_id } });
    expect(reply.status).toBe(200);
    expect(reply.text).toContain("Harbour Page Books");
  });

  it("refuses a change made with a cookie from another site", async () => {
    const cookie = await cookieOf(north);
    const post = (headers: Record<string, string>) => app.fetch(`${north.origin}/api/edi/hold`, {
      method: "POST", headers: { cookie, "content-type": "application/json", ...headers }, body: "{}",
    });
    expect((await post({ origin: "https://evil.test" })).status).toBe(403);
    expect((await post({})).status).toBe(403);
    expect(ok(await north.get("/edi/overview")).hold).toBeNull();
    expect((await post({ origin: north.origin })).status).toBe(200);
  });

  it("stops a suspended, closed or deleted store and leaves the others alone", async () => {
    const gone = await app.store("Brief Books", "brief.test");
    const act = (action: string) => app.platform("POST", `/tenants/${gone.tenant_id}/${action}`);
    await act("suspend");
    expect((await gone.get("/setup")).status).toBe(403);
    await app.sql(gone, "PURGE"); // refused: only a closed store can be erased
    await act("resume");
    expect((await gone.get("/setup")).status).toBe(200);

    await act("close");
    expect((await gone.get("/setup")).status).toBe(404);
    expect((await app.platform("DELETE", `/tenants/${gone.tenant_id}`, { confirm: "Brief Books" })).status).toBe(200);
    expect((await gone.get("/setup")).status).toBe(404);
    expect((await south.get("/setup")).status).toBe(200);
  });

  it("finishes a delete that stopped after the store was erased", async () => {
    const gone = await app.store("Brief Books", "halfway.test");
    await app.platform("POST", `/tenants/${gone.tenant_id}/close`);
    await app.sql(gone, "PURGE");
    expect((await app.platform("DELETE", `/tenants/${gone.tenant_id}`, { confirm: "Brief Books" })).status).toBe(200);
    expect((await app.platform("GET", `/tenants/${gone.tenant_id}`)).status).toBe(404);
  });

  it("serves the operator API only on its own hostname and with the token", async () => {
    const operator = bearer(PLATFORM_TOKEN);
    expect((await app.fetch("https://platform.test/platform/tenants", operator)).status).toBe(200);
    expect((await app.fetch(`${north.origin}/platform/tenants`, operator)).status).toBe(404);
    expect((await app.fetch("https://platform.test/platform/tenants")).status).toBe(401);
    expect((await app.fetch("https://platform.test/platform/tenants", bearer(north.owner_key))).status).toBe(401);
  });
});
