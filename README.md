# Endpaper

An open-source, EDI-first bookstore operating system built for independent Canadian bookstores.

Endpaper is designed around the way Canadian book supply actually moves: X12 EDI purchase orders, acknowledgements, shipment notices, invoices, and functional acknowledgements, plus ISBN-13 product identity and ONIX 3.x metadata. It gives independent bookstores a self-hosted, inspectable alternative to closed retail back-office suites.

## Why EDI-first

The Canadian book trade runs on standards, not proprietary APIs. Endpaper treats those standards as the core of the system rather than an afterthought:

- **X12 CBISAC 4010** EDI documents: 850 Purchase Order, 855 Purchase Order Acknowledgement, 856 Advance Ship Notice, 810 Invoice, and 997 Functional Acknowledgement
- **Standard Address Numbers (SAN)** with mod-11 check-digit validation
- **ISBN-13** title and product identifiers
- **SSCC-18** carton and logistics-unit identifiers
- **ONIX 3.x** bibliographic and pricing metadata

## Wave 0: `@endpaper/edi`

Wave 0 ships the protocol foundation as a pure, zero-dependency TypeScript package:

- X12 CBISAC 4010 framing (`ISA`/`GS`/`ST`/`SE`/`GE`/`IEA`) with exact byte offsets and SAN mod-11 validation
- 850 Purchase Order builder
- 855 Purchase Order Acknowledgement parser covering all 54 CBISAC status codes and substitute qualifiers
- 856 Advance Ship Notice parser with HL/pack hierarchy traversal and SSCC-18 validation
- 810 Invoice parser using exact-rational arithmetic (no IEEE-754 floating-point drift)
- 997 Functional Acknowledgement parser and renderer
- Pluggable `EdiTransport` interface with an in-memory `VirtualPartnerTransport` simulator for local development and tests

## Quickstart

Requires Node.js 20 or newer.

```bash
git clone https://github.com/ThomasMcCrossin/endpaper.git
cd endpaper
npm install
npm test
npm run edi:demo
npm run check:oss
```

`npm run edi:demo` runs a synthetic purchase-order workflow through the virtual partner transport. `npm run check:oss` runs the repository clean-room and secret-hygiene guard.

## Roadmap highlights

- Pan-Canadian 13-jurisdiction tax engine: federal GST (5%) on printed books combined with provincial HST/PST/QST rules across all 10 provinces and 3 territories
- ONIX 3.x / BiblioShare title metadata ingestion and receiving workflows
- Provider- and agent-agnostic architecture: pluggable transports plus payment and catalog adapters; optional AI assistance strictly off by default
- Accounting interoperability aligned with BorealBooks `books.posting_batch/1` journal posting contracts

## License

Endpaper is licensed under the GNU Affero General Public License v3.0 (`AGPL-3.0-only`). See [`LICENSE`](./LICENSE) for the full text.

For how the system fits together, read [`ARCHITECTURE.md`](./ARCHITECTURE.md). For development setup, clean-room rules, and contribution licensing, read [`CONTRIBUTING.md`](./CONTRIBUTING.md). For vulnerability reporting, read [`SECURITY.md`](./SECURITY.md).
