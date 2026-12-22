// A store's first day, in the Workers runtime: import the old system's files, sell at the till, and see
// the books and what is left of them in the online store.
import { readFileSync } from "node:fs";
import { parseCatalogue, type CatalogueSnapshot } from "@endpaper/pos/catalogue";
import { addCashTender, addItem, buildSale, cartTotals, emptyCart, settle, storeDate, type SaleDocument } from "@endpaper/pos/sale";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Browser } from "../support/browser.ts";
import { deploy, type Deployment, type Reply, type Store } from "../support/deployment.ts";

const BOOK = "9780000000019";
const FRENCH = "9782000000013";
const AUDIO = "9780000000026";
const fixture = (name: string) => readFileSync(new URL(`../../../migration/test/fixtures/bookmanager/${name}.csv`, import.meta.url), "utf8").trimEnd();
const FILES = {
  catalogue: `${fixture("catalogue")}\n${FRENCH},Été sur le fleuve,Plume Inventée,Maison Fictive,Paperback,19.99,2023-05-01\n${AUDIO},Spoken Tides,Voice Imaginary,Invented House,Audio CD,30.00,2022-01-01\n`,
  inventory: `${fixture("inventory")}\n${FRENCH},0,fiction,9.00\n`,
  customers: fixture("customers"),
  store_credit: fixture("credit"),
};
const ok = (reply: Reply): any => { if (reply.status >= 300) throw new Error(`${reply.status} ${reply.text}`); return reply.body; };

async function preview(app: Deployment, store: Store, files: Record<string, string>, fields: Record<string, string> = {}, headers: Record<string, string> = { authorization: `Bearer ${store.owner_key}` }): Promise<Reply> {
  const form = new FormData();
  for (const [name, text] of Object.entries(files)) form.set(name, new File([text], `${name}.csv`, { type: "text/csv" }));
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  const encoded = new Response(form);
  return app.fetch(`${store.origin}/api/import/preview`, { method: "POST", headers: { ...headers, "content-type": encoded.headers.get("content-type")! }, body: await encoded.arrayBuffer() });
}

/** Rings up one title for cash, exactly as the till does. */
function ringUp(catalogue: CatalogueSnapshot, isbn: string, quantity: number, sale_id: string = crypto.randomUUID()): SaleDocument {
  const item = catalogue.items.find((i) => i.isbn === isbn)!;
  const cart = addItem(emptyCart(), { sku: item.sku, isbn: item.isbn ?? null, barcode: item.barcode ?? null, title: item.title, unit_cents: item.price_cents, tax_class: item.tax_class }, quantity);
  const sold_at = new Date("2026-12-21T16:00:00.000Z"), { store } = catalogue;
  const total = cartTotals(cart, store.province, storeDate(sold_at, store.time_zone)).total_cents;
  const due = settle(total, [{ kind: "cash", tendered_cents: 0 }]).cash_due_cents;
  const built = buildSale(addCashTender(cart, due), { sale_id, register_id: "R1", receipt_number: "R1-1", sold_at, store });
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  return built.sale;
}

describe("import, till and online store in the Workers runtime", () => {
  let app: Deployment, store: Store, other: Store, catalogue: CatalogueSnapshot;
  const send = (sale: unknown, key: string, at: Store = store, headers: Record<string, string> = { authorization: `Bearer ${at.owner_key}` }) =>
    app.fetch(`${at.origin}/api/pos/sales`, { method: "POST", headers: { ...headers, "content-type": "application/json", "idempotency-key": key }, body: typeof sale === "string" ? sale : JSON.stringify(sale) });
  const stock = async (at: Store = store) => Object.fromEntries((await app.sql(at, "SELECT isbn13, on_hand FROM catalogue_items")).map((row) => [row.isbn13, row.on_hand]));

  beforeAll(async () => {
    app = await deploy();
    store = await app.store("Northern Leaf Books", "north.test");
    other = await app.store("Harbour Page Books", "south.test");
  }, 60_000);
  afterAll(() => app?.dispose());

  it("keeps the shop closed until the store is published, and tells the till what is missing", async () => {
    expect((await app.fetch(`${store.origin}/`)).text).toContain("Northern Leaf Books");
    expect((await app.fetch(`${store.origin}/search`)).status).toBe(404);
    expect((await store.get("/pos/catalogue")).status).toBe(409);
    ok(await store.post("/setup/profile", {
      store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books Ltd.", san: "1000012", province: "NS", timezone: "America/Halifax",
      contact_email: "owner@northern-leaf.test", street: "12 Example Lane", city: "Halifax", postal_code: "b3h1a1",
    }));
    const unanswered = await store.post("/setup/tax", { confirmed: true });
    expect(unanswered.status).toBe(422);
    const missing = await store.get("/pos/catalogue");
    expect(missing.status).toBe(409);
    expect(missing.body).toMatchObject({ error: "tax_number_missing", message: expect.stringContaining("GST/HST") });
    ok(await store.post("/setup/tax", { confirmed: true, gst_hst_number: "123456782RT0001" }));
    ok(await store.post("/setup/brand", { display_name: "Northern Leaf", tagline: "Books by the harbour", accent: "#1f4e5f" }));
    ok(await store.post("/setup/suppliers", { partners: [{ name: "Maple Book Distribution", san: "2000024" }] }));
    ok(await store.post("/setup/publish"));
  });

  it("previews an import without writing, then applies it once", async () => {
    expect((await preview(app, store, FILES, { profile: "bookmanager" }, {})).status).toBe(401);
    const report = ok(await preview(app, store, FILES, { profile: "bookmanager" }));
    expect(report).toMatchObject({ errors: 0, counts: { catalogue: { create: 3 }, inventory: { create: 2 }, customers: { create: 1 }, store_credit: { create: 1 } } });
    expect(JSON.stringify(report)).not.toContain("pat@example.com");
    expect(await stock()).toEqual({});

    expect(ok(await store.post("/import/apply", { plan_id: report.plan_id }))).toMatchObject({ already_applied: false, operations_written: 7 });
    expect(ok(await store.post("/import/apply", { plan_id: report.plan_id }))).toMatchObject({ already_applied: true });
    expect(await stock()).toEqual({ [BOOK]: 4, [FRENCH]: 0, [AUDIO]: null });
    const again = ok(await preview(app, store, FILES, { profile: "bookmanager" }));
    expect(again.changes).toEqual([]);
    expect(await stock(other)).toEqual({});
  });

  it("gives the till a catalogue it accepts, without items whose tax is undecided", async () => {
    catalogue = parseCatalogue(ok(await store.get("/pos/catalogue")));
    expect(catalogue.store).toEqual({ name: "Northern Leaf Books", address: ["12 Example Lane", "Halifax, NS  B3H 1A1"], gst_hst_number: "123456782RT0001", province: "NS", time_zone: "America/Halifax" });
    expect(catalogue.items.map((i) => i.isbn).sort()).toEqual([BOOK, FRENCH].sort());

    const { items } = ok(await store.get("/catalogue/review"));
    expect(items).toMatchObject([{ isbn13: AUDIO, tax_class: "needs_review" }]);
    ok(await store.post("/catalogue/tax-class", { key: items[0].key, tax_class: "standard" }));
    expect(parseCatalogue(ok(await store.get("/pos/catalogue"))).items).toHaveLength(3);
  });

  it("records a sale once, however often the till sends it", async () => {
    const sale = ringUp(catalogue, BOOK, 1), id = sale.sale_id;
    // Nova Scotia: 14% HST less the 9% book rebate, then rounded to the nickel for cash.
    expect(sale.totals).toMatchObject({ subtotal_cents: 2499, tax_cents: 125, total_cents: 2624, cash_rounding_cents: 1 });
    expect((await send(sale, id, store, {})).status).toBe(401);
    const both = await Promise.all([send(sale, id), send(sale, id)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(both.map((r) => r.body.status).sort()).toEqual(["accepted", "already_accepted"]);
    expect((await send(sale, id)).body).toEqual({ sale_id: id, status: "already_accepted" });
    expect(await stock()).toMatchObject({ [BOOK]: 3 });

    const changed = await send({ ...sale, note: "changed" }, id);
    expect(changed.status).toBe(409);
    expect(changed.body.error).toBe("idempotency_conflict");
    const wrong = ringUp(catalogue, BOOK, 1);
    wrong.totals.tax_cents += 1;
    const refused = await send(wrong, wrong.sale_id);
    expect([refused.status, refused.body.error]).toEqual([422, "totals_mismatch"]);
    expect(typeof refused.body.message).toBe("string");
    expect(await stock()).toMatchObject({ [BOOK]: 3 });
    expect(await app.sql(store, "SELECT command_id, total_cents FROM sales")).toEqual([{ command_id: id, total_cents: 2624 }]);
    expect(await app.sql(other, "SELECT command_id FROM sales")).toEqual([]);
  });

  it("takes a till sale from a signed-in browser on this site only", async () => {
    const signedIn = await app.fetch(`${store.origin}/admin/login`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `key=${store.owner_key}` });
    const cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!, sale = ringUp(catalogue, BOOK, 1);
    expect((await send(sale, sale.sale_id, store, { cookie, origin: "https://evil.test" })).status).toBe(403);
    expect((await send(sale, sale.sale_id, store, { cookie, origin: store.origin })).status).toBe(201);
    expect(await stock()).toMatchObject({ [BOOK]: 2 });
  });

  it("shows the imported books and what the till left, with no script", async () => {
    const home = await app.fetch(`${store.origin}/`);
    expect(home.status).toBe(200);
    expect(home.text).toContain("The Lantern Orchard");
    expect(home.text).toContain("12 Example Lane");
    expect(home.headers.get("content-security-policy")).toContain("img-src 'self' https:");
    const book = await app.fetch(`${store.origin}/books/${BOOK}`);
    expect(book.text).toContain("In stock: 2");
    expect(book.text).toContain(`<link rel="canonical" href="${store.origin}/books/${BOOK}">`);
    const french = await app.fetch(`${store.origin}/fr/search?q=ete`);
    expect(french.text).toContain('<html lang="fr-CA">');
    expect(french.text).toContain("Été sur le fleuve");
    expect((await app.fetch(`${store.origin}/sitemap.xml`)).text).toContain(BOOK);
    expect((await app.fetch(`${store.origin}/books/9780000000033`)).status).toBe(404);
    expect((await app.fetch(`${other.origin}/books/${BOOK}`)).status).toBe(404);
  });

  it("takes an order without script and shows it to the store", async () => {
    const shopper = new Browser(app, store.origin);
    await shopper.visit(`/books/${BOOK}`);
    await shopper.submit("/cart");
    await shopper.submit("/cart", { quantity: "2" });
    await shopper.visit("/checkout");
    await shopper.submit("/checkout", { name: "Pat <b>Placeholder</b>", email: "pat@example.com" });
    expect(shopper.path).toMatch(/^\/order-received\?ref=W-1$/);
    expect(await stock()).toMatchObject({ [BOOK]: 2 }); // it leaves the shelf when it is rung up

    const { items } = ok(await store.get("/shop/orders"));
    expect(items).toMatchObject([{ reference: "W-1", status: "open", total_cents: 5248, lines: [{ isbn13: BOOK, quantity: 2 }] }]);
    const owner = new Browser(app, store.origin);
    await owner.visit("/admin/login");
    await owner.submit("/admin/login", { key: store.owner_key });
    await owner.visit("/admin/shop/orders");
    expect(owner.html).toContain("Pat &lt;b&gt;Placeholder");
    await owner.submit(`/admin/shop/orders/${items[0].id}/close`);
    expect(owner.html).toContain("Done: W-1 is collected.");
    expect(ok(await store.get("/shop/orders")).items).toEqual([]);
    expect(ok(await store.get("/shop/orders?all=1")).items).toMatchObject([{ status: "collected" }]);
  });

  it("reads one page of rows for the shop's front page, however large the catalogue", async () => {
    const rows = Array.from({ length: 1500 }, (_, i) => {
      const stem = `978100${String(i).padStart(6, "0")}`;
      const sum = [...stem].reduce((total, digit, at) => total + Number(digit) * (at % 2 ? 3 : 1), 0);
      return `${stem}${(10 - (sum % 10)) % 10},Invented Title ${i},Name ${i},Invented House,Paperback,10.00,2020-01-01`;
    });
    const report = ok(await preview(app, store, { catalogue: `${fixture("catalogue").split("\n")[0]}\n${rows.join("\n")}\n` }, { profile: "bookmanager" }));
    ok(await store.post("/import/apply", { plan_id: report.plan_id }));
    expect((await app.fetch(`${store.origin}/`)).rowsRead).toBeLessThan(60);
    expect((await app.fetch(`${store.origin}/search`)).rowsRead).toBeLessThan(80);
    expect((await app.fetch(`${store.origin}/search`)).text).toContain("1503 books");
    expect((await app.fetch(`${store.origin}/search?q=orchard`)).rowsRead).toBeLessThan(40);
    expect((await app.fetch(`${store.origin}/sitemap.xml`)).rowsRead).toBeLessThan(1520); // the index alone
    expect((await app.fetch(`${store.origin}/books/${BOOK}`)).rowsRead).toBeLessThan(20);
    expect(ok(await store.get("/pos/catalogue")).items).toHaveLength(1503);
  });
});
