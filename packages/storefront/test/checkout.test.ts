import { describe, expect, it } from "vitest";
import type { RejectionReason } from "../src/types.ts";
import { cookieOf, createSource, hidden, isbn, setup, store, titles } from "./fixtures.ts";

const cookie = `ep_cart=${isbn(1)}:1`;
const person = { name: "Pat Sample", email: "pat@example.com", phone: "", fulfilment: "pickup", intent: "order" };
const address = { fulfilment: "shipping", street: "1 Test Street", city: "Sampleton", postal_code: "k1a0b1" };

/** A browser: keeps the latest cart cookie and sends back the checkout form it was shown. */
function browser(shop: ReturnType<typeof setup>, start = cookie) {
  const jar = { cookie: start };
  const keep = (response: Response) => {
    jar.cookie = cookieOf(response) || jar.cookie;
    return response;
  };
  const load = async () => {
    const page = await keep(await shop.get("/checkout", jar)).text();
    return { ...person, key: hidden(page, "key"), total: hidden(page, "total"), cart: hidden(page, "cart") };
  };
  const post = async (path: string, fields: Record<string, string>) => keep(await shop.post(path, fields, jar));
  return { jar, load, post };
}

const keys = (shop: ReturnType<typeof setup>) => shop.orders.submitted.map((order) => order.idempotency_key);

describe("checkout", () => {
  it("submits a server-priced order, clears the cart and redirects", async () => {
    const shop = setup();
    const { load, post } = browser(shop);
    const fields = await load();
    const response = await post("/checkout", { ...fields, price_cents: "1" });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/order-received?ref=NL-1001");
    expect(response.headers.get("set-cookie")).toContain("ep_cart=; Path=/; Max-Age=0");
    expect(shop.orders.submitted).toHaveLength(1);
    expect(shop.orders.submitted[0]).toMatchObject({
      idempotency_key: fields.key,
      customer: { name: "Pat Sample", email: "pat@example.com" },
      fulfilment: { method: "pickup" },
      total_cents: 2100,
      lines: [{ kind: "book", isbn13: isbn(1), quantity: 1, unit_price_cents: 2000, amount_cents: 2000 }],
    });
    expect(await shop.text("/order-received?ref=NL-1001")).toContain("NL-1001");
    expect(await shop.text("/order-received?ref=Call+555-0100")).not.toContain("555-0100");
    expect((await shop.get("/checkout")).headers.get("location")).toBe("/cart");
  });

  it("returns a bad form with linked errors, the typed values and the same key", async () => {
    const shop = setup();
    const { load, post } = browser(shop);
    const bad = {
      ...(await load()),
      ...{ name: "", email: "Pat <nope>", phone: "12", fulfilment: "shipping" },
      ...{ street: "", city: "", province: "ZZ", postal_code: "12345" },
    };
    const response = await post("/checkout", bad);
    const page = await response.text();
    expect(response.status).toBe(422);
    for (const field of ["name", "email", "phone", "street", "city", "province", "postal_code"]) {
      expect(page).toContain(`href="#${field}"`);
      expect(page).toContain(`aria-invalid="true" aria-describedby="${field}-error"`);
      expect(page).toContain(`id="${field}-error"`);
    }
    expect(page).toContain('value="Pat &lt;nope&gt;"');
    expect(page).toContain('value="12345"');
    expect(hidden(page, "key")).toBe(bad.key);
    expect(shop.orders.submitted).toHaveLength(0);
  });

  it("shows the new total when the shipping province changes it, and orders once it is confirmed", async () => {
    const shop = setup({ titles: [{ ...titles[0]!, tax_class: "standard" }] });
    const { load, post } = browser(shop);
    const shipping = { ...(await load()), ...address, province: "on" };
    const first = await post("/checkout", shipping);
    const page = await first.text();
    // $20.00 + $12.00 shipping at Ontario's 13%.
    expect(page).toContain("The total is now $36.16");
    expect(shop.orders.submitted).toHaveLength(0);
    expect((await post("/checkout", { ...shipping, total: hidden(page, "total") })).status).toBe(303);
    expect(shop.orders.submitted[0]).toMatchObject({
      idempotency_key: shipping.key,
      total_cents: 3616,
      fulfilment: {
        method: "shipping",
        address: { street: "1 Test Street", city: "Sampleton", province: "ON", postal_code: "K1A 0B1" },
      },
    });
  });

  it("does not order when the shopper only asks for a new total", async () => {
    const shop = setup();
    const { load, post } = browser(shop);
    expect((await post("/checkout", { ...(await load()), intent: "update" })).status).toBe(200);
    expect(shop.orders.submitted).toHaveLength(0);
  });

  it("does not order when a price or the items have changed since the page was shown", async () => {
    const shop = setup();
    const { load, post } = browser(shop);
    const fields = await load();
    shop.source.getTitles = createSource({ titles: [{ ...titles[0]!, price_cents: 2500 }] }).getTitles;
    const response = await post("/checkout", fields);
    expect(await response.text()).toContain("The total is now $26.25");
    // A different book at the same price leaves the total as it was.
    shop.source.getTitles = createSource({ titles: [{ ...titles[2]!, price_cents: 2000 }] }).getTitles;
    const swapped = await shop.post("/checkout", fields, { cookie: `ep_cart=${isbn(3)}:1` });
    expect(swapped.status).toBe(200);
    expect(await swapped.text()).toContain("Your cart changed");
    expect(shop.orders.submitted).toHaveLength(0);
  });

  it("orders without asking again when one of two special orders has come in", async () => {
    const stock = (...quantities: number[]) => createSource({ titles: quantities.map((quantity, at) => ({
      ...titles[at]!, availability: quantity ? { status: "in_stock" as const, quantity } : { status: "special_order" as const },
    })) }).getTitles;
    const shop = setup();
    const { load, post } = browser(shop, `ep_cart=${isbn(1)}:1.${isbn(2)}:1`);
    shop.source.getTitles = stock(0, 0);
    const fields = await load();
    shop.source.getTitles = stock(1, 0);
    expect((await post("/checkout", fields)).status).toBe(303);
  });

  it("retries under the same key after a lost response, even if the store has since capped the cart", async () => {
    const shop = setup();
    const { jar, load, post } = browser(shop, `ep_cart=${isbn(1)}:2`);
    const first = await load();
    await shop.post("/checkout", first, jar); // the answer never arrives
    shop.source.getTitles = createSource({
      titles: [{ ...titles[0]!, availability: { status: "in_stock", quantity: 1 } }],
    }).getTitles;
    const second = await load();
    expect(jar.cookie).toBe(`ep_cart=k${first.key}.${isbn(1)}:1`);
    expect((await post("/checkout", second)).status).toBe(303);
    expect(keys(shop)).toEqual([first.key, first.key]);
  });

  it("keeps the key when the order port throws, so a retry cannot order twice", async () => {
    const shop = setup();
    const { jar, load, post } = browser(shop);
    const fields = { ...(await load()), key: "01234567-89ab-4cde-8f01-23456789abcd" };
    shop.orders.port.submit = async () => Promise.reject(new Error("timeout"));
    jar.cookie = cookie; // a cart that has no key yet
    const response = await post("/checkout", fields);
    expect(response.status).toBe(502);
    expect(hidden(await response.text(), "key")).toBe(fields.key);
    expect((await load()).key).toBe(fields.key);
  });

  it("uses a new key once the cart changes, also for a page opened before the change", async () => {
    const shop = setup();
    const { load, post } = browser(shop);
    const old = await load();
    await post("/cart", { action: "add", item: isbn(3), quantity: "1" });
    const current = (await load()).key;
    expect(current).not.toBe(old.key);
    const stale = await post("/checkout", old);
    expect(hidden(await stale.text(), "key")).toBe(current);
    expect(shop.orders.submitted).toHaveLength(0);
  });

  it("clears the cart and says so when the key already has an order", async () => {
    const shop = setup({ result: { status: "already_placed", reference: "NL-1000" } });
    const { load, post } = browser(shop);
    const response = await post("/checkout", await load());
    expect(response.status).toBe(303);
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    const page = await shop.text(response.headers.get("location")!);
    expect(page).toContain("NL-1000");
    expect(page).toContain("Changes you made after that were not added.");
  });

  it("links to a hosted payment page only over https, and keeps the cart", async () => {
    const shop = setup({ result: { status: "redirect", url: "https://pay.example.com/s/abc?x=1&y=2" } });
    const { jar, load, post } = browser(shop);
    const fields = await load();
    const response = await post("/checkout", fields);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(jar.cookie).toBe(`ep_cart=k${fields.key}.${isbn(1)}:1`);
    expect(await response.text()).toContain('href="https://pay.example.com/s/abc?x=1&amp;y=2"');

    for (const url of ["javascript:alert(1)", "http://pay.example.com/", "/relative"]) {
      const unsafe = browser(setup({ result: { status: "redirect", url } }));
      const response = await unsafe.post("/checkout", await unsafe.load());
      expect(response.status, url).toBe(502);
      expect(await response.text(), url).not.toContain("Continue to payment");
    }
  });

  it("keeps the cart and the key after every kind of rejection", async () => {
    const reasons: RejectionReason[] = [
      "out_of_stock", "price_changed", "address_not_serviceable", "payment_unavailable", "other",
    ];
    for (const reason of reasons) {
      const shop = setup({ result: { status: "rejected", reason } });
      const { jar, load, post } = browser(shop);
      const fields = await load();
      const response = await post("/checkout", fields);
      const page = await response.text();
      expect(response.status, reason).toBe(409);
      expect(page, reason).toContain('class="notice" role="alert"');
      expect(hidden(page, "key"), reason).toBe(fields.key);
      expect(jar.cookie, reason).toBe(`ep_cart=k${fields.key}.${isbn(1)}:1`);
    }
  });

  it("taxes by the calendar date at the store", async () => {
    // 01:00 UTC on April 1 2025 is still March 31 in Halifax, when HST was 15%.
    const shop = setup({ now: new Date("2025-04-01T01:00:00Z") });
    expect(await shop.text("/cart", cookie)).toContain("15% less 10% book rebate");
  });

  it.each([
    ["NS", "2000"],
    ["BC", "2140"], // 7% PST only
  ] as const)("charges no GST or HST for an unregistered store in %s", async (province, total) => {
    const shop = setup({
      store: { gst_hst_registered: false, address: { ...store.address, province } },
      titles: [{ ...titles[0]!, tax_class: "standard" }],
    });
    const { load, post } = browser(shop);
    await post("/checkout", await load());
    expect(shop.orders.submitted[0]!.total_cents).toBe(Number(total));
  });

  it.each([
    "jane@example.com,",
    "jane@example.com;",
    "jane@example.com>",
    "<jane@example.com>",
    "jane@shop..example.com",
    "jane@example.com.",
    "jane@-shop.example.com",
    "jane@localhost",
  ])("returns 422 and places no order for the email %s", async (email) => {
    const shop = setup();
    const { load, post } = browser(shop);
    const response = await post("/checkout", { ...(await load()), email });
    expect(response.status).toBe(422);
    expect(shop.orders.submitted).toHaveLength(0);
  });

  it("uses novalidate on checkout so French submissions reach server-rendered French errors", async () => {
    const shop = setup();
    const { jar, post } = browser(shop);
    const page = await (await shop.get("/fr/checkout", jar)).text();
    expect(page).toContain('<form class="primary stack" method="post" action="/fr/checkout" novalidate>');
    expect(page).toContain('id="name" name="name" type="text" autocomplete="name" value="" required');
    expect(page).toContain('id="email" name="email" type="email" autocomplete="email" value="" required');

    const bad = await post("/fr/checkout", {
      key: hidden(page, "key"),
      total: hidden(page, "total"),
      cart: hidden(page, "cart"),
      name: "",
      email: "",
      phone: "",
      fulfilment: "pickup",
      intent: "order",
    });
    const errorPage = await bad.text();
    expect(bad.status).toBe(422);
    expect(errorPage).toContain('class="errors" role="alert"');
    expect(errorPage).toContain("Entrez votre nom.");
    expect(errorPage).toContain('id="name-error"');
    expect(errorPage).toContain('id="email-error"');
  });
});
