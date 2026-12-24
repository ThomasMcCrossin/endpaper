import { describe, expect, it, vi } from "vitest";
import { cookieOf, isbn, ORIGIN, setup, titles } from "./fixtures.ts";

const BOOK = "/books/9780000000019";
const EVENT = "/events/winter-reading-night";
const CATALOGUE = ["/", "/search", BOOK, "/events", EVENT, "/gift-cards"];
const PRIVATE = ["/cart", "/checkout", "/order-received"];
const cookie = `ep_cart=${isbn(1)}:1`;

/** WCAG contrast between two "#rrggbb" colours. */
function contrast(a: string, b: string): number {
  const luminance = (colour: string) =>
    [1, 3, 5].reduce((sum, at, i) => {
      const c = Number.parseInt(colour.slice(at, at + 2), 16) / 255;
      const linear = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      return sum + linear * [0.2126, 0.7152, 0.0722][i]!;
    }, 0.05);
  const [x, y] = [luminance(a), luminance(b)];
  return Math.max(x, y) / Math.min(x, y);
}

async function themeRule(accent: string): Promise<string> {
  const shop = setup({ store: { brand: { accent } } });
  const href = /href="(\/assets\/app\.[0-9a-f]{16}\.css)"/.exec(await shop.text("/"))![1]!;
  return shop.text(href);
}

describe("hostile and broken catalogue data", () => {
  it("keeps hostile text inert in markup and JSON-LD", async () => {
    const evil = `</script><img src=x onerror="alert('x')">&`;
    const shop = setup({ titles: [{ ...titles[0]!, title: evil, description: evil, publisher: evil }] });
    for (const path of ["/", BOOK, `/search?q=${encodeURIComponent('"><img src=x>')}`]) {
      const page = await shop.text(path);
      expect(page, path).not.toContain("<img src=x");
      expect(page, path).not.toContain('onerror="');
    }
    const block = /<script type="application\/ld\+json">(.*?)<\/script>/s.exec(await shop.text(BOOK))![1]!;
    expect(JSON.parse(block).name).toBe(evil);
  });

  it("shows only https or same-origin images", async () => {
    const urls = [
      "https://img.example.com/a.jpg", "/covers/a.svg", "http://x.example.com/a.jpg", "javascript:alert(1)",
      "data:image/png;base64,AA", "//x.example.com/a.jpg", "/\\x.example.com", "/\t/x.example.com",
    ];
    const books = urls.map((url, i) => ({ ...titles[i]!, cover: { url, width: 4, height: 6 } }));
    const logo = { url: "javascript:alert(1)", width: 4, height: 6 };
    const page = await setup({ titles: books, store: { brand: { accent: "#2f5d50", logo } } }).text("/");
    const shown = [...page.matchAll(/<img src="([^"]*)"/g)].map((m) => m[1]);
    expect(shown).toEqual(["https://img.example.com/a.jpg", "/covers/a.svg"]);
    expect(page).not.toContain("javascript:");
  });

  it("keeps text readable on any accent colour and a bad one out of the CSS", async () => {
    for (const accent of ["#2f5d50", "#ffee00", "#000", "#fff", "#777777", "#0000ff"]) {
      const css = await themeRule(accent);
      const [, fill, on, light, dark] =
        /--accent:(#\w{6});--on-accent:(#\w{6});--accent-text:light-dark\((#\w{6}),(#\w{6})\)/.exec(css)!;
      expect(contrast(fill!, on!), accent).toBeGreaterThanOrEqual(4.5);
      // About the page backgrounds: warm white and warm near-black.
      expect(contrast(light!, "#faf8f2"), accent).toBeGreaterThanOrEqual(4.5);
      expect(contrast(dark!, "#161311"), accent).toBeGreaterThanOrEqual(4.5);
    }
    const css = await themeRule("red}body{display:none");
    expect(css).not.toContain("red}body");
    expect(css).toContain("--accent:#2f5d50;");
  });

  it("prints nothing stray for blank store details", async () => {
    const address = { street: "", city: "", province: "NS" as const, postal_code: "" };
    const blank = { address, phone: "", hours: [], tagline: { "en-CA": "" } };
    const shop = setup({ store: blank });
    const event = await shop.text(EVENT);
    expect(event).toContain("<dt>Where</dt><dd>Northern Leaf Books</dd>");
    expect(event).toContain('"address":"NS"');
    const page = await shop.text("/");
    expect(page).toContain("<address>NS\n<a href=\"mailto:");
    expect(page).not.toContain("tel:");
    expect(page).not.toContain('class="hours"');
    expect(page).toContain("<title>Northern Leaf Books</title>");
    expect(page).not.toMatch(/"telephone"|"streetAddress"|"addressLocality"|"postalCode"/);
  });
});

describe("languages", () => {
  const link = (lang: string, path: string) => `<link rel="alternate" hreflang="${lang}" href="${ORIGIN}${path}">`;

  it("answers every page in both languages with its lang, canonical and alternates", async () => {
    const shop = setup();
    for (const path of [...CATALOGUE, ...PRIVATE]) {
      const french = path === "/" ? "/fr" : `/fr${path}`;
      for (const [target, lang] of [[path, "en-CA"], [french, "fr-CA"]] as const) {
        const response = await shop.get(target, { cookie });
        const page = await response.text();
        expect(response.status, target).toBe(200);
        expect(page, target).toContain(`<html lang="${lang}">`);
        if (path === "/search" || PRIVATE.includes(path)) {
          expect(page, target).not.toMatch(/rel="(canonical|alternate)"/);
        } else {
          expect(page, target).toContain(`<link rel="canonical" href="${ORIGIN}${target}">`);
          expect(page, target).toContain(link("en-CA", path));
          expect(page, target).toContain(link("fr-CA", french));
          expect(page, target).toContain(link("x-default", path));
        }
      }
    }
    const french = await shop.text(`/fr${BOOK}`);
    expect(french).toContain("Ajouter au panier");
    expect(french).toMatch(/20,00\s\$/u);
    expect(french).toContain(`<a href="${BOOK}" lang="en-CA"`);
  });

  it("serves a French-first store in French at the root and English under /en", async () => {
    const shop = setup({ store: { default_locale: "fr-CA" } });
    const root = await shop.text(BOOK);
    expect(root).toContain('<html lang="fr-CA">');
    expect(root).toContain(link("x-default", BOOK));
    expect(root).toContain(`<a href="/en${BOOK}" lang="en-CA"`);
    expect(await shop.text(`/en${BOOK}`)).toContain('<html lang="en-CA">');
    const added = await shop.post("/en/cart", { action: "add", item: isbn(1) });
    expect(added.headers.get("location")).toBe("/en/cart?notice=added");
    expect(await shop.text("/robots.txt")).toContain("Disallow: /en/checkout\n");
    expect(await shop.text("/sitemap.xml")).toContain(`<loc>${ORIGIN}/en${BOOK}</loc>`);
    expect((await setup().get("/en")).status).toBe(404);
  });

  it("redirects old /fr addresses on a French-first store, never off the site", async () => {
    const shop = setup({ store: { default_locale: "fr-CA" } });
    for (const [from, to] of [
      ["/fr", "/"],
      ["/fr/search?q=a&page=2", "/search?q=a&page=2"],
      ["/fr//evil.example", "/evil.example"],
      ["/fr/\\evil.example", "/evil.example"],
    ] as const) {
      const response = await shop.get(from);
      expect(response.status, from).toBe(301);
      expect(response.headers.get("location"), from).toBe(to);
    }
    const posted = await shop.post("/fr/cart", { action: "add", item: isbn(1) });
    expect(posted.headers.get("location")).toBe("/cart?notice=added");
    expect(cookieOf(posted)).toContain(isbn(1));
  });
});

describe("requests", () => {
  it("answers unknown pages with 404, wrong methods with 405 and HEAD without a body", async () => {
    const off = { gift_cards: false, events: false, shipping: false };
    const shop = setup({ store: { locales: ["en-CA"], features: off } });
    for (const path of ["/nope", "/fr", "/gift-cards", "/events", EVENT, "/books/9780000009999", "/books/a/b"]) {
      const response = await shop.get(path);
      expect(response.status, path).toBe(404);
      expect(await response.text(), path).toContain("<h1>Page not found</h1>");
    }
    const { send } = setup();
    for (const [path, method, allow] of [
      ["/", "POST", "GET, HEAD"],
      ["/cart", "DELETE", "GET, HEAD, POST"],
      ["/robots.txt", "POST", "GET, HEAD"],
    ] as const) {
      const response = await send(path, { method });
      expect(response.status, path).toBe(405);
      expect(response.headers.get("allow"), path).toBe(allow);
    }
    const head = await send("/", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("etag")).toBeTruthy();
    expect(await head.text()).toBe("");
  });

  it("answers a source failure with a 500 that gives away nothing", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const shop = setup();
    shop.source.getStore = async () => Promise.reject(new Error("secret detail"));
    const response = await shop.get("/");
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("secret detail");
    log.mockRestore();
  });

  it("sends security headers on pages, errors and redirects", async () => {
    const shop = setup();
    for (const path of ["/", "/cart", "/nope", "/checkout"]) {
      const { headers } = await shop.get(path);
      expect(headers.get("content-security-policy")).toBe(
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' https:; " +
          "form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      );
      expect(headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
      expect(headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  it("caches catalogue pages publicly with an ETag, and never cart, checkout or order pages", async () => {
    const shop = setup();
    for (const path of CATALOGUE) {
      const response = await shop.get(path);
      expect(response.headers.get("cache-control"), path).toMatch(/^public, .*s-maxage=300/);
      const shopper = await shop.get(path, { cookie });
      expect(shopper.headers.get("set-cookie"), path).toBeNull();
      expect(await shopper.text(), path).toBe(await response.text());
      const again = await shop.get(path, { "if-none-match": response.headers.get("etag")! });
      expect(again.status, path).toBe(304);
      expect((await shop.get(path, { "if-none-match": 'W/"other"' })).status, path).toBe(200);
    }
    const responses = [
      ...(await Promise.all(PRIVATE.map((path) => shop.get(path, { cookie })))),
      await shop.post("/cart", { action: "add", item: isbn(1) }),
    ];
    for (const response of responses) expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("redirects an ISBN-10 or hyphenated ISBN to the ISBN-13 page", async () => {
    const shop = setup();
    for (const input of ["0000000019", "978-0-00000-001-9"]) {
      const byPath = await shop.get(`/fr/books/${input}`);
      expect(byPath.status).toBe(301);
      expect(byPath.headers.get("location")).toBe(`/fr${BOOK}`);
      const bySearch = await shop.get(`/search?q=${input}`);
      expect(bySearch.status).toBe(302);
      expect(bySearch.headers.get("location")).toBe(BOOK);
    }
  });

  it("keeps search out of indexes and bounds the query and page number", async () => {
    const shop = setup();
    const search = vi.spyOn(shop.source, "searchTitles");
    const page = await shop.text(`/search?page=9999999&q=${"a".repeat(500)}`);
    expect(page).toContain('<meta name="robots" content="noindex">');
    expect(search).toHaveBeenLastCalledWith({ query: "a".repeat(100), page: 50, page_size: 24 });
    await shop.get("/search?page=-3");
    expect(search).toHaveBeenLastCalledWith({ query: "", page: 1, page_size: 24 });
  });

  it("lists public pages in the sitemap and keeps private ones out of robots", async () => {
    const shop = setup();
    const entries = vi.spyOn(shop.source, "listSitemapEntries");
    const xml = await shop.text("/sitemap.xml");
    expect(entries).toHaveBeenCalledWith({ limit: 5000 });
    expect(xml).toContain(`<loc>${ORIGIN}${BOOK}</loc>`);
    expect(xml).toContain(`<loc>${ORIGIN}/fr${EVENT}</loc>`);
    expect(xml).not.toMatch(/\/(search|cart|checkout)/);
    const robots = await shop.text("/robots.txt");
    for (const path of PRIVATE) {
      expect(robots).toContain(`Disallow: ${path}\n`);
      expect(robots).toContain(`Disallow: /fr${path}\n`);
    }
    expect(robots).toContain(`Sitemap: ${ORIGIN}/sitemap.xml`);
  });
});
