# Endpaper

An open-source, EDI-first bookstore operating system built for independent Canadian bookstores.

Endpaper is designed around the way Canadian book supply actually moves: X12 EDI purchase orders, acknowledgements, shipment notices, invoices, and functional acknowledgements, plus ISBN-13 product identity and ONIX 3.x metadata. It gives independent bookstores a self-hosted, inspectable alternative to closed retail back-office suites.

Running a bookstore? Start with the [Getting started guide for bookstore owners](./docs/shop-owner-guide.md) — it explains in plain words what Endpaper does today, what is not built or connected yet, and how to set up and use a store step by step.

## Why EDI-first

The Canadian book trade runs on standards, not proprietary APIs. Endpaper treats those standards as the core of the system rather than an afterthought:

- **X12 CBISAC 4010** EDI documents: 850 Purchase Order, 855 Purchase Order Acknowledgement, 856 Advance Ship Notice, 810 Invoice, and 997 Functional Acknowledgement
- **Standard Address Numbers (SAN)** with mod-11 check-digit validation
- **ISBN-13** title and product identifiers
- **SSCC-18** carton and logistics-unit identifiers
- **ONIX 3.x** bibliographic and pricing metadata (ingestion planned)

## Packages

- [`packages/domain`](./packages/domain/README.md) (`@endpaper/domain`): money arithmetic and Canadian sales tax for all 13 provinces and territories
- [`packages/contracts`](./packages/contracts/README.md) (`@endpaper/contracts`): interfaces and schemas for payments, email, shipping, catalogue feeds, optional AI, entitlements, and `books.posting_batch/1` accounting export
- [`packages/edi`](./packages/edi/README.md) (`@endpaper/edi`): X12 framing, the five book-trade documents, SFTP and practice-partner transports, and the distributor directory, in plain TypeScript with no runtime dependencies
- [`packages/worker`](./packages/worker/README.md) (`@endpaper/worker`): the server, a Cloudflare Worker with one private database per bookstore, the EDI control plane, delivery receiving, the setup wizard, catalogue import, the till's server side, the online store, and daily accounting export
- [`apps/admin`](./apps/admin/README.md) (`@endpaper/admin`): the admin screens
- [`apps/playground`](./apps/playground/README.md) (`@endpaper/playground`): one offline page that explains an EDI file without uploading it
- [`packages/storefront`](./packages/storefront/README.md) (`@endpaper/storefront`): server-rendered shop in English and French that works without JavaScript
- [`packages/pos`](./packages/pos/README.md) (`@endpaper/pos`): installable till that keeps selling offline and sends each sale once
- [`packages/migration`](./packages/migration/README.md) (`@endpaper/migration`): dry-run importer for catalogue, stock, customer and store-credit CSV files

## Quickstart

Requires Node.js 22.19 or newer.

```bash
git clone https://github.com/ThomasMcCrossin/endpaper.git
cd endpaper
npm install
npm run typecheck
npm test
npm run edi:demo
npm run check:oss
```

`npm run edi:demo` runs synthetic purchase orders through the virtual partner transport, first one order, then two in a single interchange, then one that the partner answers with deliberate mistakes. It needs no credentials or network. `npm run check:oss` looks for secrets, home directories, private network addresses and personal email addresses. [`CONTRIBUTING.md`](./CONTRIBUTING.md) explains how to add your own terms to it.

To run the server and create a store, follow [`packages/worker`](./packages/worker/README.md).

## Roadmap highlights

- ONIX 3.x / BiblioShare title metadata ingestion (`packages/onix`), building on the delivery receiving workflows already in `@endpaper/worker`
- Live payment, shipping, catalogue-feed, and additional email (SES/SMTP) adapters behind the interfaces in `@endpaper/contracts` (Resend and Postmark email are already built into `@endpaper/worker`); optional AI assistance stays strictly off by default
- Expanded accounting integrations beyond the `books.posting_batch/1` contract in `@endpaper/contracts` and daily till journal export in `@endpaper/worker` (such as supplier 810 invoice export and deeper BorealBooks integration)
- Additional EDI transports (such as PubNet and AS2) alongside the built-in SFTP transport, plus admin and till screens for cash drawers, gift cards, store credit, and CSV catalogue uploads

## License

Endpaper is licensed under the GNU Affero General Public License v3.0 (`AGPL-3.0-only`). See [`LICENSE`](./LICENSE) for the full text.

For how the system fits together, read [`ARCHITECTURE.md`](./ARCHITECTURE.md). For development setup, sample-data rules, and contribution licensing, read [`CONTRIBUTING.md`](./CONTRIBUTING.md). For community expectations, read [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md). For vulnerability reporting, read [`SECURITY.md`](./SECURITY.md).
