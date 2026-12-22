// A new store owner, in a browser with no script: sign in, finish setup, send an order, read the replies.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Browser } from "../support/browser.ts";
import { deploy, type Deployment, type Store } from "../support/deployment.ts";

describe("the admin screens in the Workers runtime", () => {
  let app: Deployment, store: Store, browser: Browser, supplier: string, order: string;
  beforeAll(async () => {
    app = await deploy();
    store = await app.store("Northern Leaf Books", "north.test");
    browser = new Browser(app, store.origin);
  }, 60_000);
  afterAll(() => app?.dispose());

  it("lets in only the owner key", async () => {
    await browser.visit("/admin/edi");
    expect(browser.path).toBe("/admin/login");
    await browser.submit("/admin/login", { key: "wrong" });
    expect(browser.status).toBe(401);
    await browser.submit("/admin/login", { key: store.owner_key });
    expect(browser.path).toBe("/admin/setup/profile");
  });

  it("starts empty and shows what is wrong with a profile beside the field", async () => {
    expect(browser.valueOf("/admin/setup/profile", "san")).toBe("");
    await browser.submit("/admin/setup/profile", { store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books Ltd.", san: "1000013", province: "NS", contact_email: "owner@northern-leaf.test" });
    expect(browser.status).toBe(422);
    expect(browser.errorFor("san")).toBeTruthy();
    expect(browser.valueOf("/admin/setup/profile", "legal_name")).toBe("Northern Leaf Books Ltd.");
  });

  it("goes through every setup step and publishes", async () => {
    await browser.submit("/admin/setup/profile", { san: "100-0012", timezone: "America/Halifax" });
    expect(browser.path).toBe("/admin/setup/tax");
    expect(browser.html).toContain("HST");
    await browser.submit("/admin/setup/tax", { confirmed: true });
    expect(browser.status).toBe(422);
    expect(browser.errorFor("gst_hst_number")).toBeTruthy();
    await browser.submit("/admin/setup/tax", { gst_hst_registered: "false", confirmed: true });
    expect(browser.path).toBe("/admin/setup/brand");
    await browser.submit("/admin/setup/brand", { tagline: "Books by the harbour" });
    await browser.submit("/admin/setup/catalogue", { source: "csv" });
    expect(browser.path).toBe("/admin/setup/providers");
    // Every service's fields are posted, chosen or not.
    await browser.submit("/admin/setup/providers", { "email.kind": "resend", "email.api_key": "example-not-a-key" });
    expect(browser.path).toBe("/admin/setup/suppliers");
    await browser.visit("/admin/setup/providers");
    expect(browser.html).toContain("One is stored for Resend");
    expect(browser.html).not.toContain("example-not-a-key");
    await browser.submit("/admin/setup/providers");
    expect(browser.path).toBe("/admin/setup/suppliers");

    // The row that is not listed is last; its error must come back to it, not to row 0.
    const last = Math.max(...[...browser.html.matchAll(/name="partners\.(\d+)\.san"/g)].map(([, n]) => Number(n)));
    expect(last).toBeGreaterThan(0);
    await browser.submit("/admin/setup/suppliers", { [`partners.${last}.selected`]: true, [`partners.${last}.name`]: "Maple Book Distribution", [`partners.${last}.san`]: "2000025" });
    expect(browser.status).toBe(422);
    expect(browser.errorFor(`partners.${last}.san`)).toBeTruthy();
    expect(browser.errorFor("partners.0.san")).toBeUndefined();
    await browser.submit("/admin/setup/suppliers", { [`partners.${last}.san`]: "200-0024" });
    expect(browser.path).toBe("/admin/setup/accounting");
    await browser.submit("/admin/setup/accounting", { export: "none" });
    expect(browser.path).toBe("/admin/setup/publish");
    await browser.submit("/admin/setup/publish");
    expect(browser.html).toContain("Your online store is open.");
  });

  it("edits and activates the supplier", async () => {
    supplier = (await store.get("/edi/partners")).body.items[0].id;
    const page = `/admin/edi/partners/${supplier}`;
    await browser.visit(page);
    await browser.submit(page, { "transport.kind": "virtual", documents: ["850", "855", "856", "810"], poll_minutes: "0" });
    expect(browser.status).toBe(422);
    expect(browser.errorFor("poll_minutes")).toBeTruthy();
    await browser.submit(page, { poll_minutes: "30" });
    expect(browser.status).toBe(200);
    expect((await store.get(`/edi/partners/${supplier}`)).body).toMatchObject({ san: "2000024", documents: ["850", "855", "856", "810"], poll_minutes: 30, transport: { kind: "virtual" } });
    await browser.submit(`${page}/activate`);
    expect(browser.html).toContain("This supplier is active.");
  });

  it("puts a line error on the row it came from, then saves, freezes and sends the order", async () => {
    await browser.visit("/admin/edi/orders/new");
    const target = "/admin/edi/orders/new";
    await browser.submit(target, {
      partner_id: supplier, po_number: "NL-2001",
      "lines.0.isbn13": "9780000000019", "lines.0.qty": "3", "lines.0.unit_price": "$24.95",
      "lines.2.isbn13": "9780000000027", "lines.2.qty": "1", "lines.2.unit_price": "19.99", // wrong check digit
    });
    expect(browser.status).toBe(422);
    const bad = [...browser.html.matchAll(/id="f-lines-(\d+)-isbn13-error"/g)].map(([, n]) => n);
    expect(bad).toEqual(["2"]);
    expect(browser.valueOf(target, "lines.0.unit_price")).toBe("$24.95");
    // A decimal comma must never become 100 times the price.
    await browser.submit(target, { "lines.2.isbn13": "9780000000026", "lines.0.unit_price": "24,95" });
    expect(browser.errorFor("lines.0.unit_price")).toContain("such as 24.95");
    await browser.submit(target, { "lines.0.unit_price": "$24.95", promo_code: "FALL" });
    expect(browser.path).toMatch(/^\/admin\/edi\/orders\/po_/);
    order = browser.path.split("/").pop()!;
    await browser.visit(`${browser.path}/edit`);
    await browser.submit(`/admin/edi/orders/${order}/edit`, { promo_code: "" });
    expect((await store.get(`/edi/orders/${order}`)).body.promo_code).toBeNull();
    expect((await store.get(`/edi/orders/${order}`)).body.lines).toMatchObject([{ ordered: 3, unit_price_cents: 2495 }, { ordered: 1, unit_price_cents: 1999 }]);

    await browser.visit("/admin/edi/orders");
    await browser.visit(/href="([^"]+)">Drafts for Maple/.exec(browser.html)![1]!.replaceAll("&amp;", "&"));
    await browser.submit("/admin/edi/orders/freeze", { partner_id: supplier, order_ids: [order] });
    expect(/(?:Done|Problem): [^<]*/.exec(browser.html)?.[0]).toBe("Done: Ready to send. Check it, then release it.");
    expect(browser.path).toMatch(/^\/admin\/edi\/outbound\/./);
    expect(browser.html).toContain("NL-2001");
    await browser.submit(`${browser.path}/release`);
    expect(browser.html).toMatch(/1 file sent\./);
    await browser.visit(`/admin/edi/partners/${supplier}`);
    await browser.submit(`/admin/edi/partners/${supplier}/poll`);
    await browser.visit(`/admin/edi/orders/${order}`);
    expect((await store.get(`/edi/orders/${order}`)).body.status).toBe("invoiced");
  });

  it("opens every screen, following every link", async () => {
    const seen = new Set<string>(), queue = ["/admin/edi"];
    while (queue.length) {
      const path = queue.pop()!;
      if (seen.has(path)) continue;
      seen.add(path);
      const reply = await browser.visit(path);
      expect([path, reply.status]).toEqual([path, 200]);
      if (!reply.headers.get("content-type")!.startsWith("text/html")) continue;
      for (const [, href] of reply.text.matchAll(/<a\b[^>]*\shref="(\/admin[^"#]*)/g)) queue.push(href!.replaceAll("&amp;", "&"));
    }
    for (const part of ["orders/po_", "outbound/", "files/", "shipments/", "invoices", "partners/new", "setup/publish"])
      expect([...seen].some((path) => path.includes(part)), part).toBe(true);
  }, 30_000);

  it("shows a hostile file name and contents as text", async () => {
    await browser.visit("/admin/edi/inbound");
    await browser.upload("/admin/edi/inbound", "<img src=x onerror=alert(1)>.edi", "<script>alert(1)</script>");
    expect(browser.path).toMatch(/^\/admin\/edi\/files\//);
    expect(browser.html).toContain("&lt;script&gt;alert(1)");
    expect(browser.html).not.toMatch(/<img|<script>/);
    await browser.visit("/admin/edi");
    expect(browser.html).not.toMatch(/<img|<script>/);
  });

  it("settles a tax class from the overview, and says why a save was refused", async () => {
    for (const n of [1, 2]) await app.sql(store, "INSERT INTO catalogue_items (key, sku, title, price_cents, tax_class) VALUES (?, ?, ?, 1500, 'needs_review')", `sku:NL-${n}`, `NL-${n}`, `Invented Almanac ${n}`);
    await browser.visit("/admin/edi");
    expect(browser.html).toContain('href="/admin/catalogue/tax-review"');
    await browser.visit("/admin/catalogue/tax-review");
    await browser.submit("/admin/catalogue/tax-class", { tax_class: "standard" });
    expect(browser.path).toBe("/admin/catalogue/tax-review");
    expect(browser.html).toContain("Done: The tax class is saved.");
    expect(browser.html).not.toContain("Invented Almanac 1");

    const post = (body: string) => app.fetch(`${store.origin}/admin/catalogue/tax-class`, {
      method: "POST", body, headers: { authorization: `Bearer ${store.owner_key}`, "content-type": "application/x-www-form-urlencoded" },
    });
    const refused = await post("key=sku%3ANL-2&tax_class=%3Cb%3E");
    expect(refused.status).toBe(422);
    expect(refused.text).toContain("Choose a tax class.");
    expect(refused.text).toContain("Invented Almanac 2");
    // A missing item still shows the list, not the overview.
    await browser.visit("/admin/catalogue/tax-review");
    await browser.submit("/admin/catalogue/tax-class", { key: "sku:gone", tax_class: "book" });
    expect(browser.status).toBe(404);
    expect(browser.html).toContain("The item was not found.");
    expect(browser.html).toContain("Invented Almanac 2");

    expect((await browser.visit("/admin/catalogue/tax-review?cursor=abc")).status).toBe(400);
    const bad = await store.get("/catalogue/review?cursor=abc");
    expect([bad.status, bad.body.error.code]).toEqual([400, "bad_cursor"]);
  });

  it("stops and restarts sending", async () => {
    await browser.visit("/admin/edi");
    await browser.submit("/admin/edi/hold", { note: "Stocktake" });
    expect(browser.html).toContain("Stocktake");
    await browser.submit("/admin/edi/hold/release");
    expect((await store.get("/edi/overview")).body.hold).toBeNull();
  });

  it("refuses a form posted from another site, and signs out", async () => {
    const cookie = /(__Host-endpaper=[^;]+)/.exec((await app.fetch(`${store.origin}/admin/login`, {
      method: "POST", body: `key=${encodeURIComponent(store.owner_key)}`, headers: { origin: store.origin, "content-type": "application/x-www-form-urlencoded" },
    })).headers.get("set-cookie") ?? "")![1]!;
    const forged = await app.fetch(`${store.origin}/admin/edi/hold`, { method: "POST", body: "note=x", headers: { cookie, origin: "https://evil.test", "content-type": "application/x-www-form-urlencoded" } });
    expect(forged.status).toBe(403);
    await browser.visit("/admin/edi");
    await browser.submit("/admin/logout");
    await browser.visit("/admin/edi");
    expect(browser.path).toBe("/admin/login");
  });
});
