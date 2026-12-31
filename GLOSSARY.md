# Endpaper Glossary
EDI-first, AGPL-3.0-only OS for independent Canadian bookstores.

## Runtime
- `BusinessDO`: Per-tenant SQLite Durable Object (store state, EDI control plane, inventory).
- `TenantRegistry`: Durable Object mapping hostnames to stores (no store data). Self-hosted = one tenant.

## Packages
- `@endpaper/edi`: X12 framing, docs, `stageInterchanges`, transports, distributor directory.
- `@endpaper/domain`: Integer-cent math, book tax classes, 13-jurisdiction Canadian tax.
- `@endpaper/contracts`: Zod ports for adapters, opt-in AI (off), `books.posting_batch/1` export.
- `@endpaper/worker`: Cloudflare Worker (`/platform/*`, `BusinessDO`, `TenantRegistry`, setup, `/pos/`).
- `@endpaper/admin` (`apps/admin`): Pure HTML admin views and API types.
- `@endpaper/storefront`: Zero-JS EN/FR SSR shop (`fetch(request)`).
- `@endpaper/pos`: Offline till (`endpaper.pos_catalogue/1`, `endpaper.pos_sale/1`), IndexedDB outbox.
- `@endpaper/migration`: Dry-run CSV importer (catalogue, inventory, customers, store credit).

## Ports
- `EdiTransport` (`@endpaper/edi`): `list`/`put`/`get`/`settle`; `SftpEdiTransport`, `VirtualPartnerTransport`.
- `StorefrontSource`, `OrderPort` (`@endpaper/storefront`): Read port and idempotent order port.
- `ImportSink` (`@endpaper/migration`): Runtime write port for planned imports.

## Standards, Money & Tax
- EDI: X12 CBISAC 4010 (850 PO, 855 Ack, 856 ASN, 810 Invoice, 997 FA); SAN mod-11, ISBN-13, SSCC-18. `stageInterchanges` splits multi-ST files per ST/SE.
- Money/tax: Safe integer cents, exact-rational math (no floats); rates in tenths of a bp (`100_000`=100%). 13 Canadian jurisdictions (GST/HST/PST/RST/QST); `TaxClass`: `book`/`standard`/`zero`/`exempt`; `BookTaxClass` adds `needs_review` (no `exempt`).

## Public-Repo Rules
- Synthetic fixtures only. No secrets, real business/customer/supplier data, private hostnames, private repo names, personal names, emails, or internal ops terms. Run `npm run check:oss`.
