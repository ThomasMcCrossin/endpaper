# @endpaper/migration

Moves a bookstore's catalogue, stock, customers and store credit in from CSV exports. It shows what would change before anything is written.

## Header presets

The presets `bookmanager`, `wordstock` and `generic` are lists of likely header names. We do not have authoritative documentation of those vendors' export headers. No preset is known to match any vendor's format. Read the column mapping in the report and override it where it is wrong.

Header matching ignores case, spacing, punctuation and accents. If two columns could be the same field, the file is not imported until you choose one.

## Dry run

```bash
npm run migrate --workspace @endpaper/migration -- --profile generic \
  --catalogue c.csv --inventory i.csv --customers k.csv --credit s.csv \
  [--existing snapshot.json] [--json report.json] [--rejected rejected.csv]
```

In an `--existing` snapshot, `isbn13` is 13 digits or null and `tax_class` is `book`, `standard`, `zero` or `needs_review`.

The command has no way to write to a store. Relative paths are resolved from the directory you ran it in.

| Option | Use |
|---|---|
| `--locale en-CA\|fr-CA` | How numbers are written. Needed for values such as `1,234`. |
| `--date-order mdy\|dmy` | Needed for dates such as `03/04/2025`. |
| `--delimiter comma\|semicolon\|tab\|pipe` | Overrides detection. Applies to every file. |
| `--map kind.field=Header` | Chooses a column. `kind` is `catalogue`, `inventory`, `customers` or `credit`. Repeatable. |
| `--allow-existing-balances` | Lets the import replace non-zero stock, or an existing store credit balance. |
| `--show-pii` | Shows customer details in the report. |

Exit codes: `0` no errors, `1` errors found, `2` usage problem.

## Files

Every file needs a header row. UTF-8, UTF-16 with a byte-order mark, and Windows-1252 are read. A file containing NUL characters, such as UTF-16 without a mark, is refused. A quoted field that is never closed refuses the whole file. A quoted cell that runs over several lines is read, with a warning naming the lines. Limits are 50 MB, 500,000 rows, 200 columns and 10,000 characters per field.

| File | Required columns | Optional columns |
|---|---|---|
| Catalogue | ISBN or SKU, title, price | contributors (split on `;` or `\|`), publisher, format, product type, publication date |
| Inventory | ISBN or SKU, on hand | location, unit cost |
| Customers | customer id, and a name or email | card code, first and last name, email, phone, address, city, province, postal code, marketing consent |
| Store credit | customer id or card code, balance | |

The exact field names for `--map` are in `src/profiles.ts`.

- A file that lacks a required column is not imported.
- Money is read exactly to cents. More than two decimals is an error. A unit cost may have extra trailing zeros.
- A negative price, cost or credit balance is an error. A price of zero is kept with a warning. Negative stock is kept with a warning.
- An ISBN-10 becomes an ISBN-13. An `ISBN`, `ISBN-10` or `ISBN-13` label, a `="..."` wrapper and other kinds of dash are removed first. A code that is clearly not an ISBN is kept as a SKU, with its own dashes and any label. A 12-digit code is treated as a UPC.
- An ISBN that a spreadsheet turned into `9.78E+12` cannot be repaired. Export it again as text.
- Marketing consent is true only for `yes`, `y`, `true`, `1` or `oui`. Blank is never consent.
- Tax class comes from format, product type and ISBN. `needs_review` means someone has to decide. A tax class column is not imported.
- On a later import, an item keeps its tax class. It is replaced only if a stated format or product type changes, the old and new details give different classes, and the stored class is the one the old details gave. The new class, which may be `needs_review`, comes with a warning. A class someone chose is kept, with a warning if the new details suggest another. Rewording that gives the same class, such as `PB` for `Paperback`, changes nothing, though a new reason for review is warned about. Filling in a blank one is not a change: the class stays, with a warning if the new detail suggests another. An item at `needs_review` takes the newly worked-out class.
- A SKU does not match an item that has a different ISBN.
- If an existing item's SKU is the ISBN cell as written (for example `ISBN 978...`) and no item has the cleaned code, the row is that item, with a warning. If both exist, the row is blocked. A valid ISBN written with only digits, spaces and hyphens is not compared with SKUs.
- If an item is stored by its SKU alone and the row has that SKU with a labelled ISBN, the item is updated and the ISBN is not added, with a warning.
- When the ISBN column holds something else, such as `N/A` or a UPC, and the row has its own SKU, only the SKU is used.
- A placeholder (`N/A`, `none`, `null`, `nil`, `unknown`, `TBD`, `TBA`, any run of zeros, or only punctuation or symbols) in the ISBN or SKU column is ignored, with a warning, when the other column holds a real code. So a SKU such as `0000` is not matched from a row that also has a real code. A row whose only identifier is a placeholder is still read as that SKU.
- A barcode that lost its leading zero to a spreadsheet is kept as it is. If the row has no ISBN to scan, there is also a warning, because a scan will not find it.
- A partial publication date, such as a year alone, is left blank with a warning.
- Identical rows are counted once. Rows that conflict are errors. Stock and credit rows must be identical in every column to be counted once.

## Reading the plan

The plan lists creates, updates with before and after values, unchanged records and blocked rows.

- A blank or missing value does not erase existing data. Consent is the exception: a mapped, blank consent cell sets it to false.
- Stock and credit are opening balances. They replace, never add. A different stock count on top of a non-zero one is blocked unless you allow it. A different store credit balance for a customer who already has one, even $0.00, is blocked unless you allow it, because a zero may mean the credit was spent. So is stock for an item that already has stock at a location the file does not name. Allowing it leaves that other location as it is.
- Totals (units, stock value at cost, store credit) are added up from the source rows, including duplicates and rows rejected for other reasons. Compare them with the old system's report.
- The same content gives the same plan id, whatever the row order.

The report masks customer details. Check it before you share it, since catalogue values and customer ids are shown. The rejected-rows file holds original values, unmasked. Cells that a spreadsheet could run as a formula are prefixed with `'`.

## Applying

The command cannot apply a plan. [`@endpaper/worker`](../worker/README.md#importing-a-catalogue) can, through its import API. Any other program calls `applyPlan(plan, sink, { confirm_plan_id })` with its own `ImportSink`:

- `readSnapshot()` returns the current data.
- `appliedKeys(plan_id)` returns the batch keys already written.
- `writeBatch(batch)` writes one batch and its key atomically, stores records exactly as given, and ignores a repeated key.

Batches hold up to 500 operations by default (at most 1,000). Apply refuses a wrong plan id, an altered plan, data that changed since planning, and a file that could not be read. It refuses bad rows unless you pass `skip_bad_rows`. After an interruption, call it again with the same plan.

Nothing else may write to the store while an apply runs, unless the sink itself refuses an operation whose `before` no longer matches. The snapshot is checked once, at the start.

## Not covered

- Sales history, orders, suppliers, special orders, gift cards and loyalty points.
- Excel files. Save them as CSV.
- Merging customers who appear under two ids.
- Undoing an applied import.
