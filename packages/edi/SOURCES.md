# Where the EDI rules come from

`@endpaper/edi` was written by reading public guides and then coding and testing what they describe. This page names the guide behind each part, so you can check a rule for yourself.

[BookNet Canada](https://booknetcanada.ca/edi/) maintains the EDI standards for the Canadian book trade, and most of this package follows the documents it publishes. Thank you to BookNet Canada and to the booksellers, publishers and distributors who wrote them. Endpaper is an independent project; BookNet Canada, PubNet and X12 have not reviewed or endorsed it.

The package uses segment names, element positions and code values exactly as the guides define them, because a file cannot be read without them. The explanations, messages and code descriptions are Endpaper's own. No guide is copied into this repository. When this package and a guide disagree, trust the guide and [open an issue](https://github.com/ThomasMcCrossin/endpaper/issues).

## Supported versions

| Document | X12 version | Read | Write |
| --- | --- | --- | --- |
| 850 Purchase Order | 004010 | Yes | Yes |
| 855 Purchase Order Acknowledgement | 004010 | Yes | No |
| 856 Advance Ship Notice | 004010 | Yes | No |
| 810 Invoice | 004010 | Yes | No |
| 997 Functional Acknowledgement | 004010 | Yes | Yes |

The practice partner in `transports/virtual.ts` also writes 855, 856 and 810 files, for tests and demos only.

Not supported:

- Other versions, including the 003060 files most US suppliers use, and 005010. `stageInterchanges` reports them as errors and the 997 rejects the group.
- The cross-dock and returns variants of the BookNet guides.
- Books identified only by UPC, and 850 or 855 stores identified by anything but a SAN. The guides allow both.
- Other documents, such as 820 (remittance), 860 and 865 (order changes). They are reported as unsupported.

## Documents

The BookNet Canada guides are all on its [EDI documentation page](https://booknetcanada.atlassian.net/wiki/spaces/UserDocs/pages/1378400/EDI).

| Part | File | Source |
| --- | --- | --- |
| Envelope: `ISA`, `GS`, `ST` and their trailers | `x12.ts`, `interchange.ts` | BookNet Canada guides for each document, and its *Implementation Guidelines* (2004), "General X12 Technical Notes" |
| Line-feed segment ending, `*` between elements | `x12.ts` | Endpaper's default. The sender chooses these characters, and the reader takes them from the `ISA` |
| 850 | `po850.ts` | BookNet Canada, *4010 850 Purchase Order* (May 2005) |
| 855 | `poa855.ts` | BookNet Canada, *4010 855 Purchase Order Acknowledgement* (May 2005) |
| 855 line status codes (`ACK29`) | `ack-codes.ts` | BookNet Canada, *Acknowledgement Code List* v3.5. `MB` and `MC` come from the v3.6 draft and are never applied |
| 856 | `asn856.ts` | BookNet Canada, *4010 856 Advance Shipment Notice* (2005, updated June 2010) |
| 810 | `invoice810.ts` | BookNet Canada, *4010 810 Invoice* (May 2005) |
| 997 | `fa997.ts`, `interchange.ts` | BookNet Canada *Implementation Guidelines*, "X12 Functional Acknowledgement (997)". Its codes are listed in New York State's public [997 guide for 004010](https://dps.ny.gov/system/files/documents/2023/01/997fa_ig_v22_20160129.pdf) |

## Habits of real trading partners

PubNet's public [X12 best practices for point-of-sale providers](https://info.pubnet.org/support/technical-docs/x12-best-practices-pos/) describe how suppliers treat these files in practice. Some of its advice explains a rule that BookNet Canada's guides already set:

| Rule | BookNet Canada's guides | What PubNet's page adds |
| --- | --- | --- |
| The 850 always sends `AC` in `BEG07` | Require it | Some suppliers on older systems do not answer without it |
| Stores and suppliers are named by SAN, with no street address | Prefer the SAN, and have no address segments in the 850 | Suppliers ignore a street address and use the one they hold for the SAN |
| `CA` on a carton is the shipper's own number, unless the caller tells `parse856` it is an SSCC | Define `CA` that way | Some suppliers send other numbers under `CA` |

Other advice on that page is the reason for these rules:

- An ISBN may appear only once in an 850, and a quantity of zero is refused.
- A purchase order number can be held to a supplier's shorter limit.
- Acknowledged lines are matched to the order by ISBN, not by line number.

One file carries one functional group because PubNet refuses more, with [error 8999](https://info.pubnet.org/support/technical-docs/ftp-error-codes).

## Identifiers

| Identifier | File | Source |
| --- | --- | --- |
| SAN and its check character | `x12.ts` | [ANSI/NISO Z39.43](https://www.niso.org/publications/z3943-1993-r2017), Appendix A |
| ISBN-10 and ISBN-13 | `isbn.ts` | International ISBN Agency, [*ISBN Users' Manual*](https://www.isbn-international.org/content/isbn-users-manual/29) |
| SSCC-18 on cartons | `asn856.ts` | GS1, [Serial Shipping Container Code](https://www.gs1.org/standards/id-keys/sscc) |

Each distributor's SAN and document list in `distributors.ts` cites the public page it came from, which is not always the distributor's own.

## Endpaper's own choices

These are safety limits and design decisions, not rules from a guide:

- limits on file size, segments and findings
- holding a document for a person when it has an error, instead of guessing
- refusing to write an 850 line with a zero or unknown price; PubNet's page suggests leaving a zero price out
- the four effects a line status can have: `shipping`, `backordered`, `cancelled` and `separate`

Invoice totals are checked more strictly than the guides ask. BookNet Canada allows an invoice total to differ from its lines, taxes and shipping by one cent per line, for rounding. Endpaper works in exact fractions, rounds once per line, and holds an invoice with any difference for a person to check.

## Adding or changing a rule

Name the public source in your pull request and add it here. Describe the rule in your own words. Do not paste text, tables or sample files from a guide.
