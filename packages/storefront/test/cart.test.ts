import { describe, expect, it } from "vitest";
import { isbn, titles } from "./fixtures.ts";
import { maxQuantity } from "../src/pricing.ts";
import { cookieOf, ORIGIN, setup } from "./helpers.ts";

const add = (item: string, quantity = "1") => ({ action: "add", item, quantity });
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const keyed = (entries: string) => new RegExp(`^ep_cart=k${UUID}\\.${entries}$`);
const keyOf = (response: Response) => /^ep_cart=k([^.]+)\./.exec(cookieOf(response))?.[1];
const KEY = "01234567-89ab-4cde-8f01-23456789abcd";

describe("cart", () => {
  it("adds, updates and removes with 303 and a locked-down cookie", async () => {
    const { get, post } = setup();
    const added = await post("/cart", add(isbn(1), "2"));
    expect(added.status).toBe(303);
    expect(added.headers.get("location")).toBe("/cart?notice=added");
    expect(added.headers.get("set-cookie")).toMatch(
      new RegExp(`^ep_cart=k${UUID}\\.${isbn(1)}:2; Path=/; Max-Age=\\d+; HttpOnly; SameSite=Lax; Secure$`),
    );
    const updated = await post("/cart", { action: "update", item: isbn(1), quantity: "3" }, { cookie: cookieOf(added) });
    expect(cookieOf(updated)).toMatch(keyed(`${isbn(1)}:3`));
    expect(await (await get("/cart", { cookie: cookieOf(updated) })).text()).toContain("$60.00");
    const removed = await post("/cart", { action: "remove", item: isbn(1) }, { cookie: cookieOf(updated) });
    expect(removed.headers.get("set-cookie")).toContain("ep_cart=; Path=/; Max-Age=0");
  });

  it("caps a quantity at stock and says so", async () => {
    const { get, post } = setup();
    const added = await post("/fr/cart", add(isbn(2), "50"));
    expect(added.headers.get("location")).toBe("/fr/cart?notice=capped");
    expect(cookieOf(added)).toMatch(keyed(`${isbn(2)}:2`));
    const stale = await get("/cart", { cookie: `ep_cart=${isbn(2)}:9` });
    expect(await stale.text()).toContain("We lowered a quantity");
    expect(cookieOf(stale)).toBe(`ep_cart=${isbn(2)}:2`);
  });

  it("refuses unavailable books and gift cards the store does not sell", async () => {
    const { post } = setup();
    for (const item of [isbn(8), isbn(999), "g123"]) {
      const response = await post("/cart", add(item));
      expect(response.headers.get("location")).toBe("/cart?notice=unavailable");
      expect(cookieOf(response)).toBe("ep_cart=");
    }
  });

  it("turns a tampered or oversized cookie into an empty or trimmed cart", async () => {
    const { get } = setup();
    for (const cookie of [
      "ep_cart=%%%<script>",
      `ep_cart=${isbn(1)}:0`,
      `ep_cart=${isbn(1)}:-4`,
      "ep_cart=" + `${isbn(1)}:1.`.repeat(200),
    ]) {
      const response = await get("/cart", { cookie });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("Your cart is empty.");
    }
    const mixed = await get("/cart", { cookie: `ep_cart=junk.${isbn(1)}:1.g999:1.${isbn(999)}:2` });
    expect(await mixed.text()).toContain("$20.00");
    expect(cookieOf(mixed)).toBe(`ep_cart=${isbn(1)}:1`);
  });

  it("holds at most 30 different items", async () => {
    const many = Array.from({ length: 31 }, (_, i) => ({ ...titles[0]!, isbn13: isbn(100 + i) }));
    const { post } = setup({ titles: many });
    const cookie = `ep_cart=${many.slice(0, 30).map((t) => `${t.isbn13}:1`).join(".")}`;
    const response = await post("/cart", add(many[30]!.isbn13), { cookie });
    expect(response.headers.get("location")).toBe("/cart?notice=full");
  });

  it("rejects cross-site, non-form and oversized posts", async () => {
    const { storefront } = setup();
    const send = (headers: Record<string, string>, body = `action=add&item=${isbn(1)}`) =>
      storefront.fetch(new Request(`${ORIGIN}/cart`, { method: "POST", headers, body }));
    const form = { "content-type": "application/x-www-form-urlencoded" };
    const cases: [Record<string, string>, number][] = [
      [{ ...form, "sec-fetch-site": "cross-site" }, 403],
      [{ ...form, "sec-fetch-site": "same-site" }, 403],
      [{ ...form, origin: "https://evil.example.com" }, 403],
      [{ ...form, origin: "null" }, 403],
      [form, 403],
      [{ ...form, origin: ORIGIN }, 303],
      [{ "content-type": "application/json", origin: ORIGIN }, 415],
    ];
    for (const [headers, status] of cases) {
      const response = await send(headers);
      expect(response.status, JSON.stringify(headers)).toBe(status);
      if (status !== 303) expect(response.headers.get("set-cookie")).toBeNull();
    }
    expect((await send({ ...form, origin: ORIGIN }, "a=" + "x".repeat(9000))).status).toBe(413);
  });
});

describe("tax on the cart", () => {
  const text = async (path: string, cookie: string, store = {}) =>
    (await (await setup({ store }).get(path, { cookie })).text())
      .replace(/<[^>]+>/g, " ")
      .replace(/[ \n]+/g, " ");
  const one = `ep_cart=${isbn(1)}:1`;

  it("shows the net rebated rate for books", async () => {
    const body = await text("/cart", one);
    expect(body).toContain("HST 5% 14% less 9% book rebate $1.00");
    expect(body).toContain("Total $21.00");
  });

  it("recomputes for a shipping province and names Quebec taxes in French", async () => {
    const body = await text("/fr/cart?fulfilment=shipping&province=QC", one);
    expect(body).toContain("TPS 5\u00a0%");
    expect(body).not.toContain("TVQ");
    expect(body).toMatch(/Total 33,60/);
    const card = await text("/fr/cart?fulfilment=shipping&province=QC", `${one}.g2500:1`);
    expect(card).toContain("TVQ 9,975\u00a0%");
  });

  it("taxes a gift card's share of shipping as standard, and the book's share as the book", async () => {
    const path = "/cart?fulfilment=shipping&province=ON";
    expect(await text(path, one)).not.toContain("HST 13%");
    const mixed = await text(path, `${one}.g2500:1`);
    expect(mixed).toContain("HST 13% $0.87");
    expect(mixed).toContain("HST 5% 13% less 8% book rebate $1.27");
    expect(mixed).toContain("Total $59.14");
  });

  it("ignores a shipping request when the store does not ship", async () => {
    const body = await text("/cart?fulfilment=shipping&province=ON", one, {
      features: { gift_cards: true, events: true, shipping: false },
    });
    expect(body).toContain("Total $21.00");
    expect(body).not.toContain("Ship to me");
  });

  it("shows a plus-tax note with the store's province on list and product pages", async () => {
    expect(await text("/", "")).toContain("$20.00 plus tax (NS)");
    expect(await text(`/fr/books/${isbn(1)}`, "")).toContain("taxes en sus (NS)");
  });
});

describe("cart, found in review", () => {
  const cookie = `ep_cart=${isbn(1)}:2`;

  it("keeps the shipping estimate after a line changes", async () => {
    const { get, post } = setup();
    const page = await (await get("/cart?fulfilment=shipping&province=BC", { cookie })).text();
    expect(page).toContain('name="province" value="BC"');
    const response = await post("/cart", { action: "remove", item: isbn(1), fulfilment: "shipping", province: "BC" }, { cookie });
    expect(response.headers.get("location")).toBe("/cart?notice=removed&fulfilment=shipping&province=BC");
  });

  it("leaves the line alone when the quantity is blank", async () => {
    const response = await setup().post("/cart", { action: "update", item: isbn(1), quantity: "" }, { cookie });
    expect(cookieOf(response)).toBe(cookie);
  });

  it("gives pages that must not be indexed no canonical or language alternates", async () => {
    const { get } = setup();
    for (const path of ["/cart", "/search?q=lantern&page=2"]) {
      const page = await (await get(path)).text();
      expect(page).toContain('content="noindex"');
      expect(page).not.toMatch(/rel="(canonical|alternate)"|og:url/);
    }
  });
});

describe("cart controls", () => {
  it("never reload the page on a change, only through the Update buttons", async () => {
    const page = await (await setup().get("/cart?fulfilment=shipping", { cookie: `ep_cart=${isbn(1)}:1` })).text();
    expect(page).not.toContain("data-autosubmit");
    expect(page).toContain(">Update</button>");
    expect(page).toContain(">Update total</button>");
  });
});

describe("the order key kept with the cart", () => {
  const cookie = `ep_cart=k${KEY}.${isbn(1)}:2`;

  it("is replaced when the shopper changes the items or quantities", async () => {
    const { post } = setup();
    for (const fields of [
      add(isbn(3)),
      add(isbn(1)),
      add("g2500"),
      { action: "update", item: isbn(1), quantity: "1" },
    ]) {
      const response = await post("/cart", fields, { cookie });
      expect(keyOf(response), JSON.stringify(fields)).toMatch(new RegExp(`^${UUID}$`));
      expect(keyOf(response), JSON.stringify(fields)).not.toBe(KEY);
    }
    const two = `${cookie}.g2500:1`;
    const removed = await post("/cart", { action: "remove", item: "g2500" }, { cookie: two });
    expect(keyOf(removed)).toMatch(new RegExp(`^${UUID}$`));
    expect(keyOf(removed)).not.toBe(KEY);
  });

  it("is kept when the post leaves the items and quantities as they were", async () => {
    const { post } = setup();
    for (const fields of [
      { action: "update", item: isbn(1), quantity: "" },
      { action: "update", item: isbn(1), quantity: "2" },
      { action: "remove", item: isbn(3) },
      add(isbn(8)),
      add("g123"),
      add("junk"),
    ]) {
      expect(cookieOf(await post("/cart", fields, { cookie })), JSON.stringify(fields)).toBe(cookie);
    }
  });

  it("is kept when the store caps a quantity or drops a title", async () => {
    const { get, post } = setup();
    const high = `ep_cart=k${KEY}.${isbn(2)}:9`;
    const capped = `ep_cart=k${KEY}.${isbn(2)}:2`;
    expect(cookieOf(await get("/cart", { cookie: high }))).toBe(capped);
    for (const fields of [add(isbn(2)), { action: "update", item: isbn(2), quantity: "9" }]) {
      expect(cookieOf(await post("/cart", fields, { cookie: high })), fields.action).toBe(capped);
    }
    const gone = `${cookie}.${isbn(8)}:1`;
    expect(cookieOf(await get("/cart", { cookie: gone }))).toBe(cookie);
    expect(cookieOf(await post("/cart", add(isbn(8)), { cookie: gone }))).toBe(cookie);
  });

  it("is ignored when it has been tampered with", async () => {
    const { get } = setup();
    for (const bad of ["kjunk", `k${KEY.toUpperCase()}`, `k${KEY}0`, `k<script>`]) {
      const tampered = { cookie: `ep_cart=${bad}.${isbn(1)}:1` };
      const response = await get("/checkout", tampered);
      const key = keyOf(response);
      expect(key, bad).toMatch(new RegExp(`^${UUID}$`));
      expect(cookieOf(response), bad).toBe(`ep_cart=k${key}.${isbn(1)}:1`);
      expect(await response.text(), bad).toContain(`name="key" value="${key}"`);
    }
  });

  it("fits beside the longest cart", async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ ...titles[0]!, isbn13: isbn(100 + i) }));
    const { get } = setup({ titles: many });
    const entries = many.map((t) => `${t.isbn13}:99`).join(".");
    const capped = many.map((t) => `${t.isbn13}:${maxQuantity(t)}`).join(".");
    const first = await get("/cart", { cookie: `ep_cart=k${KEY}.${entries}` });
    expect(cookieOf(first)).toBe(`ep_cart=k${KEY}.${capped}`);
    const full = `ep_cart=k${KEY}.${entries}`;
    expect(full.length - "ep_cart=".length).toBeLessThan(1024);
    const again = await get("/checkout", { cookie: cookieOf(first) });
    expect(again.headers.get("set-cookie")).toBeNull();
    expect(await again.text()).toContain(`name="key" value="${KEY}"`);
  });
});
