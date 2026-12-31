# `@endpaper/edi`

The EDI foundation of [Endpaper](../../README.md): X12 framing, book-trade documents and partner transports in plain TypeScript, with no runtime dependencies.

- X12 CBISAC 4010 framing (`ISA`/`GS`/`ST`/`SE`/`GE`/`IEA`) with exact byte offsets and SAN mod-11 validation
- 850 Purchase Order builder
- 855 Purchase Order Acknowledgement parser covering the 54 status codes on BookNet Canada's list and substitute qualifiers
- 856 Advance Ship Notice parser with HL/pack hierarchy traversal and SSCC-18 validation
- 810 Invoice parser using exact-rational arithmetic (no IEEE-754 floating-point drift)
- 997 Functional Acknowledgement parser and renderer
- Interchanges carrying several transaction sets: `stageInterchanges` gives each ST/SE its own control numbers, purchase order references and errors, `acknowledgeGroup` builds the 997 that accepts or rejects each one, and `correlate997` ties a partner's 997 back to what you sent
- Pluggable `EdiTransport` interface with two implementations: `SftpEdiTransport`, and an in-memory `VirtualPartnerTransport` for local development and tests
- Directory of distributors that supply Canadian bookstores, with `matchCanadianDistributor` for names as they appear on orders and invoices
- [Sample files](samples/README.md): good and broken 850, 855, 856, 810 and 997 files with the expected result for each

## Sources and supported versions

The package reads and writes X12 version 004010 as BookNet Canada's public guides describe it for the Canadian book trade. [`SOURCES.md`](./SOURCES.md) lists the guide behind each part, the supported versions, and what is Endpaper's own choice.

## Connecting over SFTP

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

## Distributor directory

Each SAN and document list in `distributors.ts` cites the public page it came from. `null` means no public page confirms it, so ask the distributor. Confirm every SAN with the distributor before your first live order. To add or correct an entry, open a pull request with a public source; prices, terms, account numbers and contacts are not accepted.

## Checks

From the repository root:

```bash
npx vitest run packages/edi
npm run edi:demo
```
