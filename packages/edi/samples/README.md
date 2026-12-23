# Sample EDI files

Example 850 (purchase order), 855 (order acknowledgement), 856 (ship notice), 810 (invoice) and 997 (functional acknowledgement) files, both good and broken. The companies, titles, orders and invoices in them are made up. The ISBNs are low test numbers with valid check digits. Some catalogues list them against real books, which have nothing to do with these files.

In these files the line break is the segment terminator, so each line is one segment. Do not reformat them or change their line endings.

[`expected.json`](expected.json) says what the package reports for each file: document types, PO numbers, whether the framing is sound (`ok`), each finding, and a few facts such as copies and totals in cents. [`samples.test.ts`](../test/samples.test.ts) checks those results against the files.

## Good files

Northern Leaf Books (SAN 1000012) orders from Maple Book Distribution (SAN 2000024) on 2026-10-15. All but the two-order file follow one order, PO-2026-1001.

| File | What it shows |
| --- | --- |
| [`850-purchase-order.edi`](good/850-purchase-order.edi) | 3 titles, 9 copies |
| [`997-order-accepted.edi`](good/997-order-accepted.edi) | The order file was received and accepted |
| [`855-one-backordered.edi`](good/855-one-backordered.edi) | 8 copies shipping, 1 backordered |
| [`856-one-carton.edi`](good/856-one-carton.edi) | One carton of 8 copies with its barcode (SSCC) |
| [`810-invoice-freight-gst.edi`](good/810-invoice-freight-gst.edi) | 8 copies, freight and GST, $139.76 in total |
| [`850-two-orders.edi`](good/850-two-orders.edi) | Two separate orders in one interchange |

## Broken files

Each is one of the good files with exactly one fault put in.

| File | Fault | Where it is reported |
| --- | --- | --- |
| [`850-wrong-segment-count.edi`](broken/850-wrong-segment-count.edi) | SE says 14 segments, there are 15 | `stageInterchanges`: `SE01` |
| [`850-cut-off-before-iea.edi`](broken/850-cut-off-before-iea.edi) | The closing IEA segment is missing | `stageInterchanges`: `NO_IEA` |
| [`850-version-00501.edi`](broken/850-version-00501.edi) | Interchange version 00501 | `stageInterchanges`: `ISA12` |
| [`855-unknown-status-code.edi`](broken/855-unknown-status-code.edi) | Status code `ZZ` is not on the list | `parse855`: `UNKNOWN_ACK29`, a warning. `summarize855` holds the document |
| [`856-bad-carton-barcode.edi`](broken/856-bad-carton-barcode.edi) | Wrong SSCC check digit | `parse856`: `SSCC` |
| [`810-total-does-not-match.edi`](broken/810-total-does-not-match.edi) | Total is $1.00 too high | `invoice810Arithmetic`: `ROUNDING_RESIDUAL` |
| [`997-missing-ak9.edi`](broken/997-missing-ak9.edi) | The group result (AK9) is missing | `parse997`: `NO_AK9` |

`ok` covers the envelope only. The last four files have `ok: true`, so check the document's own findings too.

## Reading the results

- A byte offset counts from the start of the file, beginning at 0. Some findings have no offset (`null`).
- The good 855 still has `DATES` and `STATUS` warnings from `summarize855`. They are notes for the person reviewing it, and do not hold the document.
- `summarize855` repeats the errors `parse855` found. `expected.json` lists each of them once, under `parse855`.
- To total an 810, `invoice810Arithmetic` must be told how the freight tax relates to the invoice tax. In these files the invoice GST already includes it. The test shows the call.

## One line of an 850

```text
PO1*1*4*UN*25.00*SR*EN*9780000000019
```

`*` separates the fields. This line reads:

| Field | Meaning |
| --- | --- |
| `PO1` | An order line |
| `1` | Line number 1 |
| `4` | Quantity ordered |
| `UN` | Counted in single units |
| `25.00` | Price of one copy |
| `SR` | That price is the suggested retail price |
| `EN` | The next field is an ISBN-13 |
| `9780000000019` | The book |

The `PID` line that follows gives the title. The book is identified by the ISBN, not the title.
