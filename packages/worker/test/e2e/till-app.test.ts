// The till as a browser meets it, in the Workers runtime: open /pos/, sign in from it, take the
// catalogue and send a sale.
import { readFileSync } from "node:fs";
import { parseCatalogue } from "@endpaper/pos/catalogue";
import { addCashTender, addItem, buildSale, cartTotals, emptyCart, settle, storeDate } from "@endpaper/pos/sale";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deploy, type Deployment, type Reply, type Store } from "../support/deployment.ts";

const BOOK = "9780000000019";
// Loaded by a path tsc does not follow: the till's sync code needs DOM types, which this package has not.
const SYNC: string = "../../../pos/src/sync.ts";
interface Transport { send(sale: { sale_id: string; body: string }): Promise<{ kind: string }> }
type HttpTransport = (options: { url: string; fetch: (input: unknown, init?: RequestInit) => Promise<Response> }) => Transport;
const CATALOGUE = readFileSync(new URL("../../../migration/test/fixtures/bookmanager/catalogue.csv", import.meta.url), "utf8");
const ok = (reply: Reply): any => { if (reply.status >= 300) throw new Error(`${reply.status} ${reply.text}`); return reply.body; };

describe("the till app served by the Worker", () => {
  let app: Deployment, store: Store, closed: Store;
  const form = (fields: Record<string, string>, headers: Record<string, string> = {}) => ({
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields).toString(),
  });

  beforeAll(async () => {
    app = await deploy();
    store = await app.store("Northern Leaf Books", "north.test");
    closed = await app.store("Harbour Page Books", "south.test");
    ok(await store.post("/setup/profile", {
      store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books Ltd.", san: "1000012", province: "NS", timezone: "America/Halifax",
      contact_email: "owner@northern-leaf.test", street: "12 Example Lane", city: "Halifax", postal_code: "b3h1a1",
    }));
    ok(await store.post("/setup/tax", { confirmed: true, gst_hst_number: "123456782RT0001" }));
    const upload = new FormData();
    upload.set("catalogue", new File([CATALOGUE], "catalogue.csv", { type: "text/csv" }));
    upload.set("profile", "bookmanager");
    const encoded = new Response(upload);
    const report = ok(await app.fetch(`${store.origin}/api/import/preview`, {
      method: "POST", headers: { authorization: `Bearer ${store.owner_key}`, "content-type": encoded.headers.get("content-type")! }, body: await encoded.arrayBuffer(),
    }));
    ok(await store.post("/import/apply", { plan_id: report.plan_id }));
  }, 60_000);
  afterAll(() => app?.dispose());

  it("opens /pos/ without signing in, with every file it names and precaches", async () => {
    const at = (name: string, init?: RequestInit) => app.fetch(`${store.origin}/pos/${name}`, init);
    const moved = await app.fetch(`${store.origin}/pos`);
    expect([moved.status, moved.headers.get("location")]).toEqual([308, "/pos/"]);
    const shell = await at("");
    expect([shell.status, shell.headers.get("content-type")]).toEqual([200, "text/html; charset=utf-8"]);
    expect(shell.headers.get("cache-control")).toBe("no-cache");
    expect((await at("", { headers: { "if-none-match": shell.headers.get("etag")! } })).status).toBe(304);

    const worker = await at("sw.js");
    expect(worker.headers.get("cache-control")).toBe("no-cache");
    const named = [...shell.text.matchAll(/(?:href|src)="([^"]+)"/g)].map(([, ref]) => ref!);
    const precached = [...worker.text.matchAll(/"([\w-]+\.(?:html|js|css|svg|webmanifest))"/g)].map(([, ref]) => ref!);
    const files = [...new Set([...named, ...precached, "sw.js"])].sort();
    expect(files.map((f) => f.replace(/-[0-9a-f]{10}\./, "."))).toEqual(["app.js", "icon.svg", "index.html", "manifest.webmanifest", "styles.css", "sw.js"]);

    const types: Record<string, string> = { html: "text/html", js: "text/javascript", css: "text/css", svg: "image/svg+xml", webmanifest: "application/manifest+json" };
    for (const file of files) {
      const reply = await at(file);
      expect(reply.status, file).toBe(200);
      expect(reply.headers.get("content-type"), file).toContain(types[file.split(".").pop()!]);
      expect(reply.headers.get("content-security-policy"), file).toBe("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'");
      expect(reply.headers.get("x-content-type-options"), file).toBe("nosniff");
      if (/-[0-9a-f]{10}\./.test(file)) expect(reply.headers.get("cache-control"), file).toBe("public, max-age=31536000, immutable");
    }
    expect((await at("constructor")).status).toBe(404);
    expect((await at("", { method: "POST" })).status).toBe(405);
  });

  it("answers for unknown and suspended stores as the rest of the site does", async () => {
    expect((await app.fetch("https://nobody.test/pos/")).status).toBe(404);
    ok(await app.platform("POST", `/tenants/${closed.tenant_id}/suspend`));
    expect((await app.fetch(`${closed.origin}/pos/`)).status).toBe(403);
  });

  it("signs in from the till and comes back to it", async () => {
    const login = `${store.origin}/admin/login`, field = '<input type="hidden" name="next" value="till">';
    expect((await app.fetch(`${login}?next=till`)).text).toContain(field);
    const wrong = await app.fetch(login, form({ key: "wrong", next: "till" }));
    expect(wrong.status).toBe(401);
    expect(wrong.text).toContain(field);
    for (const next of ["https://evil.test/", "/pos/", "TILL"]) {
      expect((await app.fetch(`${login}?next=${encodeURIComponent(next)}`)).text).not.toContain('name="next"');
      expect((await app.fetch(login, form({ key: store.owner_key, next }))).headers.get("location")).toBe("/admin");
    }

    const signedIn = await app.fetch(login, form({ key: store.owner_key, next: "till" }));
    expect([signedIn.status, signedIn.headers.get("location")]).toEqual([303, "/pos/"]);
    const cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;
    expect((await app.fetch(`${login}?next=till`, { headers: { cookie } })).headers.get("location")).toBe("/pos/");
    expect((await app.fetch(login, { headers: { cookie } })).headers.get("location")).toBe("/admin");

    const catalogue = parseCatalogue(ok(await app.fetch(`${store.origin}/api/pos/catalogue`, { headers: { cookie } })));
    const item = catalogue.items.find((i) => i.isbn === BOOK)!, sold_at = new Date("2026-12-21T16:00:00.000Z"), sale_id = crypto.randomUUID();
    const cart = addItem(emptyCart(), { sku: item.sku, isbn: item.isbn ?? null, barcode: item.barcode ?? null, title: item.title, unit_cents: item.price_cents, tax_class: item.tax_class });
    const total = cartTotals(cart, catalogue.store.province, storeDate(sold_at, catalogue.store.time_zone)).total_cents;
    const built = buildSale(addCashTender(cart, settle(total, [{ kind: "cash", tendered_cents: 0 }]).cash_due_cents), { sale_id, register_id: "R1", receipt_number: "R1-1", sold_at, store: catalogue.store });
    if (!built.ok) throw new Error(JSON.stringify(built.error));

    const { httpTransport } = (await import(/* @vite-ignore */ SYNC)) as { httpTransport: HttpTransport };
    const transport = httpTransport({
      url: `${store.origin}/api/pos/sales`,
      // What a browser adds on its own. The signal stays behind: Miniflare has its own fetch.
      fetch: async (input, init) => {
        const reply = await app.fetch(String(input), { method: init!.method!, body: init!.body!, headers: { ...(init!.headers as Record<string, string>), cookie, origin: store.origin } });
        return new Response(reply.text, { status: reply.status, headers: reply.headers });
      },
    });
    const sent = { sale_id, body: JSON.stringify(built.sale) };
    expect(await transport.send(sent)).toEqual({ kind: "accepted" });
    expect(await transport.send(sent)).toEqual({ kind: "already_accepted" });
  });

  it("links to the till from the admin", async () => {
    const page = await app.fetch(`${store.origin}/admin/setup/profile`, { headers: { authorization: `Bearer ${store.owner_key}` } });
    expect(page.text).toContain('<a href="/pos/">Till</a>');
  });
});
