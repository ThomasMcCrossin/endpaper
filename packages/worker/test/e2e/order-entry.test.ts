// A buyer pastes thirty titles into a new order, with no script, and gets a draft.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Browser } from "../support/browser.ts";
import { deploy, type Deployment, type Store } from "../support/deployment.ts";

const isbn = (n: number): string => {
  const core = `978000000${String(n).padStart(3, "0")}`;
  return core + ((10 - ([...core].reduce((sum, d, i) => sum + Number(d) * (i % 2 ? 3 : 1), 0) % 10)) % 10);
};
const BOOKS = Array.from({ length: 30 }, (_, n) => isbn(n));
const target = "/admin/edi/orders/new";

describe("pasting a list into an order", () => {
  let app: Deployment, store: Store, browser: Browser, supplier: string;
  const orders = async () => (await store.get("/edi/orders")).body.items as { id: string; po_number: string; line_count: number; status: string }[];
  beforeAll(async () => {
    app = await deploy();
    store = await app.store("Northern Leaf Books", "north.test");
    await store.post("/setup/profile", { store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books Ltd.", san: "1000012", province: "NS", timezone: "America/Halifax", contact_email: "owner@northern-leaf.test" });
    supplier = (await store.post("/edi/partners/new", { name: "Maple Book Distribution", san: "2000024", distributor_id: "raincoast", environment: "sandbox", transport: { kind: "manual" } })).body.id;
    for (const [n, code] of BOOKS.entries())
      await app.sql(store, "INSERT INTO catalogue_items (key, isbn13, title, publisher, price_cents, tax_class) VALUES (?, ?, ?, 'Raincoast Books', 1999, 'book')", code, code, `Harbour ${n + 1}`);
    browser = new Browser(app, store.origin);
    await browser.visit("/admin/login");
    await browser.submit("/admin/login", { key: store.owner_key });
  }, 60_000);
  afterAll(() => app?.dispose());

  it("checks thirty titles, then saves them under the next number", async () => {
    await browser.visit(target);
    expect(browser.html).toContain("Leave blank to use PO-1001, or enter your own.");
    await browser.submit(target, { paste: BOOKS.map((code, n) => `${code}, ${(n % 3) + 1}`).join("\n") }, "Check titles");
    expect(browser.status).toBe(200);
    expect(browser.valueOf(target, "partner_id")).toBe(supplier);
    expect(browser.valueOf(target, "paste")).toBe("");
    expect(browser.valueOf(target, "lines.29.description")).toBe("Harbour 30");
    expect(browser.valueOf(target, "lines.29.unit_price")).toBe("19.99");
    expect(await orders()).toEqual([]);
    await browser.submit(target, {}, "Save draft");
    expect(browser.path).toMatch(/^\/admin\/edi\/orders\/po_/);
    expect(await orders()).toMatchObject([{ po_number: "PO-1001", line_count: 30, status: "draft" }]);
  });

  it("saves in one step, unless a line is bad: then nothing is saved and the line stays in the box", async () => {
    await browser.visit(target);
    await browser.submit(target, { partner_id: supplier, paste: `${BOOKS[0]}\n9780000000003, 2` }, "Save draft");
    expect(browser.status).toBe(422);
    expect(browser.valueOf(target, "paste")).toBe("9780000000003, 2");
    expect(browser.errorFor("paste")).toContain("not a valid ISBN");
    expect(browser.valueOf(target, "lines.0.description")).toBe("Harbour 1");
    expect(await orders()).toHaveLength(1);
    await browser.submit(target, { paste: "" }, "Save draft");
    expect((await orders()).map((order) => order.po_number)).toEqual(["PO-1002", "PO-1001"]);
  });

  it("shows the prepared rows when the save itself fails", async () => {
    await browser.visit(target);
    await browser.submit(target, { paste: `${BOOKS[1]}, 2\n${isbn(500)}` }, "Save draft");
    expect(browser.status).toBe(422);
    expect(browser.valueOf(target, "lines.0.isbn13")).toBe(BOOKS[1]);
    expect(browser.errorFor("partner_id")).toBeTruthy();
    expect(browser.errorFor("lines.1.unit_price")).toBe("Not in your catalogue. Enter the price.");
    await browser.submit(target, { partner_id: supplier, "lines.1.unit_price": "5.00" }, "Save draft");
    expect((await orders())[0]).toMatchObject({ po_number: "PO-1003", line_count: 2 });
  });

  it("adds a pasted list to a draft being edited", async () => {
    const draft = (await orders())[0]!;
    const edit = `/admin/edi/orders/${draft.id}/edit`;
    await browser.visit(edit);
    await browser.submit(edit, { paste: `${BOOKS[1]}, 3\n${BOOKS[2]}` }, "Save draft");
    expect((await store.get(`/edi/orders/${draft.id}`)).body.lines).toMatchObject([{ ordered: 5 }, { ordered: 1 }, { isbn13: BOOKS[2], ordered: 1 }]);
  });

  it("fills in the title and price of a typed ISBN when it saves", async () => {
    await browser.visit(target);
    await browser.submit(target, { partner_id: supplier, "lines.0.isbn13": BOOKS[4]!, "lines.0.qty": "2" }, "Save draft");
    expect((await store.get(`/edi/orders/${(await orders())[0]!.id}`)).body).toMatchObject({ po_number: "PO-1004", lines: [{ description: "Harbour 5", ordered: 2, unit_price_cents: 1999 }] });
  });

  it("answers lookups and previews over the API", async () => {
    expect((await store.get(`/edi/lookup/${BOOKS[0]}`)).body).toMatchObject({ title: "Harbour 1", partner_ids: [supplier] });
    expect((await store.get("/edi/lookup/9780000000003")).status).toBe(422);
    const preview = await store.post("/edi/orders/preview", { text: `${BOOKS[0]}, 2` });
    expect(preview.body).toMatchObject({ lines: [{ qty: 2, price_cents: 1999, distributor: { id: "raincoast" } }], problems: [], merged: [] });
    expect(await orders()).toHaveLength(4);
  });

  it("makes one order for one command over the API", async () => {
    const command = { command_id: "order-api-1", partner_id: supplier, lines: [{ isbn13: BOOKS[0], qty: 1, unit_price_cents: 1999 }] };
    const made = await store.post("/edi/orders/new", command);
    expect(made.status).toBe(201);
    const again = await store.post("/edi/orders/new", command);
    expect([again.status, again.body.id]).toEqual([200, made.body.id]);
    expect((await store.post("/edi/orders/new", { ...command, currency: "USD" })).body.error.code).toBe("idempotency_conflict");
    expect((await store.post("/edi/orders/new", { partner_id: supplier, lines: command.lines })).status).toBe(201);
    await store.post(`/edi/orders/${made.body.id}/delete`, {});
    const gone = await store.post("/edi/orders/new", command);
    expect([gone.status, gone.body.error.code]).toEqual([409, "order_deleted"]);
    expect(await orders()).toHaveLength(5);
  });

  it("opens the same order when Save is pressed twice, and keeps what is typed when the id is spent", async () => {
    await browser.visit(target);
    const id = browser.valueOf(target, "command_id");
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    // A refused or checked form keeps its id.
    await browser.submit(target, { paste: `${BOOKS[5]}, 2` }, "Save draft");
    expect([browser.status, browser.valueOf(target, "command_id")]).toEqual([422, id]);
    await browser.submit(target, { partner_id: supplier }, "Check titles");
    expect(browser.valueOf(target, "command_id")).toBe(id);
    const filled = browser.html;
    await browser.submit(target, {}, "Save draft");
    const saved = browser.path;
    browser.html = filled; // the Back button
    await browser.submit(target, {}, "Save draft");
    expect(browser.path).toBe(saved);
    expect(browser.html).toContain("was already saved, so no second order was made.");
    expect(await orders()).toHaveLength(6);

    browser.html = filled;
    await browser.submit(target, { "lines.0.qty": "9" }, "Save draft");
    expect(browser.status).toBe(409);
    expect(browser.html).toContain("already used for a different order");
    expect(browser.valueOf(target, "lines.0.qty")).toBe("9");
    expect(browser.valueOf(target, "command_id")).not.toBe(id);
    expect(await orders()).toHaveLength(6);
    await browser.submit(target, {}, "Save draft");
    expect(browser.path).not.toBe(saved);
    expect(await orders()).toHaveLength(7);

    // The edit screen has no id to send.
    await browser.visit(`${saved}/edit`);
    expect(browser.valueOf(`${saved}/edit`, "command_id")).toBeUndefined();
  });
});
