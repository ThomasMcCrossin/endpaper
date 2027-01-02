# @endpaper/pos

A till that runs in the browser and keeps selling when the internet is down.

## Run it

```bash
npm run dev --workspace @endpaper/pos     # builds, serves a synthetic store, prints the URL
npm run build --workspace @endpaper/pos   # writes packages/pos/dist/
```

`PORT` sets the dev server port. [`@endpaper/worker`](../worker/README.md#till) serves this build at `/pos/`, so there is nothing to host separately. For another server, serve `dist/` over HTTPS (or localhost), at any path, from the same origin as `/api/pos/`. Connect once so the till can download the catalogue.

## Server contract

The server must implement four endpoints. [`@endpaper/worker`](../worker/README.md#till) does; `test/support/receiver.ts` is a small reference for `POST /api/pos/sales`.

### `GET /api/pos/catalogue`

```json
{
  "schema": "endpaper.pos_catalogue/1",
  "generated_at": "2026-01-15T12:00:00Z",
  "store": { "name": "Northern Leaf Books", "address": ["12 Example Lane"],
             "gst_hst_number": "000000000 RT0000", "province": "ON", "time_zone": "America/Toronto" },
  "items": [{ "sku": "NL-1001", "title": "A Title", "author": "A Name", "isbn": "...",
              "barcode": "...", "price_cents": 2499, "tax_class": "book" }]
}
```

A Quebec store may add `"qst_number"` to `store`. Receipts print it under the GST/HST number, only when `province` is `QC`. Leave it out, or send `null` or `""`, when there is none; the till then omits it from the sale's `store`.

Receipts start in French when `province` is `QC` and in English otherwise. The cashier can pick the other language; the pick lasts until the page is reloaded.

A store not registered for GST/HST sends `"gst_hst_number": null`. The till then charges no GST or HST and leaves the registration line off receipts. In Quebec it charges no QST either, unless `qst_number` is sent. A missing or empty number is refused.

`tax_class` is `book`, `standard`, `zero` or `exempt`. SKUs must be unique. A SKU made only of digits must be shorter than 10 digits, because 10 or more digits are read as barcodes, partial barcodes, or bad lengths.

An item with `"tax_class": "needs_review"` is not for sale. The till keeps its SKU, title and codes so a scan can be told apart from an unknown one.

### `POST /api/pos/sales`

Headers: `Content-Type: application/json`, `Idempotency-Key: <sale_id>`. The body is one `endpaper.pos_sale/1` document (`SaleDocument` in `src/sale.ts`). The till replays the same bytes until it gets an answer.

| Server has for this key | Reply |
| --- | --- |
| nothing | store the sale; `201 {"sale_id": "...", "status": "accepted"}` |
| the same body | `200 {"sale_id": "...", "status": "already_accepted"}` |
| a different body | `409 {"error": "idempotency_conflict", "message": "..."}` |

- Check and store in one transaction, so two requests with one key make one sale.
- A 2xx counts only if it names the `sale_id` and one of the two statuses.
- `401` or `403`: the till stops sending, keeps everything, and links to `/admin/login?next=till` on the same origin. The server should return to the till after sign-in.
- `408`, `425`, `429`, other `409`, `5xx`: retried with backoff. `Retry-After` is honoured.
- Any other `4xx`: the sale is parked for a person, with `message` shown. Later sales still go.

### `GET /api/pos/sales/lookup?receipt_number=…`

Returns the stored sale matching `receipt_number`, every prior refund against it, and what copies, amounts and per-card balances remain refundable. Answers `404` when no sale matches, or `409` (`ambiguous_receipt`) with candidate `sale_id`s when two registers issued the same receipt number (retry with `&sale_id=…`).

### `POST /api/pos/refunds`

Headers: `Content-Type: application/json`, `Idempotency-Key: <refund_id>`. The body is one `endpaper.pos_refund_request/1` document (`RefundRequest` in `src/refund.ts`). Refunds are **online only** and are never queued in IndexedDB: the server must check what was already refunded on the sale before recording another refund.

- Returning copies in pieces uses the original sale's discounted amounts and tax rules (`computeReturnTax`) so successive partial refunds add up to the exact sale total.
- 5-cent cash rounding applies only to the non-card remainder when cash is refunded.
- Card refunds record the terminal approval code and can never exceed what that card paid on the original sale.
- A till guides card money back to the card, but cash is allowed: what goes beyond the sale's cash part (`cash_part_cents`, the total less what cards paid), in exact cents before rounding, is recorded as `card_money_as_cash_cents`. A till can warn before using the card terminal with `cardMoneyAsCash(saleCash(refundable), cents_to_be_paid_in_cash)`. Who may refund, and whether approval is needed, is decided by the server.
- Each line records `restock_quantity` (`0..quantity`); un-restocked copies are damaged and stay off the shelf.
- The till's refund screen also reads each earlier refund with `GET /api/pos/refunds/<refund_id>`, because the exact amounts of the next one depend on them, and `GET /api/pos/permissions`, to learn whether the signed-in person may refund.
- Replaying the same `Idempotency-Key` with the same body answers `200 {"refund_id": "...", "status": "already_accepted", "refund": ...}`; a different body answers `409 idempotency_conflict`; exceeding remaining copies or card limits answers `409`.

## Refunding at the till

**Refund** in the header finds a sale by its receipt number, or from this till's latest sales. The cashier taps or scans what is coming back, marks damaged copies, gives a reason, and sees the exact refund with tax before anything is given back.

- The screen offers what a gift card or store credit paid first, then the card, then cash. What was paid that way usually goes back that way, but cash for the rest is one button and asks nothing more. The till will not take more than a gift card, store credit or card payment can be given.
- The till asks the server whether the person may refund when the screen opens, before it looks a sale up, and again just before the card step. Someone who may not is told to ask someone who may. Someone who needs approval is told that approval is not available yet, and is not offered a way to record.
- The card is refunded on the terminal before the refund is recorded, so the till also looks the sale up again just before that step. If the server then refuses, the approval code stays on the screen and the till says nothing was recorded and not to refund the card again.
- Cash is given only after the screen says the refund is recorded.
- One refund at a time is kept in IndexedDB with its `refund_id` until **Finish** on its recorded screen, so a reload does not lose it and an answer never clears it. It is never sent by itself. If an answer is lost, **Check again** only GETs the refund with the same ID. A refund that was ever sent can be cancelled only once the server says it does not have it; the cancelled ID is remembered for that sale and checked again on the next unlock.
- The receipt is shown on the screen and can be printed in English or French. Earlier refunds on a sale can be printed again.

`src/refund-desk.ts` decides all of this without a screen; `src/app/refund.ts` draws it.

## How sales are kept

- A sale, its outbox entry, its receipt number and the cleared cart are written in one IndexedDB transaction. The screen says saved only after it commits.
- If the browser closes the database, the till reopens it once. A sale that cannot be saved says whether to free storage, reload or retry.
- A retry wait never exceeds 24 hours, and ends early if the device clock is moved back to before it was set.
- No sale completes while the device clock is more than an hour earlier than the catalogue's `generated_at`, so an old tax rate cannot be used. The till says so, blocks Pay and keeps the open sale until the clock is corrected. It warns, without blocking, when a fresh download shows the clock more than an hour ahead.
- The Sales screen can save a copy of each sale that needs attention, or all of them in one file, as the exact JSON the till sends. The sales stay on the till.
- Nothing is deleted before the server acknowledges it. Acknowledged sales are removed after 30 days.
- A Web Lock stops two tabs sending at once. Without `navigator.locks` they may both send a sale; the server's idempotency key is what keeps it to one.
- The till asks for persistent storage. A browser can refuse, and clearing site data deletes unsent sales.
- Receipt numbers are `<register>-<sequence>`. The register id is random per device and is not checked against other devices.

## Prices

The till downloads the catalogue when it opens, on reconnect, on becoming visible with prices over an hour old, and every four hours. A background download that fails says nothing, and one is not applied while a payment is open. "Prices from" shows the age of what is in use. Scanning an item held for a tax decision says so instead of offering manual entry.

## Money

Tax comes from `computeCartTax` for the store's province on the store's local date. Cash is rounded to 5 cents only on what is left after card payments, and only when cash is taken. The rounding is its own field; tax is not rounded to match. Cash is accepted only in multiples of 5 cents.

Card payments are taken on a separate terminal and the till records the approval code. `CardTerminal` in `src/card.ts` is the port for a connected terminal. No adapter ships, and the built app does not load one: a host calls `start({ terminal })` from `src/app/main.ts`. An unknown outcome blocks the sale until it is checked or resolved by hand. The till never sends a second charge for it.

## Updates

A new version waits. The Update button appears when the cart is empty. If every till window is closed, the browser may switch versions on the next open; the open cart is kept.

## Not built

- Refunding a card through a connected terminal (the steps are in `src/refund.ts`; the refund screen uses the approval code from a separate terminal)
- Choosing store credit for a named customer in place of cash or card on a refund (the server accepts it)
- Till screen UI for gift cards and store credit (rules, code handling, bilingual card slip, online client and server contract are in `src/stored-value.ts`; [`@endpaper/worker`](../worker/README.md#gift-cards-and-store-credit) serves it)
- Refunds without a receipt or separate sale voids (a mistaken sale is undone by refunding all of it)
- Deposits, special orders
- Tax-exempt customers, sales to another province
- Stock levels
- A screen for counting the cash drawer (the rules are in `src/drawer.ts`; [`@endpaper/worker`](../worker/README.md#cash-drawer) serves it), cash drawer control, end-of-day reports
- Direct receipt printer commands (receipts use browser print, 80 mm)
- A French user interface (only receipts are in French)
- Sign-in itself; the server owns it (the till only links to it)

The tests run in Node with `fake-indexeddb`. They do not cover real browsers, scanners, terminals or printers.
