# @endpaper/storefront

A server-rendered bookstore site in English and Canadian French. It ships no JavaScript. It is a function from `Request` to `Response` and uses only web standards.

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
- `OrderPort` takes a server-priced order. It answers accepted, redirect (https), already placed or rejected. A repeated idempotency key must never create a second order: the same order gets the first answer, a different one, or one whose first order is already closed, gets already placed. Only what the shopper submitted is compared, never the tax date. A rejection must not use up the key.

## Behaviour

- The store's primary language (`default_locale`) is served without a prefix. The other language, if any, is under `/en` or `/fr`. A single-language store has no prefix.
- A French-first store with both languages redirects its old `/fr` addresses to the unprefixed ones.
- The cart is a cookie of ISBNs, gift card amounts and quantities, plus the order's idempotency key. Prices are read from the source on every render.
- Catalogue pages are publicly cacheable and hold nothing about the visitor. Cart, checkout and order pages are not stored.
- A hosted payment redirect is shown as a link on an interstitial page, because `form-action 'self'` blocks redirects after a form post.
- The cart is cleared when the order port answers accepted or already placed. It is kept after a payment redirect.
- The idempotency key stays with the cart until the shopper changes the items or quantities, so reloading checkout and submitting again after a lost response or a rejection cannot place a second order. A quantity the store caps or a title it drops keeps the key.
- Checkout marks a book with none on the shelf as a special order. If the last copy sells while the shopper is on that page, they are shown the change and asked to place the order again.
- With shipping off, checkout and the order-received page say to pick up and pay in store.
- A store with `gst_hst_registered: false` charges no GST or HST. With `qst_registered: false` as well it charges no QST.

## What it does not do

- It takes no payments and never sees card data.
- It does not reserve stock, send email or keep orders.
- It has no accounts and no rate limiting. Put limits in front of it.
