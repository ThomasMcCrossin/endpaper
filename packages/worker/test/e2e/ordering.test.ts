// A new store in a browser with no script: finish setup, then order from a supplier and read the replies.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Browser } from "../support/browser.ts";
import { deploy, type Deployment, ok, type Store } from "../support/deployment.ts";

describe("from setup to a matched invoice", () => {
  let app: Deployment, store: Store, browser: Browser, supplier: string;
  beforeAll(async () => {
    app = await deploy();
    store = await app.store("Northern Leaf Books", "north.test");
    browser = new Browser(app, store.origin);
    await browser.signIn(store.owner_key);
  }, 60_000);
  afterAll(() => app?.dispose());

  it("goes through every setup step and publishes the store", async () => {
    expect(browser.path).toBe("/admin/setup/profile");
    await browser.submit("/admin/setup/profile", {
      store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books Ltd.", san: "100-0012", province: "NS",
      timezone: "America/Halifax", contact_email: "owner@northern-leaf.test",
    });
    await browser.submit("/admin/setup/tax", { gst_hst_registered: "false", confirmed: true });
    await browser.submit("/admin/setup/brand", { tagline: "Books by the harbour" });
    await browser.submit("/admin/setup/catalogue", { source: "csv" });
    await browser.submit("/admin/setup/providers", { "email.kind": "resend", "email.api_key": "example-not-a-key" });
    // The last row is for a supplier that is not listed.
    const row = Math.max(...[...browser.html.matchAll(/name="partners\.(\d+)\.san"/g)].map(([, n]) => Number(n)));
    await browser.submit("/admin/setup/suppliers", {
      [`partners.${row}.selected`]: true, [`partners.${row}.name`]: "Maple Book Distribution",
        [`partners.${row}.san`]: "200-0024",
    });
    await browser.submit("/admin/setup/accounting", { export: "none" });
    await browser.submit("/admin/setup/pins", { pin: "314159" });
    await browser.submit("/admin/setup/publish");
    expect(browser.html).toContain("Your online store is open.");
    expect((await app.fetch(`${store.origin}/search`)).status).toBe(200);
  });

  it("sends an order to the active practice supplier, matches the replies and sends receipts for them", async () => {
    const partner = ok(await store.get("/edi/partners")).items[0];
    expect(partner.status).toBe("active");
    supplier = partner.id;
    const settings = `/admin/edi/partners/${supplier}`;
    await browser.visit(settings);
    await browser.submit(settings, { "transport.kind": "virtual",
      documents: ["850", "855", "856", "810", "997"], auto_997: true });

    const form = "/admin/edi/orders/new";
    await browser.visit(form);
    // A decimal comma must never become a hundred times the price, and a bad pasted line saves nothing.
    await browser.submit(form, { partner_id: supplier,
      "lines.0.isbn13": "9780000000019", "lines.0.qty": "3", "lines.0.unit_price": "24,95" });
    expect(browser.status).toBe(422);
    await browser.submit(form, { "lines.0.unit_price": "$24.95", paste: "9780000000003, 2" }, "Save draft");
    expect(browser.status).toBe(422);
    expect(ok(await store.get("/edi/orders")).items).toEqual([]);
    await browser.submit(form, { paste: "" }, "Save draft");
    const id = browser.path.split("/").pop()!;
    expect(ok(await store.get(`/edi/orders/${id}`)).lines).toMatchObject([{ ordered: 3, unit_price_cents: 2495 }]);

    await browser.visit(`/admin/edi/orders?partner_id=${supplier}&status=draft`);
    await browser.submit("/admin/edi/orders/freeze", { partner_id: supplier, order_ids: [id] });
    await browser.submit(`${browser.path}/release`);
    expect(browser.html).toContain("1 file sent.");
    await browser.visit(settings);
    await browser.submit(`${settings}/poll`);

    const order = ok(await store.get(`/edi/orders/${id}`));
    expect(order).toMatchObject({ status: "invoiced", exceptions: [] });
    expect(order.lines).toMatchObject([{ ordered: 3, acknowledged: 3, shipped: 3, invoiced: 3 }]);
    expect(ok(await store.get("/edi/invoices")).items).toMatchObject([{ match: "matched", residual_cents: 0 }]);
    const files = ok(await store.get("/edi/outbound")).items;
    const kind = (code: string) => files.filter((file: any) => file.kind === code);
    expect(kind("850")).toMatchObject([{ status: "sent", ack_status: "accepted" }]);
    expect(kind("997").map((file: any) => file.status)).toEqual(["sent", "sent", "sent"]);
  });

  it("changes nothing when the same file arrives again", async () => {
    const [received] = ok(await store.get("/edi/inbound")).items;
    const bytes = (await store.get(`/edi/files/${received.id}/raw`)).text;
    const read = async (name: string) => ok(await store.get(`/edi/${name}`));
    const records = () => Promise.all(["orders", "outbound", "invoices"].map(read));
    const before = await records();
    expect(ok(await store.upload(bytes, "again.edi"))).toMatchObject({ duplicate: true, file_id: received.id });
    expect(await records()).toEqual(before);
  });

  it("shows a hostile file name and contents as text", async () => {
    await browser.visit("/admin/edi/inbound");
    await browser.upload("/admin/edi/inbound", "<img src=x onerror=alert(1)>.edi", "<script>alert(1)</script>");
    expect(browser.html).toContain("&lt;script&gt;alert(1)");
    expect(browser.html).not.toMatch(/<img|<script>/);
    await browser.visit("/admin/edi");
    expect(browser.html).not.toMatch(/<img|<script>/);
  });
});
