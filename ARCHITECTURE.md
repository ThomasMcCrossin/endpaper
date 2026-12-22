# Architecture

Endpaper is organized as a set of pure TypeScript packages behind a thin, tenant-isolated runtime. Core protocol and business logic is portable and locally testable; deployment concerns live at the edges.

## Runtime target

The hosted target is **Cloudflare Workers** with a **per-tenant SQLite Durable Object (`BusinessDO`)**:

- One Durable Object per bookstore tenant provides isolated single-tenant state.
- SQLite transactions inside the Durable Object give transactional integrity for receiving, invoicing, and inventory updates.
- Tenant data never shares a database or object instance, eliminating cross-tenant data leakage by construction.

The build is not locked to the runtime: every domain package is plain TypeScript with no platform-specific dependencies, so it runs under Node.js/Vitest for development and tests, inside Workers for deployment, or in any other JS/TS runtime.

## Package layout

- `packages/edi` (`@endpaper/edi`) — X12 CBISAC 4010 framing, validation, document parsers/builders, multi-transaction staging and 997 correlation, the `EdiTransport` interface with SFTP and virtual-partner adapters, and the Canadian distributor directory. Zero runtime dependencies.
- `packages/domain` (`@endpaper/domain`) — integer-cent money arithmetic and 13-jurisdiction Canadian sales tax. Zero runtime dependencies.
- `packages/contracts` (`@endpaper/contracts`) — interfaces and schemas for payments, email, shipping, catalogue feeds, optional AI and accounting export. Depends only on `zod`.
- `packages/storefront` (`@endpaper/storefront`) — a `fetch(request)` handler that renders the public shop. Store data and order submission come through the `StorefrontSource` and `OrderPort` interfaces. Depends on `domain`.
- `packages/pos` (`@endpaper/pos`) — the browser till: IndexedDB sale queue, service worker and sync. Its README defines the two server endpoints and the idempotency rules they must follow. Depends on `domain` and the ISBN helpers in `edi`.
- `packages/migration` (`@endpaper/migration`) — CSV parsing, validation and import planning. Writing goes through an `ImportSink` that the runtime supplies. Depends on `domain` and the ISBN helpers in `edi`.
- Future: `packages/onix` (ONIX 3.x metadata ingestion).

Packages depend on pure shared primitives rather than on each other's internals or on a web framework.

## Pluggable transports and providers

Exchange with trading partners is abstracted behind small interfaces:

```ts
interface EdiTransport {
  readonly name: string;
  readonly capabilities: EdiTransportCapabilities; // multi-ST support, document types, environment
  list(): Promise<EdiTransportObject[]>;
  put(input: EdiPutInput): Promise<EdiPutResult>;
  get(id: string): Promise<Uint8Array>;
  settle(id: string, input: EdiSettleInput): Promise<void>;
}
```

The X12 document logic never touches a wire protocol directly. Two implementations ship with the package: `SftpEdiTransport`, which takes its SFTP session from the caller, and the in-memory `VirtualPartnerTransport` used for local development and tests. PubNet, AS2 and other networks map onto the same interface. The same boundary pattern applies to catalog feeds, payment terminals, and accounting exports using the `books.posting_batch/1` journal posting contract.

One file can carry several transaction sets under a single ISA/GS envelope. `stageInterchanges` splits it into one record per ST/SE, keyed by its control numbers, so a damaged transaction is rejected in the 997 without holding back its siblings.

## Deterministic-first design

EDI parsing, exact-rational invoice reconciliation, tax calculation, and receiving matching are fully deterministic and reproducible. No model call or network service is required to parse a document, post an invoice, or receive a carton.

Any optional AI/LLM extraction or assistance is strictly opt-in and off by default. It is an accelerator at the edge of the system, never a prerequisite to run a bookstore, and never the authority for financial or inventory state.

## Security and clean-room hygiene

- Input bounds are enforced at protocol boundaries: maximum byte size, segment limits, and strict field validation.
- All monetary arithmetic is exact-rational; no IEEE-754 floating-point accumulation for totals or line extensions.
- `npm run check:oss` runs in CI to guard against accidental leakage of secrets, credentials, private tenant data, or internal references in the public repository.
