import { describe, expect, it } from "vitest";
import { createStorefront } from "../src/index.ts";
import type { RejectionReason } from "../src/types.ts";
import { createOrders, createSource, isbn, store, titles } from "./fixtures.ts";
import { cookieOf, hidden, setup } from "./helpers.ts";

const cookie = `ep_cart=${isbn(1)}:1`;
const person = { name: "Pat Sample", email: "pat@example.com", phone: "", intent: "order" };

async function open(shop: ReturnType<typeof setup>, path = "/checkout") {
  const page = await (await shop.get(path, { cookie })).text();
  return { page, fields: { ...person, key: hidden(page, "key"), total: hidden(page, "total"), cart: hidden(page, "cart"), fulfilment: "pickup" } };
}

describe("checkout", () => {
  it("sends an empty cart back to the cart", async () => {
    const response = await setup().get("/checkout");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/cart");
  });

  it("submits a server-priced order, clears the cart and redirects", async () => {
    const shop = setup();
    const { fields } = await open(shop);
    const response = await shop.post("/checkout", { ...fields, price_cents: "1" }, { cookie });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/order-received?ref=NL-1001");
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(shop.orders.submitted).toHaveLength(1);
    expect(shop.orders.submitted[0]).toMatchObject({
      idempotency_key: fields.key,
      fulfilment: { method: "pickup" },
      total_cents: 2100,
      lines: [{ kind: "book", isbn13: isbn(1), quantity: 1, unit_price_cents: 2000, amount_cents: 2000 }],
    });
    expect(await (await shop.get("/order-received?ref=NL-1001")).text()).toContain("NL-1001");
    expect(await (await shop.get("/order-received?ref=Call+555-0100")).text()).not.toContain("555-0100");
  });

  it("re-renders with 422, linked errors, kept values and the same key", async () => {
    const shop = setup();
    const path = "/checkout?fulfilment=shipping&province=ON";
    const { fields } = await open(shop, path);
    const bad = { ...fields, fulfilment: "shipping", province: "ON", name: "Pat <Sample>", email: "nope", street: "", city: "Sampleton", postal_code: "12345" };
    const response = await shop.post("/checkout", bad, { cookie });
    const page = await response.text();
    expect(response.status).toBe(422);
    for (const field of ["email", "street", "postal_code"]) {
      expect(page).toContain(`href="#${field}"`);
      expect(page).toContain(`aria-invalid="true" aria-describedby="${field}-error"`);
      expect(page).toContain(`id="${field}-error"`);
    }
    expect(page).not.toContain('href="#city"');
    expect(page).toContain('value="Pat &lt;Sample&gt;"');
    expect(page).toContain('value="Sampleton"');
    expect(hidden(page, "key")).toBe(fields.key);
    expect(shop.orders.submitted).toHaveLength(0);
  });

  it("shows a new total instead of submitting when the province changes it", async () => {
    const shop = setup();
    const { fields } = await open(shop);
    const shipping = { ...fields, fulfilment: "shipping", province: "ON", street: "1 Test Street", city: "Sampleton", postal_code: "k1a0b1" };
    const first = await shop.post("/checkout", shipping, { cookie });
    const page = await first.text();
    expect(first.status).toBe(200);
    expect(page).toContain("The total is now $");
    expect(shop.orders.submitted).toHaveLength(0);
    const second = await shop.post("/checkout", { ...shipping, total: hidden(page, "total") }, { cookie });
    expect(second.status).toBe(303);
    expect(shop.orders.submitted[0]!.fulfilment).toEqual({
      method: "shipping",
      address: { street: "1 Test Street", city: "Sampleton", province: "ON", postal_code: "K1A 0B1" },
    });
    expect(shop.orders.submitted[0]!.idempotency_key).toBe(fields.key);
  });

  it("shows a new total instead of submitting when the price changed", async () => {
    const shop = setup();
    const { fields } = await open(shop);
    const dearer = createSource({ titles: titles.map((t) => ({ ...t, price_cents: t.price_cents + 500 })) });
    shop.source.getTitles = dearer.getTitles;
    const response = await shop.post("/checkout", fields, { cookie });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("The total is now $26.25");
    expect(shop.orders.submitted).toHaveLength(0);
  });

  it("updates the total without validating or ordering", async () => {
    const shop = setup();
    const { fields } = await open(shop);
    const response = await shop.post("/checkout", { ...fields, name: "", intent: "update" }, { cookie });
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain('class="errors"');
    expect(shop.orders.submitted).toHaveLength(0);
  });

  it("links to a hosted payment page without redirecting and keeps the cart", async () => {
    const shop = setup({ result: { status: "redirect", url: "https://pay.example.com/s/abc?x=1&y=2" } });
    const { fields } = await open(shop);
    const response = await shop.post("/checkout", fields, { cookie });
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    expect(cookieOf(response)).toBe(`ep_cart=k${fields.key}.${isbn(1)}:1`);
    expect(await response.text()).toContain('href="https://pay.example.com/s/abc?x=1&amp;y=2"');
  });

  it("never links a payment address that is not https", async () => {
    for (const url of ["javascript:alert(1)", "http://pay.example.com/", "/relative", "//pay.example.com"]) {
      const shop = setup({ result: { status: "redirect", url } });
      const { fields } = await open(shop);
      const response = await shop.post("/checkout", fields, { cookie });
      expect(response.status, url).toBe(502);
      expect(await response.text(), url).not.toContain("Continue to payment");
    }
  });

  it.each<RejectionReason>(["out_of_stock", "price_changed", "address_not_serviceable", "payment_unavailable", "other"])(
    "explains a %s rejection and keeps the key, so no second order can follow",
    async (reason) => {
      const shop = setup({ result: { status: "rejected", reason } });
      const { fields } = await open(shop);
      const response = await shop.post("/checkout", fields, { cookie });
      const page = await response.text();
      expect(response.status).toBe(409);
      expect(page).toContain('class="notice" role="alert"');
      expect(hidden(page, "key")).toBe(fields.key);
      expect(cookieOf(response)).toBe(`ep_cart=k${fields.key}.${isbn(1)}:1`);
    },
  );

  it("keeps the key when the order port throws, so a retry cannot duplicate", async () => {
    const shop = setup();
    const { fields } = await open(shop);
    shop.orders.port.submit = async () => Promise.reject(new Error("timeout"));
    const response = await shop.post("/checkout", fields, { cookie });
    expect(response.status).toBe(502);
    expect(hidden(await response.text(), "key")).toBe(fields.key);
  });

  it("uses the store's calendar date for the tax rule", async () => {
    // 2025-04-01 01:00 UTC is still March 31 in Halifax, when HST was 15%.
    const storefront = createStorefront({
      source: createSource(),
      orders: createOrders().port,
      now: () => new Date("2025-04-01T01:00:00Z"),
    });
    const response = await storefront.fetch(new Request("https://books.example.com/cart", { headers: { cookie } }));
    expect(await response.text()).toContain("15% less 10% book rebate");
  });
});

describe("checkout form", () => {
  it("places the order, not just updates the total, when Enter submits it", async () => {
    const { page } = await open(setup());
    const first = /<button[^>]*type="submit"[^>]*name="intent" value="(\w+)"/.exec(page);
    expect(first?.[1]).toBe("order");
  });
});

describe("found in review", () => {
  it("does not order different items that happen to cost the same", async () => {
    const same = titles.slice(0, 3).map((t) => ({ ...t, price_cents: 2000, tax_class: "book" as const, availability: { status: "in_stock" as const, quantity: 5 } }));
    const shop = setup({ titles: same });
    const { fields } = await open(shop);
    const swapped = { cookie: `ep_cart=${isbn(3)}:1` };
    const response = await shop.post("/checkout", fields, swapped);
    const page = await response.text();
    expect(response.status).toBe(200);
    expect(page).toContain("Your cart changed");
    expect(shop.orders.submitted).toHaveLength(0);
    const again = await shop.post("/checkout", { ...fields, cart: hidden(page, "cart") }, swapped);
    expect(again.status).toBe(303);
    expect(shop.orders.submitted[0]!.lines).toMatchObject([{ isbn13: isbn(3) }]);
  });

  it("accepts a lower-case province", async () => {
    const shop = setup();
    const { fields } = await open(shop, "/checkout?fulfilment=shipping&province=ON");
    const response = await shop.post("/checkout", { ...fields, fulfilment: "shipping", province: "on", street: "1 Test Street", city: "Sampleton", postal_code: "K1A 0B1" }, { cookie });
    expect(response.status).toBe(303);
  });

  it("keeps the shipping choice when the language changes", async () => {
    const { page } = await open(setup(), "/checkout?fulfilment=shipping&province=ON");
    expect(page).toContain('href="/fr/checkout?fulfilment=shipping&amp;province=ON"');
  });
});

describe("a store not registered for GST/HST", () => {
  const at = (province: "NS" | "BC") => ({
    store: { gst_hst_registered: false, address: { ...store.address, province } },
    titles: [{ ...titles[0]!, tax_class: "standard" as const }],
  });

  it("charges no tax in Nova Scotia and shows no tax row", async () => {
    const shop = setup(at("NS"));
    const { page, fields } = await open(shop);
    expect(page).not.toContain("HST");
    expect(fields.total).toBe("2000");
    expect(await (await shop.get(`/books/${isbn(1)}`)).text()).toContain("<small>no tax</small>");
  });

  it("charges only PST in British Columbia", async () => {
    const shop = setup(at("BC"));
    const { page, fields } = await open(shop);
    expect(page).toContain("<dt>PST 7%</dt>");
    expect(page).not.toContain("GST");
    expect(fields.total).toBe("2140");
    expect(await (await shop.get(`/books/${isbn(1)}`)).text()).toContain("plus tax (BC)");
  });

  it.each(["BC", "NS"] as const)("notes no tax on a book in %s, where only GST/HST would apply", async (province) => {
    const { store: over } = at(province);
    const book = async (registered: boolean) =>
      (await setup({ store: { ...over, gst_hst_registered: registered }, titles: [titles[0]!] }).get(`/books/${isbn(1)}`)).text();
    expect(await book(false)).toContain("<small>no tax</small>");
    expect(await book(true)).toContain(`plus tax (${province})`);
  });
});

describe("gift cards with shipping", () => {
  it("taxes only the gift card's share of shipping at the standard rate", async () => {
    const shop = setup({
      store: { shipping_rate_cents: 1000 },
      titles: [{ ...titles[0]!, price_cents: 10000 }],
    });
    const basket = { cookie: `ep_cart=${isbn(1)}:1.g2500:1` };
    const page = await (await shop.get("/checkout?fulfilment=shipping&province=ON", basket)).text();
    // $5.00 on the book, then 40 cents on the book's $8 of shipping and 26 on the card's $2.
    expect(hidden(page, "total")).toBe(String(10000 + 2500 + 1000 + 500 + 66));
  });
});

describe("a store that does not ship", () => {
  const off = { store: { features: { gift_cards: true, events: true, shipping: false } } };

  it.each([
    ["", "Pick up in store. Pay when you collect."],
    ["/fr", "Ramassage en librairie. Vous payez au moment de venir chercher votre commande."],
  ])("says pickup and unpaid at checkout and after ordering (%s)", async (prefix, line) => {
    const shop = setup(off);
    for (const path of ["/checkout", "/order-received?ref=NL-1001"]) {
      const page = await (await shop.get(`${prefix}${path}`, { cookie })).text();
      expect(page, path).toContain(line);
      expect(page, path).not.toMatch(/email you|vous écrirons/);
    }
  });
});

describe("an order placed earlier under the same key", () => {
  it("clears the cart and says later changes were not added", async () => {
    const shop = setup({ result: { status: "already_placed", reference: "NL-1000" } });
    const { fields } = await open(shop);
    const response = await shop.post("/checkout", fields, { cookie });
    expect(response.status).toBe(303);
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    const location = response.headers.get("location")!;
    const page = await (await shop.get(location)).text();
    expect(page).toContain("NL-1000");
    expect(page).toContain("Changes you made after that were not added.");
    expect(page).toContain('href="/fr/order-received?ref=NL-1000&amp;earlier=1"');
  });
});

describe("reloading checkout after a lost response", () => {
  /** A browser: keeps the latest cart cookie it received and resends the checkout page's hidden fields. */
  function browser(shop: ReturnType<typeof setup>, start: string) {
    const jar = { cookie: start };
    const keep = (response: Response) => {
      jar.cookie = cookieOf(response) || jar.cookie;
      return response;
    };
    const load = async () => {
      const page = await keep(await shop.get("/checkout", jar)).text();
      return { ...person, key: hidden(page, "key"), total: hidden(page, "total"), cart: hidden(page, "cart"), fulfilment: "pickup" };
    };
    return { jar, keep, load };
  }
  const keys = (shop: ReturnType<typeof setup>) => shop.orders.submitted.map((order) => order.idempotency_key);

  it("submits again under the same key", async () => {
    const shop = setup();
    const { jar, load } = browser(shop, cookie);
    const first = await load();
    await shop.post("/checkout", first, jar); // the answer never arrives
    const second = await load();
    expect(second.key).toBe(first.key);
    expect((await shop.post("/checkout", second, jar)).status).toBe(303);
    expect(keys(shop)).toEqual([first.key, first.key]);
  });

  it("keeps the key when the store caps the quantity in between", async () => {
    const shop = setup();
    const { jar, load } = browser(shop, `ep_cart=${isbn(1)}:2`);
    const first = await load();
    await shop.post("/checkout", first, jar);
    shop.source.getTitles = createSource({
      titles: titles.map((t) => ({ ...t, availability: { status: "in_stock" as const, quantity: 1 } })),
    }).getTitles;
    const second = await load();
    expect(jar.cookie).toBe(`ep_cart=k${first.key}.${isbn(1)}:1`);
    await shop.post("/checkout", second, jar);
    expect(keys(shop)).toEqual([first.key, first.key]);
  });

  it("uses a new key once the shopper adds a book", async () => {
    const shop = setup();
    const { jar, keep, load } = browser(shop, cookie);
    const first = await load();
    keep(await shop.post("/cart", { action: "add", item: isbn(3), quantity: "1" }, jar));
    expect((await load()).key).not.toBe(first.key);
  });

  it("remembers the key after a failed submit from a cart without one", async () => {
    const shop = setup();
    shop.orders.port.submit = async () => Promise.reject(new Error("timeout"));
    const { jar, keep, load } = browser(shop, cookie);
    const fields = { ...(await load()), key: "01234567-89ab-4cde-8f01-23456789abcd" };
    jar.cookie = cookie;
    expect(keep(await shop.post("/checkout", fields, jar)).status).toBe(502);
    expect((await load()).key).toBe(fields.key);
  });

  it("goes on with the cart's own key when an older page shows a cart that has changed", async () => {
    const shop = setup();
    const { jar, keep, load } = browser(shop, cookie);
    const old = await load();
    keep(await shop.post("/cart", { action: "add", item: isbn(3), quantity: "1" }, jar));
    const own = (await load()).key;
    const again = await (await shop.post("/checkout", old, jar)).text();
    expect(keys(shop)).toEqual([]);
    expect(own).not.toBe(old.key);
    expect(hidden(again, "key")).toBe(own);
  });

  it("does not replace the cookie's key with the one from an older page", async () => {
    const shop = setup({ result: { status: "rejected", reason: "other" } });
    const { load } = browser(shop, cookie);
    const fields = await load();
    const newer = { cookie: `ep_cart=k01234567-89ab-4cde-8f01-23456789abcd.${isbn(1)}:1` };
    const response = await shop.post("/checkout", fields, newer);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(keys(shop)).toEqual([fields.key]);
  });
});
