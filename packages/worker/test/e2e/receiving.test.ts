// A delivery from the order to the shelf, in the Workers runtime: stock moves only when someone counts.
import { computeSanCheckDigit } from "@endpaper/edi";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Browser } from "../support/browser.ts";
import { deploy, type Deployment, type Reply, type Store } from "../support/deployment.ts";

const A = "9780000000019";
const B = "9780000000026";
const NEW = "9780000000033";
const CSV = [
  "ISBN/EAN,Title,Author/Artist,Publisher,Bind,CDN Price,Pub. Date",
  `${A},Tides of Fundy,"Quill, Imaginary",Invented House,Paperback,24.95,2024-03-05`,
  `${B},Snowbound,Voice Imaginary,Invented House,Paperback,19.99,2023-05-01`,
  "",
].join("\n");
const VIRTUAL_SAN = `300000${computeSanCheckDigit("300000")}`;
const line = (isbn13: string, description: string, qty: number, unit_price_cents = 2495) => ({ isbn13, description, qty, price_basis: "SR", unit_price_cents });
const ok = (reply: Reply): any => { if (reply.status >= 300) throw new Error(`${reply.status} ${reply.text}`); return reply.body; };

describe("receiving deliveries in the Workers runtime", () => {
  let app: Deployment, store: Store, other: Store, manual: string, virtual: string, manualOrder: string, receiptId: string;

  const stock = async (at: Store = store) => Object.fromEntries((await app.sql(at, "SELECT isbn13, on_hand FROM catalogue_items")).map((row) => [row.isbn13, row.on_hand]));
  const page = async (isbn: string) => (await app.fetch(`${store.origin}/books/${isbn}`)).text;
  const open = async (): Promise<any[]> => ok(await store.get("/receiving/open")).items;

  const supplier = async (san: string, name: string, kind: "manual" | "virtual"): Promise<string> => {
    const { id } = ok(await store.post("/edi/partners/new", { name, san, environment: "sandbox", transport: { kind } }));
    ok(await store.post(`/edi/partners/${id}/activate`));
    return id;
  };
  const draft = async (partner_id: string, po_number: string, lines: ReturnType<typeof line>[]): Promise<string> =>
    ok(await store.post("/edi/orders/new", { partner_id, po_number, order_date: "2026-12-21", lines })).id;
  const send = async (partner_id: string, order: string): Promise<void> => {
    const [outbound] = ok(await store.post("/edi/orders/freeze", { partner_id, order_ids: [order] })).items;
    const released = ok(await store.post(`/edi/outbound/${outbound.id}/release`));
    if (released.status === "manual") ok(await store.post(`/edi/outbound/${outbound.id}/delivered`));
    expect(ok(await store.get(`/edi/outbound/${outbound.id}`)).status).toBe("sent");
  };

  beforeAll(async () => {
    app = await deploy();
    store = await app.store("Northern Leaf Books", "north.test");
    other = await app.store("Northern Leaf Books", "south.test");
    ok(await store.post("/setup/profile", {
      store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books Ltd.", san: "1000012", mailbox_id: "S1000012", province: "NS", timezone: "America/Halifax",
      contact_email: "owner@northern-leaf.test", street: "12 Example Lane", city: "Halifax", postal_code: "b3h1a1",
    }));
    ok(await store.post("/setup/tax", { confirmed: true, gst_hst_number: "123456782RT0001" }));
    ok(await store.post("/setup/brand", { display_name: "Northern Leaf", tagline: "Books by the harbour", accent: "#1f4e5f" }));
    manual = await supplier("2000024", "Maple Book Distribution", "manual");
    virtual = await supplier(VIRTUAL_SAN, "Maple Book Distribution Practice", "virtual");
    ok(await store.post("/setup/publish"));

    const form = new FormData();
    form.set("catalogue", new File([CSV], "catalogue.csv", { type: "text/csv" }));
    form.set("profile", "bookmanager");
    const encoded = new Response(form);
    const report = ok(await app.fetch(`${store.origin}/api/import/preview`, {
      method: "POST", headers: { authorization: `Bearer ${store.owner_key}`, "content-type": encoded.headers.get("content-type")! }, body: await encoded.arrayBuffer(),
    }));
    ok(await store.post("/import/apply", { plan_id: report.plan_id }));
  }, 60_000);
  afterAll(() => app?.dispose());

  it("counts an order no supplier document ever answered, once for each command", async () => {
    manualOrder = await draft(manual, "NL-3001", [line(A, "Tides of Fundy", 5), line(B, "Snowbound", 2, 1999)]);
    await send(manual, manualOrder);
    expect(await open()).toMatchObject([{ id: manualOrder, po_number: "NL-3001", ordered: 7, expected: null, received: 0, outstanding: 7 }]);
    expect(await page(A)).toContain("Special order");

    const first = { command_id: "count-0001", order_id: manualOrder, reference: "Packing slip 12", lines: [{ isbn13: A, quantity: 2 }] };
    const recorded = await store.post("/receiving", first);
    expect(recorded.status).toBe(201);
    expect(recorded.body.receipt).toMatchObject({ order_id: manualOrder, unit_count: 2, lines: [{ isbn13: A, quantity: 2, on_hand: 2 }] });
    receiptId = recorded.body.receipt.id;
    expect(await stock()).toEqual({ [A]: 2, [B]: null });
    expect(await open()).toMatchObject([{ id: manualOrder, received: 2, outstanding: 5 }]);
    expect(ok(await store.get(`/edi/orders/${manualOrder}`)).status).toBe("sent");

    const replay = await store.post("/receiving", first);
    expect(replay.status).toBe(200);
    expect(replay.body.receipt).toEqual(recorded.body.receipt);
    const changed = await store.post("/receiving", { ...first, lines: [{ isbn13: A, quantity: 3 }] });
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe("idempotency_conflict");
    expect(await stock()).toEqual({ [A]: 2, [B]: null });

    const rest = { command_id: "count-0002", order_id: manualOrder, lines: [{ isbn13: A, quantity: 3 }, { isbn13: B, quantity: 2 }] };
    const both = await Promise.all([store.post("/receiving", rest), store.post("/receiving", rest)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(both[0]!.body.receipt).toEqual(both[1]!.body.receipt);
    const again = await store.post("/receiving", rest);
    expect(again.status).toBe(200);
    expect(again.body.receipt).toEqual(both[0]!.body.receipt);
    expect(await stock()).toEqual({ [A]: 5, [B]: 2 });
    expect(ok(await store.get(`/edi/orders/${manualOrder}`)).status).toBe("complete");
    expect(await open()).toEqual([]);
  });

  it("puts counted books, new ones included, on the till and in the online store", async () => {
    const order = await draft(manual, "NL-3002", [line(A, "Tides of Fundy", 1), line(NEW, "Harbour Lights", 3, 1800)]);
    await send(manual, order);
    expect((await app.fetch(`${store.origin}/books/${NEW}`)).status).toBe(404);
    expect(await page(A)).toContain("In stock: 5");

    ok(await store.post("/receiving", { command_id: "count-0003", order_id: order, lines: [{ isbn13: A, quantity: 1 }, { isbn13: NEW, quantity: 3, tax_class: "book" }] }));

    const { items } = ok(await store.get("/pos/catalogue"));
    expect(items.find((item: any) => item.isbn === NEW)).toMatchObject({ title: "Harbour Lights", price_cents: 1800, tax_class: "book" });
    expect(await page(A)).toContain("In stock: 6");
    expect(await page(B)).toContain("In stock: 2");
    expect(await page(NEW)).toContain("In stock: 3");
  });

  it("shows what a shipping notice expects without moving stock until it is counted", async () => {
    const order = await draft(virtual, "NL-3003", [line(A, "Tides of Fundy", 4), line(B, "Snowbound", 2, 1999)]);
    await send(virtual, order);
    const before = { stock: await stock(), a: await page(A), b: await page(B) };

    expect(ok(await store.post(`/edi/partners/${virtual}/poll`))).toMatchObject({ held: 0, errors: [] });
    const noticed = ok(await store.get(`/edi/orders/${order}`));
    expect(noticed.status).toBe("invoiced");
    expect(noticed.documents.map((d: any) => d.st01)).toEqual(expect.arrayContaining(["855", "856", "810"]));
    expect(ok(await store.get(`/receiving/open/${order}`))).toMatchObject({
      expected: 6, received: 0, outstanding: 6,
      lines: [{ isbn13: A, expected: 4, received: 0 }, { isbn13: B, expected: 2, received: 0 }],
    });
    expect({ stock: await stock(), a: await page(A), b: await page(B) }).toEqual(before);

    ok(await store.post("/receiving", { command_id: "count-0004", order_id: order, lines: [{ isbn13: A, quantity: 4 }, { isbn13: B, quantity: 2 }] }));
    expect(await stock()).toMatchObject({ [A]: 10, [B]: 4 });
    expect(await page(A)).toContain("In stock: 10");
    expect(ok(await store.get(`/edi/orders/${order}`))).toMatchObject({ status: "complete", exceptions: [] });
    expect(ok(await store.get("/edi/invoices")).items).toMatchObject([{ po_numbers: ["NL-3003"], match: "matched" }]);
  });

  it("needs the key, keeps stores apart and refuses an order that was never sent", async () => {
    const order = await draft(manual, "NL-3004", [line(A, "Tides of Fundy", 2)]);
    const count = { command_id: "count-0005", order_id: order, lines: [{ isbn13: A, quantity: 1 }] };
    const before = await stock();

    const unsigned = await app.fetch(`${store.origin}/api/receiving`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(count) });
    expect(unsigned.status).toBe(401);
    const early = await store.post("/receiving", count);
    expect([early.status, early.body.error.code]).toEqual([409, "order_not_sent"]);

    expect((await other.get(`/receiving/open/${manualOrder}`)).status).toBe(404);
    expect((await other.get(`/receiving/open/${order}`)).status).toBe(404);
    expect((await other.get(`/receiving/receipts/${receiptId}`)).status).toBe(404);
    expect((await other.post("/receiving", count)).status).toBe(404);
    expect(ok(await other.get("/receiving/open")).items).toEqual([]);
    expect(await stock(other)).toEqual({});
    expect(await stock()).toEqual(before);
    expect(ok(await store.get(`/receiving/receipts/${receiptId}`)).id).toBe(receiptId);
  });

  it("counts an order in a browser with no script, keeping what was typed", async () => {
    const order = await draft(manual, "NL-3005", [line(A, "Tides of Fundy", 3)]);
    await send(manual, order);
    const before = (await stock())[A] as number;
    const browser = new Browser(app, store.origin);
    await browser.visit("/admin/login");
    await browser.submit("/admin/login", { key: store.owner_key });
    await browser.visit("/admin/receiving");
    expect(browser.html).toContain(`href="/admin/receiving/${order}"`);
    await browser.visit(`/admin/receiving/${order}`);

    await browser.submit("/admin/receiving", { "lines.0.quantity": "two" });
    expect(browser.status).toBe(422);
    expect(browser.errorFor("lines.0.quantity")).toContain("whole number");
    expect(browser.valueOf("/admin/receiving", "lines.0.quantity")).toBe("two");
    expect((await stock())[A]).toBe(before);

    const filled = browser.html;
    await browser.submit("/admin/receiving", { "lines.0.quantity": "2" });
    expect(browser.path).toMatch(/^\/admin\/receiving\/receipts\/./);
    expect(browser.html).toContain("2 copies added to stock");
    expect(browser.html).toContain("2 copies are in stock.");
    expect((await stock())[A]).toBe(before + 2);
    const receipt = browser.path;

    browser.html = filled; // the back button, then the same form again
    await browser.submit("/admin/receiving", { "lines.0.quantity": "2" });
    expect(browser.path).toBe(receipt);
    expect(browser.html).toContain("This count was already recorded, so nothing was added again.");
    expect((await stock())[A]).toBe(before + 2);

    // The same used form with another number can never be saved, so it leads back to the list and a fresh one.
    browser.html = filled;
    await browser.submit("/admin/receiving", { "lines.0.quantity": "1" });
    expect(browser.path).toBe("/admin/receiving");
    expect(browser.html).toContain("already used for a different count");
    expect((await stock())[A]).toBe(before + 2);
  });

  it("explains a stale form for an order that has since been finished", async () => {
    const order = await draft(manual, "NL-3006", [line(A, "Tides of Fundy", 1)]);
    await send(manual, order);
    const browser = new Browser(app, store.origin);
    await browser.visit("/admin/login");
    await browser.submit("/admin/login", { key: store.owner_key });
    await browser.visit(`/admin/receiving/${order}`);
    ok(await store.post("/receiving", { command_id: "count-0006", order_id: order, lines: [{ isbn13: A, quantity: 1 }] }));
    const before = await stock();
    await browser.submit("/admin/receiving", { "lines.0.quantity": "1" });
    expect(browser.path).toBe("/admin/receiving");
    expect(browser.html).toContain("Problem: PO NL-3006 is complete.");
    expect(await stock()).toEqual(before);
  });

  it("counts a delivery without an order, and does not ignore a book typed without a quantity", async () => {
    const before = await stock();
    const browser = new Browser(app, store.origin);
    await browser.visit("/admin/login");
    await browser.submit("/admin/login", { key: store.owner_key });
    await browser.visit("/admin/receiving/new");

    await browser.submit("/admin/receiving", { "lines.0.isbn13": A, "lines.0.quantity": "1", "lines.1.isbn13": B });
    expect(browser.status).toBe(422);
    expect(browser.errorFor("lines.1.quantity")).toBeTruthy();
    expect(browser.errorFor("lines.0.quantity")).toBeUndefined();
    expect(browser.valueOf("/admin/receiving", "lines.1.isbn13")).toBe(B);
    expect(await stock()).toEqual(before);

    await browser.submit("/admin/receiving", { "lines.1.quantity": "2" });
    expect(browser.path).toMatch(/^\/admin\/receiving\/receipts\/./);
    expect(browser.html).toContain("3 copies added to stock");
    expect(await stock()).toEqual({ ...before, [A]: (before[A] as number) + 1, [B]: (before[B] as number) + 2 });
  });

  it("reads few rows for the open orders however many are complete", async () => {
    await app.sql(store, `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1500)
      INSERT INTO orders (id, partner_id, po_number, order_date, currency, backorder, status, line_count, unit_count, created_at, updated_at)
      SELECT printf('po_0%08d', i), ?, printf('OLD-%d', i), '2025-01-01', 'CAD', 'O', 'complete', 1, 1, '2025-01-01', '2025-01-01' FROM n`, manual);
    const reply = await store.get("/receiving/open");
    // NL-3005 still has one copy to come.
    expect(ok(reply).items).toMatchObject([{ po_number: "NL-3005", outstanding: 1 }]);
    expect(reply.rowsRead).toBeGreaterThan(0);
    expect(reply.rowsRead).toBeLessThan(60);
  });
});
