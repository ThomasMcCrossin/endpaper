# @endpaper/storefront

A server-rendered bookstore site in English and Canadian French. It works with JavaScript off. It is a function from `Request` to `Response` and uses only web standards.

```ts
import { createStorefront } from "@endpaper/storefront";

const storefront = createStorefront({ source, orders, now: () => new Date() });
export default { fetch: (request: Request) => storefront.fetch(request) };
```

## Dev server

```bash
npm run dev --workspace @endpaper/storefront
```

It serves a synthetic store from memory on `PORT`, or on a free port, and prints the URL.

## Ports

You provide both. They are documented in `src/types.ts`.

- `StorefrontSource` reads the store profile, titles, categories, events and sitemap entries.
- `OrderPort` takes a server-priced order. It answers accepted, redirect (https) or rejected. It must treat a repeated idempotency key as the same order.

## Behaviour

- The store's primary language (`default_locale`) is served without a prefix. The other language, if any, is under `/en` or `/fr`. A single-language store has no prefix.
- A French-first store with both languages redirects its old `/fr` addresses to the unprefixed ones.
- The cart is a cookie of ISBNs, gift card amounts and quantities. Prices are read from the source on every render.
- Catalogue pages are publicly cacheable and hold nothing about the visitor. Cart, checkout and order pages are not stored.
- A hosted payment redirect is shown as a link on an interstitial page, because `form-action 'self'` blocks redirects after a form post.
- The cart is cleared when the order port answers accepted. It is kept after a payment redirect.

## What it does not do

- It takes no payments and never sees card data.
- It does not reserve stock, send email or keep orders.
- It has no accounts and no rate limiting. Put limits in front of it.
