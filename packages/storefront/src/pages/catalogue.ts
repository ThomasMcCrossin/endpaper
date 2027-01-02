import { taxRuleFor } from "@endpaper/domain";
import { html, paragraphs, safeUrl, type SafeHtml } from "../html.ts";
import { maxQuantity, notCollected, storeDate } from "../pricing.ts";
import type { Category, StoreEvent, Title } from "../types.ts";
import type { Page } from "./context.ts";
import { absoluteUrl, type Document } from "./layout.ts";

function authors(title: Title): string {
  const named = title.contributors.filter((c) => c.role === "author");
  return (named.length > 0 ? named : title.contributors).map((c) => c.name).join(", ");
}

function cover(_page: Page, title: Title, eager: boolean): SafeHtml {
  const url = safeUrl(title.cover?.url);
  if (title.cover && url) {
    return html`<div class="cover"><img src="${url}" alt="" width="${title.cover.width}" height="${title.cover.height}"${eager ? null : html` loading="lazy"`} decoding="async"></div>`;
  }
  const tone = Number(title.isbn13.slice(-2)) % 4;
  return html`<div class="cover placeholder tone-${tone}" aria-hidden="true"><b>${title.title}</b><span>${authors(title)}</span></div>`;
}

function price(page: Page, title: Title): SafeHtml {
  const { province } = page.store.address;
  const skipped = notCollected(page.store);
  const { components } = taxRuleFor(province, storeDate(page.now, page.store.timezone));
  // A store that collects only PST or QST adds nothing to a book.
  const charged = components.some((c) => !skipped.includes(c.kind) && !(title.tax_class === "book" && c.books_exempt));
  const taxed = (title.tax_class === "book" || title.tax_class === "standard") && charged;
  const note = taxed ? page.t.plusTax(page.store.address.province) : page.t.noTax;
  return html`<p class="price">${page.money(title.price_cents)} <small>${note}</small></p>`;
}

function availability(page: Page, title: Title, detailed: boolean): string {
  const { t } = page;
  const a = title.availability;
  switch (a.status) {
    case "in_stock":
      if (a.quantity <= 0) return t.unavailable;
      return detailed ? t.inStockCount(a.quantity) : t.inStock;
    case "on_order":
      return t.onOrder;
    case "special_order":
      return t.specialOrder;
    case "unavailable":
      return t.unavailable;
  }
}

function longDate(page: Page, date: string | undefined): string | undefined {
  if (!date) return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return date;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const parsed = new Date(Date.UTC(year, month - 1, day));
  parsed.setUTCFullYear(year);
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return date;
  }
  return new Intl.DateTimeFormat(page.locale, { dateStyle: "long", timeZone: "UTC" }).format(parsed);
}

const langAttr = (lang: string | undefined): SafeHtml | null => (lang ? html` lang="${lang}"` : null);

function bookGrid(page: Page, titles: readonly Title[], level: 2 | 3): SafeHtml {
  return html`<ul class="books">${titles.map((title, index) => {
    const byline = authors(title);
    const link = html`<a href="${page.href(`/books/${title.isbn13}`)}"${langAttr(title.language)}>${title.title}</a>`;
    return html`<li class="book">${cover(page, title, index < 6)}
<div class="flow">${level === 2 ? html`<h2>${link}</h2>` : html`<h3>${link}</h3>`}${byline ? html`<p class="byline">${byline}</p>` : null}</div>
<div>${price(page, title)}<p class="availability">${availability(page, title, false)}</p></div></li>`;
  })}</ul>`;
}

function categoryLinks(page: Page, categories: readonly Category[], active?: string): SafeHtml | null {
  if (categories.length === 0) return null;
  return html`<nav aria-label="${page.t.browse}"><ul class="link-list">${categories.map(
    (c) => html`<li><a href="${page.href(`/search?category=${encodeURIComponent(c.slug)}`)}"${c.slug === active ? html` aria-current="page"` : null}>${page.text(c.name)}</a></li>`,
  )}</ul></nav>`;
}

function eventTime(page: Page, event: StoreEvent): SafeHtml {
  const parsed = new Date(event.starts_at);
  if (Number.isNaN(parsed.getTime())) {
    return html`<time datetime="${event.starts_at}">${event.starts_at}</time>`;
  }
  const format = new Intl.DateTimeFormat(page.locale, {
    dateStyle: "full",
    timeStyle: "short",
    timeZone: page.store.timezone,
  });
  return html`<time datetime="${event.starts_at}">${format.format(parsed)}</time>`;
}

function eventList(page: Page, events: readonly StoreEvent[], level: 2 | 3): SafeHtml {
  return html`<ul class="events">${events.map((event) => {
    const link = html`<a class="tap" href="${page.href(`/events/${event.slug}`)}"${langAttr(event.language)}>${event.title}</a>`;
    return html`<li class="flow">${level === 2 ? html`<h2>${link}</h2>` : html`<h3>${link}</h3>`}<p class="muted">${eventTime(page, event)}</p></li>`;
  })}</ul>`;
}

function breadcrumbs(page: Page, trail: { name: string; path: string }[]) {
  const all = [{ name: page.t.home, path: "/" }, ...trail];
  return {
    nav: html`<nav class="crumbs" aria-label="${page.t.breadcrumb}"><ol>${all.slice(0, -1).map(
      (item) => html`<li><a href="${page.href(item.path)}">${item.name}</a></li>`,
    )}</ol></nav>`,
    data: {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: all.map((item, index) => ({
        "@type": "ListItem",
        position: index + 1,
        name: item.name,
        item: absoluteUrl(page, page.href(item.path)),
      })),
    },
  };
}

export function homePage(
  page: Page,
  titles: readonly Title[],
  categories: readonly Category[],
  events: readonly StoreEvent[],
): Document {
  const { store, t } = page;
  const logo = safeUrl(store.brand.logo?.url);
  const tagline = page.text(store.tagline);
  return {
    title: tagline ? `${store.name} — ${tagline}` : store.name,
    description: page.text(store.description),
    path: "/",
    data: [
      {
        "@context": "https://schema.org",
        "@type": "BookStore",
        name: store.name,
        description: page.text(store.description),
        url: absoluteUrl(page, page.href("/")),
        telephone: store.phone || undefined,
        email: store.email,
        ...(logo ? { logo: absoluteUrl(page, logo) } : {}),
        address: {
          "@type": "PostalAddress",
          streetAddress: store.address.street || undefined,
          addressLocality: store.address.city || undefined,
          addressRegion: store.address.province,
          postalCode: store.address.postal_code || undefined,
          addressCountry: "CA",
        },
        openingHoursSpecification: store.hours.map((h) => ({
          "@type": "OpeningHoursSpecification",
          dayOfWeek: { mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday", sun: "Sunday" }[h.day],
          opens: h.opens,
          closes: h.closes,
        })),
      },
    ],
    body: html`<div class="intro"><h1>${store.name}</h1>${tagline ? html`<p class="muted">${tagline}</p>` : null}</div>
${titles.length > 0 ? html`<section class="flow" aria-labelledby="shelves"><h2 id="shelves">${t.onOurShelves}</h2>${bookGrid(page, titles, 3)}
<p><a class="tap" href="${page.href("/search")}">${t.seeAll}</a></p></section>` : null}
${categoryLinks(page, categories)}
${events.length > 0 ? html`<section class="flow" aria-labelledby="events"><h2 id="events">${t.upcomingEvents}</h2>${eventList(page, events, 3)}</section>` : null}
<p class="prose">${page.text(store.description)}</p>`,
  };
}

export function searchPage(
  page: Page,
  input: {
    query: string;
    category: Category | undefined;
    page: number;
    pages: number;
    total: number;
    items: readonly Title[];
    categories: readonly Category[];
  },
): Document {
  const { t } = page;
  const heading = input.query
    ? t.resultsFor(input.query)
    : input.category
      ? page.text(input.category.name)
      : t.allBooks;
  const params = (number: number) => {
    const search = new URLSearchParams();
    if (input.query) search.set("q", input.query);
    if (input.category) search.set("category", input.category.slug);
    if (number > 1) search.set("page", String(number));
    const text = search.toString();
    return `/search${text ? `?${text}` : ""}`;
  };
  return {
    title: `${heading} — ${page.store.name}`,
    description: page.text(page.store.description),
    noindex: true,
    path: "/search",
    switchPath: params(input.page),
    body: html`<div class="intro"><h1>${heading}</h1><p class="muted">${t.resultCount(input.total)}</p></div>
${categoryLinks(page, input.categories, input.category?.slug)}
${input.items.length > 0 ? bookGrid(page, input.items, 2) : html`<p>${t.noResults}</p>`}
${input.pages > 1 || (input.pages > 0 && input.page > 1) ? html`<nav aria-label="${t.pagination}"><ul class="link-list">
${input.page > 1 ? html`<li><a rel="prev" href="${page.href(params(Math.min(input.page - 1, input.pages)))}">${t.previous}</a></li>` : null}
<li class="choice">${t.pageNumber(input.page, input.pages)}</li>
${input.page < input.pages ? html`<li><a rel="next" href="${page.href(params(input.page + 1))}">${t.next}</a></li>` : null}
</ul></nav>` : null}`,
  };
}

const SCHEMA_AVAILABILITY = {
  in_stock: "InStock",
  on_order: "BackOrder",
  special_order: "BackOrder",
  unavailable: "OutOfStock",
} as const;

const SCHEMA_FORMAT = {
  hardcover: "Hardcover",
  paperback: "Paperback",
  board_book: "Hardcover",
  audiobook: "AudiobookFormat",
  other: undefined,
} as const;

export function bookPage(page: Page, title: Title, categories: readonly Category[]): Document {
  const { t } = page;
  const path = `/books/${title.isbn13}`;
  const crumbs = breadcrumbs(page, [{ name: title.title, path }]);
  const coverUrl = safeUrl(title.cover?.url);
  const sellable = maxQuantity(title) > 0;
  const own = categories.filter((c) => title.categories.includes(c.slug));
  const languageName = title.language === "en" || title.language === "fr" ? t.languages[title.language] : title.language;
  const byline = authors(title);
  const descText = title.description?.trim() ?? "";
  const aboutParagraphs = descText ? paragraphs(title.description!) : [];
  const fallbackDescription = byline ? `${title.title} ${t.by(byline)}` : title.title;
  const description = (descText || fallbackDescription).replace(/\s+/g, " ").slice(0, 160);
  const fact = (label: string, value: string | undefined) =>
    value ? html`<dt>${label}</dt><dd>${value}</dd>` : null;
  const people = (role: "author" | "illustrator" | "translator" | "editor") =>
    title.contributors.filter((c) => c.role === role).map((c) => ({ "@type": "Person", name: c.name }));
  return {
    title: `${title.title} — ${page.store.name}`,
    description,
    path,
    ogType: "book",
    ...(coverUrl ? { image: coverUrl } : {}),
    data: [
      {
        "@context": "https://schema.org",
        "@type": "Book",
        name: title.title,
        isbn: title.isbn13,
        inLanguage: title.language || undefined,
        bookFormat: SCHEMA_FORMAT[title.format] && `https://schema.org/${SCHEMA_FORMAT[title.format]}`,
        author: people("author"),
        illustrator: people("illustrator"),
        translator: people("translator"),
        editor: people("editor"),
        publisher: title.publisher && { "@type": "Organization", name: title.publisher },
        datePublished: title.publication_date,
        description: descText ? title.description : undefined,
        image: coverUrl ? absoluteUrl(page, coverUrl) : undefined,
        offers: {
          "@type": "Offer",
          price: (title.price_cents / 100).toFixed(2),
          priceCurrency: "CAD",
          availability: `https://schema.org/${maxQuantity(title) === 0 ? "OutOfStock" : SCHEMA_AVAILABILITY[title.availability.status]}`,
          url: absoluteUrl(page, page.href(path)),
          seller: { "@type": "BookStore", name: page.store.name },
        },
      },
      crumbs.data,
    ],
    body: html`${crumbs.nav}
<article class="product">${cover(page, title, true)}
<div class="details stack">
<div class="flow"><h1${langAttr(title.language)}>${title.title}</h1>${title.subtitle ? html`<p class="subtitle"${langAttr(title.language)}>${title.subtitle}</p>` : null}${byline ? html`<p>${t.by(byline)}</p>` : null}</div>
<div class="flow">${price(page, title)}<p>${availability(page, title, true)}</p>
${sellable ? html`<form method="post" action="${page.href("/cart")}">
<input type="hidden" name="action" value="add"><input type="hidden" name="item" value="${title.isbn13}">
<button type="submit">${t.addToCart}</button></form>` : null}</div>
${aboutParagraphs.length > 0 ? html`<section class="flow prose" aria-labelledby="about"><h2 id="about">${t.about}</h2><div class="flow"${langAttr(title.language)}>${aboutParagraphs}</div></section>` : null}
<dl class="facts">
${fact(t.format, t.formats[title.format])}
${title.contributors.filter((c) => c.role !== "author").map((c) => fact(t.roles[c.role], c.name))}
${fact(t.publisher, title.publisher)}
${fact(t.published, longDate(page, title.publication_date))}
${fact(t.language, languageName)}
${fact(t.isbn, title.isbn13)}
</dl>
${categoryLinks(page, own)}
</div></article>`,
  };
}

export function eventsPage(page: Page, events: readonly StoreEvent[]): Document {
  const { t, store } = page;
  const crumbs = breadcrumbs(page, [{ name: t.events, path: "/events" }]);
  return {
    title: `${t.events} — ${store.name}`,
    description: t.eventsDescription(store.name),
    path: "/events",
    data: [crumbs.data],
    body: html`<h1>${t.events}</h1>${events.length > 0 ? eventList(page, events, 2) : html`<p>${t.noEvents}</p>`}`,
  };
}

export function eventPage(page: Page, event: StoreEvent): Document {
  const { t, store } = page;
  const path = `/events/${event.slug}`;
  const crumbs = breadcrumbs(page, [
    { name: t.events, path: "/events" },
    { name: event.title, path },
  ]);
  const { street, city, province, postal_code } = store.address;
  // The street, city and postal code may still be blank.
  const list = (parts: string[], separator = ", ") => parts.filter(Boolean).join(separator);
  const where = list([store.name, street, city]);
  return {
    title: `${event.title} — ${store.name}`,
    description: event.description.replace(/\s+/g, " ").slice(0, 160),
    path,
    data: [
      {
        "@context": "https://schema.org",
        "@type": "Event",
        name: event.title,
        description: event.description,
        startDate: event.starts_at,
        endDate: event.ends_at,
        inLanguage: event.language,
        location: {
          "@type": "Place",
          name: store.name,
          address: list([street, city, list([province, postal_code], " ")]),
        },
        url: absoluteUrl(page, page.href(path)),
      },
      crumbs.data,
    ],
    body: html`${crumbs.nav}<article class="flow prose"><h1${langAttr(event.language)}>${event.title}</h1>
<dl class="facts"><dt>${t.when}</dt><dd>${eventTime(page, event)}</dd><dt>${t.where}</dt><dd>${where}</dd></dl>
<div class="flow"${langAttr(event.language)}>${paragraphs(event.description)}</div></article>`,
  };
}

export function giftCardsPage(page: Page): Document {
  const { t, store } = page;
  return {
    title: `${t.giftCards} — ${store.name}`,
    description: t.giftCardsIntro,
    path: "/gift-cards",
    body: html`<div class="flow"><h1>${t.giftCards}</h1><p>${t.giftCardsIntro}</p></div>
<ul class="amounts">${store.gift_card_denominations_cents.map(
      (cents) => html`<li><form method="post" action="${page.href("/cart")}">
<input type="hidden" name="action" value="add"><input type="hidden" name="item" value="g${cents}">
<button type="submit" aria-label="${t.addAmount(page.money(cents))}">${page.money(cents)}</button></form></li>`,
    )}</ul>`,
  };
}

export function messagePage(page: Page, heading: string, text: string): Document {
  return {
    title: `${heading} — ${page.store.name}`,
    description: text,
    noindex: true,
    body: html`<div class="flow prose"><h1>${heading}</h1><p>${text}</p><p><a class="tap" href="${page.href("/")}">${page.t.home}</a></p></div>`,
  };
}
