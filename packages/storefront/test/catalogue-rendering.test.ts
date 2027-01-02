import { describe, expect, it, vi } from "vitest";
import { isbn, setup, titles } from "./fixtures.ts";
import type { StoreEvent, Title } from "../src/types.ts";

function bareBook(overrides: Partial<Title> = {}): Title {
  return {
    isbn13: isbn(50),
    title: "Harbour Lights",
    contributors: [],
    format: "paperback",
    price_cents: 2000,
    tax_class: "book",
    availability: { status: "in_stock", quantity: 3 },
    language: "en",
    categories: [],
    ...overrides,
  };
}

function makeCatalogue(count: number): Title[] {
  return Array.from({ length: count }, (_, i) =>
    bareBook({
      isbn13: isbn(100 + i),
      title: `Catalogue Book ${i + 1}`,
      contributors: [{ name: `Author ${i + 1}`, role: "author" }],
      categories: [i % 2 === 0 ? "fiction" : "poetry"],
    }),
  );
}

describe("storefront rendering and catalogue browsing regressions", () => {
  it("omits dangling 'by'/'de' in book meta description and skips empty About section on blank description", async () => {
    const anonymous = bareBook({ contributors: [] });
    const blankDesc = bareBook({
      isbn13: isbn(51),
      title: "Blank Notes",
      description: "   \n\n  ",
      contributors: [],
      language: "",
    });
    const shop = setup({ titles: [anonymous, blankDesc] });

    const enHtml = await shop.text(`/books/${anonymous.isbn13}`);
    expect(enHtml).toContain('<meta name="description" content="Harbour Lights">');
    expect(enHtml).toContain('<meta property="og:description" content="Harbour Lights">');
    expect(enHtml).not.toContain("Harbour Lights by ");

    const frHtml = await shop.text(`/fr/books/${anonymous.isbn13}`);
    expect(frHtml).toContain('<meta name="description" content="Harbour Lights">');
    expect(frHtml).not.toContain("Harbour Lights de ");

    const blankHtml = await shop.text(`/books/${blankDesc.isbn13}`);
    expect(blankHtml).toContain('<meta name="description" content="Blank Notes">');
    expect(blankHtml).not.toContain('aria-labelledby="about"');
    expect(blankHtml).not.toContain('lang=""');
  });

  it("omits empty shelves list on the home page when the catalogue has no titles", async () => {
    const shop = setup({ titles: [] });
    const home = await shop.text("/");
    expect(home).not.toContain('<ul class="books"></ul>');
    expect(home).not.toContain('aria-labelledby="shelves"');
    expect(home).toContain("<h1>Northern Leaf Books</h1>");
  });

  it("shows a Previous pagination link when requesting a page past the end of a single-page catalogue", async () => {
    const shop = setup(); // 21 titles -> 1 page of 24
    const page2 = await shop.text("/search?page=2");
    expect(page2).toContain('aria-label="Result pages"');
    expect(page2).toContain('<a rel="prev" href="/search">Previous</a>');
  });

  it("renders events with malformed starts_at without crashing with 500", async () => {
    const badEvent: StoreEvent = {
      slug: "mystery-date",
      title: "Mystery Reading",
      description: "Details to come.",
      starts_at: "not-a-valid-date",
      language: "en-CA",
    };
    const shop = setup();
    shop.source.listEvents = async () => [badEvent];
    shop.source.getEvent = async (slug) => (slug === badEvent.slug ? badEvent : null);

    const eventsRes = await shop.get("/events");
    expect(eventsRes.status).toBe(200);
    expect(await eventsRes.text()).toContain('<time datetime="not-a-valid-date">not-a-valid-date</time>');

    const detailRes = await shop.get("/events/mystery-date");
    expect(detailRes.status).toBe(200);
    expect(await detailRes.text()).toContain('<time datetime="not-a-valid-date">not-a-valid-date</time>');

    const homeRes = await shop.get("/");
    expect(homeRes.status).toBe(200);
  });

  it("keeps partial and invalid publication_date strings verbatim instead of fabricating calendar dates", async () => {
    const partialYear = bareBook({ isbn13: isbn(52), title: "Year Only", publication_date: "2026" });
    const partialMonth = bareBook({ isbn13: isbn(53), title: "Month Only", publication_date: "2026-03" });
    const invalidCalendar = bareBook({ isbn13: isbn(54), title: "Bad Calendar", publication_date: "2026-02-30" });
    const shop = setup({ titles: [partialYear, partialMonth, invalidCalendar] });

    expect(await shop.text(`/books/${partialYear.isbn13}`)).toContain("<dt>Published</dt><dd>2026</dd>");
    expect(await shop.text(`/books/${partialMonth.isbn13}`)).toContain("<dt>Published</dt><dd>2026-03</dd>");
    expect(await shop.text(`/books/${invalidCalendar.isbn13}`)).toContain("<dt>Published</dt><dd>2026-02-30</dd>");
  });
});

describe("catalogue browsing edge cases", () => {
  it("filters by category in both languages, ignores unknown categories, and preserves params across links", async () => {
    const shop = setup();

    const poetryEn = await shop.text("/search?category=poetry");
    expect(poetryEn).toContain("<h1>Poetry</h1>");
    expect(poetryEn).toContain("10 books");
    expect(poetryEn).toContain('href="/fr/search?category=poetry"');

    const poetryFr = await shop.text("/fr/search?category=poetry");
    expect(poetryFr).toContain("<h1>Poésie</h1>");
    expect(poetryFr).toContain("10 livres");

    const unknown = await shop.text("/search?category=nonexistent");
    expect(unknown).toContain("<h1>All books</h1>");
    expect(unknown).toContain(`${titles.length} books`);

    const combined = await shop.text("/search?q=Salt&category=poetry");
    expect(combined).toContain("<h1>Results for “Salt”</h1>");
    expect(combined).toContain("1 book");
    expect(combined).toContain('href="/fr/search?q=Salt&amp;category=poetry"');
  });

  it("paginates multi-page catalogues cleanly at first, middle, last, past-end, and capped pages", async () => {
    const shop = setup({ titles: makeCatalogue(55) }); // 3 pages of 24 (24, 24, 7)

    const p1 = await shop.text("/search");
    expect(p1).toContain("55 books");
    expect(p1).toContain("Page 1 of 3");
    expect(p1).not.toContain('rel="prev"');
    expect(p1).toContain('<a rel="next" href="/search?page=2">Next</a>');

    const p2 = await shop.text("/search?page=2");
    expect(p2).toContain("Page 2 of 3");
    expect(p2).toContain('<a rel="prev" href="/search">Previous</a>');
    expect(p2).toContain('<a rel="next" href="/search?page=3">Next</a>');

    const p3 = await shop.text("/search?page=3");
    expect(p3).toContain("Page 3 of 3");
    expect(p3).toContain('<a rel="prev" href="/search?page=2">Previous</a>');
    expect(p3).not.toContain('rel="next"');

    const p5 = await shop.text("/search?page=5");
    expect(p5).toContain('<a rel="prev" href="/search?page=3">Previous</a>');
    expect(p5).not.toContain('rel="next"');

    // Total > 50 * 24 caps displayed pages at MAX_PAGE (50).
    shop.source.searchTitles = async () => ({ items: [bareBook()], total: 2500 });
    const capped = await shop.text("/search?page=50");
    expect(capped).toContain("Page 50 of 50");
    expect(capped).not.toContain('rel="next"');
  });

  it("normalizes invalid, fractional, and extreme page query parameters", async () => {
    const shop = setup();
    const spy = vi.spyOn(shop.source, "searchTitles");

    for (const [param, expectedPage] of [
      ["0", 1],
      ["-7", 1],
      ["abc", 1],
      ["NaN", 1],
      ["", 1],
      ["2.9", 2],
      ["Infinity", 50],
      ["-Infinity", 1],
      ["1e309", 50],
    ] as const) {
      await shop.get(`/search?page=${encodeURIComponent(param)}`);
      expect(spy, param).toHaveBeenLastCalledWith({ query: "", page: expectedPage, page_size: 24 });
    }
  });

  it("renders all availability states consistently across grid, detail page, and JSON-LD in both languages", async () => {
    const books: Title[] = [
      bareBook({ isbn13: isbn(60), title: "On Shelf", availability: { status: "in_stock", quantity: 4 } }),
      bareBook({ isbn13: isbn(61), title: "Zero Shelf", availability: { status: "in_stock", quantity: 0 } }),
      bareBook({ isbn13: isbn(62), title: "Coming Soon", availability: { status: "on_order" } }),
      bareBook({ isbn13: isbn(63), title: "Order In", availability: { status: "special_order" } }),
      bareBook({ isbn13: isbn(64), title: "Out Permanently", availability: { status: "unavailable" } }),
    ];
    const shop = setup({ titles: books });

    const grid = await shop.text("/search");
    expect(grid).toContain('<p class="availability">In stock</p>');
    expect(grid).toContain('<p class="availability">On order</p>');
    expect(grid).toContain('<p class="availability">Special order</p>');
    expect(grid).toContain('<p class="availability">Unavailable</p>');

    const inStock = await shop.text(`/books/${isbn(60)}`);
    expect(inStock).toContain("<p>In stock: 4</p>");
    expect(inStock).toContain("Add to cart");
    expect(inStock).toContain('"availability":"https://schema.org/InStock"');

    const zeroStock = await shop.text(`/books/${isbn(61)}`);
    expect(zeroStock).toContain("<p>Unavailable</p>");
    expect(zeroStock).not.toContain("Add to cart");
    expect(zeroStock).toContain('"availability":"https://schema.org/OutOfStock"');

    const onOrder = await shop.text(`/books/${isbn(62)}`);
    expect(onOrder).toContain("<p>On order</p>");
    expect(onOrder).toContain("Add to cart");
    expect(onOrder).toContain('"availability":"https://schema.org/BackOrder"');

    const specialOrderFr = await shop.text(`/fr/books/${isbn(63)}`);
    expect(specialOrderFr).toContain("<p>Sur commande spéciale</p>");
    expect(specialOrderFr).toContain("Ajouter au panier");

    const unavailable = await shop.text(`/books/${isbn(64)}`);
    expect(unavailable).toContain("<p>Unavailable</p>");
    expect(unavailable).not.toContain("Add to cart");
    expect(unavailable).toContain('"availability":"https://schema.org/OutOfStock"');
  });

  it("handles ISBN-10 lowercase X, spaced ISBNs, 979-0 ISMNs, and malformed URL encoding", async () => {
    const shop = setup();

    const lowerX = await shop.get("/books/080442957x");
    expect(lowerX.status).toBe(301);
    expect(lowerX.headers.get("location")).toBe("/books/9780804429573");

    const spaced = await shop.get("/search?q=978%200%2000000%20001%209");
    expect(spaced.status).toBe(302);
    expect(spaced.headers.get("location")).toBe(`/books/${isbn(1)}`);

    // 979-0 is ISMN (printed music), not an ISBN: must not redirect on /search and must 404 on /books.
    const ismnBook = await shop.get("/books/9790000000012");
    expect(ismnBook.status).toBe(404);
    const ismnSearch = await shop.get("/search?q=9790000000012");
    expect(ismnSearch.status).toBe(200);

    const badEncoding = await shop.get("/books/%E0%A4%A");
    expect(badEncoding.status).toBe(404);
  });
});

describe("storefront rendering edge cases", () => {
  it("escapes hostile HTML, attributes, and script breakouts across all metadata and event fields", async () => {
    const payload = `"><script>alert(1)</script><!--&'\u2028\u2029`;
    const book = bareBook({
      isbn13: isbn(70),
      title: payload,
      subtitle: payload,
      contributors: [
        { name: payload, role: "author" },
        { name: payload, role: "illustrator" },
        { name: payload, role: "translator" },
        { name: payload, role: "editor" },
      ],
      publisher: payload,
      publication_date: payload,
      description: `${payload}\n\n${payload}`,
      language: payload,
      categories: ["cat-1"],
      cover: { url: `/covers/a"onerror="alert(1).jpg`, width: 400, height: 600 },
    });
    const event: StoreEvent = {
      slug: "evil-event",
      title: payload,
      description: payload,
      starts_at: "2027-01-14T19:00:00-04:00",
      language: "en-CA",
    };
    const shop = setup({
      titles: [book],
      store: { name: payload, tagline: { "en-CA": payload }, description: { "en-CA": payload } },
    });
    shop.source.listCategories = async () => [{ slug: "cat-1", name: { "en-CA": payload } }];
    shop.source.listEvents = async () => [event];
    shop.source.getEvent = async () => event;

    for (const path of ["/", `/books/${book.isbn13}`, "/search", "/events", "/events/evil-event"]) {
      const html = await shop.text(path);
      expect(html, path).not.toContain("<script>alert(1)</script>");
      expect(html, path).not.toContain('onerror="alert(1)"');
      // Every JSON-LD block must parse cleanly with no unescaped script end tags or line separators.
      const blocks = [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)];
      for (const [, body] of blocks) {
        expect(body, path).not.toMatch(/[<>&\u2028\u2029]/);
        expect(() => JSON.parse(body!)).not.toThrow();
      }
    }
  });

  it("rejects unsafe cover and logo URL schemes and falls back to placeholder without og:image", async () => {
    const unsafeUrls = [
      "http://img.example.com/a.jpg",
      "javascript:alert(1)",
      "vbscript:msgbox(1)",
      "data:image/svg+xml,<svg/>",
      "blob:https://books.example.com/1",
      "//cdn.example.com/a.jpg",
      "/\\cdn.example.com/a.jpg",
      "https://img.example.com/a b.jpg",
      "https://img.example.com/a\nb.jpg",
      "https://img.example.com/a\u0000b.jpg",
      "https://img.example.com/a\u007fb.jpg",
      "https://",
    ];
    for (const [i, url] of unsafeUrls.entries()) {
      const book = bareBook({ isbn13: isbn(80 + i), cover: { url, width: 300, height: 450 } });
      const shop = setup({ titles: [book] });
      const page = await shop.text(`/books/${book.isbn13}`);
      expect(page, url).not.toContain("<img ");
      expect(page, url).not.toContain('property="og:image"');
      expect(page, url).toContain('class="cover placeholder');
    }

    const mixedCaseHttps = bareBook({
      isbn13: isbn(99),
      cover: { url: "HTTPS://img.example.com/cover.jpg", width: 300, height: 450 },
    });
    const okPage = await setup({ titles: [mixedCaseHttps] }).text(`/books/${mixedCaseHttps.isbn13}`);
    expect(okPage).toContain('<img src="https://img.example.com/cover.jpg"');
    expect(okPage).toContain('<meta property="og:image" content="https://img.example.com/cover.jpg">');
  });

  it("renders unicode, diacritics, multi-paragraph descriptions, non-author roles, and empty search states cleanly", async () => {
    const book = bareBook({
      isbn13: isbn(95),
      title: "Œuvres d’été — 日本語 · العربية",
      contributors: [
        { name: "Chloé Beaulieu", role: "editor" },
        { name: "Sora Takahashi", role: "translator" },
      ],
      publication_date: "2026",
      description: "First paragraph with «guillemets».\n\n  Second paragraph.\n   \nThird paragraph.",
      language: "ja",
    });
    const shop = setup({ titles: [book] });
    const detail = await shop.text(`/books/${book.isbn13}`);
    expect(detail).toContain("Œuvres d’été — 日本語 · العربية");
    expect(detail).toContain("<p>by Chloé Beaulieu, Sora Takahashi</p>");
    expect(detail).toContain("<dt>Editor</dt><dd>Chloé Beaulieu</dd>");
    expect(detail).toContain("<dt>Translator</dt><dd>Sora Takahashi</dd>");
    expect(detail).toContain("<dt>Published</dt><dd>2026</dd>");
    expect(detail).toContain("<dt>Language</dt><dd>ja</dd>");
    expect(detail).toContain("<p>First paragraph with «guillemets».</p><p>Second paragraph.</p><p>Third paragraph.</p>");

    const emptyEn = await setup({ titles: [] }).text("/search?page=2");
    expect(emptyEn).toContain("0 books");
    expect(emptyEn).toContain("No books match.");
    expect(emptyEn).not.toContain('aria-label="Result pages"');

    const emptyFr = await setup({ titles: [] }).text("/fr/search");
    expect(emptyFr).toContain("0 livre");

    const oneFr = await setup({ titles: [book] }).text("/fr/search");
    expect(oneFr).toContain("1 livre");
  });
});
