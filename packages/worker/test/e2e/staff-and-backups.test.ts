// A store with staff: whose name is on each record, who may do what, and how its data is copied and put back.
import { parseCatalogue } from "@endpaper/pos/catalogue";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Browser } from "../support/browser.ts";
import { deploy, type Deployment, ok, PROFILE, ringUp, type Store } from "../support/deployment.ts";

const BOOK = "9780000000019";
const LINES = [{ isbn13: BOOK, description: "Tides of Fundy", qty: 5, price_basis: "SR", unit_price_cents: 2495 }];

describe("staff and backups", () => {
  let app: Deployment, store: Store, partner: string;
  const keys: Record<string, string> = {};
  /** The JSON API as one person. */
  const as = (who: string) => {
    const headers = { authorization: `Bearer ${keys[who]}`, "content-type": "application/json" };
    return {
      get: (path: string) => app.fetch(`${store.origin}/api${path}`, { headers }),
      post: (path: string, body: unknown = {}, more: Record<string, string> = {}) =>
        app.fetch(`${store.origin}/api${path}`,
          { method: "POST", headers: { ...headers, ...more }, body: JSON.stringify(body) }),
    };
  };

  beforeAll(async () => {
    app = await deploy({ snapshots: true });
    store = await app.store("Northern Leaf Books", "north.test");
    ok(await store.post("/setup/profile", PROFILE));
    ok(await store.post("/setup/tax", { confirmed: true, gst_hst_number: "123456782RT0001" }));
    const supplier = {
      name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: "virtual" },
    };
    partner = ok(await store.post("/edi/partners/new", supplier)).id;
    ok(await store.post(`/edi/partners/${partner}/activate`));
    for (const [name, role] of [["Robin", "associate"], ["Sam", "manager"]] as const)
      {
      const person = { name: `${name} Example`, email: `${name.toLowerCase()}@example.com`, role };
      keys[name] = ok(await store.post("/staff", person)).sign_in_key;
    }
  }, 60_000);
  afterAll(() => app?.dispose());

  it("signs a staff member in and puts their name on an order, a count and a sale", async () => {
    const robin = new Browser(app, store.origin);
    await robin.signIn(keys.Robin!);
    expect([robin.path, robin.status]).toEqual(["/admin/edi", 200]);

    const named = { actor_name: "Robin Example" };
    expect(ok(await as("Robin").post("/edi/orders/new", { partner_id: partner, lines: LINES }))).toMatchObject(named);
    const count = { command_id: "count-1", lines: [
      { isbn13: BOOK, quantity: 3, title: "Harbour Lights", price_cents: 1800, tax_class: "book" }] };
    expect(ok(await as("Robin").post("/receiving", count)).receipt).toMatchObject(named);
    const sale = ringUp(parseCatalogue(ok(await as("Robin").get("/pos/catalogue"))), BOOK);
    ok(await as("Robin").post("/pos/sales", sale, { "idempotency-key": sale.sale_id }));
    expect(ok(await as("Sam").get("/pos/sales")).items).toMatchObject([named]);
  });

  it("keeps money, settings and destructive actions to the owner", async () => {
    const reads = ["/setup", "/staff", "/admin/backup", "/admin/backup/export", "/books/journal?date=2026-12-21"];
    const writes = [
      "/staff", "/staff/x", "/staff/x/reset-key", "/staff/x/deactivate", "/staff/x/activate",
      "/admin/backup/restore", "/import/preview", "/import/apply",
      "/edi/restore-hold/release", "/edi/partners/new", `/edi/partners/${partner}`, `/edi/partners/${partner}/pause`,
      `/edi/partners/${partner}/activate`, `/edi/partners/${partner}/confirm-san`,
      "/setup/profile", "/setup/publish", "/setup/unpublish",
      "/books/journal/file", "/books/journal/notify", "/books/webhook",
    ];
    for (const path of reads) expect((await as("Sam").get(path)).status, path).toBe(403);
    for (const path of writes) expect((await as("Sam").post(path)).status, path).toBe(403);
    const managers = ["/edi/orders/freeze", "/edi/flush", "/edi/hold/release", "/edi/inbound", "/catalogue/tax-class"];
    for (const path of [...managers, "/receiving/receipts/x/void"])
      expect((await as("Robin").post(path)).status, path).toBe(403);
    expect((await as("Robin").post("/edi/hold", { reason: "restore" })).status).toBe(403);
    expect((await as("Robin").get("/pos/sales")).status).toBe(403);
    const authorization = `Bearer ${keys.Sam}`;
    for (const page of ["books", "backups", "staff", "edi/partners", "setup/profile"])
      expect((await app.fetch(`${store.origin}/admin/${page}`, { headers: { authorization } })).status, page).toBe(403);
    const form = { method: "POST", headers: { authorization, origin: store.origin }, body: new URLSearchParams() };
    expect((await app.fetch(`${store.origin}/admin/edi/partners/${partner}/pause`, form)).status).toBe(403);
  });

  it("refuses a request still arriving when its sender's access is taken away", async () => {
    const made = ok(await store.post("/staff", { name: "Lee Example", email: "lee@example.com", role: "associate" }));
    const before = ok(await store.get("/edi/orders")).items.length;
    let finish!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (text: string) => controller.enqueue(new TextEncoder().encode(text));
        send(`{"partner_id":"${partner}",`);
        finish = () => { send(`"lines":${JSON.stringify(LINES)}}`); controller.close(); };
      },
    });
    const adding = app.fetch(`${store.origin}/api/edi/orders/new`, {
      method: "POST",
        headers: { authorization: `Bearer ${made.sign_in_key}`, "content-type": "application/json" },
        body, duplex: "half",
    } as RequestInit);
    await new Promise((resolve) => setTimeout(resolve, 200)); // let it get past sign-in
    ok(await store.post(`/staff/${made.staff.id}/deactivate`));
    finish();
    expect((await adding).status).toBe(401);
    expect(ok(await store.get("/edi/orders")).items).toHaveLength(before);
  });

  it("restores a backup through the admin page and sends nothing until the hold is released", async () => {
    // The backup is taken while a released file is still waiting, and the file goes out afterwards.
    ok(await store.post("/edi/hold"));
    const order = ok(await store.post("/edi/orders/new", { partner_id: partner, lines: LINES })).id;
    const file = ok(await store.post("/edi/orders/freeze", { partner_id: partner, order_ids: [order] })).items[0];
    ok(await store.post(`/edi/outbound/${file.id}/release`));
    const backup = (await store.get("/admin/backup/export")).bytes;
    ok(await store.post("/edi/hold/release"));
    const sending = async () => ok(await store.get(`/edi/outbound/${file.id}`));
    expect(await sending()).toMatchObject({ status: "sent" });

    const owner = new Browser(app, store.origin);
    await owner.signIn(store.owner_key);
    await owner.visit("/admin/backups");
    await owner.upload("/admin/backups/restore", "backup.json.gz", backup, { confirm: "Northern Leaf Books" });
    expect(owner.path).toBe("/admin/edi");
    await app.sql(store, "ALARM");
    ok(await store.post("/edi/flush"));
    expect(await sending()).toMatchObject({ status: "queued", attempts: 0 });
    // Nobody can take the file by hand either, as the supplier may already have it.
    expect((await as("Sam").get(`/edi/files/${file.file_id}/raw`)).status).toBe(409);

    await owner.submit("/admin/edi/restore-hold/release", { [`last_control.${partner}`]: String(file.isa13) });
    expect(await sending()).toMatchObject({ status: "unknown" }); // the supplier has it, so a person decides
  });

  it("copies the store on schedule after a change", async () => {
    await app.sql(store, "ALARM");
    const before = (await app.sql(store, "SNAPSHOTS")).length;
    await app.sql(store, "DELETE FROM settings WHERE key = 'backup.schedule'"); // as if the last copy were a day old
    await app.sql(store, "ALARM");
    expect(await app.sql(store, "SNAPSHOTS")).toHaveLength(before);
    ok(await store.post("/staff", { name: "Kim Example", email: "kim@example.com", role: "associate" }));
    await app.sql(store, "ALARM");
    const copies = await app.sql(store, "SNAPSHOTS");
    expect(copies).toHaveLength(before + 1);
    expect(copies.at(-1)).toMatchObject({
      tenant_id: store.tenant_id, text: expect.stringContaining("kim@example.com") });
  });

  it("sends and collects from the alarm, copies what came in, then sleeps until the next check", async () => {
    const other = await app.store("Harbour Page Books", "south.test");
    ok(await other.post("/setup/profile", PROFILE));
    const made = { name: "Maple Book Distribution", san: "2000024", environment: "sandbox",
      transport: { kind: "virtual" }, poll_minutes: 15, auto_997: false };
    const { id } = ok(await other.post("/edi/partners/new", made));
    ok(await other.post(`/edi/partners/${id}/activate`));
    ok(await other.post("/edi/hold"));
    const order = ok(await other.post("/edi/orders/new", { partner_id: id, lines: LINES })).id;
    const file = ok(await other.post("/edi/orders/freeze", { partner_id: id, order_ids: [order] })).items[0];
    ok(await other.post(`/edi/outbound/${file.id}/release`));
    await app.sql(other, "DELETE FROM settings WHERE key = 'send_hold'");

    // Hold polling so the first alarm only sends; the second alarm below checks the replies arriving.
    await app.sql(other, "UPDATE partners SET next_poll_at = '2099-01-01T00:00:00.000Z'");
    await app.sql(other, "ALARM"); // sends the order
    expect(ok(await other.get(`/edi/outbound/${file.id}`)).status).toBe("sent");
    await app.sql(other, "UPDATE partners SET next_poll_at = '2000-01-01T00:00:00.000Z'");
    await app.sql(other, "DELETE FROM settings WHERE key = 'backup.schedule'");
    const taken = (await app.sql(other, "SNAPSHOTS")).length;
    const started = Date.now();
    await app.sql(other, "ALARM"); // collects the replies
    expect(ok(await other.get(`/edi/orders/${order}`)).status).toBe("invoiced");
    expect(await app.sql(other, "SNAPSHOTS")).toHaveLength(taken + 1);
    const [{ at }] = (await app.sql(other, "ALARM")) as [{ at: number }];
    expect(at).toBeGreaterThan(started + 14 * 60_000);
    expect(at).toBeLessThan(Date.now() + 16 * 60_000);
  });
});

describe("automatic R2 backups", () => {
  let app: Deployment;
  afterAll(() => app?.dispose());

  it("leaves no copy behind when a store is deleted while its backup is uploading", async () => {
    const slow = await deploy({ r2: true });
    try {
      const shop = await slow.store("Northern Leaf Books", "r2-gone.test");
      await slow.sql(shop, "SLOW_UPLOADS");
      ok(await shop.post("/setup/profile", PROFILE));
      await slow.sql(shop, "UNSET"); // only the alarm fired below takes the copy
      const uploading = slow.sql(shop, "ALARM");
      await new Promise((done) => setTimeout(done, 500));
      ok(await slow.platform("POST", `/tenants/${shop.tenant_id}/close`));
      ok(await slow.platform("DELETE", `/tenants/${shop.tenant_id}`, { confirm: "Northern Leaf Books" }));
      await uploading;
      expect(await slow.sql(shop, "COPIES")).toEqual([]);
    } finally {
      await slow.dispose();
    }
  }, 60_000);

  it("saves daily copies to R2 by configuration alone, lists and downloads them, restores into an empty store, and enforces isolation", async () => {
    app = await deploy({ r2: true });
    const shop = await app.store("Northern Leaf Books", "r2-north.test");
    const other = await app.store("Harbour Page Books", "r2-south.test");
    ok(await shop.post("/setup/profile", PROFILE));
    ok(await shop.post("/setup/tax", { confirmed: true, gst_hst_number: "123456782RT0001" }));
    const manager = ok(await shop.post("/staff", { name: "Sam Manager", email: "sam@example.com", role: "manager" }));

    // Alarm saves the first R2 backup automatically (no subclass hook).
    await app.sql(shop, "ALARM");
    const status = ok(await shop.get("/admin/backup"));
    expect(status).toMatchObject({ scheduled: true, destination: "Cloudflare R2", last_error: null });
    expect(status.last_size_bytes).toBeGreaterThan(0);
    expect(status.copies).toHaveLength(1);
    const copy = status.copies[0];

    // Backups page shows destination, size, and stored copy controls.
    const owner = new Browser(app, shop.origin);
    await owner.signIn(shop.owner_key);
    await owner.visit("/admin/backups");
    expect(owner.html).toContain("Cloudflare R2");
    expect(owner.html).toContain(`/api/admin/backup/copies/${copy.id}`);

    // Manager cannot download or restore a stored copy; another tenant gets 404.
    const asManager = { authorization: `Bearer ${manager.sign_in_key}`, "content-type": "application/json" };
    expect((await app.fetch(`${shop.origin}/api/admin/backup/copies/${copy.id}`, { headers: asManager })).status).toBe(403);
    expect((await app.fetch(`${shop.origin}/api/admin/backup/copies/${copy.id}/restore`, { method: "POST", headers: asManager, body: JSON.stringify({ confirm: "Northern Leaf Books" }) })).status).toBe(403);
    expect((await other.get(`/admin/backup/copies/${copy.id}`)).status).toBe(404);

    // Download the stored copy and restore it into an empty store, then compare.
    const downloaded = await shop.get(`/admin/backup/copies/${copy.id}`);
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers.get("x-endpaper-sha256")).toBe(status.last_sha256);

    const restoredOther = await app.fetch(
      `${other.origin}/api/admin/backup/restore?confirm=${encodeURIComponent("Harbour Page Books from another store")}`,
      { method: "POST", headers: { authorization: `Bearer ${other.owner_key}` }, body: downloaded.bytes },
    );
    expect(restoredOther.status).toBe(200);
    expect(ok(await other.get("/setup")).profile).toMatchObject({ store_name: "Northern Leaf Books", san: "1000012" });

    // In-place restore from a stored copy through the admin form requires exact confirmation and sets the restore hold.
    await owner.submit(`/admin/backups/copies/${copy.id}/restore`, { confirm: "wrong name" });
    expect(owner.status).toBe(422);
    await owner.submit(`/admin/backups/copies/${copy.id}/restore`, { confirm: "Northern Leaf Books" });
    expect(owner.path).toBe("/admin/edi");
    expect(ok(await shop.get("/edi/overview")).hold).toMatchObject({ reason: "restore" });

    // Deleting a closed store also purges its R2 copies without touching another store's copies.
    await app.sql(other, "ALARM");
    expect(ok(await other.get("/admin/backup")).copies.length).toBeGreaterThanOrEqual(1);
    expect((await app.platform("POST", `/tenants/${shop.tenant_id}/close`)).status).toBe(200);
    expect((await app.platform("DELETE", `/tenants/${shop.tenant_id}`, { confirm: "Northern Leaf Books" })).status).toBe(200);
    expect(ok(await other.get("/admin/backup")).copies.length).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it("warns only the owner on the overview page when no backup storage is configured", async () => {
    const bare = await deploy();
    try {
      const shop = await bare.store("Northern Leaf Books", "bare.test");
      const manager = ok(await shop.post("/staff", { name: "Sam Manager", email: "sam@example.com", role: "manager" }));
      const ownerOverview = ok(await shop.get("/edi/overview"));
      expect(ownerOverview.attention).toContainEqual(expect.objectContaining({
        kind: "backup_problem", title: "Automatic backups are not set up",
      }));
      const managerOverview = ok(await bare.fetch(`${shop.origin}/api/edi/overview`, {
        headers: { authorization: `Bearer ${manager.sign_in_key}` },
      }));
      expect(managerOverview.attention.filter((item: { kind: string }) => item.kind === "backup_problem")).toEqual([]);
    } finally {
      await bare.dispose();
    }
  }, 60_000);
});
