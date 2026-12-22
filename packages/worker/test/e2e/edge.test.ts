// The edge: plain HTTP, wrong methods and filters, and failures nobody expected.
import { SETUP_STEPS } from "@endpaper/admin";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashKey, setOwnerKeyHash } from "../../src/auth.ts";
import { getSendHold } from "../../src/edi/holds.ts";
import { handleTenant } from "../../src/tenant/router.ts";
import { ACTIONS } from "../../src/tenant/actions.ts";
import { deploy, type Deployment, type Store } from "../support/deployment.ts";
import { testTenant } from "../support/tenant.ts";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

const KEY = `epk_${"a".repeat(43)}`;
const owner = async () => {
  const ctx = testTenant({ actor: null });
  setOwnerKeyHash(ctx, await hashKey(KEY));
  const send = (path: string, method = "GET", body?: unknown, key: string | null = KEY) => handleTenant(ctx, new Request(`https://books.example.com${path}`, {
    method,
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  return { ctx, send };
};

describe("placing a hold", () => {
  it.each(["Restore", "RESTORE", " restore", "after restore", 1, true, {}, ["restore"]])("refuses the reason %j and places nothing", async (reason) => {
    const { ctx, send } = await owner();
    const answer = await send("/api/edi/hold", "POST", { reason });
    expect(answer.status).toBe(422);
    expect(await answer.json()).toMatchObject({ error: { code: "invalid", fields: { reason: expect.stringContaining("restore") } } });
    expect(getSendHold(ctx)).toBeNull();
  });
  it.each([[undefined, "operator"], [null, "operator"], ["", "operator"], ["  ", "operator"], ["operator", "operator"], ["restore", "restore"]])(
    "takes %j as %s", async (reason, placed) => {
      const { ctx, send } = await owner();
      expect((await send("/api/edi/hold", "POST", { reason })).status).toBe(200);
      expect(getSendHold(ctx)?.reason).toBe(placed);
    });
});

describe("wrong methods", () => {
  it.each([
    ["PUT", "/api/edi/orders", "GET, HEAD"],
    ["DELETE", "/api/edi/partners/tp_1", "GET, HEAD, POST"],
    ["GET", "/api/edi/flush", "POST"],
    ["GET", "/api/edi/orders/freeze", "POST"],
    ["GET", "/api/edi/orders/preview", "POST"],
    ["GET", "/api/edi/partners/new", "POST"],
    ["GET", "/api/edi/outbound/out_1/release", "POST"],
    ["GET", "/api/import/preview", "POST"],
    ["GET", "/api/admin/backup/restore", "POST"],
    ["POST", "/api/edi/shipments", "GET, HEAD"],
    ["PUT", "/api/edi/inbound", "GET, HEAD, POST"],
    ["PUT", "/api/pos/sales", "GET, HEAD, POST"],
    ["GET", "/api/auth/sign-in", "POST"],
    ["POST", "/admin/edi/overview/nothing", null],
    ["POST", "/admin/edi/shipments", "GET, HEAD"],
    ["POST", "/admin/setup", "GET, HEAD"],
    ["PUT", "/admin/edi/orders/new", "GET, HEAD, POST"],
    ["GET", "/admin/edi/flush", "POST"],
    ["GET", "/admin/edi/orders/freeze", "POST"],
    ["GET", "/admin/setup/unpublish", "POST"],
    ["GET", "/admin/backups/restore", "POST"],
    ["PUT", "/admin/login", "GET, HEAD, POST"],
    ["GET", "/admin/logout", "POST"],
    ["POST", "/admin/app.css", "GET, HEAD"],
    ["DELETE", "/admin/app.js", "GET, HEAD"],
    ["POST", "/pos/", "GET, HEAD"],
  ])("%s %s allows %s", async (method, path, allow) => {
    const { send } = await owner();
    const answer = await send(path, method);
    expect([answer.status, answer.headers.get("allow")]).toEqual(allow ? [405, allow] : [404, null]);
  });
  it("never refuses an action's own POST", async () => {
    const { send } = await owner();
    const paths = ACTIONS.flatMap(({ path }) => (path === "/setup/:step" ? SETUP_STEPS.map((step) => `/setup/${step}`) : [path.replace(":id", "x_1")]));
    for (const path of [...paths, "/edi/inbound"]) for (const root of ["/api", "/admin"])
      expect((await send(`${root}${path}`, "POST")).status, `${root}${path}`).not.toBe(405);
  });
  it("answers in the path's own shape", async () => {
    const { send } = await owner();
    expect(await (await send("/api/edi/flush")).json()).toMatchObject({ error: { code: "method_not_allowed" } });
    expect(await (await send("/api/pos/sales", "PUT")).json()).toMatchObject({ error: "method_not_allowed", message: expect.any(String) });
    expect(await (await send("/admin/edi/flush")).text()).toContain("<h1>That did not work</h1>");
  });
  it("keeps unknown addresses at 404 and asks who is there first", async () => {
    const { send } = await owner();
    for (const path of ["/api/nothing", "/admin/nothing"]) expect((await send(path, "PUT")).status).toBe(404);
    expect((await send("/api/edi/flush", "GET", undefined, null)).status).toBe(401);
    expect((await send("/admin/edi/flush", "GET", undefined, null)).status).toBe(303);
  });
  it.each(["/api/edi/overview", "/api/staff", "/admin/edi", "/admin/setup/publish", "/admin/login", "/admin/app.css"])("answers HEAD %s where GET works", async (path) => {
    const { send } = await owner();
    const got = await send(path), head = await send(path, "HEAD");
    expect(head.status).toBe(got.status);
    expect([200, 303]).toContain(head.status);
  });
});

describe("unknown filters and cursors", () => {
  it.each([
    ["status=Draft", "bad_filter"], ["status=toString", "bad_filter"], ["status=open", "bad_filter"],
    ["cursor=2", "bad_cursor"], ["cursor=~", "bad_cursor"], ["cursor=po_1%27", "bad_cursor"], ["cursor=PO_1", "bad_cursor"],
  ])("refuses %s", async (query, code) => {
    const { send } = await owner();
    const api = await send(`/api/edi/orders?${query}`);
    expect([api.status, ((await api.json()) as { error: { code: string } }).error.code]).toEqual([400, code]);
    expect((await send(`/admin/edi/orders?${query}`)).status).toBe(400);
  });
  it("reads blank values as no filter", async () => {
    const { send } = await owner();
    for (const path of ["/api/edi/orders?status=&partner_id=&cursor=", "/admin/edi/orders?status=&partner_id=", "/api/edi/orders?status=rejected&cursor=po_0abc"])
      expect((await send(path)).status, path).toBe(200);
  });
});

describe("plain HTTP and the Worker's own failures", () => {
  let app: Deployment, store: Store;
  beforeAll(async () => {
    app = await deploy();
    store = await app.store("Northern Leaf Books", "north.test");
  }, 60_000);
  afterAll(() => app?.dispose());

  it("sends reads on to https", async () => {
    for (const method of ["GET", "HEAD"]) {
      const reply = await app.fetch("http://north.test/admin/login?next=till", { method });
      expect([reply.status, reply.headers.get("location")]).toEqual([308, "https://north.test/admin/login?next=till"]);
      expect(reply.headers.get("strict-transport-security")).toBeNull();
    }
    expect((await app.fetch("http://nobody.test/")).status).toBe(308);
  });
  it("refuses a change over http, whoever the key belongs to, and does nothing", async () => {
    const headers = { authorization: `Bearer ${store.owner_key}`, "content-type": "application/json" };
    const api = await app.fetch("http://north.test/api/edi/hold", { method: "POST", headers, body: "{}" });
    expect(api.status).toBe(403);
    expect(api.body.error.code).toBe("https_required");
    expect((await app.fetch("http://north.test/api/pos/sales", { method: "POST", headers, body: "{}" })).body).toMatchObject({ error: "https_required" });
    const platform = await app.fetch("http://platform.test/platform/tenants", { method: "POST", headers, body: "{}" });
    expect([platform.status, platform.body.error.code]).toEqual([403, "https_required"]);
    const shopper = await app.fetch("http://north.test/checkout", { method: "POST", body: "x=1" });
    expect(shopper.status).toBe(403);
    expect(shopper.text).not.toContain("/admin");
    expect((await app.fetch("http://north.test/admin/login", { method: "DELETE" })).status).toBe(403);
    expect((await store.get("/edi/overview")).body.hold).toBeNull();
  });
  it("leaves the health check and this machine reachable over http", async () => {
    expect((await app.fetch("http://north.test/healthz")).status).toBe(200);
    for (const host of ["localhost:8787", "books.localhost", "127.0.0.1", "[::1]:8787"]) {
      const reply = await app.fetch(`http://${host}/`);
      expect(reply.status, host).toBe(404); // no store here, but not redirected
    }
  });
  it("asks browsers to keep to https", async () => {
    for (const url of ["https://north.test/", "https://north.test/admin/login", "https://north.test/healthz", "https://nobody.test/"])
      expect((await app.fetch(url)).headers.get("strict-transport-security"), url).toBe("max-age=31536000");
    expect((await app.fetch("https://localhost/")).headers.get("strict-transport-security")).toBeNull();
  });
  it("answers 500 in each shape when the store cannot be found or reached", async () => {
    const { default: worker } = await import("../../src/index.ts");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = { idFromName: () => "id", get: () => ({ call: async () => { throw new Error("secret detail"); } }) };
    const get = (path: string) => worker.fetch!(new Request(`https://broken.example.com${path}`) as never, {}, { exports: { TenantRegistry: broken, BusinessDO: broken } } as never);
    for (const [path, shape] of [["/api/pos/catalogue", /^\{"error":"internal","message":/], ["/api/setup", /^\{"error":\{"code":"internal"/], ["/admin", /That did not work/], ["/", /Something went wrong/]] as const) {
      const reply = await get(path);
      const text = await reply.text();
      expect(reply.status, path).toBe(500);
      expect(text).toMatch(shape);
      expect(text).not.toContain("secret detail");
      expect(reply.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(reply.headers.get("strict-transport-security")).toBe("max-age=31536000");
      if (path === "/") expect(text).not.toContain("/admin");
    }
    log.mockRestore();
  });
});

describe("failures inside a store", () => {
  let app: Deployment, store: Store;
  const rename = (table: string, from = table, to = `${table}_gone`) => app.sql(store, `ALTER TABLE ${from} RENAME TO ${to}`);
  const restore = (table: string) => rename(table, `${table}_gone`, table);
  beforeAll(async () => {
    app = await deploy({ snapshots: true });
    store = await app.store("Northern Leaf Books", "north.test");
  }, 60_000);
  afterAll(() => app?.dispose());

  it("answers 500 in the path's own shape without the cause", async () => {
    await rename("orders");
    const api = await store.get("/edi/orders");
    expect(api.status).toBe(500);
    expect(api.body).toEqual({ error: { code: "internal", message: expect.any(String), fields: {} } });
    const admin = await app.fetch("https://north.test/admin/edi/orders", { headers: { authorization: `Bearer ${store.owner_key}` } });
    expect(admin.status).toBe(500);
    expect(admin.text).toContain("Northern Leaf Books");
    for (const reply of [api, admin]) {
      expect(reply.text).not.toMatch(/no such table|SQLITE|orders_gone/i);
      expect(reply.headers.get("content-security-policy")).toContain("default-src 'none'");
    }
    await restore("orders");

    await rename("sales");
    const till = await store.get("/pos/sales");
    expect([till.status, till.body.error]).toEqual([500, "internal"]);
    await restore("sales");
  });
  it("shows a shopper no admin wording, even when settings cannot be read", async () => {
    await rename("settings");
    // The store's own record is in there too, so nothing is served; the failure is still answered.
    const shop = await app.fetch("https://north.test/");
    expect(shop.status).toBe(500);
    expect(shop.text).toContain("Something went wrong");
    expect(shop.text).not.toMatch(/admin|settings/i);
    await restore("settings");
  });
  it("notes a change and keeps the answer of a POST that failed or could not be scheduled", async () => {
    await rename("partners");
    const held = await store.post("/edi/hold", { note: "x" }); // setting the alarm reads partners
    expect(held.status).toBe(200);
    expect(held.body.reason).toBe("operator");
    await restore("partners");
    await app.sql(store, "DELETE FROM settings WHERE key = ?", "backup.schedule");
    expect((await store.post("/edi/outbound/out_none/cancel")).status).toBe(404); // a refusal is no change
    expect(await app.sql(store, "SELECT 1 AS found FROM settings WHERE key = ?", "backup.schedule")).toHaveLength(0);
    await rename("staff");
    expect((await store.post("/staff", { name: "Rowan Vale", email: "rowan@example.com", role: "associate" })).status).toBe(500);
    await restore("staff");
    expect(await app.sql(store, "SELECT 1 AS found FROM settings WHERE key = ?", "backup.schedule")).toHaveLength(1);
  });
  it("sets the next alarm after a step fails, and not straight away", async () => {
    await app.sql(store, `INSERT INTO outbound (id, partner_id, kind, environment, file_id, filename, byte_length, sha256, isa13, gs06, refs, sent_group, status, next_attempt_at, created_at)
      VALUES ('out_due', 'tp_x', '850', 'sandbox', 'file_x', 'x', 1, 'x', 1, 1, '[]', '{}', 'queued', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z')`);
    await app.sql(store, "DELETE FROM settings WHERE key = ?", "send_hold"); // nothing is sent under a hold
    await app.sql(store, "CREATE TRIGGER broken BEFORE UPDATE ON outbound BEGIN SELECT RAISE(ABORT, 'broken'); END");
    await app.sql(store, "DELETE FROM settings WHERE key = ?", "backup.schedule"); // so a copy is due as soon as this run notes a change
    const copies = async () => (await app.sql(store, "SNAPSHOTS")).length;
    const taken = await copies();
    const started = Date.now();
    await app.sql(store, "ALARM");
    // The steps after the one that failed still ran.
    expect(await copies()).toBe(taken + 1);
    const [{ at }] = await app.sql(store, "ALARM") as [{ at: number }];
    expect(at).toBeGreaterThan(started + 4 * 60_000);
    expect(at).toBeLessThan(Date.now() + 6 * 60_000);
    // Even when working out the next time is what fails.
    await rename("partners");
    await app.sql(store, "ALARM");
    const [{ at: again }] = await app.sql(store, "ALARM") as [{ at: number }];
    expect(again).toBeGreaterThan(started + 4 * 60_000);
    await restore("partners");
  });
});

describe("a credential key that cannot be used", () => {
  let app: Deployment, store: Store;
  beforeAll(async () => {
    app = await deploy({ credentialKey: "not base64!" });
    store = await app.store("Northern Leaf Books", "north.test");
  }, 60_000);
  afterAll(() => app?.dispose());

  it("leaves the store working, and refuses only what needs a credential", async () => {
    expect((await store.get("/setup")).status).toBe(200);
    expect((await app.fetch("https://north.test/")).status).toBe(200);
    expect((await app.fetch("https://north.test/pos/")).status).toBe(200);
    expect((await store.post("/edi/hold")).status).toBe(200);
    await app.sql(store, "ALARM");
    const profile = { store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books Ltd.", san: "1000012", mailbox_id: "S1000012", province: "NS", timezone: "America/Halifax", contact_email: "owner@northern-leaf.test" };
    expect((await store.post("/setup/profile", profile)).status).toBe(200);
    const made = await store.post("/edi/partners/new", {
      name: "Maple Book Distribution", san: "2000024", environment: "sandbox", credential: "synthetic-password",
      transport: { kind: "sftp", host: "sftp.example.com", port: 22, username: "leaf", known_host_fingerprint: `SHA256:${"a".repeat(43)}`, folders: { inbound: "/in", outbound: "/out", archive: "/done" } },
    });
    expect([made.status, made.body.error.code]).toEqual([503, "credentials_unavailable"]);
  });
});
