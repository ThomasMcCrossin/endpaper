import { describe, expect, it, vi } from "vitest";
import { createStorefront } from "../src/index.ts";
import { startDevServer } from "../dev/server.ts";
import { createOrders, createSource, isbn, NOW } from "./fixtures.ts";
import { ORIGIN, setup } from "./helpers.ts";

const PAGES = ["/", "/search", `/books/${isbn(1)}`, "/events", "/events/winter-reading-night", "/gift-cards"];

describe("routes", () => {
  it("serves every page in both languages with one h1 and the right lang", async () => {
    const { get } = setup();
    for (const path of [...PAGES, "/cart", "/order-received"]) {
      for (const [prefix, lang] of [["", "en-CA"], ["/fr", "fr-CA"]] as const) {
        const target = prefix && path === "/" ? "/fr" : `${prefix}${path}`;
        const response = await get(target);
        const body = await response.text();
        expect(response.status, target).toBe(200);
        expect(body, target).toContain(`<html lang="${lang}">`);
        expect(body.match(/<h1[\s>]/g), target).toHaveLength(1);
      }
    }
  });

  it("sends security headers on pages, errors and redirects", async () => {
    const { get } = setup();
    for (const path of ["/", "/cart", "/nope", "/checkout"]) {
      const response = await get(path);
      const csp = response.headers.get("content-security-policy")!;
      for (const rule of [
        "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' https:",
        "form-action 'self'", "frame-ancestors 'none'", "base-uri 'none'",
      ]) expect(csp).toContain(rule);
      expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  it("answers HEAD like GET without a body", async () => {
    const { storefront } = setup();
    const response = await storefront.fetch(new Request(`${ORIGIN}/`, { method: "HEAD" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBeTruthy();
    expect(await response.text()).toBe("");
  });

  it("answers wrong methods with 405 and Allow", async () => {
    const { storefront } = setup();
    for (const [path, method, allow] of [
      ["/", "POST", "GET, HEAD"],
      ["/cart", "DELETE", "GET, HEAD, POST"],
      ["/fr/checkout", "PUT", "GET, HEAD, POST"],
      ["/robots.txt", "POST", "GET, HEAD"],
    ] as const) {
      const response = await storefront.fetch(new Request(`${ORIGIN}${path}`, { method }));
      expect(response.status, path).toBe(405);
      expect(response.headers.get("allow"), path).toBe(allow);
    }
  });

  it("gives unknown and disabled pages a real 404", async () => {
    const { get } = setup({
      store: { locales: ["en-CA"], features: { gift_cards: false, events: false, shipping: false } },
    });
    for (const path of [
      "/nope", "/fr", "/fr/cart", "/gift-cards", "/events", "/events/winter-reading-night",
      `/books/${isbn(999)}`, "/books/123", "/books/%E0%A4%A", "/books/a/b", "/assets/app.0000.css",
    ]) {
      const response = await get(path);
      expect(response.status, path).toBe(404);
      expect(await response.text(), path).toContain("<h1>Page not found</h1>");
    }
  });

  it("redirects ISBN-10 and hyphenated ISBNs to the ISBN-13 page", async () => {
    const { get } = setup();
    const code = isbn(1);
    const hyphenated = `${code.slice(0, 3)}-${code.slice(3, 4)}-${code.slice(4, 9)}-${code.slice(9)}`;
    const stem = code.slice(3, 12);
    const sum = [...stem].reduce((total, d, i) => total + Number(d) * (10 - i), 0);
    const check = (11 - (sum % 11)) % 11;
    const isbn10 = `${stem}${check === 10 ? "X" : check}`;
    for (const input of [hyphenated, isbn10]) {
      const byPath = await get(`/fr/books/${input}`);
      expect(byPath.status).toBe(301);
      expect(byPath.headers.get("location")).toBe(`/fr/books/${code}`);
      const bySearch = await get(`/search?q=${input}`);
      expect(bySearch.status).toBe(302);
      expect(bySearch.headers.get("location")).toBe(`/books/${code}`);
    }
  });

  it("returns a generic 500 when the source fails", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const source = createSource();
    const storefront = createStorefront({
      source: { ...source, getStore: async () => Promise.reject(new Error("secret detail")) },
      orders: createOrders().port,
      now: () => NOW,
    });
    const response = await storefront.fetch(new Request(`${ORIGIN}/`));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("secret detail");
    spy.mockRestore();
  });
});

describe("search", () => {
  it("is noindex, bounded and paged", async () => {
    const { get, source } = setup();
    const spy = vi.spyOn(source, "searchTitles");
    const body = await (await get("/search?page=9999999&q=" + "a".repeat(500))).text();
    expect(spy).toHaveBeenCalledWith({ query: "a".repeat(100), page: 50, page_size: 24 });
    expect(body).toContain('<meta name="robots" content="noindex">');
    await get("/search?page=-3");
    expect(spy).toHaveBeenLastCalledWith({ query: "", page: 1, page_size: 24 });
  });

  it("filters by a known category and keeps it in the language link", async () => {
    const { get } = setup();
    const body = await (await get("/search?category=poetry&q=kettle")).text();
    expect(body).toContain("Kettle Songs");
    expect(body).toContain('href="/fr/search?q=kettle&amp;category=poetry" lang="fr-CA"');
  });
});

describe("caching", () => {
  it("marks catalogue pages public with an ETag that yields 304", async () => {
    const { get } = setup();
    for (const path of PAGES) {
      const response = await get(path);
      expect(response.headers.get("cache-control")).toMatch(/public.*s-maxage=\d+.*stale-while-revalidate=\d+/);
      const etag = response.headers.get("etag")!;
      const again = await get(path, { "if-none-match": etag });
      expect(again.status, path).toBe(304);
      expect(await again.text()).toBe("");
      expect((await get(path, { "if-none-match": 'W/"other"' })).status).toBe(200);
    }
  });

  it("does not vary catalogue pages by visitor", async () => {
    const { get } = setup();
    for (const path of PAGES) {
      const anonymous = await (await get(path)).text();
      const shopper = await get(path, { cookie: `ep_cart=${isbn(1)}:3` });
      expect(await shopper.text()).toBe(anonymous);
      expect(shopper.headers.get("set-cookie")).toBeNull();
    }
  });

  it("keeps cart, checkout and order pages private", async () => {
    const { get } = setup();
    for (const path of ["/cart", "/order-received", "/fr/cart"]) {
      expect((await get(path)).headers.get("cache-control")).toBe("private, no-store");
    }
    const checkout = await get("/checkout", { cookie: `ep_cart=${isbn(1)}:1` });
    expect(checkout.headers.get("cache-control")).toBe("private, no-store");
  });

  it("serves hashed immutable assets, with a small script", async () => {
    const { get } = setup();
    const body = await (await get("/")).text();
    const paths = [...body.matchAll(/"(\/assets\/app\.[0-9a-f]{16}\.(?:css|js))"/g)].map((m) => m[1]!);
    expect(paths).toHaveLength(2);
    for (const path of paths) {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("immutable");
      if (path.endsWith(".js")) expect((await response.text()).length).toBeLessThan(2048);
    }
  });
});

describe("robots and sitemap", () => {
  it("lists pages in both languages with alternates", async () => {
    const { get, source } = setup();
    const spy = vi.spyOn(source, "listSitemapEntries");
    const xml = await (await get("/sitemap.xml")).text();
    expect(spy).toHaveBeenCalledWith({ limit: 5000 });
    expect(xml).toContain(`<loc>${ORIGIN}/books/${isbn(1)}</loc>`);
    expect(xml).toContain(`<loc>${ORIGIN}/fr/events/heure-du-conte</loc>`);
    expect(xml).toContain(`hreflang="x-default" href="${ORIGIN}/"`);
    expect(xml).not.toContain("/search");
    const robots = await (await get("/robots.txt")).text();
    expect(robots).toContain("Disallow: /fr/checkout");
    expect(robots).toContain(`Sitemap: ${ORIGIN}/sitemap.xml`);
  });
});

describe("dev server", () => {
  it("serves the store and its covers, and accepts a cart post over http", async () => {
    const { server, url } = await startDevServer();
    try {
      expect((await fetch(`${url}/`)).status).toBe(200);
      const cover = await fetch(`${url}/covers/${isbn(1)}.svg`);
      expect(cover.headers.get("content-type")).toBe("image/svg+xml");
      const added = await fetch(`${url}/cart`, {
        method: "POST",
        redirect: "manual",
        headers: { origin: url },
        body: new URLSearchParams({ action: "add", item: isbn(1) }),
      });
      expect(added.status).toBe(303);
      expect(added.headers.get("set-cookie")).not.toContain("Secure");
    } finally {
      server.close();
    }
  });
});
