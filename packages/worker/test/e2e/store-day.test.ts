// A store's working day: import the old system's files, sell, take a web order, count books in and close the books.
import { readFileSync } from "node:fs";
import { parseCatalogue } from "@endpaper/pos/catalogue";
import { addCashTender, addItem, buildSale, cartTotals, emptyCart, settle, storeDate } from "@endpaper/pos/sale";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Browser } from "../support/browser.ts";
import { deploy, type Deployment, ok, PROFILE, ringUp, type Store } from "../support/deployment.ts";

const BOOK = "9780000000019";
const fixture = (name: string) => readFileSync(
  new URL(`../../../migration/test/fixtures/bookmanager/${name}.csv`, import.meta.url), "utf8");

describe("a day in the store", () => {
  let app: Deployment, store: Store, owner: Browser;
  const stock = async () =>
    (await app.sql(store, "SELECT on_hand FROM catalogue_items WHERE isbn13 = ?", BOOK))[0]?.on_hand;
  const sell = async () => {
    const sale = ringUp(parseCatalogue(ok(await store.get("/pos/catalogue"))), BOOK);
    const send = () => app.fetch(`${store.origin}/api/pos/sales`, {
      method: "POST", body: JSON.stringify(sale),
      headers: { authorization: `Bearer ${store.owner_key}`, "content-type": "application/json",
        "idempotency-key": sale.sale_id },
    });
    return { send, reply: await send() };
  };

  beforeAll(async () => {
    app = await deploy();
    store = await app.store("Northern Leaf Books", "north.test");
    // The daily email goes at 08:00 store time, so use a zone where that has passed whenever this runs.
    const timezone = new Date().getUTCHours() >= 8 ? "UTC" : "Pacific/Kiritimati";
    ok(await store.post("/setup/profile", { ...PROFILE, timezone }));
    ok(await store.post("/setup/tax", { confirmed: true, gst_hst_number: "123456782RT0001" }));
    ok(await store.post("/setup/brand",
      { display_name: "Northern Leaf", tagline: "Books by the harbour", accent: "#1f4e5f" }));
    ok(await store.post("/setup/suppliers", { partners: [{ name: "Maple Book Distribution", san: "2000024" }] }));
    ok(await store.post("/setup/publish"));
    owner = new Browser(app, store.origin);
    await owner.signIn(store.owner_key);
  }, 60_000);
  afterAll(() => app?.dispose());

  it("imports the old system's files and gives the till its catalogue", async () => {
    const form = new FormData();
    for (const [field, name] of [["catalogue", "catalogue"], ["inventory", "inventory"]] as const)
      form.set(field, new File([fixture(name)], `${name}.csv`, { type: "text/csv" }));
    form.set("profile", "bookmanager");
    const encoded = new Response(form);
    const report = ok(await app.fetch(`${store.origin}/api/import/preview`, {
      method: "POST", body: await encoded.arrayBuffer(),
      headers: { authorization: `Bearer ${store.owner_key}`, "content-type": encoded.headers.get("content-type")! },
    }));
    expect(await stock()).toBeUndefined();
    ok(await store.post("/import/apply", { plan_id: report.plan_id }));
    expect(await stock()).toBe(4);
    expect(parseCatalogue(ok(await store.get("/pos/catalogue"))).items.map((item) => item.isbn)).toContain(BOOK);
  });

  it("records a till sale once, however often it is sent", async () => {
    const { send, reply } = await sell();
    expect(reply.status).toBe(201);
    expect((await send()).body.status).toBe("already_accepted");
    expect(await stock()).toBe(3);
  });

  it("takes a shop order without script and shows it to the store", async () => {
    const shopper = new Browser(app, store.origin);
    await shopper.visit(`/books/${BOOK}`);
    await shopper.submit("/cart");
    await shopper.submit("/cart", { quantity: "2" });
    await shopper.visit("/checkout");
    await shopper.submit("/checkout", { name: "Pat <b>Placeholder</b>", email: "pat@example.com" });
    expect(shopper.path).toBe("/order-received?ref=W-1");
    expect(ok(await store.get("/shop/orders")).items).toMatchObject(
      [{ reference: "W-1", status: "open", lines: [{ isbn13: BOOK, quantity: 2 }] }]);
    await owner.visit("/admin/shop/orders");
    expect(owner.html).toContain("Pat &lt;b&gt;Placeholder");
  });

  it("counts a delivery and cancels it once, in a browser with no script", async () => {
    await owner.visit("/admin/receiving/new");
    // A book typed without a quantity is a mistake, not a book to skip.
    await owner.submit("/admin/receiving", { "lines.0.isbn13": BOOK, "lines.0.quantity": "2",
      "lines.1.isbn13": "9780000000026" });
    expect(owner.status).toBe(422);
    expect(await stock()).toBe(3);
    const filled = owner.html;
    await owner.submit("/admin/receiving", { "lines.1.isbn13": "" });
    const receipt = owner.path;
    expect(await stock()).toBe(5);
    owner.html = filled; // the Back button, then the same form again
    await owner.submit("/admin/receiving", { "lines.1.isbn13": "" });
    expect(owner.path).toBe(receipt);
    expect(await stock()).toBe(5);

    await owner.submit(`${receipt}/void`);
    expect(await stock()).toBe(5); // not without the box ticked
    await owner.submit(`${receipt}/void`, { confirm: true });
    expect(await stock()).toBe(3);
    expect(ok(await store.post(`${receipt.slice("/admin".length)}/void`)).status).toBe("already_voided");
    expect(await stock()).toBe(3);
  });

  it("files the day's books once, for the owner only", async () => {
    ok(await store.post("/setup/accounting",
      { export: "borealbooks", source_tenant: "northern-leaf", legal_entity_ref: "le-1", start_date: "2026-12-01" }));
    const command = { date: "2026-12-21", reason: "End of day", command_id: "close-1" };
    const stranger = await app.fetch(`${store.origin}/api/books/journal/file`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command),
    });
    expect(stranger.status).toBe(401);
    expect(await store.post("/books/journal/file", command)).toMatchObject(
      { status: 201, body: { revision: 1, status: "filed" } });
    expect(await store.post("/books/journal/file", command)).toMatchObject({ status: 200, body: { revision: 1 } });
    expect((await store.post("/books/journal/file", { ...command, command_id: "close-2" })).body.error.code)
      .toBe("nothing_changed");
    await owner.visit("/admin/books?date=2026-12-21");
    expect(owner.html).toContain("revision 1");
  });

  it("emails the store once a day when something is waiting", async () => {
    const digest = async () => {
      const [row] = await app.sql(store, "SELECT value FROM settings WHERE key = 'notify.digest'");
      return JSON.parse((row?.value ?? "null") as string);
    };
    ok(await store.upload("not x12", "junk.edi"));
    ok(await store.post("/setup/providers",
      { payments: { kind: "mock" }, email: { kind: "mock" }, shipping: { kind: "mock" } }));
    const [{ at }] = (await app.sql(store, "ALARM")) as [{ at: number }];
    expect(at).toBeGreaterThan(0); // the request set it
    expect(await digest()).toMatchObject({ status: "sent", attempts: 1 });
    // Composing the day again would overwrite the record, and the mark with it.
    await app.sql(store, "UPDATE settings SET value = json_set(value, '$.mark', 1) WHERE key = 'notify.digest'");
    await app.sql(store, "ALARM");
    expect(await digest()).toMatchObject({ mark: 1 });
  });

  it("reads few rows for the open orders, the shop front and the EDI overview, however long the history", async () => {
    const many = (insert: string) =>
      app.sql(store, `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000) ${insert} FROM n`);
    await many(`INSERT INTO orders (id, partner_id, po_number, order_date, currency, backorder, status,
      line_count, unit_count, created_at, updated_at)
      SELECT printf('po_0%08d', i), 'tp_x', printf('OLD-%d', i), '2025-01-01',
        'CAD', 'O', 'complete', 1, 1, '2025-01-01', '2025-01-01'`);
    await many(`INSERT INTO outbound (id, partner_id, kind, environment, file_id, filename, byte_length, sha256,
      isa13, gs06, refs,
      sent_group, status, ack_status, created_at, sent_at)
      SELECT printf('out_0%08d', i), 'tp_x', '850', 'sandbox', 'x',
        'x', 1, 'x', 100000 + i, 100000 + i, '[]', '{}', 'sent', 'accepted', '2025-01-01', '2025-01-01'`);
    await many(`INSERT INTO files (id, direction, partner_id, filename, byte_length, sha256, source, status,
      sender_id, receiver_id, isa13, findings, received_at)
      SELECT printf('file_0%08d', i), 'inbound', 'tp_x', 'x',
        1, printf('sha%d', i), 'upload', 'processed', 'x', 'x', 'x', '[]', '2025-01-01'`);
    await many(`INSERT INTO catalogue_items (key, isbn13, title, price_cents, tax_class)
      SELECT printf('k%d', i), printf('k%d', i), 'Invented', 1000, 'book'`);
    for (const [path, most] of [["/api/receiving/open", 60], ["/", 60], ["/api/edi/overview", 250]] as const) {
      const reply = await app.fetch(`${store.origin}${path}`,
        { headers: { authorization: `Bearer ${store.owner_key}` } });
      expect(reply.status, path).toBe(200);
      expect(reply.rowsRead, path).toBeGreaterThan(0);
      expect(reply.rowsRead, path).toBeLessThan(most);
    }
  });

  it("reads rows in proportion to the lookup for barcode-only sales and small catalogue imports", async () => {
    const BARCODE_BOOK = "9780000000095";
    const NEW_BOOK = "9780000000101";
    await app.sql(
      store,
      `INSERT INTO catalogue_items (key, isbn13, sku, title, price_cents, tax_class, on_hand, held)
       VALUES (?, ?, '036-000-291452', 'Barcode ISBN Book', 1800, 'book', 5, 0),
              ('sku:NL-MUG-1', NULL, 'NL-MUG-1', 'Harbour Mug', 1200, 'standard', 3, 0)`,
      BARCODE_BOOK, BARCODE_BOOK,
    );
    await app.sql(
      store,
      "INSERT INTO inventory (item, location, on_hand, unit_cost_cents) VALUES (?, 'floor', 5, 1000)",
      BARCODE_BOOK,
    );

    // 1. Barcode-only till sale (matching an ISBN item's barcode SKU and an unknown barcode) against 2,000+ titles.
    const cat = parseCatalogue(ok(await store.get("/pos/catalogue")));
    const postBarcodeSale = async (saleId: string, barcode: string) => {
      const cart = addItem(emptyCart(), {
        sku: null, isbn: null, barcode, title: "Scanned by barcode", unit_cents: 1800, tax_class: "book",
      });
      const sold_at = new Date("2026-12-21T17:00:00.000Z");
      const total = cartTotals(cart, cat.store.province, storeDate(sold_at, cat.store.time_zone), cat.store.gst_hst_number).total_cents;
      const tendered = addCashTender(cart, settle(total, [{ kind: "cash", tendered_cents: 0 }]).cash_due_cents);
      const built = buildSale(tendered, { sale_id: saleId, register_id: "R1", receipt_number: `R1-${saleId}`, sold_at, store: cat.store });
      if (!built.ok) throw new Error(JSON.stringify(built.error));
      return app.fetch(`${store.origin}/api/pos/sales`, {
        method: "POST",
        body: JSON.stringify(built.sale),
        headers: {
          authorization: `Bearer ${store.owner_key}`,
          "content-type": "application/json",
          "idempotency-key": built.sale.sale_id,
        },
      });
    };

    const matchedSale = await postBarcodeSale("bc-matched-1", "0036000291452");
    expect(matchedSale.status).toBe(201);
    expect(matchedSale.rowsRead).toBeGreaterThan(0);
    expect(matchedSale.rowsRead).toBeLessThan(60);
    expect((await app.sql(store, "SELECT on_hand FROM catalogue_items WHERE key = ?", BARCODE_BOOK))[0]?.on_hand).toBe(4);

    const unknownSale = await postBarcodeSale("bc-unknown-1", "0099999999994");
    expect(unknownSale.status).toBe(201);
    expect(unknownSale.rowsRead).toBeGreaterThan(0);
    expect(unknownSale.rowsRead).toBeLessThan(60);

    // 2. Small catalogue import (preview + apply) against 2,000+ titles reads rows proportional to the file.
    const csv = [
      "isbn,sku,title,price,tax_class",
      `${BARCODE_BOOK},036-000-291452,Barcode ISBN Book Revised,19.50,book`,
      ",NL-MUG-1,Harbour Mug Revised,14.00,standard",
      `${NEW_BOOK},NL-NEW-1,Newly Imported Title,22.00,book`,
    ].join("\n") + "\n";
    const form = new FormData();
    form.set("profile", "generic");
    form.set("catalogue", new File([csv], "small.csv", { type: "text/csv" }));
    const encoded = new Response(form);
    const preview = await app.fetch(`${store.origin}/api/import/preview`, {
      method: "POST",
      body: await encoded.arrayBuffer(),
      headers: {
        authorization: `Bearer ${store.owner_key}`,
        "content-type": encoded.headers.get("content-type")!,
      },
    });
    expect(preview.status).toBe(200);
    expect(preview.body.counts.catalogue).toEqual({ rows: 3, create: 1, update: 2, unchanged: 0, blocked: 0 });
    expect(preview.rowsRead).toBeGreaterThan(0);
    expect(preview.rowsRead).toBeLessThan(100);

    const applied = await store.post("/import/apply", { plan_id: preview.body.plan_id });
    expect(applied.status).toBe(200);
    expect(applied.body).toMatchObject({ already_applied: false, operations_written: 3 });
    expect(applied.rowsRead).toBeGreaterThan(0);
    expect(applied.rowsRead).toBeLessThan(150);
    expect((await app.sql(store, "SELECT price_cents FROM catalogue_items WHERE key = ?", BARCODE_BOOK))[0]?.price_cents).toBe(1950);
    expect((await app.sql(store, "SELECT price_cents FROM catalogue_items WHERE key = ?", "sku:NL-MUG-1"))[0]?.price_cents).toBe(1400);
    expect((await app.sql(store, "SELECT price_cents FROM catalogue_items WHERE key = ?", NEW_BOOK))[0]?.price_cents).toBe(2200);
  });
});
