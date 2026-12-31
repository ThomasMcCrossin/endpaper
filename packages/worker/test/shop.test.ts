import type { CatalogueRecord } from "@endpaper/migration";
import type { OrderSubmission } from "@endpaper/storefront";
import { describe, expect, it } from "vitest";
import { getItem, putItem, putStock, setTaxClass, toRecord } from "../src/catalogue/items.ts";
import { writeSetting } from "../src/db/store.ts";
import { closeShopOrder, listShopOrders, orderPort } from "../src/shop/orders.ts";
import { storefrontSource } from "../src/shop/source.ts";
import { handleTenant } from "../src/tenant/router.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const ORIGIN = "https://books.example.com";
const [SHELF, ACCENTED, REVIEW] = ["9780000000019", "9782000000013", "9780000000033"] as const;

function add(ctx: TestTenant, isbn13: string, over: Partial<CatalogueRecord>, on_hand: number) {
  ctx.sql.tx(() => {
    putItem(ctx.sql, isbn13, {
      isbn13, sku: null, title: "Untitled", contributors: null, publisher: null, format: null, product_type: null,
      price_cents: 2000, tax_class: "book", publication_date: null, ...over,
    });
    putStock(ctx.sql, { item: isbn13, location: "floor", on_hand, unit_cost_cents: null });
  });
}
const tax = (
  ctx: TestTenant, gst_hst_registered: boolean | undefined, gst_hst_number: string | null,
) => writeSetting(ctx, "setup.tax", {
  gst_hst_registered, gst_hst_number, provincial_tax_number: null, confirmed_at: "2026-12-01T00:00:00.000Z",
});

function shop() {
  const ctx = testTenant();
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", province: "NS", timezone: "America/Halifax", contact_email: "hello@example.com",
    street: null, city: "Sampleton", postal_code: null, phone: null,
  });
  tax(ctx, true, "123456782RT0001");
  writeSetting(ctx, "setup.published_at", "2026-12-01T00:00:00.000Z");
  add(ctx, SHELF, { title: "Harbour Lights" }, 2);
  add(ctx, ACCENTED, { title: "L'Été au phare" }, 5);
  add(ctx, REVIEW, { title: "Harbour Mystery Box", tax_class: "needs_review" }, 3);

  const get = (path: string, cookie = "") => handleTenant(
    ctx, new Request(`${ORIGIN}${path}`, { headers: { cookie } }),
  );
  const post = (
    path: string, fields: Record<string, string>, cookie = "",
  ) => handleTenant(ctx, new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin", cookie },
    body: new URLSearchParams(fields).toString(),
  }));
  /** Put copies in the cart and fill the checkout page's own form. */
  const fill = async (quantity: number) => {
    const added = await post("/cart", { action: "add", item: SHELF, quantity: String(quantity) });
    const cookie = added.headers.get("set-cookie")!.split(";")[0]!;
    const form = await (await get("/checkout", cookie)).text();
    const hidden = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(form)![1]!;
    const fields = {
      name: "Pat Sample", email: "pat@example.com", phone: "", intent: "order", fulfilment: "pickup",
      key: hidden("key"), total: hidden("total"), cart: hidden("cart"),
    };
    return { cookie, fields, form };
  };
  const orders = () => listShopOrders(ctx, {}).items;
  const sent = (key: string) =>
    JSON.parse(ctx.sql.get<{ body: string }>(
      "SELECT body FROM shop_orders WHERE command_id = ?", key,
    )!.body) as OrderSubmission;
  return { ctx, get, post, fill, orders, sent };
}

describe("online orders", () => {
  it("takes a cart to a pickup order without JavaScript, once", async () => {
    const { ctx, post, fill, orders } = shop();
    const { cookie, fields } = await fill(2);
    for (let i = 0; i < 2; i += 1) {
      const response = await post("/checkout", fields, cookie);
      expect([response.status, response.headers.get("location")]).toEqual([303, "/order-received?ref=W-1"]);
    }
    expect(orders()).toMatchObject([{
      reference: "W-1", status: "open", customer: { name: "Pat Sample" },
      lines: [{ isbn13: SHELF, quantity: 2, unit_price_cents: 2000 }], tax_cents: 200, total_cents: 4200,
    }]);
    expect(getItem(ctx.sql, SHELF)!.on_hand).toBe(2);
    const { id } = orders()[0]!;
    closeShopOrder(ctx, id, "collected");
    expect(() => closeShopOrder(ctx, id, "cancelled")).toThrow(expect.objectContaining({ status: 409 }));
  });

  it("records a cancelled order as cancelled, not collected", async () => {
    const { ctx, post, fill, orders } = shop();
    const { cookie, fields } = await fill(1);
    await post("/checkout", fields, cookie);
    closeShopOrder(ctx, orders()[0]!.id, "cancelled");
    expect(orders()[0]!.status).toBe("cancelled");
  });

  it.each(["book", "standard", "zero"])("settling an item's tax class as %s saves that class", (tax_class) => {
    const { ctx } = shop();
    setTaxClass(ctx, { key: REVIEW, tax_class });
    expect(getItem(ctx.sql, REVIEW)!.tax_class).toBe(tax_class);
  });

  it("shows the new total and does not order when the price changes before submit", async () => {
    const { ctx, post, fill, orders } = shop();
    const { cookie, fields } = await fill(1);
    putItem(ctx.sql, SHELF, { ...toRecord(getItem(ctx.sql, SHELF)!), price_cents: 2500 });
    const response = await post("/checkout", fields, cookie);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("$26.25");
    expect(orders()).toEqual([]);
  });

  it("never orders more than the shelf holds", async () => {
    const { ctx, post, fill, orders } = shop();
    const { cookie, fields } = await fill(2);
    ctx.sql.tx(() => putStock(ctx.sql, { item: SHELF, location: "floor", on_hand: 1, unit_cost_cents: null }));
    expect((await post("/checkout", fields, cookie)).status).toBe(200);
    expect(orders()).toEqual([]);
  });

  it("asks again when the last copy sells during checkout, but not when a copy comes in", async () => {
    const { ctx, post, fill, orders } = shop();
    const stock = (on_hand: number) => ctx.sql.tx(() => putStock(
      ctx.sql, { item: SHELF, location: "floor", on_hand, unit_cost_cents: null },
    ));
    const { cookie, fields, form } = await fill(1);
    expect(form).not.toContain("Special order");
    stock(0);
    const told = await (await post("/checkout", fields, cookie)).text();
    expect(told).toContain("The last copy just sold.");
    expect(told).toContain("Special order");
    expect(orders()).toEqual([]);
    stock(1);
    const cart = /name="cart" value="([^"]*)"/.exec(told)![1]!;
    expect((await post("/checkout", { ...fields, cart }, cookie)).status).toBe(303);
    expect(orders()).toHaveLength(1);
  });

  it("rejects a submission priced or stocked before the shelf changed", async () => {
    const { ctx, post, fill, orders, sent } = shop();
    const { cookie, fields } = await fill(2);
    await post("/checkout", fields, cookie);
    const port = orderPort(ctx), another = { ...sent(fields.key!), idempotency_key: "another" };
    const stock = (on_hand: number) => ctx.sql.tx(() => putStock(
      ctx.sql, { item: SHELF, location: "floor", on_hand, unit_cost_cents: null },
    ));
    stock(1);
    expect(await port.submit(another)).toEqual({ status: "rejected", reason: "out_of_stock" });
    stock(2);
    expect(await port.submit({ ...another, total_cents: another.total_cents + 1 }))
      .toEqual({ status: "rejected", reason: "price_changed" });
    putItem(ctx.sql, SHELF, { ...toRecord(getItem(ctx.sql, SHELF)!), price_cents: 2500 });
    expect(await port.submit(another)).toEqual({ status: "rejected", reason: "price_changed" });
    expect(orders()).toHaveLength(1);
  });

  it("answers a repeated checkout with the same order and points a changed one to the first", async () => {
    const { ctx, post, fill, orders, sent } = shop();
    const { cookie, fields } = await fill(2);
    await post("/checkout", fields, cookie);
    const port = orderPort(ctx), first = sent(fields.key!);
    expect(await port.submit(
      { ...first, locale: "fr-CA", total_cents: 1 },
    )).toEqual({ status: "accepted", reference: "W-1" });
    expect(await port.submit({ ...first, customer: { ...first.customer, name: "Someone Else" } }))
      .toEqual({ status: "already_placed", reference: "W-1" });
    expect(orders()).toHaveLength(1);
  });

  it("never shows items awaiting a tax review", async () => {
    const { get } = shop();
    for (const path of ["/", "/search?q=harbour", "/sitemap.xml"]) {
      const page = await (await get(path)).text();
      expect(page, path).not.toMatch(/Mystery Box|9780000000033/);
    }
    expect((await get(`/books/${REVIEW}`)).status).toBe(404);
  });

  it("charges no GST or HST in an unregistered store", async () => {
    const { ctx, post, fill, orders } = shop();
    tax(ctx, false, null);
    const { cookie, fields, form } = await fill(2);
    expect(form).not.toContain("HST");
    await post("/checkout", fields, cookie);
    expect(orders()).toMatchObject([{ tax_cents: 0, total_cents: 4000 }]);
  });

  it("closes the shop while the tax question is unanswered", async () => {
    const { ctx, get, post, fill, orders, sent } = shop();
    const { cookie, fields } = await fill(1);
    await post("/checkout", fields, cookie);
    const first = sent(fields.key!);
    tax(ctx, undefined, null);
    const page = await get("/", cookie);
    expect([
      page.status, page.headers.get("retry-after"), page.headers.get("cache-control"),
    ]).toEqual([503, "3600", "no-store"]);
    expect(await page.text()).not.toContain("$");
    expect((await get("/checkout", cookie)).status).toBe(503);
    expect(await orderPort(ctx).submit(
      { ...first, idempotency_key: "another" },
    )).toEqual({ status: "rejected", reason: "other" });
    expect(orders()).toHaveLength(1);
  });

  it("treats search text as words and finds accented ones without the accents", async () => {
    const { ctx } = shop();
    const search = async (query: string) =>
      (await storefrontSource(ctx, ORIGIN).searchTitles({ query, page: 1, page_size: 10 })).items.map((t) => t.isbn13);
    expect(await search("ete")).toEqual([ACCENTED]);
    for (const query of [
      'harbour"', "NEAR(harbour", "title:harbour", "harbour OR",
    ]) await expect(search(query), query).resolves.toBeDefined();
    expect(await search("harbour OR phare")).toEqual([]);
    expect(await search('*-"')).toEqual([]);
  });
});
