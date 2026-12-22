# @endpaper/domain

Canadian retail money and sales tax in plain TypeScript: no runtime dependencies, no I/O, integer cents throughout.

```ts
import { computeCartTax, cashRound, fmtCad } from "@endpaper/domain";

const cart = computeCartTax({
  destination: { country: "CA", province: "QC" },
  date: "2026-01-15",
  lines: [
    { id: "novel", amount_cents: 2000, tax_class: "book" },
    { id: "mug", amount_cents: 1999, tax_class: "standard" },
  ],
});

cart.tax_cents; // 399: GST 100 on the book, GST 100 + QST 199 on the mug
cart.components; // GST and QST totals, for receipts and accounting
fmtCad(cashRound(cart.total_cents), "fr-CA"); // "44,00 $"
```

## Rates

Rates are integers in tenths of a basis point (`1000` = 1%), so Quebec's 9.975% is exactly `9975`.

| Jurisdiction | Standard goods | Qualifying printed books | Rules start |
|---|---|---|---|
| AB, NT, NU, YT | 5% GST | 5% GST | 2008-01-01 |
| BC | 5% GST + 7% PST | 5% GST | 2013-04-01 |
| MB | 5% GST + 7% RST | 5% GST | 2019-07-01 |
| SK | 5% GST + 6% PST | 5% GST | 2017-03-23 |
| QC | 5% GST + 9.975% QST, not compounded | 5% GST | 2013-01-01 |
| ON | 13% HST | 13% less 8% rebate | 2010-07-01 |
| NS | 14% HST (15% before 2025-04-01) | 14% less 9% rebate (15% less 10%) | 2010-07-01 |
| NB | 15% HST | 15% less 10% rebate | 2016-07-01 |
| PE | 15% HST | 15% less 10% rebate | 2016-10-01 |
| NL | 15% HST | 15% less 10% rebate | 2018-01-01 |
| Outside Canada | 0% | 0% | any date |

A date before a jurisdiction's first rule throws.

## Behaviour to know about

- **No default province.** Pass `province`, or the store's `home_province`. With neither, the engine throws.
- **`country` is where the goods are delivered.** A visitor buying in the store is a domestic sale, so do not pass their home country. It must be a two-letter ISO code (`GB`, not `UK`).
- **Rounding** is half away from zero, per line and per component, so returning a whole line mirrors its sale. Returning part of one does not: five items at $12.10 in Quebec collect 906 cents of tax, but five separately rounded returns refund 910. Use `computeReturnTax`, which refunds the tax on what was held less the tax on what is kept, so successive returns add up to the original.
- **Book rebates:** the customer's tax is computed at the net 5% rate and the rebate is the remainder. Rounding the two separately can charge a cent too much or too little.
- **Shipping** follows the goods in proportion to their value by default. Use `shipping_treatment: "standard_rated"` to tax it all as standard goods. Gift cards use the `zero` class; also set `gift_card: true` on the line, so that its share of the shipping (all of it on a gift-card-only order) is taxed as standard. Delivering a gift card is generally a taxable service.
- **Registration.** Pass `not_collected` (for example `["GST", "HST"]`) for taxes the store is not registered to collect. Those components and their rebates are left out; the others still apply.
- **`classifyBookTax` is a suggestion.** It returns `needs_review` when a catalogue record cannot settle the question, or when provinces treat the item differently. Examples are e-books, colouring books, audiobooks on CD, magazines, and printed books with no ISBN.

## Not modelled

- The temporary federal GST/HST relief from 2024-12-14 to 2025-02-15, which covered printed books and some other goods. Do not use this engine to recompute sales from that period.
- Whether a store has to register for a tax, such as another province's PST, RST or QST. The engine reports the destination's full tax unless you pass `not_collected`.
- Point-of-sale relief for First Nations customers, and category exemptions such as children's clothing.

This is software, not tax advice. Confirm your setup with your accountant.
