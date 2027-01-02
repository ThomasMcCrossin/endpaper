import type { CatalogueRecord } from "@endpaper/migration";
import { describe, expect, it } from "vitest";
import {
  adoptIsbn,
  bareSkuItems,
  getItem,
  listedCount,
  listNeedsReview,
  putItem,
  putStock,
  setTaxClass,
} from "../src/catalogue/items.ts";
import { writeSetting } from "../src/db/store.ts";
import { posCatalogue, resolveLine } from "../src/pos/catalogue.ts";
import { createCustomer, listCustomers } from "../src/pos/customers.ts";
import { storefrontSource } from "../src/shop/source.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const ORIGIN = "https://books.example.com";

function isbn13(serial: number): string {
  const stem = `97800000${String(serial).padStart(4, "0")}`;
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(stem[i]) * (i % 2 === 0 ? 1 : 3);
  return `${stem}${(10 - (sum % 10)) % 10}`;
}

function addBook(ctx: TestTenant, key: string, over: Partial<CatalogueRecord>, onHand: number | null = 2) {
  ctx.sql.tx(() => {
    putItem(ctx.sql, key, {
      isbn13: key.startsWith("sku:") ? null : key,
      sku: key.startsWith("sku:") ? key.slice(4) : null,
      title: "Untitled",
      contributors: null,
      publisher: null,
      format: "paperback",
      product_type: null,
      price_cents: 1995,
      tax_class: "book",
      publication_date: null,
      ...over,
    });
    if (onHand !== null) {
      putStock(ctx.sql, { item: key, location: "floor", on_hand: onHand, unit_cost_cents: null });
    }
  });
}

function setupShop() {
  const ctx = testTenant();
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books",
    province: "NS",
    timezone: "America/Halifax",
    contact_email: "hello@example.com",
    street: null,
    city: "Sampleton",
    postal_code: null,
    phone: null,
  });
  writeSetting(ctx, "setup.tax", {
    gst_hst_registered: true,
    gst_hst_number: "123456782RT0001",
    provincial_tax_number: null,
    confirmed_at: "2026-12-01T00:00:00.000Z",
  });
  writeSetting(ctx, "setup.published_at", "2026-12-01T00:00:00.000Z");
  return { ctx, source: storefrontSource(ctx, ORIGIN) };
}

describe("catalogue search and lookup regressions", () => {
  it("keeps words with non-precomposed combining diacritics intact during FTS search", async () => {
    const { ctx, source } = setupShop();
    const bookId = isbn13(1);
    const stackedId = isbn13(2);
    addBook(ctx, bookId, { title: "Spinal n\u0308ap" });
    addBook(ctx, stackedId, { title: "a\u0301\u0323b Chronicles" });

    const byCombined = await source.searchTitles({ query: "n\u0308ap", page: 1, page_size: 10 });
    expect(byCombined.items.map((t) => t.isbn13)).toEqual([bookId]);

    const byStacked = await source.searchTitles({ query: "a\u0301\u0323b", page: 1, page_size: 10 });
    expect(byStacked.items.map((t) => t.isbn13)).toEqual([stackedId]);
  });

  it("clamps invalid page, page_size, and sitemap limit instead of returning negative totals or unbounded rows", async () => {
    const { ctx, source } = setupShop();
    addBook(ctx, isbn13(1), { title: "Harbour Lights" });
    addBook(ctx, isbn13(2), { title: "Harbour Fog" });

    const zeroPage = await source.searchTitles({ query: "harbour", page: 0, page_size: 10 });
    expect(zeroPage.total).toBe(2);
    expect(zeroPage.items).toHaveLength(2);

    const negSize = await source.searchTitles({ query: "", page: 1, page_size: -1 });
    expect(negSize.items).toEqual([]);
    expect(negSize.total).toBe(2);

    const negSitemap = await source.listSitemapEntries({ limit: -1 });
    expect(negSitemap.isbn13).toEqual([]);
  });

  it("recognizes underscored binding formats such as board_book, trade_paperback, and library_binding", async () => {
    const { ctx, source } = setupShop();
    addBook(ctx, isbn13(1), { title: "Board Book", format: "board_book" });
    addBook(ctx, isbn13(2), { title: "Trade Paper", format: "trade_paperback" });
    addBook(ctx, isbn13(3), { title: "Library Copy", format: "library_binding" });
    addBook(ctx, isbn13(4), { title: "Mass Market", format: "mass_market" });

    expect((await source.getTitle(isbn13(1)))?.format).toBe("board_book");
    expect((await source.getTitle(isbn13(2)))?.format).toBe("paperback");
    expect((await source.getTitle(isbn13(3)))?.format).toBe("hardcover");
    expect((await source.getTitle(isbn13(4)))?.format).toBe("paperback");
  });

  it("does not mis-match a 12-digit UPC starting with 978 to an unrelated 10-digit ISBN bare-SKU item", () => {
    const ctx = testTenant();
    // 0978000000002 is a valid EAN-13 (UPC-A 978000000002 with leading zero); stripping 0 yields 12 digits
    // starting with "978" whose slice(3, 12) = "000000002" has mod-11 check digit "7" -> "0000000027".
    addBook(ctx, "sku:0000000027", { title: "Unrelated ISBN-10 Item", isbn13: null, sku: "0000000027" });

    expect(resolveLine(ctx.sql, { sku: null, isbn: null, barcode: "0978000000002" })).toBeNull();
  });
});

describe("worker catalogue browsing and ordering edge cases", () => {
  it("orders in-stock titles before out-of-stock/uncounted ones and newer publication dates first, excluding unlisted items", async () => {
    const { ctx, source } = setupShop();
    const olderInStock = isbn13(10);
    const newerInStock = isbn13(11);
    const zeroStock = isbn13(12);
    const uncounted = isbn13(13);
    const needsReview = isbn13(14);

    addBook(ctx, olderInStock, { title: "Older Shelf", publication_date: "2024-01-01" }, 3);
    addBook(ctx, newerInStock, { title: "Newer Shelf", publication_date: "2026-05-01" }, 1);
    addBook(ctx, zeroStock, { title: "Zero Shelf", publication_date: "2026-09-01" }, 0);
    addBook(ctx, uncounted, { title: "Uncounted Shelf", publication_date: "2026-08-01" }, null);
    addBook(ctx, needsReview, { title: "Hidden Review", tax_class: "needs_review" }, 5);
    addBook(ctx, "sku:MUG-1", { title: "Ceramic Mug", tax_class: "standard" }, 5);

    expect(listedCount(ctx.sql)).toBe(4);

    const browse = await source.searchTitles({ query: "", page: 1, page_size: 10 });
    expect(browse.total).toBe(4);
    expect(browse.items.map((t) => t.isbn13)).toEqual([newerInStock, olderInStock, zeroStock, uncounted]);
    expect(browse.items[0]!.availability).toEqual({ status: "in_stock", quantity: 1 });
    expect(browse.items[2]!.availability).toEqual({ status: "special_order" });
    expect(browse.items[3]!.availability).toEqual({ status: "special_order" });

    // Unknown category returns empty results.
    expect(await source.searchTitles({ query: "", page: 1, page_size: 10, category: "fiction" })).toEqual({
      items: [],
      total: 0,
    });

    // Settling a needs_review item and adopting an ISBN keep listedCount and FTS in sync.
    setTaxClass(ctx, { key: needsReview, tax_class: "book" });
    expect(listedCount(ctx.sql)).toBe(5);
    expect((await source.searchTitles({ query: "Hidden", page: 1, page_size: 10 })).items.map((t) => t.isbn13)).toEqual([
      needsReview,
    ]);

    const adoptedIsbn = isbn13(15);
    ctx.sql.tx(() => adoptIsbn(ctx.sql, getItem(ctx.sql, "sku:MUG-1")!, adoptedIsbn));
    expect(listedCount(ctx.sql)).toBe(6);
    expect((await source.searchTitles({ query: "Ceramic", page: 1, page_size: 10 })).items.map((t) => t.isbn13)).toEqual([
      adoptedIsbn,
    ]);
  });
});

describe("FTS5 search syntax, punctuation, wildcard, and unicode edge cases", () => {
  it("safely handles FTS operators, quotes, SQL wildcards, punctuation-only, whitespace, single-char, and very long queries", async () => {
    const { ctx, source } = setupShop();
    const wool = isbn13(20);
    const underscore = isbn13(21);
    const singleA = isbn13(22);
    const multi = isbn13(23);

    addBook(ctx, wool, { title: "100% Wool Sweaters", contributors: ["Maren O'Brien"], publisher: "North & Co." });
    addBook(ctx, underscore, { title: "foo_bar Guide", publisher: "Alpha Press" });
    addBook(ctx, singleA, { title: "A Field Manual" });
    addBook(ctx, multi, { title: "one two three four five six seven eight nine ten" });

    const ids = async (query: string) =>
      (await source.searchTitles({ query, page: 1, page_size: 20 })).items.map((t) => t.isbn13);

    // SQL wildcards % and _ do not act as match-all wildcards.
    expect(await ids("%")).toEqual([]);
    expect(await ids("_")).toEqual([]);
    expect(await ids("100%")).toEqual([wool]);
    expect(await ids("foo_bar")).toEqual([underscore]);

    // Empty or whitespace-only queries browse all listed books; punctuation-only and lone combining marks return empty.
    for (const browseAll of ["", "   \t\n  "]) {
      expect((await ids(browseAll)).sort(), JSON.stringify(browseAll)).toEqual([wool, underscore, singleA, multi].sort());
    }
    for (const emptyLike of ['"""', "***", "---", "()", "^:", "% _ *", "\u0301\u0308"]) {
      expect(await ids(emptyLike), emptyLike).toEqual([]);
    }
    for (const operatorQuery of ['"wool"', "wool OR foo", "wool NOT foo", "NEAR(wool sweaters)", "title:wool", "wool^2"]) {
      await expect(ids(operatorQuery), operatorQuery).resolves.toBeDefined();
    }

    // Single-character token matches exact token "A" without prefix-matching "Alpha".
    expect(await ids("a")).toEqual([singleA]);

    // Contributor and publisher fields are searchable.
    expect(await ids("O'Brien")).toEqual([wool]);
    expect(await ids("North")).toEqual([wool]);

    // Queries longer than 8 words cap at MAX_WORDS = 8 and very long single-word queries do not throw.
    expect(await ids("one two three four five six seven eight nonexistent")).toEqual([multi]);
    expect(await ids("z".repeat(2000))).toEqual([]);
  });

  it("matches accented French (NFD/NFC) and multilingual scripts and reports accurate totals across search pages", async () => {
    const { ctx, source } = setupShop();
    const frBook = isbn13(30);
    const koBook = isbn13(31);
    const jaBook = isbn13(32);
    addBook(ctx, frBook, { title: "L’Été du garçon" });
    addBook(ctx, koBook, { title: "한글 책" });
    addBook(ctx, jaBook, { title: "がっこうの物語" });

    // 7 matching books for pagination accuracy (full page, partial last page, past-the-end empty page).
    for (let i = 0; i < 7; i += 1) {
      addBook(ctx, isbn13(40 + i), { title: `Lantern Volume ${i + 1}` });
    }

    const ids = async (query: string) =>
      (await source.searchTitles({ query, page: 1, page_size: 10 })).items.map((t) => t.isbn13);

    expect(await ids("garcon")).toEqual([frBook]);
    expect(await ids("garc\u0327on")).toEqual([frBook]); // NFD ç
    expect(await ids("한글")).toEqual([koBook]);
    expect(await ids("がっこう")).toEqual([jaBook]);

    const p1 = await source.searchTitles({ query: "lantern", page: 1, page_size: 3 });
    expect(p1.items).toHaveLength(3);
    expect(p1.total).toBe(7);

    const p3 = await source.searchTitles({ query: "lantern", page: 3, page_size: 3 });
    expect(p3.items).toHaveLength(1);
    expect(p3.total).toBe(7);

    const p4 = await source.searchTitles({ query: "lantern", page: 4, page_size: 3 });
    expect(p4.items).toHaveLength(0);
    expect(p4.total).toBe(7);
  });
});

describe("ISBN/SKU lookup, tax-review paging, and customer search edge cases", () => {
  it("resolves lines by generated id, bare hyphenated ISBN-10 SKU, UPC SKU, and rejects ambiguous shared bare SKUs", () => {
    const { ctx } = setupShop();
    // 0-306-40615-2 -> ISBN-13 9780306406157
    addBook(ctx, "sku:0-306-40615-2", { title: "Bare ISBN-10", isbn13: null, sku: "0-306-40615-2" });
    addBook(ctx, "sku:036000291452", { title: "UPC Notebook", isbn13: null, sku: "036000291452", tax_class: "standard" });
    addBook(ctx, "sku:DUP-A", { title: "Dup One", isbn13: null, sku: "0000000019" });
    addBook(ctx, "sku:DUP-B", { title: "Dup Two", isbn13: null, sku: "0-00000-001-9" });
    addBook(ctx, isbn13(70), { title: "T".repeat(1200), sku: "ITEM.999" });

    expect(bareSkuItems(ctx.sql, "9780306406157").map((i) => i.key)).toEqual(["sku:0-306-40615-2"]);
    expect(resolveLine(ctx.sql, { sku: null, isbn: "9780306406157", barcode: null })).toBe("sku:0-306-40615-2");
    expect(resolveLine(ctx.sql, { sku: null, isbn: null, barcode: "0036000291452" })).toBe("sku:036000291452");
    // Ambiguous bare SKU returns null instead of guessing.
    expect(resolveLine(ctx.sql, { sku: null, isbn: "9780000000019", barcode: null })).toBeNull();

    const snapshot = posCatalogue(ctx);
    const longItem = snapshot.items.find((item) => item.isbn === isbn13(70));
    expect(longItem?.title).toHaveLength(1000);
    // Reserved ITEM.N SKU on the source record is replaced by ITEM.<db id>.
    expect(longItem?.sku).toMatch(/^ITEM\.\d+$/);
    expect(longItem?.sku).not.toBe("ITEM.999");
  });

  it("paginates needs_review items by numeric cursor and rejects malformed cursors and limits", () => {
    const ctx = testTenant();
    addBook(ctx, "sku:R1", { title: "Review 1", tax_class: "needs_review" });
    addBook(ctx, "sku:R2", { title: "Review 2", tax_class: "needs_review" });
    addBook(ctx, "sku:R3", { title: "Review 3", tax_class: "needs_review" });

    const first = listNeedsReview(ctx, { limit: 2 });
    expect(first.items.map((i) => i.sku)).toEqual(["R1", "R2"]);
    expect(first.next_cursor).toBeTruthy();

    const second = listNeedsReview(ctx, { cursor: first.next_cursor, limit: 2 });
    expect(second.items.map((i) => i.sku)).toEqual(["R3"]);
    expect(second.next_cursor).toBeNull();

    expect(() => listNeedsReview(ctx, { cursor: "not-a-number" })).toThrow(expect.objectContaining({ status: 400, code: "bad_cursor" }));
    expect(() => listNeedsReview(ctx, { cursor: "-5" })).toThrow(expect.objectContaining({ status: 400, code: "bad_cursor" }));
    expect(() => listNeedsReview(ctx, { limit: 0 })).toThrow(expect.objectContaining({ status: 400, code: "bad_limit" }));
    expect(() => listNeedsReview(ctx, { limit: 101 })).toThrow(expect.objectContaining({ status: 400, code: "bad_limit" }));
  });

  it("treats SQL wildcards literally in customer search and matches case-insensitive email and exact IDs", () => {
    const ctx = testTenant();
    const { body: first } = createCustomer(ctx, { name: "100% Reader", email: "Reader@Example.Test" });
    createCustomer(ctx, { name: "under_score Reader", email: "other@example.test" });
    createCustomer(ctx, { name: "Plain Reader" });

    // % and _ do not act as SQL LIKE wildcards.
    expect(listCustomers(ctx, { query: "%" }).items).toEqual([]);
    expect(listCustomers(ctx, { query: "_" }).items).toEqual([]);
    expect(listCustomers(ctx, { query: "100%" }).items.map((c) => c.name)).toEqual(["100% Reader"]);
    expect(listCustomers(ctx, { query: "under_" }).items.map((c) => c.name)).toEqual(["under_score Reader"]);

    // Case-insensitive email lookup and exact source_id lookup.
    expect(listCustomers(ctx, { query: "reader@example.test" }).items.map((c) => c.source_id)).toEqual([
      first.customer.source_id,
    ]);
    expect(listCustomers(ctx, { query: first.customer.source_id }).items.map((c) => c.source_id)).toEqual([
      first.customer.source_id,
    ]);
  });
});
