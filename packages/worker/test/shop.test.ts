import type { CatalogueRecord } from "@endpaper/migration";
import type { OrderSubmission } from "@endpaper/storefront";
import { describe, expect, it } from "vitest";
import { addStock, getItem, putItem, putStock, returnStock, setTaxClass, syncHoldShortages, takeStock, toRecord } from "../src/catalogue/items.ts";
import { restoreBackup } from "../src/backup.ts";
import { migrate } from "../src/db/migrations.ts";
import { readSetting, writeSetting } from "../src/db/store.ts";
import { closeShopOrder, getShopOrder, listShopOrders, markShopOrderReady, orderPort, shopOrderAttention } from "../src/shop/orders.ts";
import { storefrontSource } from "../src/shop/source.ts";
import { handleTenant } from "../src/tenant/router.ts";
import { takeBackup } from "./support/backup.ts";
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

/** The store as the previous version left it, then upgraded. */
function upgradeFromV11(ctx: TestTenant) {
  for (const statement of [
    "DROP TABLE shop_order_holds", "DROP TABLE shop_order_emails",
    "DROP INDEX catalogue_listed_available", "ALTER TABLE catalogue_items DROP COLUMN available_in_stock",
    "ALTER TABLE catalogue_items DROP COLUMN held",
    "DROP INDEX shop_orders_active", "DROP INDEX shop_orders_active_created", "DROP INDEX shop_orders_flagged",
    "ALTER TABLE shop_orders DROP COLUMN ready_at", "ALTER TABLE shop_orders DROP COLUMN stock_short_at",
    // The reorder and bill-check steps come after the one under test, so take them back too.
    "ALTER TABLE order_facts DROP COLUMN substitute_isbns",
    "DROP TABLE reorder_run_drafts", "DROP TABLE reorder_run_lines", "DROP TABLE reorder_runs", "DROP TABLE reorder_rules",
    "DROP INDEX receipts_received", "ALTER TABLE partners DROP COLUMN min_order_cents", "ALTER TABLE catalogue_items DROP COLUMN created_at",
    "DROP TABLE till_devices", "DROP TABLE staff_pins", "DROP TABLE pin_tries", "DROP TABLE pin_key",
    "DROP TABLE staff_permissions", "DROP TABLE approval_changes",
    "ALTER TABLE stored_value_entries DROP COLUMN approved_by_id", "ALTER TABLE stored_value_entries DROP COLUMN approved_by_name",
    "ALTER TABLE drawer_events DROP COLUMN approved_by_id", "ALTER TABLE drawer_events DROP COLUMN approved_by_name",
    "DROP INDEX catalogue_isbn_bare_sku", "DROP INDEX catalogue_sku",
    "UPDATE schema_version SET version = 11",
  ]) ctx.sql.run(statement);
  migrate(ctx.sql);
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
    // First order holds 2 copies, so on_hand = 3 leaves only 1 free (not enough for 2).
    stock(3);
    expect(await port.submit(another)).toEqual({ status: "rejected", reason: "out_of_stock" });
    // on_hand = 4 leaves 2 free, so the total mismatch is caught instead.
    stock(4);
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

  it("charges no QST in a Quebec store registered for neither tax", async () => {
    const { ctx, post, fill, orders } = shop();
    writeSetting(ctx, "setup.profile", { ...readSetting<object>(ctx.sql, "setup.profile"), province: "QC" });
    tax(ctx, false, null);
    putItem(ctx.sql, SHELF, { ...toRecord(getItem(ctx.sql, SHELF)!), tax_class: "standard" });
    const { cookie, fields } = await fill(1);
    await post("/checkout", fields, cookie);
    expect(orders()).toMatchObject([{ tax_cents: 0, total_cents: 2000 }]);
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

  it("holds in-stock copies atomically so two shoppers cannot both claim the last copy", async () => {
    const { ctx, post, fill, orders } = shop();
    ctx.sql.tx(() => putStock(ctx.sql, { item: SHELF, location: "floor", on_hand: 1, unit_cost_cents: null }));
    // Both shoppers open checkout while 1 copy is free.
    const shopperA = await fill(1);
    const shopperB = await fill(1);
    expect(shopperA.form).not.toContain("Special order");
    expect(shopperB.form).not.toContain("Special order");

    const first = await post("/checkout", shopperA.fields, shopperA.cookie);
    expect([first.status, first.headers.get("location")]).toEqual([303, "/order-received?ref=W-1"]);
    expect(getItem(ctx.sql, SHELF)).toMatchObject({ on_hand: 1, held: 1, free: 0 });

    // Second shopper is told plainly and can place it as a special order.
    const secondTry = await post("/checkout", shopperB.fields, shopperB.cookie);
    expect(secondTry.status).toBe(200);
    const body = await secondTry.text();
    expect(body).toContain("The last copy just sold.");
    expect(body).toContain("Special order");
    expect(orders()).toHaveLength(1);

    const updatedCart = /name="cart" value="([^"]*)"/.exec(body)![1]!;
    const secondConfirm = await post("/checkout", { ...shopperB.fields, cart: updatedCart }, shopperB.cookie);
    expect([secondConfirm.status, secondConfirm.headers.get("location")]).toEqual([303, "/order-received?ref=W-2"]);
    expect(getItem(ctx.sql, SHELF)).toMatchObject({ on_hand: 1, held: 1, free: 0 });

    const [w2, w1] = orders();
    expect(w1!.lines[0]).toMatchObject({ held_quantity: 1, special_order: false });
    expect(w2!.lines[0]).toMatchObject({ held_quantity: 0, special_order: true });

    // Cancelling W-1 releases the hold; collecting also releases holds.
    closeShopOrder(ctx, w1!.id, "cancelled");
    expect(getItem(ctx.sql, SHELF)).toMatchObject({ on_hand: 1, held: 0, free: 1 });
  });

  it("refuses a concurrent orderPort.submit when the last copy was just held", async () => {
    const { ctx, post, fill, sent } = shop();
    ctx.sql.tx(() => putStock(ctx.sql, { item: SHELF, location: "floor", on_hand: 1, unit_cost_cents: null }));
    const { cookie, fields } = await fill(1);
    await post("/checkout", fields, cookie);
    const first = sent(fields.key!);
    const port = orderPort(ctx);
    expect(await port.submit({ ...first, idempotency_key: "raced-second" })).toEqual({ status: "rejected", reason: "out_of_stock" });
    expect(getItem(ctx.sql, SHELF)).toMatchObject({ on_hand: 1, held: 1, free: 0 });
  });

  it("refuses a partial in-stock order even without special_order set to false", async () => {
    const { ctx, post, fill, sent } = shop();
    ctx.sql.tx(() => putStock(ctx.sql, { item: SHELF, location: "floor", on_hand: 1, unit_cost_cents: null }));
    const { cookie, fields } = await fill(1);
    await post("/checkout", fields, cookie);
    const base = sent(fields.key!);
    const first = base.lines[0]!;
    if (first.kind !== "book") throw new Error("expected book line");
    const { special_order: _omitted, ...line } = first;
    const partial: OrderSubmission = {
      ...base,
      idempotency_key: "partial-without-flag",
      lines: [{ ...line, quantity: 2, amount_cents: line.unit_price_cents * 2 }],
    };
    ctx.sql.tx(() => putStock(ctx.sql, { item: SHELF, location: "floor", on_hand: 2, unit_cost_cents: null }));

    expect(await orderPort(ctx).submit(partial)).toEqual({ status: "rejected", reason: "out_of_stock" });
  });

  it("never blocks the till, flags short online orders, and clears the flag when stock returns or holds close", async () => {
    const { ctx, post, fill, orders } = shop();
    const { cookie, fields } = await fill(1);
    await post("/checkout", fields, cookie);
    const orderId = orders()[0]!.id;
    expect(getItem(ctx.sql, SHELF)).toMatchObject({ on_hand: 2, held: 1, free: 1 });

    // Till sells 1 copy: still 1 on shelf for the 1 held -> not short yet.
    ctx.sql.tx(() => takeStock(ctx.sql, SHELF, 1, "2026-12-21T16:00:00.000Z"));
    expect(getItem(ctx.sql, SHELF)).toMatchObject({ on_hand: 1, held: 1, free: 0 });
    expect(getShopOrder(ctx, orderId).stock_short_at).toBeNull();

    // Till sells the held copy: never blocked, order is flagged, never auto-cancelled.
    ctx.sql.tx(() => takeStock(ctx.sql, SHELF, 1, "2026-12-21T17:00:00.000Z"));
    expect(getItem(ctx.sql, SHELF)).toMatchObject({ on_hand: 0, held: 1, free: 0 });
    const flagged = getShopOrder(ctx, orderId);
    expect(flagged.status).toBe("open");
    expect(flagged.stock_short_at).toBe("2026-12-21T17:00:00.000Z");
    expect(flagged.lines[0]).toMatchObject({ held_quantity: 1, short_quantity: 1, stock: { on_hand: 0, held: 1, free: 0 } });
    expect(shopOrderAttention(ctx).items).toEqual([
      expect.objectContaining({ kind: "shop_order_short", ref_id: orderId }),
    ]);

    // Refund or receiving restocks 1 copy -> shortage clears automatically.
    ctx.sql.tx(() => returnStock(ctx.sql, SHELF, 1, "2026-12-21T18:00:00.000Z"));
    expect(getShopOrder(ctx, orderId).stock_short_at).toBeNull();
    expect(shopOrderAttention(ctx).items).toEqual([]);

    // Receiving more stock increases free stock while preserving the hold.
    ctx.sql.tx(() => addStock(ctx.sql, SHELF, 2, "2026-12-21T19:00:00.000Z"));
    expect(getItem(ctx.sql, SHELF)).toMatchObject({ on_hand: 3, held: 1, free: 2 });

    // Ready -> collected releases hold.
    const ready = markShopOrderReady(ctx, orderId);
    expect(ready.status).toBe("ready");
    expect(getItem(ctx.sql, SHELF)).toMatchObject({ on_hand: 3, held: 1, free: 2 });
    closeShopOrder(ctx, orderId, "collected");
    expect(getItem(ctx.sql, SHELF)).toMatchObject({ on_hand: 3, held: 0, free: 3 });
  });

  it("does not mark a hold short when the item's shelf has never been counted", async () => {
    const { ctx, post, fill, orders } = shop();
    const { cookie, fields } = await fill(1);
    await post("/checkout", fields, cookie);
    const orderId = orders()[0]!.id;
    ctx.sql.run("UPDATE catalogue_items SET on_hand = NULL WHERE key = ?", SHELF);
    ctx.sql.run("DELETE FROM inventory WHERE item = ?", SHELF);

    syncHoldShortages(ctx.sql, SHELF, "2026-12-21T17:00:00.000Z");

    const hold = ctx.sql.get<{ short_qty: number }>("SELECT short_qty FROM shop_order_holds WHERE order_id = ? AND item_key = ?", orderId, SHELF);
    expect(hold!.short_qty).toBe(0);
    expect(getShopOrder(ctx, orderId).stock_short_at).toBeNull();
  });

  it("refuses to mark an order ready while its held copy is short", async () => {
    const { ctx, post, fill, orders } = shop();
    ctx.sql.tx(() => putStock(ctx.sql, { item: SHELF, location: "floor", on_hand: 1, unit_cost_cents: null }));
    const { cookie, fields } = await fill(1);
    await post("/checkout", fields, cookie);
    const orderId = orders()[0]!.id;
    ctx.sql.tx(() => takeStock(ctx.sql, SHELF, 1, "2026-12-21T17:00:00.000Z"));

    expect(() => markShopOrderReady(ctx, orderId)).toThrow(expect.objectContaining({ code: "not_in_stock" }));
  });

  it("clears a newer order's shortage when an older order holding the same book is cancelled", async () => {
    const { ctx, post, fill, orders } = shop();
    const first = await fill(1);
    await post("/checkout", first.fields, first.cookie);
    ctx.at("2026-12-21T15:05:00.000Z");
    const second = await fill(1);
    await post("/checkout", second.fields, second.cookie);
    const [newer, older] = orders();
    ctx.sql.tx(() => takeStock(ctx.sql, SHELF, 1, "2026-12-21T16:00:00.000Z"));
    expect(getShopOrder(ctx, newer!.id).stock_short_at).toBe("2026-12-21T16:00:00.000Z");

    closeShopOrder(ctx, older!.id, "cancelled");

    expect(getShopOrder(ctx, newer!.id).stock_short_at).toBeNull();
    expect(getShopOrder(ctx, newer!.id).lines[0]).toMatchObject({ held_quantity: 1, short_quantity: 0 });
  });

  it("points out active orders still waiting after 7 days without cancelling them", async () => {
    const { ctx, post, fill, orders } = shop();
    const { cookie, fields } = await fill(1);
    await post("/checkout", fields, cookie);
    const id = orders()[0]!.id;
    expect(getShopOrder(ctx, id).overdue).toBe(false);
    expect(shopOrderAttention(ctx).items).toEqual([]);

    ctx.at("2026-12-28T15:00:01.000Z");
    expect(getShopOrder(ctx, id).overdue).toBe(true);
    expect(getShopOrder(ctx, id).status).toBe("open");
    expect(shopOrderAttention(ctx).items).toEqual([
      expect.objectContaining({ kind: "shop_order_overdue", ref_id: id }),
    ]);
  });

  it("preserves holds across backup and restore", async () => {
    const { ctx, post, fill, orders } = shop();
    const { cookie, fields } = await fill(1);
    await post("/checkout", fields, cookie);
    const id = orders()[0]!.id;
    const backup = await takeBackup(ctx);

    const restored = testTenant();
    await restoreBackup(restored, backup.chunks, { confirm: "Endpaper" });
    expect(getItem(restored.sql, SHELF)).toMatchObject({ on_hand: 2, held: 1, free: 1 });
    expect(getShopOrder(restored, id).lines[0]).toMatchObject({ held_quantity: 1, short_quantity: 0 });
  });

  it("holds an arrived special order when it is marked ready, and not before the copy is in", async () => {
    const { ctx, post, fill, orders, sent } = shop();
    const stock = (on_hand: number) => ctx.sql.tx(() => putStock(ctx.sql, { item: SHELF, location: "floor", on_hand, unit_cost_cents: null }));
    stock(0);
    const { cookie, fields } = await fill(1);
    await post("/checkout", fields, cookie);
    const { id } = orders()[0]!;
    expect(() => markShopOrderReady(ctx, id)).toThrow(expect.objectContaining({ status: 409, code: "not_in_stock" }));
    stock(1);
    markShopOrderReady(ctx, id);
    expect(getItem(ctx.sql, SHELF)).toMatchObject({ on_hand: 1, held: 1, free: 0 });
    const bob = { ...sent(fields.key!), idempotency_key: "bob", lines: sent(fields.key!).lines.map((l) => ({ ...l, special_order: false })) };
    expect(await orderPort(ctx).submit(bob)).toEqual({ status: "rejected", reason: "out_of_stock" });
  });

  it("holds copies for orders that were already open before the upgrade, oldest first", async () => {
    const { ctx, post, fill, orders } = shop();
    const { cookie, fields } = await fill(2);
    await post("/checkout", fields, cookie);
    const { id } = orders()[0]!;
    upgradeFromV11(ctx);
    expect(getItem(ctx.sql, SHELF)).toMatchObject({ on_hand: 2, held: 2, free: 0 });
    expect(getShopOrder(ctx, id).lines[0]).toMatchObject({ held_quantity: 2, special_order: false });
  });

  it("records what the shelf no longer covers when an open order is upgraded", async () => {
    const { ctx, post, fill, orders } = shop();
    const { cookie, fields } = await fill(2);
    await post("/checkout", fields, cookie);
    const { id } = orders()[0]!;
    ctx.sql.tx(() => putStock(ctx.sql, { item: SHELF, location: "floor", on_hand: 1, unit_cost_cents: null }));
    upgradeFromV11(ctx);
    expect(getShopOrder(ctx, id).lines[0]).toMatchObject({ held_quantity: 2, short_quantity: 1 });
    expect(shopOrderAttention(ctx).items).toEqual([expect.objectContaining({ kind: "shop_order_short", ref_id: id })]);
  });

  it("answers a double submit with the same order when its own hold leaves fewer copies free", async () => {
    const { ctx, post, fill } = shop();
    ctx.sql.tx(() => putStock(ctx.sql, { item: SHELF, location: "floor", on_hand: 3, unit_cost_cents: null }));
    const { cookie, fields } = await fill(2);
    for (let i = 0; i < 2; i += 1) {
      expect((await post("/checkout", fields, cookie)).headers.get("location")).toBe("/order-received?ref=W-1");
    }
  });

  it("asks again for an address no email could be sent to", async () => {
    const { post, fill, orders } = shop();
    const { cookie, fields } = await fill(1);
    for (const email of ["a..b@example.com", ".pat@example.com", "pat@-x.example.com"]) {
      expect((await post("/checkout", { ...fields, email }, cookie)).status, email).toBe(422);
    }
    expect(orders()).toEqual([]);
  });

  it("keeps a ready order's copy claimed when a never-counted title is counted afterwards", async () => {
    const { ctx, post, fill, orders, sent } = shop();
    ctx.sql.run("DELETE FROM inventory WHERE item = ?", SHELF);
    ctx.sql.run("UPDATE catalogue_items SET on_hand = NULL WHERE key = ?", SHELF);
    const { cookie, fields } = await fill(1);
    await post("/checkout", fields, cookie);
    const { id } = orders()[0]!;
    markShopOrderReady(ctx, id);
    ctx.sql.tx(() => addStock(ctx.sql, SHELF, 1));
    expect(getItem(ctx.sql, SHELF)).toMatchObject({ on_hand: 1, held: 1, free: 0 });
    const bob = { ...sent(fields.key!), idempotency_key: "bob", lines: sent(fields.key!).lines.map((l) => ({ ...l, special_order: false })) };
    expect(await orderPort(ctx).submit(bob)).toEqual({ status: "rejected", reason: "out_of_stock" });
    expect(getShopOrder(ctx, id).stock_short_at).toBeNull();
    closeShopOrder(ctx, id, "collected");
    expect(getItem(ctx.sql, SHELF)).toMatchObject({ held: 0, free: 1 });
  });
});
