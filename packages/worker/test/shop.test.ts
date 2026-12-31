import type { CatalogueRecord } from "@endpaper/migration";
import { createStorefront, type OrderSubmission } from "@endpaper/storefront";
import { describe, expect, it } from "vitest";
import { getItem, putItem, putStock, setTaxClass, toRecord } from "../src/catalogue/items.ts";
import { writeSetting } from "../src/db/store.ts";
import { closeShopOrder, listShopOrders, orderPort } from "../src/shop/orders.ts";
import { handleTenant } from "../src/tenant/router.ts";
import { storefrontSource } from "../src/shop/source.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const ORIGIN = "https://books.example.com";
const [ETE, SHELF, ORDERABLE, REVIEW] = ["9782000000013", "9780000000019", "9780000000026", "9780000000033"] as [string, string, string, string];

function add(ctx: TestTenant, isbn13: string | null, over: Partial<CatalogueRecord> = {}, onHand: number | null = null) {
  const key = isbn13 ?? "sku:BM-1";
  ctx.sql.tx(() => {
    putItem(ctx.sql, key, {
      isbn13, sku: isbn13 ? null : "BM-1", title: "Untitled", contributors: null, publisher: null, format: "Trade Paper", product_type: "book",
      price_cents: 2000, tax_class: "book", publication_date: null, ...over,
    });
    if (onHand !== null) putStock(ctx.sql, { item: key, location: "floor", on_hand: onHand, unit_cost_cents: null });
  });
}

function shop(province = "NS") {
  const ctx = testTenant();
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books Ltd", san: "1000012", mailbox_id: "S1000012", province,
    timezone: "America/Halifax", contact_email: "hello@example.com", street: null, city: "Sampleton", postal_code: null, phone: null,
  });
  writeSetting(ctx, "setup.tax", { gst_hst_registered: true, gst_hst_number: "123456782RT0001", provincial_tax_number: null, confirmed_at: "2026-12-01T00:00:00.000Z" });
  add(ctx, SHELF, { title: "Harbour Lights", contributors: ["Wren Halloway"], format: "Hard-Cover", publisher: "Example Press", publication_date: "2025-03-01" }, 2);
  add(ctx, ORDERABLE, { title: "Harbour Winter", publication_date: "2026-01-01" });
  add(ctx, ETE, { title: "L'Été au phare", publication_date: "2024-01-01" }, 5);
  add(ctx, REVIEW, { title: "Harbour Mystery Box", tax_class: "needs_review" }, 3);
  add(ctx, null, { title: "Harbour Bookmark" }, 3);

  const source = storefrontSource(ctx, ORIGIN);
  const storefront = createStorefront({ source, orders: orderPort(ctx), now: () => ctx.now() });
  const get = (path: string, cookie = "") => storefront.fetch(new Request(`${ORIGIN}${path}`, { headers: { cookie } }));
  const text = async (path: string, cookie = "") => (await get(path, cookie)).text();
  const post = (path: string, fields: Record<string, string>, cookie = "") =>
    storefront.fetch(new Request(`${ORIGIN}${path}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin", cookie },
      body: new URLSearchParams(fields).toString(),
    }));
  const fill = async (quantity = 1, isbn13 = SHELF) => {
    const added = await post("/cart", { action: "add", item: isbn13, quantity: String(quantity) });
    const cookie = added.headers.get("set-cookie")!.split(";")[0]!;
    const form = await text("/checkout", cookie);
    const hidden = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(form)![1]!;
    const fields = { name: "Pat Sample", email: "pat@example.com", phone: "", intent: "order", fulfilment: "pickup", key: hidden("key"), total: hidden("total"), cart: hidden("cart") };
    return { cookie, fields };
  };
  return { ctx, source, get, text, post, fill };
}

const reprice = (ctx: TestTenant, price_cents: number) => putItem(ctx.sql, SHELF, { ...toRecord(getItem(ctx.sql, SHELF)!), price_cents });
const restock = (ctx: TestTenant, on_hand: number) => ctx.sql.tx(() => putStock(ctx.sql, { item: SHELF, location: "floor", on_hand, unit_cost_cents: null }));
const orders = (ctx: TestTenant) => listShopOrders(ctx, {}).items;

describe("storefront source", () => {
  it("serves home, search, book pages in both languages and robots", async () => {
    const { get, text, source } = shop();
    const home = await text("/");
    expect(home).toContain("Northern Leaf Books");
    // Books on the shelf come first, newest first.
    expect(home.indexOf("Harbour Lights")).toBeLessThan(home.indexOf("Harbour Winter"));
    expect((await source.searchTitles({ query: "", page: 1, page_size: 10 })).items.map((t) => t.isbn13)).toEqual([SHELF, ETE, ORDERABLE]);
    expect((await source.searchTitles({ query: "", page: 2, page_size: 2 }))).toMatchObject({ total: 3, items: [{ isbn13: ORDERABLE }] });
    expect(await text("/search?q=harbour+light")).toContain("Harbour Lights");
    expect(await text("/search?q=halloway")).toContain("Harbour Lights");
    expect(await text(`/books/${SHELF}`)).toContain("Harbour Lights");
    expect((await get(`/fr/books/${SHELF}`)).status).toBe(200);
    expect(await text("/robots.txt")).toContain(`Sitemap: ${ORIGIN}/sitemap.xml`);
    expect(await source.getTitle(SHELF)).toMatchObject({ format: "hardcover", language: "en", availability: { status: "in_stock", quantity: 2 }, contributors: [{ name: "Wren Halloway", role: "author" }] });
    expect(await source.getTitle(ORDERABLE)).toMatchObject({ format: "paperback", availability: { status: "special_order" } });
    expect((await source.getTitle(ETE))!.language).toBe("fr");
  });

  it("defaults to French in Quebec and refuses a store with no profile", async () => {
    expect((await shop("QC").source.getStore()).default_locale).toBe("fr-CA");
    await expect(storefrontSource(testTenant(), ORIGIN).getStore()).rejects.toMatchObject({ status: 409 });
  });

  it("maps binding text", async () => {
    const { ctx, source } = shop();
    const cases = [["Library Binding", "hardcover"], ["Mass Market Paperback", "paperback"], ["Board book", "board_book"], ["MP3 CD", "audiobook"], ["Calendar", "other"], ["PB", "paperback"], ["HC", "hardcover"]] as const;
    for (const [i, [text, expected]] of cases.entries()) {
      const isbn13 = ["9780000000040", "9780000000057", "9780000000064", "9780000000071", "9780000000088", "9780000000095", "9780000000101"][i]!;
      add(ctx, isbn13, { format: text });
      expect((await source.getTitle(isbn13))!.format, text).toBe(expected);
    }
  });

  it("finds accented words without the accents", async () => {
    const { source } = shop();
    expect((await source.searchTitles({ query: "ete", page: 1, page_size: 10 })).items.map((t) => t.isbn13)).toEqual([ETE]);
  });

  it("never shows items awaiting review or without an ISBN", async () => {
    const { text, get, source } = shop();
    for (const path of ["/", "/search?q=harbour", "/search", "/sitemap.xml"]) expect(await text(path), path).not.toMatch(/Mystery Box|Bookmark|9780000000033/);
    expect((await get(`/books/${REVIEW}`)).status).toBe(404);
    expect(await source.getTitles([REVIEW, "sku:BM-1", SHELF])).toMatchObject([{ isbn13: SHELF }]);
    expect((await source.searchTitles({ query: "harbour", page: 1, page_size: 10 })).total).toBe(2);
    for (const page of [1, 2, 3]) expect((await source.searchTitles({ query: "harbour", page, page_size: 1 })).total, `page ${page}`).toBe(2);
    expect((await source.listSitemapEntries({ limit: 10 })).isbn13).toEqual([SHELF, ETE, ORDERABLE]);
  });

  it("treats search text as words, never as query syntax", async () => {
    const { get, source } = shop();
    for (const query of ['"', 'harbour"', "NEAR(", "NEAR(a b)", "*", "-", "OR", "a OR b", "title:harbour", "^x", "( )", "AND NOT", "x ".repeat(40)]) {
      await expect(source.searchTitles({ query, page: 1, page_size: 10 }), query).resolves.toBeDefined();
      expect((await get(`/search?q=${encodeURIComponent(query)}`)).status, query).toBe(200);
    }
    expect(await source.searchTitles({ query: '*-"', page: 1, page_size: 10 })).toEqual({ items: [], total: 0 });
    expect(await source.searchTitles({ query: "", page: 1, page_size: 10, category: "fiction" })).toEqual({ items: [], total: 0 });
  });
});

describe("online orders", () => {
  it("takes a cart to a pickup order without JavaScript, once", async () => {
    const { ctx, post, text, fill } = shop();
    const { cookie, fields } = await fill(2);
    const response = await post("/checkout", fields, cookie);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/order-received?ref=W-1");
    expect((await post("/checkout", fields, cookie)).headers.get("location")).toBe("/order-received?ref=W-1");
    expect(await text("/order-received?ref=W-1")).toContain("W-1");
    expect(orders(ctx)).toMatchObject([{
      reference: "W-1", status: "open", closed_at: null, customer: { name: "Pat Sample", email: "pat@example.com" },
      lines: [{ isbn13: SHELF, title: "Harbour Lights", quantity: 2, unit_price_cents: 2000, amount_cents: 4000 }],
      tax_cents: 200, total_cents: 4200,
    }]);
    expect(getItem(ctx.sql, SHELF)!.on_hand).toBe(2);
  });

  it("shows the new total when the price changes between page and submit", async () => {
    const { ctx, post, fill } = shop();
    const { cookie, fields } = await fill();
    reprice(ctx, 2500);
    expect((await post("/checkout", fields, cookie)).status).toBe(200);
    expect(orders(ctx)).toEqual([]);
  });

  it("does not order more than the shelf holds after stock drops", async () => {
    const { ctx, post, fill } = shop();
    const { cookie, fields } = await fill(2);
    restock(ctx, 1);
    expect((await post("/checkout", fields, cookie)).status).toBe(200);
    expect(orders(ctx)).toEqual([]);
  });

  it("rejects what changed between pricing and submitting, and what it cannot fulfil", async () => {
    const { ctx, post, fill } = shop();
    const { cookie, fields } = await fill(2);
    await post("/checkout", fields, cookie);
    const [placed] = orders(ctx);
    const sent = JSON.parse(ctx.sql.get<{ body: string }>("SELECT body FROM shop_orders WHERE id = ?", placed!.id)!.body) as OrderSubmission;
    const port = orderPort(ctx);
    const line = sent.lines[0] as Extract<OrderSubmission["lines"][number], { kind: "book" }>;
    const submit = (over: Partial<OrderSubmission>) => port.submit({ ...sent, idempotency_key: "another", ...over });
    const reason = (value: string) => ({ status: "rejected", reason: value });

    expect(await port.submit(sent)).toEqual({ status: "accepted", reference: "W-1" });
    expect(await port.submit({ ...sent, customer: { ...sent.customer, name: "Someone Else" } })).toEqual({ status: "already_placed", reference: "W-1" });
    expect(await submit({ fulfilment: { method: "shipping", address: { street: "1 Test Street", city: "Sampleton", province: "NS", postal_code: "B0B 0B0" } } })).toEqual(reason("address_not_serviceable"));
    expect(await submit({ lines: [{ kind: "gift_card", denomination_cents: 2500, quantity: 1, amount_cents: 2500, tax_class: "zero" }] })).toEqual(reason("other"));
    expect(await submit({ lines: [{ ...line, isbn13: REVIEW }] })).toEqual(reason("out_of_stock"));
    expect(await submit({ lines: [{ ...line, tax_class: "standard" }] })).toEqual(reason("price_changed"));
    expect(await submit({ total_cents: sent.total_cents - 1 })).toEqual(reason("price_changed"));
    restock(ctx, 1);
    expect(await submit({})).toEqual(reason("out_of_stock"));
    reprice(ctx, 2500);
    expect(await submit({})).toEqual(reason("price_changed"));
    expect(orders(ctx)).toHaveLength(1);
    // Nothing on the shelf at all is a special order.
    reprice(ctx, 2000);
    restock(ctx, 0);
    expect(await submit({})).toEqual({ status: "accepted", reference: "W-2" });
  });

  it("lists newest first in pages and closes each order once", async () => {
    const { ctx, post, fill } = shop();
    for (let i = 0; i < 3; i += 1) {
      const { cookie, fields } = await fill(1, ORDERABLE);
      await post("/checkout", fields, cookie);
    }
    const first = listShopOrders(ctx, { limit: 2 });
    expect(first.items.map((o) => o.reference)).toEqual(["W-3", "W-2"]);
    expect(listShopOrders(ctx, { limit: 2, cursor: first.next_cursor }).items.map((o) => o.reference)).toEqual(["W-1"]);

    const id = first.items[0]!.id;
    const closed = closeShopOrder(ctx, id, "collected");
    expect(closed).toMatchObject({ status: "collected", closed_at: "2026-12-21T15:00:00.000Z" });
    ctx.at("2026-12-22T15:00:00.000Z");
    expect(closeShopOrder(ctx, id, "collected")).toEqual(closed);
    expect(() => closeShopOrder(ctx, id, "cancelled")).toThrow(expect.objectContaining({ status: 409 }));
    expect(() => closeShopOrder(ctx, id, "lost")).toThrow(expect.objectContaining({ status: 422 }));
    expect(() => closeShopOrder(ctx, "so_missing", "cancelled")).toThrow(expect.objectContaining({ status: 404 }));
    expect(listShopOrders(ctx, { status: "open" }).items.map((o) => o.reference)).toEqual(["W-2", "W-1"]);
  });
});

it.each(["book", "standard", "zero"])("settling an item's tax class as %s saves that class", (tax_class) => {
  const { ctx } = shop();
  setTaxClass(ctx, { key: REVIEW, tax_class });
  expect(getItem(ctx.sql, REVIEW)!.tax_class).toBe(tax_class);
});

describe("a checkout sent again", () => {
  async function placed() {
    const s = shop();
    const { cookie, fields } = await s.fill(2);
    await s.post("/checkout", fields, cookie);
    const sent = JSON.parse(s.ctx.sql.get<{ body: string }>("SELECT body FROM shop_orders WHERE command_id = ?", fields.key)!.body) as OrderSubmission;
    return { ...s, sent, port: orderPort(s.ctx), line: sent.lines[0] as Extract<OrderSubmission["lines"][number], { kind: "book" }> };
  }
  const first = { status: "accepted", reference: "W-1" }, earlier = { status: "already_placed", reference: "W-1" };

  it("is the same order whatever the day, language or price", async () => {
    const { ctx, sent, port, line } = await placed();
    reprice(ctx, 2500);
    restock(ctx, 0);
    ctx.at("2026-12-22T15:00:00.000Z");
    expect(await port.submit({ ...sent, locale: "fr-CA", total_cents: 1, tax: { ...sent.tax, date: "2026-12-22" }, lines: [{ ...line, unit_price_cents: 2500, amount_cents: 5000 }] })).toEqual(first);
    expect(orders(ctx)).toHaveLength(1);
  });

  it.each(["collected", "cancelled"])("is said to be the earlier order once that one is %s, and the next checkout makes a new one", async (outcome) => {
    const { ctx, sent, port, post, fill } = await placed();
    closeShopOrder(ctx, orders(ctx)[0]!.id, outcome);
    expect(orders(ctx)[0]!.status).toBe(outcome);
    expect(await port.submit(sent)).toEqual(earlier);
    expect(orders(ctx)).toHaveLength(1);
    const { cookie, fields } = await fill(2);
    expect((await post("/checkout", fields, cookie)).headers.get("location")).toBe("/order-received?ref=W-2");
  });

  it("points to the first order when what was asked differs, before refusing anything else", async () => {
    const { ctx, sent, port, line } = await placed();
    const changed: Partial<OrderSubmission>[] = [
      { customer: { ...sent.customer, phone: "902-555-0100" } },
      { lines: [{ ...line, quantity: 1, amount_cents: 2000 }] },
      { lines: [{ ...line, isbn13: ORDERABLE }] },
      { lines: [line, { ...line, isbn13: ORDERABLE }] },
      { fulfilment: { method: "shipping", address: { street: "1 Test Street", city: "Sampleton", province: "NS", postal_code: "B0B 0B0" } } },
      { lines: [{ kind: "gift_card", denomination_cents: 2500, quantity: 1, amount_cents: 2500, tax_class: "zero" }] },
    ];
    for (const over of changed) expect(await port.submit({ ...sent, ...over })).toEqual(earlier);
    expect(orders(ctx)).toHaveLength(1);
  });

  it("ignores the order of the lines", async () => {
    const { sent, port, line } = await placed();
    const two = [line, { ...line, isbn13: ORDERABLE, quantity: 1, amount_cents: 2000 }];
    const both = { ...sent, idempotency_key: "two", lines: two, total_cents: 6300 };
    expect(await port.submit(both)).toEqual({ status: "accepted", reference: "W-2" });
    expect(await port.submit({ ...both, lines: [...two].reverse() })).toEqual({ status: "accepted", reference: "W-2" });
  });
});

describe("GST/HST registration online", () => {
  const tax = (ctx: TestTenant, value: object | null) => writeSetting(ctx, "setup.tax", value && { provincial_tax_number: null, confirmed_at: "2026-12-01T00:00:00.000Z", ...value });

  it.each(["NS", "QC"])("charges an unregistered store's shoppers no GST or HST in %s", async (province) => {
    const { ctx, post, text, fill } = shop(province);
    tax(ctx, { gst_hst_registered: false, gst_hst_number: null });
    const { cookie, fields } = await fill(2);
    expect(await text("/checkout", cookie)).not.toMatch(/\b(HST|GST|TPS|TVH)\b/);
    expect((await post("/checkout", fields, cookie)).status).toBe(303);
    expect(orders(ctx)).toMatchObject([{ tax_cents: 0, total_cents: 4000 }]);
  });

  it.each([["a save from before the question", { gst_hst_number: null }], ["no tax step", null]])("closes a published shop after %s", async (_name, value) => {
    const { ctx, post, fill } = shop();
    const { cookie, fields } = await fill();
    await post("/checkout", fields, cookie);
    const sent = JSON.parse(ctx.sql.get<{ body: string }>("SELECT body FROM shop_orders WHERE command_id = ?", fields.key)!.body) as OrderSubmission;
    tax(ctx, value);
    writeSetting(ctx, "setup.published_at", "2026-12-01T00:00:00.000Z");
    for (const path of ["/", "/checkout", `/books/${SHELF}`]) {
      const page = await handleTenant(ctx, new Request(`${ORIGIN}${path}`, { headers: { cookie } }));
      expect(page.status, path).toBe(503);
      const body = await page.text();
      expect(body).toContain("Our online store is closed for now");
      expect(body).not.toContain("$");
    }
    expect(await orderPort(ctx).submit({ ...sent, idempotency_key: "another" })).toEqual({ status: "rejected", reason: "other" });
    expect(orders(ctx)).toHaveLength(1);
  });

  it.each([
    ["NS", "/", "en-CA"], ["NS", "/fr", "fr-CA"], ["NS", "/fr/search?q=sea", "fr-CA"], ["QC", "/", "fr-CA"], ["QC", "/en", "en-CA"], ["NS", "/robots.txt", "en-CA"],
  ])("tells shoppers in %s at %s that the shop is closed for now, in %s and with no way into the admin", async (province, path, lang) => {
    const { ctx } = shop(province);
    tax(ctx, null);
    writeSetting(ctx, "setup.published_at", "2026-12-01T00:00:00.000Z");
    const answer = await handleTenant(ctx, new Request(`${ORIGIN}${path}`));
    expect(answer.status).toBe(503);
    expect(answer.headers.get("retry-after")).toBe("3600");
    expect(answer.headers.get("cache-control")).toBe("no-store");
    const body = await answer.text();
    expect(body).toContain(`<main class="solo closed" lang="${lang}">`);
    expect(body).toContain(lang === "fr-CA" ? "Notre boutique en ligne est fermée" : "Our online store is closed");
    expect(body).toContain("Northern Leaf Books");
    expect(body).not.toMatch(/href="\/admin(?!\/app\.css)|Back to the start page|Error \d/);
  });

  it("treats a number saved before the question as registered", async () => {
    const { ctx, source } = shop();
    tax(ctx, { gst_hst_number: "123456782RT0001" });
    expect((await source.getStore()).gst_hst_registered).toBe(true);
  });
});
