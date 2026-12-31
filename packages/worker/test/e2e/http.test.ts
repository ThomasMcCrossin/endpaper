// What the Worker answers at its edge: protocols, methods, failures and the till's files.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../../src/index.ts";
import { deploy, type Deployment, type Store } from "../support/deployment.ts";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

describe("HTTP", () => {
  let app: Deployment, store: Store;
  const asOwner = (path: string, method = "GET") =>
    app.fetch(`${store.origin}${path}`, { method, headers: { authorization: `Bearer ${store.owner_key}` } });
  beforeAll(async () => {
    app = await deploy();
    store = await app.store("Northern Leaf Books", "north.test");
  }, 60_000);
  afterAll(() => app?.dispose());

  it("redirects reads over plain HTTP to https and refuses changes", async () => {
    const read = await app.fetch("http://north.test/admin/login?next=till");
    expect([read.status, read.headers.get("location")]).toEqual([308, "https://north.test/admin/login?next=till"]);
    const change = await app.fetch("http://north.test/api/edi/hold", {
      method: "POST",
        headers: { authorization: `Bearer ${store.owner_key}`, "content-type": "application/json" }, body: "{}",
    });
    expect([change.status, change.body.error.code]).toEqual([403, "https_required"]);
    expect((await store.get("/edi/overview")).body.hold).toBeNull();
    expect((await asOwner("/admin/edi")).headers.get("strict-transport-security")).toBe("max-age=31536000");
  });

  it("lets no other site frame the admin or the till, and runs only their own scripts", async () => {
    for (const path of ["/admin/edi", "/pos/"])
      expect((await asOwner(path)).headers.get("content-security-policy"), path)
        .toMatch(/script-src 'self';.*frame-ancestors 'none'/);
  });

  it("answers a wrong method with 405 and an unknown address with 404", async () => {
    const cases = [
      ["PUT", "/api/edi/orders", 405, "GET, HEAD"], ["GET", "/api/edi/orders/freeze", 405, "POST"],
      ["PUT", "/admin/login", 405, "GET, HEAD, POST"], ["POST", "/pos/", 405, "GET, HEAD"],
      ["PUT", "/api/nothing", 404, null], ["GET", "/admin/nothing", 404, null],
    ] as const;
    for (const [method, path, status, allow] of cases) {
      const reply = await asOwner(path, method);
      expect([path, reply.status, reply.headers.get("allow")]).toEqual([path, status, allow]);
    }
    expect((await app.fetch("https://nobody.test/")).status).toBe(404);
  });

  it("answers HEAD wherever GET works", async () => {
    for (const path of ["/", "/pos/", "/admin/edi", "/api/edi/overview"])
      expect((await asOwner(path, "HEAD")).status, path).toBe(200);
  });

  it("answers 500 without the cause, and shows a shopper no admin wording", async () => {
    await app.sql(store, "ALTER TABLE orders RENAME TO orders_gone");
    const api = await asOwner("/api/edi/orders"), admin = await asOwner("/admin/edi/orders");
    expect([api.status, api.body.error.code, admin.status]).toEqual([500, "internal", 500]);
    for (const reply of [api, admin]) expect(reply.text).not.toMatch(/no such table|SQLITE|orders_gone/i);
    await app.sql(store, "ALTER TABLE orders_gone RENAME TO orders");

    await app.sql(store, "ALTER TABLE settings RENAME TO settings_gone");
    const shop = await asOwner("/");
    expect(shop.status).toBe(500);
    expect(shop.text).toContain("Something went wrong");
    expect(shop.text).not.toMatch(/admin|settings/i);
    await app.sql(store, "ALTER TABLE settings_gone RENAME TO settings");

    // The same when the Worker itself fails, before it reaches any store.
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = { idFromName: () => "id", get: () => ({ call: async () => { throw new Error("secret detail"); } }) };
    const exports = { TenantRegistry: broken, BusinessDO: broken };
    const reply = await worker.fetch!(new Request("https://broken.example.com/") as never, {}, { exports } as never);
    const text = await reply.text();
    log.mockRestore();
    expect(reply.status).toBe(500);
    expect(text).not.toMatch(/secret detail|admin/);
  });

  it("opens the till without signing in, with every file it precaches", async () => {
    const shell = await app.fetch(`${store.origin}/pos/`);
    expect(shell.status).toBe(200);
    const named = [...shell.text.matchAll(/(?:href|src)="([^"]+)"/g)].map(([, file]) => file!);
    const worker = await app.fetch(`${store.origin}/pos/sw.js`);
    const quoted = /"([\w-]+\.(?:html|js|css|svg|webmanifest))"/g;
    const precached = [...worker.text.matchAll(quoted)].map(([, file]) => file!);
    expect(precached.length).toBeGreaterThanOrEqual(5);
    for (const file of new Set([...named, ...precached]))
      expect((await app.fetch(`${store.origin}/pos/${file}`)).status, file).toBe(200);
  });

  it("comes back to the till after signing in from it, and follows no other address", async () => {
    for (const [next, location] of [["till", "/pos/"], ["https://evil.test/", "/admin"]] as const) {
      const reply = await app.fetch(`${store.origin}/admin/login`, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ key: store.owner_key, next }).toString(),
      });
      expect([reply.status, reply.headers.get("location")]).toEqual([303, location]);
    }
  });
});

describe("the alarm after a step fails", () => {
  it("still runs the later steps and comes back in a few minutes", async () => {
    const app = await deploy({ snapshots: true });
    try {
      const store = await app.store("Northern Leaf Books", "north.test");
      await app.sql(store, `INSERT INTO outbound (id, partner_id, kind, environment,
        file_id, filename, byte_length, sha256,
        isa13, gs06, refs, sent_group, status, next_attempt_at, created_at)
        VALUES ('out_due', 'tp_x', '850', 'sandbox', 'file_x', 'x', 1, 'x', 1, 1, '[]', '{}',
          'queued', '2000-01-01', '2000-01-01')`);
      await app.sql(store, "CREATE TRIGGER broken BEFORE UPDATE ON outbound BEGIN SELECT RAISE(ABORT, 'broken'); END");
      const started = Date.now();
      const nextAlarm = async () => ((await app.sql(store, "ALARM")) as [{ at: number }])[0].at;
      await app.sql(store, "ALARM");
      expect(await app.sql(store, "SNAPSHOTS")).toHaveLength(1);
      expect(await nextAlarm()).toBeGreaterThan(started + 4 * 60_000);
      // Even when working out the next time is what fails.
      await app.sql(store, "ALTER TABLE partners RENAME TO partners_gone");
      await app.sql(store, "UNSET");
      await app.sql(store, "ALARM");
      const at = await nextAlarm();
      expect(at).toBeGreaterThan(started + 4 * 60_000);
      expect(at).toBeLessThan(Date.now() + 6 * 60_000);
    } finally { await app.dispose(); }
  }, 60_000);
});

describe("a credential key that cannot be used", () => {
  it("leaves the store working and refuses only what needs a credential", async () => {
    const app = await deploy({ credentialKey: "not base64!" });
    try {
      const store = await app.store("Northern Leaf Books", "north.test");
      expect((await app.fetch(`${store.origin}/`)).status).toBe(200);
      expect((await store.get("/setup")).status).toBe(200);
      expect((await store.post("/edi/hold")).status).toBe(200);
      const made = await store.post("/edi/partners/new", {
        name: "Maple Book Distribution", san: "2000024", environment: "sandbox", credential: "synthetic-password",
        transport: {
          kind: "sftp", host: "sftp.example.com", port: 22, username: "leaf",
            known_host_fingerprint: `SHA256:${"a".repeat(43)}`,
          folders: { inbound: "/in", outbound: "/out", archive: "/done" },
        },
      });
      expect([made.status, made.body.error.code]).toEqual([503, "credentials_unavailable"]);
    } finally { await app.dispose(); }
  }, 60_000);
});
