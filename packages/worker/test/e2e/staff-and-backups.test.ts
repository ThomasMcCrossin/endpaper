// A store with staff, then a store put back from a backup, in the Workers runtime: who may do what, whose
// name is on each record, and that a restored store sends nothing until the owner says so.
import { createHash } from "node:crypto";
import { parseCatalogue } from "@endpaper/pos/catalogue";
import { addCashTender, addItem, buildSale, cartTotals, emptyCart, settle, storeDate } from "@endpaper/pos/sale";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Browser } from "../support/browser.ts";
import { deploy, type Deployment, type Reply, type Store } from "../support/deployment.ts";

const BOOK = "9780000000019";
const LINES = [{ isbn13: BOOK, description: "Tides of Fundy", qty: 5, price_basis: "SR", unit_price_cents: 2495 }];
const ok = (reply: Reply): any => { if (reply.status >= 300) throw new Error(`${reply.status} ${reply.text}`); return reply.body; };

describe("staff and backups in the Workers runtime", () => {
  let app: Deployment, store: Store, partner: string, order: string;
  const keys: Record<string, string> = {}, ids: Record<string, string> = {};
  /** The JSON API as one person. */
  const as = (who: string, at: Store = store) => {
    const headers = { authorization: `Bearer ${keys[who]}`, "content-type": "application/json" };
    return {
      get: (path: string) => app.fetch(`${at.origin}/api${path}`, { headers }),
      post: (path: string, body: unknown = {}, more: Record<string, string> = {}) =>
        app.fetch(`${at.origin}/api${path}`, { method: "POST", headers: { ...headers, ...more }, body: typeof body === "string" ? body : JSON.stringify(body) }),
    };
  };

  beforeAll(async () => {
    app = await deploy();
    store = await app.store("Northern Leaf Books", "north.test");
    ok(await store.post("/setup/profile", {
      store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books Ltd.", san: "1000012", province: "NS", timezone: "America/Halifax",
      contact_email: "owner@northern-leaf.test", street: "12 Example Lane", city: "Halifax", postal_code: "B3H 1A1",
    }));
    ok(await store.post("/setup/tax", { confirmed: true, gst_hst_number: "123456782RT0001" }));
    partner = ok(await store.post("/edi/partners/new", { name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: "virtual" } })).id;
    ok(await store.post(`/edi/partners/${partner}/activate`));
    for (const [name, role] of [["Robin", "associate"], ["Sam", "manager"], ["Alex", "owner"]] as const) {
      const made = await store.post("/staff", { name: `${name} Example`, email: `${name.toLowerCase()}@example.com`, role });
      expect(made.status).toBe(201);
      keys[name] = made.body.sign_in_key;
      ids[name] = made.body.staff.id;
    }
  }, 60_000);
  afterAll(() => app?.dispose());

  it("signs a person in with their own key and gives a session with their role", async () => {
    const signIn = (key: string) => app.fetch(`${store.origin}/api/auth/sign-in`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key }) });
    const reply = await signIn(keys.Robin!);
    expect(ok(reply)).toEqual({ actor: { id: ids.Robin, name: "Robin Example", role: "associate" }, expires_at: expect.any(String) });
    const cookie = reply.headers.get("set-cookie")!.split(";")[0]!;
    expect((await app.fetch(`${store.origin}/api/edi/orders`, { headers: { cookie } })).status).toBe(200);
    expect((await app.fetch(`${store.origin}/api/staff`, { headers: { cookie } })).status).toBe(403);
    expect((await signIn("eps_wrong")).status).toBe(401);
    expect(JSON.stringify(ok(await store.get("/staff")))).not.toMatch(/eps_|hash/);
  });

  it("names who wrote an order, counted a delivery and made a sale", async () => {
    const written = ok(await as("Robin").post("/edi/orders/new", { partner_id: partner, po_number: "NL-1001", lines: LINES }));
    order = written.id;
    expect(written).toMatchObject({ actor_id: ids.Robin, actor_name: "Robin Example" });
    const file = ok(await as("Sam").post("/edi/orders/freeze", { partner_id: partner, order_ids: [order] })).items[0];
    ok(await as("Sam").post(`/edi/outbound/${file.id}/release`));
    ok(await as("Sam").post(`/edi/partners/${partner}/poll`));

    // A practice order brings no books, so these came without one.
    const count = { command_id: "count-1", lines: [{ isbn13: BOOK, quantity: 3, title: "Harbour Lights", price_cents: 1800, tax_class: "book" }] };
    expect(ok(await as("Robin").post("/receiving", count)).receipt).toMatchObject({ actor_id: ids.Robin, actor_name: "Robin Example" });
    const again = await as("Sam").post("/receiving", count);
    expect([again.status, again.body.receipt.actor_name]).toEqual([200, "Robin Example"]);

    const { store: details, items: [item] } = parseCatalogue(ok(await as("Robin").get("/pos/catalogue")));
    const cart = addItem(emptyCart(), { sku: item!.sku, isbn: item!.isbn ?? null, barcode: item!.barcode ?? null, title: item!.title, unit_cents: item!.price_cents, tax_class: item!.tax_class }, 1);
    const sold_at = new Date("2026-12-21T16:00:00.000Z");
    const total = cartTotals(cart, details.province, storeDate(sold_at, details.time_zone)).total_cents;
    const built = buildSale(addCashTender(cart, settle(total, [{ kind: "cash", tendered_cents: 0 }]).cash_due_cents), { sale_id: "sale-1", register_id: "R1", receipt_number: "R1-1", sold_at, store: details });
    if (!built.ok) throw new Error(JSON.stringify(built.error));
    expect((await as("Robin").post("/pos/sales", built.sale, { "idempotency-key": "sale-1" })).status).toBe(201);
    expect(ok(await as("Sam").get("/pos/sales")).items).toMatchObject([{ id: "sale-1", actor_id: ids.Robin, actor_name: "Robin Example" }]);
    expect(ok(await store.post("/edi/orders/new", { partner_id: partner, po_number: "NL-1002", lines: LINES }))).toMatchObject({ actor_id: "owner", actor_name: "Owner" });
  });

  it("keeps money, settings and destructive actions to the owner", async () => {
    const reads = ["/setup", "/staff", `/staff/${ids.Sam}`, "/admin/backup", "/admin/backup/export"];
    const books = ["/books/journal?date=2026-12-21", "/books/journal/revisions?date=2026-12-21"];
    const writes = [
      "/staff", `/staff/${ids.Sam}`, `/staff/${ids.Sam}/reset-key`, `/staff/${ids.Sam}/deactivate`, `/staff/${ids.Sam}/activate`,
      "/admin/backup/restore?confirm=Northern%20Leaf%20Books", "/edi/restore-hold/release", "/edi/partners/new", `/edi/partners/${partner}`,
      `/edi/partners/${partner}/confirm-san`, `/edi/partners/${partner}/activate`, `/edi/partners/${partner}/pause`,
      "/import/preview", "/import/apply", "/setup/profile", "/setup/publish", "/setup/unpublish",
      "/books/journal/file", "/books/journal/notify", "/books/webhook",
    ];
    for (const who of ["Robin", "Sam"]) {
      for (const path of [...reads, ...books]) expect((await as(who).get(path)).status, `${who} GET ${path}`).toBe(403);
      for (const path of writes) expect((await as(who).post(path)).status, `${who} POST ${path}`).toBe(403);
    }
    for (const path of ["/edi/orders/freeze", "/edi/flush", "/edi/hold/release", "/edi/inbound", "/catalogue/tax-class"])
      expect((await as("Robin").post(path)).status, path).toBe(403);
    for (const path of reads) expect((await as("Alex").get(path)).status, path).toBe(200);
  });

  it("adds a person in the admin, shows the key once and hides what they may not do", async () => {
    const owner = new Browser(app, store.origin);
    await owner.visit("/admin/login");
    await owner.submit("/admin/login", { key: store.owner_key });
    await owner.visit("/admin/staff");
    await owner.submit("/admin/staff", { name: "Jo Example", email: "ROBIN@example.com", role: "associate" });
    expect(owner.status).toBe(422);
    expect(owner.errorFor("email")).toBeTruthy();
    await owner.submit("/admin/staff", { email: "jo@example.com" });
    const key = /eps_[A-Za-z0-9_-]{43}/.exec(owner.html)![0];
    await owner.visit("/admin/staff");
    expect(owner.html).toContain("Jo Example");
    expect(owner.html).not.toContain(key);

    const jo = new Browser(app, store.origin);
    await jo.visit("/admin/login");
    await jo.submit("/admin/login", { key });
    expect(jo.path).toBe("/admin/edi");
    expect(jo.html).toContain("Jo Example");
    expect(jo.html).not.toContain('href="/admin/staff"');
    for (const path of ["/admin/staff", "/admin/backups", "/admin/setup/profile", "/admin/edi/partners", "/admin/books"]) {
      await jo.visit(path);
      expect(jo.status, path).toBe(403);
    }
    await jo.visit(`/admin/edi/orders/${order}`);
    expect(jo.html).toContain("Robin Example");

    const id = ok(await store.get("/staff")).items.find((member: any) => member.name === "Jo Example").id;
    await owner.visit(`/admin/staff/${id}`);
    await owner.submit(`/admin/staff/${id}/deactivate`);
    await jo.visit("/admin/edi");
    expect(jo.path).toBe("/admin/login");
  });

  it("restores a backup and sends nothing until the owner releases the hold", async () => {
    // Released but not yet gone when the backup is taken, as after a crash.
    ok(await store.post("/edi/hold", { reason: "operator", note: "Closing for the night" }));
    const waiting = ok(await store.post("/edi/orders/new", { partner_id: partner, po_number: "NL-1003", lines: LINES })).id;
    const file = ok(await store.post("/edi/orders/freeze", { partner_id: partner, order_ids: [waiting] })).items[0];
    ok(await store.post(`/edi/outbound/${file.id}/release`));
    const taken = await store.get("/admin/backup/export");
    expect(taken.status).toBe(200);
    expect(taken.headers.get("content-disposition")).toMatch(/^attachment; filename="endpaper-backup-\d{4}-\d\d-\d\d\.json"$/);
    const at = taken.text.lastIndexOf('],"sha256":"');
    expect(createHash("sha256").update(taken.text.slice(0, at)).digest("hex")).toBe(taken.headers.get("x-endpaper-sha256"));
    expect(taken.text).not.toMatch(/eps_|epk_|token_hash|owner_key_hash/);
    expect((await store.get("/admin/backup/export")).text).toBe(taken.text);

    // Afterwards the file goes out for real, and Sam leaves.
    ok(await store.post("/edi/hold/release"));
    expect(ok(await store.get(`/edi/outbound/${file.id}`)).status).toBe("sent");
    ok(await store.post(`/staff/${ids.Sam}/deactivate`));

    const restore = (confirm: string, text = taken.text) => as("Alex").post(`/admin/backup/restore?confirm=${encodeURIComponent(confirm)}`, text);
    expect((await restore("Another Shop")).status).toBe(422);
    expect((await restore("Northern Leaf Books", taken.text.replace("NL-1003", "NL-9999"))).status).toBe(422);
    expect(ok(await store.get(`/edi/outbound/${file.id}`)).status).toBe("sent");
    expect(ok(await restore("Northern Leaf Books")).hold.reason).toBe("restore");

    // The backup says this file is still waiting to go. Nothing may send it.
    const held = async () => expect(ok(await store.get(`/edi/outbound/${file.id}`))).toMatchObject({ status: "queued", attempts: 0 });
    await held();
    await app.sql(store, "ALARM");
    ok(await store.post("/edi/flush"));
    await held();
    expect((await store.post("/edi/orders/freeze", { partner_id: partner, order_ids: [ok(await store.post("/edi/orders/new", { partner_id: partner, lines: LINES })).id] })).body.error.code).toBe("restore_hold");

    // Someone who left stays out, and a manager may not release a restore hold by either address.
    expect((await as("Sam").get("/edi/orders")).status).toBe(401);
    keys.Kim = ok(await store.post("/staff", { name: "Kim Example", email: "kim@example.com", role: "manager" })).sign_in_key;
    const numbers = { last_control_numbers: { [partner]: file.isa13 } };
    for (const path of ["/edi/hold/release", "/edi/restore-hold/release"]) expect((await as("Kim").post(path, numbers)).status, path).toBe(403);
    await held();

    expect((await as("Alex").post("/edi/restore-hold/release")).status).toBe(422);
    ok(await as("Alex").post("/edi/restore-hold/release", numbers));
    expect(ok(await store.get(`/edi/outbound/${file.id}`)).status).toBe("unknown"); // the supplier has it: a person decides
    expect((await as("Alex").post("/edi/restore-hold/release", numbers)).status).toBe(409);
  });

  it("keeps a file moved by hand in the store after a restore", async () => {
    const byHand = ok(await store.post("/edi/partners/new", { name: "Birch Book Distribution", san: "3000001", environment: "sandbox", transport: { kind: "manual" } })).id;
    ok(await store.post(`/edi/partners/${byHand}/activate`));
    const freeze = async () => {
      const id = ok(await store.post("/edi/orders/new", { partner_id: byHand, lines: LINES })).id;
      return ok(await store.post("/edi/orders/freeze", { partner_id: byHand, order_ids: [id] })).items[0];
    };
    const [frozen, released] = [await freeze(), await freeze()];
    ok(await store.post(`/edi/outbound/${released.id}/release`));
    const { text } = await store.get("/admin/backup/export");
    ok(await as("Alex").post("/admin/backup/restore?confirm=Northern%20Leaf%20Books", text));
    for (const reply of [
      await as("Kim").post(`/edi/outbound/${frozen.id}/release`), await as("Kim").post(`/edi/outbound/${released.id}/delivered`),
      await as("Robin").get(`/edi/files/${released.file_id}/raw`), await store.get(`/edi/files/${frozen.file_id}/raw`), await as("Robin").get(`/edi/files/${released.file_id}/inspect`),
    ]) expect([reply.status, reply.body.error.code]).toEqual([409, "restore_hold"]);
    const browser = new Browser(app, store.origin);
    await browser.visit("/admin/login");
    await browser.submit("/admin/login", { key: store.owner_key });
    for (const path of [`/admin/edi/outbound/${released.id}`, `/admin/edi/files/${released.file_id}`]) {
      await browser.visit(path);
      expect(browser.status).toBe(200);
      expect(browser.html).toContain("until the owner releases the hold");
      expect(browser.html).not.toMatch(/raw-text|Download raw file|<code>BEG</);
    }
    ok(await store.post("/edi/restore-hold/release", { last_control_numbers: { [partner]: 0, [byHand]: 2 } }));
    for (const { id } of [frozen, released]) expect(ok(await store.get(`/edi/outbound/${id}`)).status).toBe("unknown");
    // A hold only the owner can release is the owner's to place.
    for (const who of ["Robin", "Kim"]) expect((await as(who).post("/edi/hold", { reason: "restore", note: "" })).status).toBe(403);
    ok(await as("Robin").post("/edi/hold", { reason: "operator", note: "Something looks wrong" }));
    ok(await as("Kim").post("/edi/hold/release"));
  });

  it("refuses a request that was still arriving when access was taken away", async () => {
    const made = ok(await store.post("/staff", { name: "Lee Example", email: "lee@example.com", role: "owner" }));
    let finish!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (text: string) => controller.enqueue(new TextEncoder().encode(text));
        send('{"name":"Pat Example",');
        finish = () => { send('"email":"pat@example.com","role":"owner"}'); controller.close(); };
      },
    });
    const adding = app.fetch(`${store.origin}/api/staff`, {
      method: "POST", headers: { authorization: `Bearer ${made.sign_in_key}`, "content-type": "application/json" }, body, duplex: "half",
    } as RequestInit);
    await new Promise((resolve) => setTimeout(resolve, 200)); // let it get past sign-in
    ok(await store.post(`/staff/${made.staff.id}/deactivate`));
    finish();
    expect((await adding).status).toBe(401);
    expect(JSON.stringify(ok(await store.get("/staff")))).not.toContain("pat@example.com");
  });

  it("restores into a new store through the admin page", async () => {
    const text = (await store.get("/admin/backup/export")).text;
    const fresh = await app.store("Northern Leaf Books", "fresh.test");
    const owner = new Browser(app, fresh.origin);
    await owner.visit("/admin/login");
    await owner.submit("/admin/login", { key: fresh.owner_key });
    await owner.visit("/admin/backups");
    expect(owner.html).toContain('action="/admin/backups/restore"');
    const edge = "----endpaper-test";
    const part = (name: string, value: string) => `--${edge}\r\ncontent-disposition: form-data; name="${name}"${name === "file" ? '; filename="backup.json"\r\ncontent-type: application/json' : ""}\r\n\r\n${value}\r\n`;
    const signedIn = await app.fetch(`${fresh.origin}/api/auth/sign-in`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: fresh.owner_key }) });
    const cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;
    const send = (confirm: string) => app.fetch(`${fresh.origin}/admin/backups/restore`, {
      method: "POST", headers: { cookie, origin: fresh.origin, "content-type": `multipart/form-data; boundary=${edge}` }, body: `${part("file", text)}${part("confirm", confirm)}--${edge}--\r\n`,
    });
    expect((await send("wrong")).status).toBe(422);
    const asked = await send("Northern Leaf Books");
    expect(asked.status).toBe(409);
    expect(asked.text).toContain("type exactly: Northern Leaf Books from another store");
    expect((await send("Northern Leaf Books from another store")).headers.get("location")).toBe("/admin/edi");
    await owner.visit("/admin/edi"); // still signed in
    expect(owner.html).toContain('action="/admin/edi/restore-hold/release"');
    expect(ok(await fresh.get(`/edi/orders/${order}`))).toMatchObject({ po_number: "NL-1001", actor_name: "Robin Example" });
    // Keys from the other store do not open this one.
    expect((await as("Alex", fresh).get("/edi/orders")).status).toBe(401);
    expect(ok(await fresh.get("/staff")).items.every((member: any) => !member.active)).toBe(true);
  });
});

describe("scheduled backups in the Workers runtime", () => {
  it("copies a store after it changes, about once a day, and leaves an idle one asleep", async () => {
    const app = await deploy({ snapshots: true });
    try {
      const store = await app.store("Northern Leaf Books", "north.test");
      const taken = () => app.sql(store, "SNAPSHOTS") as Promise<any[]>;
      ok(await store.post("/staff", { name: "Robin Example", email: "robin@example.com", role: "associate" }));
      const [{ at }] = await app.sql(store, "ALARM") as [{ at: number }];
      expect(at).toBeGreaterThan(0);
      const [copy] = await taken();
      expect(copy).toMatchObject({ tenant_id: store.tenant_id, filename: expect.stringMatching(/^endpaper-backup-/) });
      expect(copy.text).toContain("robin@example.com");
      expect(copy.text).toContain(`"sha256":"${copy.sha256}"`);
      expect(ok(await store.get("/admin/backup"))).toMatchObject({ scheduled: true, last_sha256: copy.sha256, last_error: null, next_at: null });
      expect(await app.sql(store, "ALARM")).toEqual([{ at: null }]);

      ok(await store.post("/edi/hold", { reason: "operator", note: "Stocktake" }));
      expect(Date.parse(ok(await store.get("/admin/backup")).next_at) - Date.parse(copy.created_at)).toBe(86_400_000);
      await app.sql(store, "ALARM");
      expect(await taken()).toHaveLength(1);
    } finally { await app.dispose(); }
  }, 60_000);

  it("counts a file set aside unread at a scheduled check as a change", async () => {
    const app = await deploy({ snapshots: true });
    try {
      const store = await app.store("Northern Leaf Books", "north.test");
      ok(await store.post("/setup/profile", { store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books Ltd.", san: "1000012", province: "NS", timezone: "America/Halifax", contact_email: "owner@example.com" }));
      const { id } = ok(await store.post("/edi/partners/new", { name: "Maple", san: "2000024", environment: "sandbox", transport: { kind: "virtual" }, poll_minutes: 30 }));
      ok(await store.post(`/edi/partners/${id}/activate`));
      await app.sql(store, "ALARM");
      expect(ok(await store.get("/admin/backup"))).toMatchObject({ last_error: null, next_at: null });

      // An empty file at its third check, with nothing else to do.
      const at = "2026-12-01T00:00:00.000Z";
      await app.sql(store, "INSERT INTO sandbox_inbox (id, partner_id, filename, byte_length, received_at) VALUES ('sbx_empty', ?, 'empty.edi', 0, ?)", id, at);
      await app.sql(store, "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)", `edi.poll_failed:${id}`, JSON.stringify([{ id: "sbx_empty", byte_length: 0, received_at: at, tries: 2 }]), at);
      await app.sql(store, "UPDATE partners SET next_poll_at = ? WHERE id = ?", at, id);
      await app.sql(store, "ALARM");
      expect(ok(await store.get("/edi/overview")).attention).toMatchObject([{ kind: "file_held", title: "empty.edi was not processed" }]);
      expect(ok(await store.get("/admin/backup")).next_at).not.toBeNull();
    } finally { await app.dispose(); }
  }, 60_000);
});
