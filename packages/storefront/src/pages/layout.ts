import { html, jsonLd, safeUrl, type SafeHtml } from "../html.ts";
import type { Weekday } from "../types.ts";
import type { Page } from "./context.ts";

export interface Document {
  title: string;
  description: string;
  body: SafeHtml;
  noindex?: boolean;
  /** Unprefixed canonical path; omit for pages with no address of their own. */
  path?: string;
  /** Unprefixed path the language link goes to; defaults to `path`, then home. */
  switchPath?: string;
  image?: string;
  ogType?: "website" | "book";
  data?: unknown[];
}

export function absoluteUrl(page: Page, path: string): string {
  return path.startsWith("/") ? `${page.store.origin}${path}` : path;
}

const WEEKDAYS: readonly Weekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

function header(page: Page, doc: Document): SafeHtml {
  const { t, store } = page;
  const logo = store.brand.logo;
  const logoUrl = safeUrl(logo?.url);
  const other = page.locale === "en-CA" ? "fr-CA" : "en-CA";
  const query = page.route === "/search" ? (page.url.searchParams.get("q") ?? "") : "";
  const current = (route: string) => (page.route === route ? html` aria-current="page"` : null);
  return html`<header class="site-header"><div class="wrap">
<a class="brand" href="${page.href("/")}">${logo && logoUrl ? html`<img src="${logoUrl}" alt="" width="${logo.width}" height="${logo.height}">` : null}<span>${store.name}</span></a>
<nav class="site-nav" aria-label="${t.navLabel}"><ul>
${store.features.events ? html`<li><a href="${page.href("/events")}"${current("/events")}>${t.events}</a></li>` : null}
${store.features.gift_cards ? html`<li><a href="${page.href("/gift-cards")}"${current("/gift-cards")}>${t.giftCards}</a></li>` : null}
<li><a href="${page.href("/cart")}"${current("/cart")}>${t.cart}</a></li>
${store.locales.length > 1 ? html`<li><a href="${page.href(doc.switchPath ?? doc.path ?? "/", other)}" lang="${other}" hreflang="${other}">${t.otherLanguage}</a></li>` : null}
</ul></nav>
<form class="search" role="search" method="get" action="${page.href("/search")}">
<label class="hidden-label" for="q">${t.searchLabel}</label>
<input type="search" id="q" name="q" value="${query}" placeholder="${t.searchPlaceholder}" maxlength="100">
<button type="submit">${t.searchButton}</button>
</form>
</div></header>`;
}

function footer(page: Page): SafeHtml {
  const { t, store } = page;
  const { address } = store;
  // Any part of the profile but the province and email may still be blank.
  const locality = [address.city, [address.province, address.postal_code].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return html`<footer class="site-footer"><div class="wrap">
<div class="flow"><h2>${t.visit}</h2><address>${address.street ? html`${address.street}<br>` : null}${locality}
${store.phone ? html`<a href="tel:${store.phone.replace(/[^+\d]/g, "")}">${store.phone}</a>` : null}<a href="mailto:${store.email}">${store.email}</a></address></div>
${store.hours.length > 0 ? html`<div class="flow"><h2>${t.hours}</h2><dl class="hours">${WEEKDAYS.flatMap((day) =>
    store.hours
      .filter((h) => h.day === day)
      .map((h) => html`<dt>${t.days[day]}</dt><dd>${t.timeRange(h.opens, h.closes)}</dd>`),
  )}</dl></div>` : null}
</div></footer>`;
}

export function layout(page: Page, doc: Document): string {
  const { store } = page;
  const canonical = doc.path === undefined || doc.noindex ? null : absoluteUrl(page, page.href(doc.path));
  const image = safeUrl(doc.image);
  const alternates =
    canonical !== null && store.locales.length > 1
      ? [
          ...store.locales.map((locale) => ({ lang: locale as string, locale })),
          { lang: "x-default", locale: store.default_locale },
        ]
      : [];
  return html`<!doctype html>
<html lang="${page.locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${doc.title}</title>
<meta name="description" content="${doc.description}">
${doc.noindex ? html`<meta name="robots" content="noindex">` : null}
${canonical ? html`<link rel="canonical" href="${canonical}">` : null}
${alternates.map((a) => html`<link rel="alternate" hreflang="${a.lang}" href="${absoluteUrl(page, page.href(doc.path!, a.locale))}">`)}
<meta property="og:title" content="${doc.title}">
<meta property="og:description" content="${doc.description}">
<meta property="og:type" content="${doc.ogType ?? "website"}">
<meta property="og:site_name" content="${store.name}">
<meta property="og:locale" content="${page.locale.replace("-", "_")}">
${canonical ? html`<meta property="og:url" content="${canonical}">` : null}
${image ? html`<meta property="og:image" content="${absoluteUrl(page, image)}">` : null}
<link rel="stylesheet" href="${page.assets.css}">
${(doc.data ?? []).map(jsonLd)}
</head>
<body>
<a class="skip" href="#main">${page.t.skip}</a>
${header(page, doc)}
<main id="main" tabindex="-1"><div class="wrap stack">
${doc.body}
</div></main>
${footer(page)}
</body>
</html>
`.value;
}
