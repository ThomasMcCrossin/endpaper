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

## Look inside a file

You need Node 22.19 or later. Run `npm install` once, then these commands, from the repository root.

```bash
npx endpaper edi validate packages/edi/samples/good/850-purchase-order.edi packages/edi/samples/good/810-invoice-freight-gst.edi packages/edi/samples/broken/850-wrong-segment-count.edi
```

```text
packages/edi/samples/good/850-purchase-order.edi: 850 0001: PO PO-2026-1001, 9 copies ordered
packages/edi/samples/good/810-invoice-freight-gst.edi: 810 0004: invoice INV-PO-2026-1001, PO PO-2026-1001, total $139.76
packages/edi/samples/good/810-invoice-freight-gst.edi: 810 0004: warning: A person must decide whether the freight tax of $0.63 is already inside the invoice tax or is charged on top. The total of $139.76 is right for one of those readings. [TAX_COVERAGE]
packages/edi/samples/broken/850-wrong-segment-count.edi: 850 0001: PO PO-2026-1001, 9 copies ordered
packages/edi/samples/broken/850-wrong-segment-count.edi: segment 17 (SE), byte 476: SE01 says 14 segments; the transaction has 15. [SE01]
```

`inspect` shows the envelope, then every segment with its non-empty elements and any problem under it. This is part of the output for one file:

```bash
npx endpaper edi inspect packages/edi/samples/broken/850-wrong-segment-count.edi
```

```text
packages/edi/samples/broken/850-wrong-segment-count.edi: 510 bytes, 19 segments
Interchange 000000001 from S1000012 to S2000024, test, 2026-10-15 14:30
  Separators: element "*", component ">", segment "\x0a"
  Group PO 1, version 004010
    850 0001: 15 segments from segment 3

...
   4        BEG  Purchase order header
              BEG01  00
              BEG02  SA
              BEG03  PO-2026-1001
              BEG05  20261015
              BEG07  AC
...
  17      SE  Transaction trailer
            SE01  14
            SE02  0001
            ^ segment 17 (SE), byte 476: SE01 says 14 segments; the transaction has 15. [SE01]
...
1 error, 0 warnings
```

- `-` reads standard input, and `--json` prints JSON. Text that is valid UTF-8 is shown as such; anything else is shown one character per byte.
- Exit code 0 means sound, 1 means problems were found, and 2 means the command could not run.
- Warnings alone do not change the exit code. An 855 that leaves copies unaccounted for, such as one with an unknown status or with statuses for fewer copies than were ordered, is reported as an error. So is an invoice total that is off by even one cent; [`SOURCES.md`](./SOURCES.md#endpapers-own-choices) says why.
- Byte positions count from 0. Segment numbers count from 1 across the whole file.
- Control characters from the file are printed as `\x1b` and the like.
- `npm run --silent endpaper -- edi inspect <file>` does the same as `npx endpaper`.

The same checks are available in code as `validateX12(bytes)`.

## Use it in another project

The package is not on npm yet. Pack it from a clone of this repository:

```bash
npm install
npm run edi:pack
```

This writes `packages/edi/endpaper-edi-0.1.0.tgz`. In your own project, install that file, with the path changed to where your clone is:

```bash
npm install ../endpaper/packages/edi/endpaper-edi-0.1.0.tgz
npx endpaper edi validate node_modules/@endpaper/edi/samples/good/850-purchase-order.edi
```

Save this as `read-order.mjs` and run `node read-order.mjs`:

```js
import { readFileSync } from "node:fs";
import { stageInterchanges } from "@endpaper/edi";

const bytes = readFileSync("node_modules/@endpaper/edi/samples/good/850-purchase-order.edi");
const { ok, transactions } = stageInterchanges(bytes);
console.log(ok ? "The envelope is sound." : "The envelope has problems.");
for (const { st01, po_references, document } of transactions) {
  console.log(st01, po_references.join(", "));
  if (document.type === "850") console.log(`${document.value.lines.length} lines`);
}
```

It prints:

```text
The envelope is sound.
850 PO-2026-1001
3 lines
```

The same import works in TypeScript with `NodeNext` or `Bundler` module resolution. `@endpaper/edi/isbn` holds the ISBN helpers on their own.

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
