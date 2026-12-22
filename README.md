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

## Packages

- [`packages/domain`](./packages/domain/README.md) (`@endpaper/domain`): money arithmetic and Canadian sales tax for all 13 provinces and territories
- [`packages/contracts`](./packages/contracts/README.md) (`@endpaper/contracts`): interfaces for payments, email, shipping, catalogue feeds, optional AI and accounting export
- `packages/edi` (`@endpaper/edi`): the EDI foundation described below, a pure TypeScript package with no runtime dependencies
- [`packages/worker`](./packages/worker/README.md) (`@endpaper/worker`): the server, a Cloudflare Worker with one private database per bookstore, the EDI control plane, the setup wizard, catalogue import, the till's server side and the online store
- [`apps/admin`](./apps/admin/README.md) (`@endpaper/admin`): the admin screens
- [`packages/storefront`](./packages/storefront/README.md) (`@endpaper/storefront`): server-rendered shop in English and French that works without JavaScript
- [`packages/pos`](./packages/pos/README.md) (`@endpaper/pos`): installable till that keeps selling offline and sends each sale once
- [`packages/migration`](./packages/migration/README.md) (`@endpaper/migration`): dry-run importer for catalogue, stock, customer and store-credit CSV files

## `@endpaper/edi`

- X12 CBISAC 4010 framing (`ISA`/`GS`/`ST`/`SE`/`GE`/`IEA`) with exact byte offsets and SAN mod-11 validation
- 850 Purchase Order builder
- 855 Purchase Order Acknowledgement parser covering all 54 CBISAC status codes and substitute qualifiers
- 856 Advance Ship Notice parser with HL/pack hierarchy traversal and SSCC-18 validation
- 810 Invoice parser using exact-rational arithmetic (no IEEE-754 floating-point drift)
- 997 Functional Acknowledgement parser and renderer
- Interchanges carrying several transaction sets: `stageInterchanges` gives each ST/SE its own control numbers, purchase order references and errors, `acknowledgeGroup` builds the 997 that accepts or rejects each one, and `correlate997` ties a partner's 997 back to what you sent
- Pluggable `EdiTransport` interface with two implementations: `SftpEdiTransport`, and an in-memory `VirtualPartnerTransport` for local development and tests
- Directory of distributors that supply Canadian bookstores, with `matchCanadianDistributor` for names as they appear on orders and invoices

### Connecting over SFTP

`SftpEdiTransport` holds the folder, naming and settlement rules. You supply the function that opens an SFTP session, so the package needs no SSH library and never sees a password or key.

```ts
import { SftpEdiTransport, type SftpConnect } from "@endpaper/edi";

declare const connect: SftpConnect; // your SFTP library, wrapped

const transport = new SftpEdiTransport({
  host: "sftp.example.com",
  username: "northern-leaf",
  knownHostFingerprint: "SHA256:...", // from the partner, not from the first connection
  folders: { inbound: "/out", outbound: "/in", archive: "/out/archive" },
  capabilities: { supportsMultiSt: true, supportedDocuments: ["850", "855", "856", "810", "997"], environment: "sandbox" },
}, connect);
```

The session opener must pass the server's fingerprint to `verifyHost` before it authenticates. The transport refuses to touch a file otherwise.

### Distributor directory

Each SAN and document list in `distributors.ts` cites the public page it came from. `null` means no public page confirms it, so ask the distributor. Confirm every SAN with the distributor before your first live order. To add or correct an entry, open a pull request with a public source; prices, terms, account numbers and contacts are not accepted.

## Quickstart

Requires Node.js 22.19 or newer.

```bash
git clone https://github.com/ThomasMcCrossin/endpaper.git
cd endpaper
npm install
npm test
npm run edi:demo
npm run check:oss
```

`npm run edi:demo` runs synthetic purchase orders through the virtual partner transport, first one order, then two in a single interchange, then one that the partner answers with deliberate mistakes. It needs no credentials or network. `npm run check:oss` runs the repository clean-room and secret-hygiene guard.

To run the server and create a store, follow [`packages/worker`](./packages/worker/README.md).

## Roadmap highlights

- ONIX 3.x / BiblioShare title metadata ingestion and receiving workflows
- Live payment, email, shipping and catalogue adapters behind the interfaces in `@endpaper/contracts`; optional AI assistance strictly off by default
- Accounting export using BorealBooks `books.posting_batch/1` journal posting contracts

## License

Endpaper is licensed under the GNU Affero General Public License v3.0 (`AGPL-3.0-only`). See [`LICENSE`](./LICENSE) for the full text.

For how the system fits together, read [`ARCHITECTURE.md`](./ARCHITECTURE.md). For development setup, clean-room rules, and contribution licensing, read [`CONTRIBUTING.md`](./CONTRIBUTING.md). For vulnerability reporting, read [`SECURITY.md`](./SECURITY.md).
