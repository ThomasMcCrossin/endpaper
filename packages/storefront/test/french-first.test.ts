import { describe, expect, it } from "vitest";
import { rootLocale } from "../src/pages/context.ts";
import { isbn, store } from "./fixtures.ts";
import { cookieOf, ORIGIN, setup } from "./helpers.ts";

const french = () => setup({ store: { default_locale: "fr-CA" } });
const BOOK = `/books/${isbn(1)}`;

describe("a French-first store with both languages", () => {
  it("serves French at the root and English under /en", async () => {
    const { get } = french();
    for (const path of ["/", BOOK, "/cart", "/search"]) {
      const body = await (await get(path)).text();
      expect(body, path).toContain('<html lang="fr-CA">');
      expect(body, path).toContain('<meta property="og:locale" content="fr_CA">');
      expect(body, path).toContain('lang="en-CA" hreflang="en-CA">English</a>');
    }
    expect(await (await get(BOOK)).text()).toContain("Ajouter au panier");
    for (const path of ["/en", `/en${BOOK}`, "/en/cart"]) {
      const body = await (await get(path)).text();
      expect(body, path).toContain('<html lang="en-CA">');
      expect(body, path).toContain('<meta property="og:locale" content="en_CA">');
      expect(body, path).toContain('lang="fr-CA" hreflang="fr-CA">Français</a>');
    }
    expect(await (await get(`/en${BOOK}`)).text()).toContain("Add to cart");
  });

  it("points canonical, hreflang, x-default and the switch link at the right pages", async () => {
    const { get } = french();
    for (const [path, canonical, other] of [
      [BOOK, BOOK, `<a href="/en${BOOK}" lang="en-CA"`],
      [`/en${BOOK}`, `/en${BOOK}`, `<a href="${BOOK}" lang="fr-CA"`],
    ] as const) {
      const body = await (await get(path)).text();
      expect(body).toContain(`<link rel="canonical" href="${ORIGIN}${canonical}">`);
      expect(body).toContain(`hreflang="fr-CA" href="${ORIGIN}${BOOK}"`);
      expect(body).toContain(`hreflang="en-CA" href="${ORIGIN}/en${BOOK}"`);
      expect(body).toContain(`hreflang="x-default" href="${ORIGIN}${BOOK}"`);
      expect(body).toContain(other);
    }
    expect(await (await get("/en")).text()).toContain('action="/en/search"');
    expect(await (await get("/")).text()).toContain('action="/search"');
  });

  it("lists the /en pages in robots and the sitemap", async () => {
    const { get } = french();
    const robots = await (await get("/robots.txt")).text();
    expect(robots).toContain("Disallow: /cart\n");
    expect(robots).toContain("Disallow: /en/checkout\n");
    expect(robots).not.toContain("/fr/");
    const xml = await (await get("/sitemap.xml")).text();
    expect(xml).toContain(`<loc>${ORIGIN}${BOOK}</loc>`);
    expect(xml).toContain(`<loc>${ORIGIN}/en${BOOK}</loc>`);
    expect(xml).toContain(`hreflang="x-default" href="${ORIGIN}/"`);
    expect(xml).not.toContain(`${ORIGIN}/fr`);
  });

  it("keeps cart posts and ISBN redirects in their language", async () => {
    const { get, post } = french();
    for (const prefix of ["", "/en"]) {
      const added = await post(`${prefix}/cart`, { action: "add", item: isbn(1) });
      expect(added.headers.get("location")).toBe(`${prefix}/cart?notice=added`);
      expect(cookieOf(added)).toContain(isbn(1));
      const found = await get(`${prefix}/search?q=${isbn(1)}`);
      expect(found.headers.get("location")).toBe(`${prefix}${BOOK}`);
    }
  });

  it("redirects the old /fr addresses, keeping the query", async () => {
    const { get, storefront } = french();
    for (const [from, to] of [
      ["/fr", "/"],
      ["/fr/", "/"],
      [`/fr${BOOK}`, BOOK],
      ["/fr/search?q=a&page=2", "/search?q=a&page=2"],
      ["/fr?x=1", "/?x=1"],
    ] as const) {
      const response = await get(from);
      expect(response.status, from).toBe(301);
      expect(response.headers.get("location"), from).toBe(to);
    }
    const head = await storefront.fetch(new Request(`${ORIGIN}/fr/cart`, { method: "HEAD" }));
    expect(head.headers.get("location")).toBe("/cart");
  });

  it("still takes a form posted from an old /fr page", async () => {
    const { post } = french();
    const added = await post("/fr/cart", { action: "add", item: isbn(1) });
    expect(added.status).toBe(303);
    expect(added.headers.get("location")).toBe("/cart?notice=added");
    const cookie = cookieOf(added);
    expect(cookie).toContain(isbn(1));
    const checkout = await post("/fr/checkout", { name: "Ada" }, { cookie });
    expect(checkout.status).toBe(422);
    const body = await checkout.text();
    expect(body).toContain('<html lang="fr-CA">');
    expect(body).toContain('value="Ada"');
  });

  it("never redirects off the site", async () => {
    const { get } = french();
    for (const path of ["/fr//evil.example", "/fr///evil.example", "/fr/\\evil.example"]) {
      const response = await get(path);
      expect(response.headers.get("location"), path).toBe("/evil.example");
    }
  });
});

describe("root language", () => {
  it("is the primary language when offered, else the first offered", () => {
    expect(rootLocale({ ...store, default_locale: "fr-CA" })).toBe("fr-CA");
    expect(rootLocale({ ...store, default_locale: "en-CA" })).toBe("en-CA");
    expect(rootLocale({ ...store, default_locale: "en-CA", locales: ["fr-CA"] })).toBe("fr-CA");
    expect(rootLocale({ ...store, default_locale: "fr-CA", locales: [] })).toBe("fr-CA");
  });

  it("leaves /en a 404 on an English-first store", async () => {
    const { get } = setup();
    expect((await get("/en")).status).toBe(404);
    expect((await get("/en/cart")).status).toBe(404);
  });
});
