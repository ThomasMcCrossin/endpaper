import { describe, expect, it } from "vitest";
import { cookieOf, FORM, isbn, ORIGIN, setup, titles } from "./fixtures.ts";

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const KEY = "01234567-89ab-4cde-8f01-23456789abcd";
const add = (item: string, quantity = "1") => ({ action: "add", item, quantity });
/** The page as a shopper reads it. */
const words = (page: string) => page.replace(/<[^>]+>/g, " ").replace(/[ \n]+/g, " ");

describe("cart", () => {
  it("adds, updates and removes a book, keeping the cart in a locked-down cookie", async () => {
    const { post } = setup();
    const added = await post("/cart", add(isbn(1), "2"));
    expect(added.status).toBe(303);
    expect(added.headers.get("location")).toBe("/cart?notice=added");
    expect(added.headers.get("set-cookie")).toMatch(
      new RegExp(`^ep_cart=k${UUID}\\.9780000000019:2; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax; Secure$`),
    );
    const change = { action: "update", item: isbn(1), quantity: "3" };
    const updated = await post("/cart", change, { cookie: cookieOf(added) });
    expect(cookieOf(updated)).toMatch(/\.9780000000019:3$/);
    const removed = await post("/cart", { action: "remove", item: isbn(1) }, { cookie: cookieOf(updated) });
    expect(removed.headers.get("set-cookie")).toContain("ep_cart=; Path=/; Max-Age=0");
  });

  it("caps a quantity at the stock on hand and refuses what cannot be sold", async () => {
    const { get, post } = setup();
    const added = await post("/cart", add(isbn(2), "50"));
    expect(added.headers.get("location")).toBe("/cart?notice=capped");
    expect(cookieOf(added)).toMatch(/\.9780000000026:2$/);
    const stale = await get("/cart", { cookie: `ep_cart=${isbn(2)}:9` });
    expect(await stale.text()).toContain("We lowered a quantity");
    expect(cookieOf(stale)).toBe("ep_cart=9780000000026:2");
    for (const item of [isbn(8), isbn(999), "g123"]) {
      const response = await post("/cart", add(item));
      expect(response.headers.get("location"), item).toBe("/cart?notice=unavailable");
      expect(cookieOf(response), item).toBe("ep_cart=");
    }
  });

  it("reads a tampered or oversized cookie as an empty or trimmed cart", async () => {
    const { get, text } = setup();
    for (const cookie of ["ep_cart=%%%<script>", `ep_cart=${isbn(1)}:-4`, `ep_cart=${`${isbn(1)}:1.`.repeat(80)}`]) {
      expect(await text("/cart", cookie), cookie).toContain("Your cart is empty.");
    }
    const mixed = await get("/cart", { cookie: `ep_cart=junk.${isbn(1)}:1.g999:1.${isbn(999)}:2` });
    expect(await mixed.text()).toContain("$20.00");
    expect(cookieOf(mixed)).toBe("ep_cart=9780000000019:1");
    const forged = await get("/checkout", { cookie: `ep_cart=kforged.${isbn(1)}:1` });
    expect(cookieOf(forged)).toMatch(new RegExp(`^ep_cart=k${UUID}\\.9780000000019:1$`));
  });

  it("holds 30 different items with their order key, and no more", async () => {
    const many = Array.from({ length: 31 }, (_, i) => ({ ...titles[0]!, isbn13: isbn(100 + i) }));
    const shop = setup({ titles: many });
    const entries = many.map((t) => `${t.isbn13}:1`);
    const full = `ep_cart=k${KEY}.${entries.slice(0, 30).join(".")}`;
    expect((await shop.text("/cart", full)).match(/name="action" value="remove"/g)).toHaveLength(30);
    const extra = await shop.post("/cart", add(many[30]!.isbn13), { cookie: full });
    expect(extra.headers.get("location")).toBe("/cart?notice=full");
    expect(cookieOf(extra)).toBe(full);
    const forged = await shop.text("/cart", `ep_cart=${entries.join(".")}`);
    expect(forged.match(/name="action" value="remove"/g)).toHaveLength(30);
  });

  it("refuses cross-site, non-form and oversized posts", async () => {
    const { send } = setup();
    const form = { ...FORM, "sec-fetch-site": "same-origin" };
    const body = `action=add&item=${isbn(1)}`;
    const huge = `${body}&x=${"x".repeat(9000)}`;
    const cases: [string, Record<string, string>, string, number][] = [
      ["/cart", { ...FORM, "sec-fetch-site": "cross-site" }, body, 403],
      ["/cart", { ...FORM, "sec-fetch-site": "same-site" }, body, 403],
      ["/cart", { ...FORM, origin: "https://evil.example.com" }, body, 403],
      ["/cart", FORM, body, 403],
      ["/checkout", { ...FORM, "sec-fetch-site": "cross-site" }, body, 403],
      ["/cart", { "content-type": "text/plain", origin: ORIGIN }, body, 415],
      ["/cart", { ...form, "content-length": "9000" }, body, 413],
      ["/cart", form, huge, 413],
      ["/cart", { ...FORM, origin: ORIGIN }, body, 303],
    ];
    for (const [path, headers, sent, status] of cases) {
      const response = await send(path, { method: "POST", headers, body: sent });
      expect(response.status, `${path} ${JSON.stringify(headers)}`).toBe(status);
      if (status !== 303) expect(response.headers.get("set-cookie")).toBeNull();
    }
  });
});

describe("tax on the cart", () => {
  const book = `ep_cart=${isbn(1)}:1`;

  it("charges the store's rebated rate on a book, and shipping only when the store ships", async () => {
    const { text } = setup();
    // The form keeps the last shipping province even once pickup is chosen.
    const local = words(await text("/cart?fulfilment=pickup&province=ON", book));
    expect(local).toContain("HST 5% 14% less 9% book rebate $1.00");
    expect(local).toContain("Total $21.00");
    const shipped = words(await text("/cart?fulfilment=shipping&province=QC", book));
    expect(shipped).toContain("GST 5% $1.60");
    expect(shipped).toContain("Total $33.60");

    const shop = setup({ store: { features: { gift_cards: true, events: true, shipping: false } } });
    const page = words(await shop.text("/cart?fulfilment=shipping&province=ON", book));
    expect(page).toContain("Total $21.00");
    expect(page).not.toContain("Ship to me");
  });

  it("splits shipping so a gift card's share is taxed as standard and a book's share as the book", async () => {
    const page = words(await setup().text("/cart?fulfilment=shipping&province=ON", `${book}.g2500:1`));
    expect(page).toContain("HST 13% $0.87");
    expect(page).toContain("HST 5% 13% less 8% book rebate $1.27");
    expect(page).toContain("Total $59.14");
  });
});

describe("the order key kept with the cart", () => {
  const cookie = `ep_cart=k${KEY}.${isbn(1)}:2`;
  const keyOf = (response: Response) => /^ep_cart=k([^.]+)\./.exec(cookieOf(response))?.[1];

  it("is replaced when the shopper changes the cart", async () => {
    const { post } = setup();
    for (const fields of [add(isbn(3)), add(isbn(1)), { action: "update", item: isbn(1), quantity: "1" }]) {
      const key = keyOf(await post("/cart", fields, { cookie }));
      expect(key, fields.action).toMatch(new RegExp(`^${UUID}$`));
      expect(key, fields.action).not.toBe(KEY);
    }
    const removed = await post("/cart", { action: "remove", item: "g2500" }, { cookie: `${cookie}.g2500:1` });
    expect(keyOf(removed)).toMatch(new RegExp(`^${UUID}$`));
    expect(keyOf(removed)).not.toBe(KEY);
  });

  it("is kept when nothing the shopper chose changes, even if the store caps or drops an item", async () => {
    const { get, post } = setup();
    for (const fields of [
      { action: "update", item: isbn(1), quantity: "" },
      { action: "update", item: isbn(1), quantity: "2" },
      { action: "remove", item: isbn(3) },
      add(isbn(8)),
    ]) {
      expect(cookieOf(await post("/cart", fields, { cookie })), JSON.stringify(fields)).toBe(cookie);
    }
    const high = `ep_cart=k${KEY}.${isbn(2)}:9`;
    const capped = `ep_cart=k${KEY}.${isbn(2)}:2`;
    expect(cookieOf(await get("/cart", { cookie: high }))).toBe(capped);
    expect(cookieOf(await post("/cart", add(isbn(2)), { cookie: high }))).toBe(capped);
    expect(cookieOf(await get("/cart", { cookie: `${cookie}.${isbn(8)}:1` }))).toBe(cookie);
  });
});
