import { BASE_CSS, contentHash, themeCss } from "./assets.ts";
import { cartCookie, cartOrderKey, isCartKey, MAX_ENTRIES, ORDER_KEY, parseCart, type Cart } from "./cart.ts";
import { fulfilmentOr, provinceOr, readCheckout, type CheckoutValues, type Errors } from "./form.ts";
import { escapeHtml, html, safeUrl } from "./html.ts";
import { en } from "./i18n/en.ts";
import { fr } from "./i18n/fr.ts";
import { toIsbn13 } from "./isbn.ts";
import * as catalogue from "./pages/catalogue.ts";
import { createPage, languagePrefix, localePrefix, rootLocale, type Page } from "./pages/context.ts";
import { layout, type Document } from "./pages/layout.ts";
import * as shop from "./pages/shop.ts";
import { cartSnapshot, computeTotals, maxQuantity, orderLines, priceCart, type PricedCart, withoutMarks } from "./pricing.ts";
import type { Locale, Storefront, StorefrontOptions, StoreProfile } from "./types.ts";

const PAGE_SIZE = 24;
const HOME_SIZE = 12;
const MAX_PAGE = 50;
const SITEMAP_LIMIT = 5000;
const MAX_BODY_BYTES = 8192;

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' https:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-content-type-options": "nosniff",
};

const PUBLIC_CACHE = "public, max-age=0, s-maxage=300, stale-while-revalidate=600";
const PRIVATE_CACHE = "private, no-store";
const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";

function reply(
  status: number,
  body: string | null,
  type: string,
  cache: string,
  extra: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: { ...SECURITY_HEADERS, "content-type": type, "cache-control": cache, ...extra },
  });
}

/** The route left after `prefix`, or null when the path is not under it. */
function underPrefix(path: string, prefix: string): string | null {
  if (path !== prefix && !path.startsWith(`${prefix}/`)) return null;
  return path.slice(prefix.length) || "/";
}

const HTML = "text/html; charset=utf-8";
const TEXT = "text/plain; charset=utf-8";

function privateHtml(page: Page, doc: Document, status = 200, extra: Record<string, string> = {}): Response {
  return reply(status, layout(page, doc), HTML, PRIVATE_CACHE, extra);
}

async function publicResponse(request: Request, body: string, type: string): Promise<Response> {
  const etag = `W/"${await contentHash(body)}"`;
  const known = (request.headers.get("if-none-match") ?? "")
    .split(",")
    .map((tag) => tag.trim().replace(/^W\//, ""));
  if (known.includes(etag.slice(2)) || known.includes("*")) {
    return reply(304, null, type, PUBLIC_CACHE, { etag });
  }
  return reply(200, body, type, PUBLIC_CACHE, { etag });
}

function redirect(status: 301 | 302 | 303, location: string, extra: Record<string, string> = {}): Response {
  return reply(status, null, TEXT, status === 301 ? PUBLIC_CACHE : PRIVATE_CACHE, { location, ...extra });
}

function sameOriginPost(request: Request, url: URL, store: StoreProfile): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin" || site === "none";
  const origin = request.headers.get("origin");
  return origin !== null && (origin === url.origin || origin === store.origin);
}

type FormBody = { ok: true; form: URLSearchParams } | { ok: false; status: 413 | 415 };

async function readForm(request: Request): Promise<FormBody> {
  const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") return { ok: false, status: 415 };
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return { ok: false, status: 413 };
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return { ok: false, status: 413 };
    }
    text += decoder.decode(value, { stream: true });
  }
  return { ok: true, form: new URLSearchParams(text + decoder.decode()) };
}

function fallbackErrorHtml(request: Request, cssPath: string): string {
  const pathname = new URL(request.url).pathname;
  const frPath = pathname === "/fr" || pathname.startsWith("/fr/");
  const enPath = pathname === "/en" || pathname.startsWith("/en/");
  const french = frPath || (!enPath && /^\s*fr\b/i.test(request.headers.get("accept-language") ?? ""));
  const locale: Locale = french ? "fr-CA" : "en-CA";
  const t = french ? fr : en;
  const home = frPath ? "/fr" : enPath ? "/en" : "/";
  return html`<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${t.errorPageHeading}</title>
<meta name="robots" content="noindex">
<link rel="stylesheet" href="${cssPath}">
</head>
<body>
<main id="main" tabindex="-1"><div class="wrap stack"><div class="flow prose"><h1>${t.errorPageHeading}</h1><p>${t.errorPageText}</p><p><a class="tap" href="${home}">${t.home}</a></p></div></div></main>
</body>
</html>
`.value;
}

interface Route {
  methods: readonly ("GET" | "POST")[];
  handle(page: Page, request: Request): Promise<Response>;
}

export function createStorefront(options: StorefrontOptions): Storefront {
  const { source, orders, now } = options;

  async function stylesheet(accent: string) {
    const css = themeCss(accent) + BASE_CSS;
    return { path: `/assets/app.${await contentHash(css)}.css`, body: css, type: "text/css; charset=utf-8" };
  }

  function notFound(page: Page): Response {
    return reply(404, layout(page, catalogue.messagePage(page, page.t.notFoundHeading, page.t.notFoundText)), HTML, "no-store");
  }

  function cataloguePage(request: Request, page: Page, doc: Document): Promise<Response> {
    return publicResponse(request, layout(page, doc), HTML);
  }

  const home: Route = {
    methods: ["GET"],
    async handle(page, request) {
      const [result, categories, events] = await Promise.all([
        source.searchTitles({ query: "", page: 1, page_size: HOME_SIZE }),
        source.listCategories(),
        page.store.features.events ? source.listEvents({ from: page.now.toISOString() }) : [],
      ]);
      return cataloguePage(request, page, catalogue.homePage(page, result.items.slice(0, HOME_SIZE), categories, events.slice(0, 3)));
    },
  };

  const search: Route = {
    methods: ["GET"],
    async handle(page, request) {
      const params = page.url.searchParams;
      const query = (params.get("q") ?? "").trim().slice(0, 100);
      const isbn = toIsbn13(query);
      if (isbn) return redirect(302, page.href(`/books/${isbn}`));
      const number = Math.min(MAX_PAGE, Math.max(1, Math.trunc(Number(params.get("page"))) || 1));
      const categories = await source.listCategories();
      const category = categories.find((c) => c.slug === params.get("category"));
      const result = await source.searchTitles({
        query,
        page: number,
        page_size: PAGE_SIZE,
        ...(category ? { category: category.slug } : {}),
      });
      return cataloguePage(
        request,
        page,
        catalogue.searchPage(page, {
          query,
          category,
          page: number,
          pages: Math.min(MAX_PAGE, Math.ceil(result.total / PAGE_SIZE)),
          total: result.total,
          items: result.items.slice(0, PAGE_SIZE),
          categories,
        }),
      );
    },
  };

  const book = (segment: string): Route => ({
    methods: ["GET"],
    async handle(page, request) {
      const isbn = toIsbn13(segment);
      if (!isbn) return notFound(page);
      if (isbn !== segment) return redirect(301, page.href(`/books/${isbn}`));
      const title = await source.getTitle(isbn);
      if (!title) return notFound(page);
      return cataloguePage(request, page, catalogue.bookPage(page, title, await source.listCategories()));
    },
  });

  const events: Route = {
    methods: ["GET"],
    async handle(page, request) {
      const list = await source.listEvents({ from: page.now.toISOString() });
      return cataloguePage(request, page, catalogue.eventsPage(page, list.slice(0, 50)));
    },
  };

  const event = (slug: string): Route => ({
    methods: ["GET"],
    async handle(page, request) {
      const found = /^[a-z0-9-]{1,80}$/.test(slug) ? await source.getEvent(slug) : null;
      return found ? cataloguePage(request, page, catalogue.eventPage(page, found)) : notFound(page);
    },
  });

  const giftCards: Route = {
    methods: ["GET"],
    handle: (page, request) => cataloguePage(request, page, catalogue.giftCardsPage(page)),
  };

  async function cartChange(page: Page, request: Request, form: URLSearchParams): Promise<Response> {
    const cart: Cart = parseCart(request.headers.get("cookie"));
    const action = form.get("action");
    const item = form.get("item") ?? "";
    // The order key lasts until the shopper changes the cart; what the store takes out or caps does not count.
    const done = (notice?: string, changed = false) => {
      const query = new URLSearchParams(notice ? { notice } : {});
      if (fulfilmentOr(form.get("fulfilment"), page.store) === "shipping") {
        query.set("fulfilment", "shipping");
        query.set("province", provinceOr(form.get("province"), page.store));
      }
      return redirect(303, page.href(`/cart${query.size > 0 ? `?${query}` : ""}`), {
        "set-cookie": cartCookie(cart, page.url, changed ? crypto.randomUUID() : cartOrderKey(request.headers.get("cookie"))),
      });
    };
    if (!isCartKey(item) || (action !== "add" && action !== "update" && action !== "remove")) return done();
    const typed = (form.get("quantity") ?? "1").trim();
    const quantity = typed === "" ? Number.NaN : Math.trunc(Number(typed));
    if (action === "remove" || (action === "update" && quantity === 0)) {
      return done("removed", cart.delete(item));
    }
    if (!Number.isFinite(quantity) || quantity < 1) return done();
    if (!cart.has(item) && cart.size >= MAX_ENTRIES) return done("full");

    let max = 99;
    if (item.startsWith("g")) {
      const offered = page.store.features.gift_cards && page.store.gift_card_denominations_cents.includes(Number(item.slice(1)));
      if (!offered) return done("unavailable");
    } else {
      const title = await source.getTitle(item);
      max = title ? maxQuantity(title) : 0;
      if (max === 0) {
        cart.delete(item);
        return done("unavailable");
      }
    }
    const wanted = action === "add" ? (cart.get(item) ?? 0) + quantity : quantity;
    // Compared with what the store would still sell of the old quantity, so a cap alone is not a change.
    const changed = Math.min(wanted, max) !== Math.min(cart.get(item) ?? 0, max);
    cart.set(item, Math.min(wanted, max));
    return done(wanted > max ? "capped" : action === "add" ? "added" : undefined, changed);
  }

  function cartNotices(page: Page, priced: PricedCart): string[] {
    const { t } = page;
    const notices: Record<string, string> = {
      added: t.noticeAdded,
      removed: t.noticeRemoved,
      capped: t.noticeCapped,
      full: t.noticeFull,
      unavailable: t.noticeUnavailable,
    };
    const asked = page.url.searchParams.get("notice") ?? "";
    const list = Object.hasOwn(notices, asked) ? [notices[asked]!] : [];
    if (priced.capped && asked !== "capped") list.push(t.noticeCapped);
    if (priced.dropped) list.push(t.noticeDropped);
    return list;
  }

  const cartRoute: Route = {
    methods: ["GET", "POST"],
    async handle(page, request) {
      if (request.method === "POST") return withForm(page, request, (form) => cartChange(page, request, form));
      const cart = parseCart(request.headers.get("cookie"));
      const priced = await priceCart(source, page.store, cart);
      const fulfilment = fulfilmentOr(page.url.searchParams.get("fulfilment"), page.store);
      const province = provinceOr(page.url.searchParams.get("province"), page.store);
      const totals = priced.lines.length
        ? computeTotals({ lines: priced.lines, store: page.store, fulfilment, province, now: page.now })
        : null;
      const extra: Record<string, string> =
        priced.capped || priced.dropped
          ? { "set-cookie": cartCookie(priced.cart, page.url, cartOrderKey(request.headers.get("cookie"))) }
          : {};
      return privateHtml(
        page,
        shop.cartPage(page, { lines: priced.lines, totals, notices: cartNotices(page, priced), fulfilment, province }),
        200,
        extra,
      );
    },
  };

  async function checkout(page: Page, request: Request, form: URLSearchParams | null): Promise<Response> {
    const { store, t } = page;
    const priced = await priceCart(source, store, parseCart(request.headers.get("cookie")));
    // The key in the cookie outlives a reload, so a retry after a lost response cannot place a second order.
    const kept = cartOrderKey(request.headers.get("cookie"));
    const submitted = form?.get("key") ?? "";
    let key = ORDER_KEY.test(submitted) ? submitted : (kept ?? crypto.randomUUID());
    const setCart: Record<string, string> =
      priced.capped || priced.dropped || (kept === null && priced.lines.length > 0)
        ? { "set-cookie": cartCookie(priced.cart, page.url, kept ?? key) }
        : {};
    if (priced.lines.length === 0) {
      return redirect(303, page.href(priced.dropped ? "/cart?notice=unavailable" : "/cart"), setCart);
    }

    let values: CheckoutValues;
    let errors: Errors = {};
    if (form) ({ values, errors } = readCheckout(form, store));
    else {
      values = {
        name: "",
        email: "",
        phone: "",
        street: "",
        city: "",
        postal_code: "",
        province: provinceOr(page.url.searchParams.get("province"), store),
        fulfilment: fulfilmentOr(page.url.searchParams.get("fulfilment"), store),
      };
    }
    const totals = computeTotals({
      lines: priced.lines,
      store,
      fulfilment: values.fulfilment,
      province: values.province,
      now: page.now,
    });
    const view = (status: number, notices: string[], shown: Errors = {}) =>
      privateHtml(
        page,
        shop.checkoutPage(page, { values, errors: shown, totals, lines: priced.lines, idempotency_key: key, notices }),
        status,
        setCart,
      );
    const stockNotices = priced.capped ? [t.noticeCapped] : priced.dropped ? [t.noticeDropped] : [];

    if (!form) return view(200, stockNotices);
    const newTotal = form.get("total") !== String(totals.tax.total_cents);
    const shown = form.get("cart") ?? "", snapshot = cartSnapshot(priced.lines);
    // A copy that came in meanwhile is no reason to ask again. One that sold is: the wait is longer.
    const cartChanged = withoutMarks(shown) !== withoutMarks(snapshot);
    const soldOut = snapshot.split(".").some((line) => line !== withoutMarks(line) && shown.split(".").includes(withoutMarks(line)));
    const newLines = cartChanged || soldOut;
    const changed = newTotal || newLines;
    // This page is from before the cart changed, and an order may exist under its key. The cart has its own.
    if (newLines && kept) key = kept;
    const changedNotices = [
      ...stockNotices,
      ...(cartChanged ? [t.orderChanged] : []),
      ...(soldOut ? [t.soldOut] : []),
      ...(newTotal ? [t.totalChanged(page.money(totals.tax.total_cents))] : []),
    ];
    if (form.get("intent") === "update") return view(200, changedNotices);
    if (Object.keys(errors).length > 0) return view(422, changedNotices, errors);
    const submission = {
      idempotency_key: key,
      locale: page.locale,
      customer: { name: values.name, email: values.email, ...(values.phone ? { phone: values.phone } : {}) },
      fulfilment:
        values.fulfilment === "shipping"
          ? {
              method: "shipping" as const,
              address: { street: values.street, city: values.city, province: values.province, postal_code: values.postal_code },
            }
          : { method: "pickup" as const },
      lines: orderLines(priced.lines),
      tax: totals.tax,
      total_cents: totals.tax.total_cents,
    };
    if (changed) {
      if (orders.lookup) {
        // Ask about the cart as posted: the hold of an order already placed under this key lowers free
        // stock and caps the cart, which must not read as a change the shopper made.
        const cart = parseCart(request.headers.get("cookie"));
        const existing = await orders.lookup({
          ...submission,
          lines: submission.lines.map((l) => ({ ...l, quantity: cart.get(l.kind === "book" ? l.isbn13 : `g${l.denomination_cents}`) ?? l.quantity })),
        });
        if (existing) {
          const earlier = existing.status === "already_placed" ? "&earlier=1" : "";
          return redirect(303, page.href(`/order-received?ref=${encodeURIComponent(existing.reference)}${earlier}`), {
            "set-cookie": cartCookie(new Map(), page.url, null),
          });
        }
      }
      return view(200, changedNotices);
    }

    let result;
    try {
      result = await orders.submit(submission);
    } catch {
      // Same key: the order may have reached the port, and a retry must not duplicate it.
      return view(502, [t.submitFailed]);
    }

    switch (result.status) {
      case "accepted":
      case "already_placed": {
        const earlier = result.status === "already_placed" ? "&earlier=1" : "";
        return redirect(303, page.href(`/order-received?ref=${encodeURIComponent(result.reference)}${earlier}`), {
          "set-cookie": cartCookie(new Map(), page.url, null),
        });
      }
      case "redirect": {
        const url = safeUrl(result.url);
        // A link, not a 303: browsers apply form-action 'self' to redirects that follow a form post.
        if (url?.startsWith("https://")) return privateHtml(page, shop.paymentPage(page, url), 200, setCart);
        return view(502, [t.rejected.payment_unavailable]);
      }
      case "rejected": {
        if (result.reason === "out_of_stock") {
          const fresh = await priceCart(source, store, parseCart(request.headers.get("cookie")));
          if (fresh.lines.length === 0) {
            return redirect(303, page.href("/cart?notice=unavailable"), {
              "set-cookie": cartCookie(fresh.cart, page.url, kept ?? key),
            });
          }
          const freshTotals = computeTotals({
            lines: fresh.lines,
            store,
            fulfilment: values.fulfilment,
            province: values.province,
            now: page.now,
          });
          const freshSnapshot = cartSnapshot(fresh.lines);
          const nowSoldOut = freshSnapshot.split(".").some((line) => line !== withoutMarks(line) && shown.split(".").includes(withoutMarks(line)));
          const notice = nowSoldOut ? t.soldOut : (fresh.capped ? t.noticeCapped : t.rejected.out_of_stock);
          return privateHtml(
            page,
            shop.checkoutPage(page, { values, errors: {}, totals: freshTotals, lines: fresh.lines, idempotency_key: key, notices: [notice] }),
            409,
            { "set-cookie": cartCookie(fresh.cart, page.url, kept ?? key) },
          );
        }
        // Same key: a rejection can mean this key already has an order, and a new one would place a second.
        return view(409, [t.rejected[result.reason] ?? t.rejected.other]);
      }
    }
  }

  const checkoutRoute: Route = {
    methods: ["GET", "POST"],
    async handle(page, request) {
      if (request.method === "POST") return withForm(page, request, (form) => checkout(page, request, form));
      return checkout(page, request, null);
    },
  };

  const received: Route = {
    methods: ["GET"],
    async handle(page) {
      const ref = page.url.searchParams.get("ref") ?? "";
      const reference = /^[A-Za-z0-9-]{1,64}$/.test(ref) ? ref : null;
      const earlier = reference !== null && page.url.searchParams.get("earlier") === "1";
      return privateHtml(page, shop.receivedPage(page, reference, earlier));
    },
  };

  async function withForm(
    page: Page,
    request: Request,
    next: (form: URLSearchParams) => Promise<Response>,
  ): Promise<Response> {
    const refuse = (status: number) =>
      privateHtml(page, catalogue.messagePage(page, page.t.errorPageHeading, page.t.rejectedRequest), status);
    if (!sameOriginPost(request, page.url, page.store)) return refuse(403);
    const body = await readForm(request);
    return body.ok ? next(body.form) : refuse(body.status);
  }

  function match(path: string, store: StoreProfile): Route | null {
    const { features } = store;
    if (path === "/") return home;
    if (path === "/search") return search;
    if (path === "/cart") return cartRoute;
    if (path === "/checkout") return checkoutRoute;
    if (path === "/order-received") return received;
    if (path === "/gift-cards") return features.gift_cards ? giftCards : null;
    if (path === "/events") return features.events ? events : null;
    const [, section, segment, extra] = path.split("/");
    if (!segment || extra !== undefined) return null;
    let value: string;
    try {
      value = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (section === "books") return book(value);
    if (section === "events" && features.events) return event(value);
    return null;
  }

  async function robots(request: Request, store: StoreProfile): Promise<Response> {
    // Sorted so the unprefixed rules come first, whatever order the store lists its languages in.
    const prefixes = store.locales.map((locale) => localePrefix(store, locale)).sort();
    const rules = prefixes.flatMap((p) => ["/cart", "/checkout", "/order-received"].map((path) => `Disallow: ${p}${path}`));
    return publicResponse(request, ["User-agent: *", ...rules, `Sitemap: ${store.origin}/sitemap.xml`, ""].join("\n"), TEXT);
  }

  async function sitemap(request: Request, page: Page): Promise<Response> {
    const { store } = page;
    const entries = await source.listSitemapEntries({ limit: SITEMAP_LIMIT });
    const paths = [
      "/",
      ...(store.features.gift_cards ? ["/gift-cards"] : []),
      ...(store.features.events ? ["/events"] : []),
      ...entries.isbn13.slice(0, SITEMAP_LIMIT).map((isbn) => `/books/${encodeURIComponent(isbn)}`),
      ...(store.features.events
        ? entries.event_slugs.slice(0, SITEMAP_LIMIT).map((slug) => `/events/${encodeURIComponent(slug)}`)
        : []),
    ];
    const loc = (path: string, locale: Locale) => escapeHtml(`${store.origin}${page.href(path, locale)}`);
    const urls = paths.flatMap((path) =>
      store.locales.map((locale) => {
        const alternates =
          store.locales.length > 1
            ? [...store.locales.map((l) => [l, l] as const), ["x-default", store.default_locale] as const]
                .map(([lang, l]) => `<xhtml:link rel="alternate" hreflang="${lang}" href="${loc(path, l)}"/>`)
                .join("")
            : "";
        return `<url><loc>${loc(path, locale)}</loc>${alternates}</url>`;
      }),
    );
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls.join("\n")}\n</urlset>\n`;
    return publicResponse(request, xml, "application/xml; charset=utf-8");
  }

  async function respond(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const read = request.method === "GET" || request.method === "HEAD";
    const notAllowed = (allow: string) => reply(405, "Method Not Allowed\n", TEXT, "no-store", { allow });
    const fallbackStyles = await stylesheet("");
    if (url.pathname === fallbackStyles.path) {
      return read ? reply(200, fallbackStyles.body, fallbackStyles.type, IMMUTABLE_CACHE) : notAllowed("GET, HEAD");
    }
    const store = await source.getStore();
    const root = rootLocale(store);
    let path = url.pathname;
    let locale: Locale = root;
    const other = store.locales.find((l) => l !== root);
    if (other) {
      const rest = underPrefix(path, localePrefix(store, other));
      if (rest !== null) {
        locale = other;
        path = rest;
      }
      // French pages used to live under /fr even when French came first; keep those links working.
      const old = root === "fr-CA" ? underPrefix(url.pathname, languagePrefix(root)) : null;
      if (old !== null) {
        // One leading slash only: "//host" in a Location header would leave the site.
        path = old.replace(/^\/+/, "/");
        if (read) return redirect(301, `${path}${url.search}`);
        // A redirect would drop a form's contents, so a post from a page opened earlier is handled here.
      }
    }
    const styles = await stylesheet(store.brand.accent);
    const page = createPage({
      store,
      locale,
      now: now(),
      route: path,
      url,
      assets: { css: styles.path },
    });

    if (url.pathname === styles.path) {
      return read ? reply(200, styles.body, styles.type, IMMUTABLE_CACHE) : notAllowed("GET, HEAD");
    }
    if (url.pathname === "/robots.txt") return read ? robots(request, store) : notAllowed("GET, HEAD");
    if (url.pathname === "/sitemap.xml") return read ? sitemap(request, page) : notAllowed("GET, HEAD");

    const route = match(path, store);
    if (!route) return notFound(page);
    const method = request.method === "HEAD" ? "GET" : request.method;
    if (!(route.methods as readonly string[]).includes(method)) {
      const allow = route.methods.map((m) => (m === "GET" ? "GET, HEAD" : m)).join(", ");
      return privateHtml(page, catalogue.messagePage(page, page.t.methodNotAllowedHeading, page.t.methodNotAllowedText), 405, { allow });
    }
    try {
      return await route.handle(page, request);
    } catch (error) {
      console.error(error);
      return privateHtml(page, catalogue.messagePage(page, page.t.errorPageHeading, page.t.errorPageText), 500);
    }
  }

  return {
    async fetch(request) {
      let response: Response;
      try {
        response = await respond(request);
      } catch (error) {
        console.error(error);
        const styles = await stylesheet("");
        response = reply(500, fallbackErrorHtml(request, styles.path), HTML, "no-store");
      }
      if (request.method !== "HEAD") return response;
      return new Response(null, { status: response.status, headers: response.headers });
    },
  };
}
