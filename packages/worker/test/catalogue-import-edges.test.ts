import { describe, expect, it } from "vitest";
import { applyImport, MAX_IMPORT_ROWS, previewImport } from "../src/catalogue/import.ts";
import { getItem } from "../src/catalogue/items.ts";
import { testTenant } from "./support/tenant.ts";

const ISBN1 = "9780000000019";
const ISBN2 = "9780000000026";
const ISBN3 = "9780000000033";

function form(files: Record<string, string | Uint8Array>, text: Record<string, string> = {}): FormData {
  const out = new FormData();
  for (const [name, body] of Object.entries(files)) {
    out.set(name, new File([typeof body === "string" ? body : new Uint8Array(body)], `${name}.csv`));
  }
  for (const [name, value] of Object.entries(text)) out.set(name, value);
  return out;
}

function encodeUtf16(text: string, littleEndian: boolean): Uint8Array {
  const bytes = new Uint8Array(2 + text.length * 2);
  bytes[0] = littleEndian ? 0xff : 0xfe;
  bytes[1] = littleEndian ? 0xfe : 0xff;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (littleEndian) {
      bytes[2 + i * 2] = code & 0xff;
      bytes[2 + i * 2 + 1] = code >> 8;
    } else {
      bytes[2 + i * 2] = code >> 8;
      bytes[2 + i * 2 + 1] = code & 0xff;
    }
  }
  return bytes;
}

describe("non-money catalogue import regressions", () => {
  it("refuses a file exceeding MAX_IMPORT_ROWS even when the final row lacks a trailing newline", async () => {
    const body = `sku,title,price\n${Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => `s${i},a,1`).join("\n")}`;
    await expect(previewImport(testTenant(), form({ catalogue: body }))).rejects.toMatchObject({
      status: 413,
      code: "too_large",
    });
  }, 30_000);

  it("rejects duplicate file uploads for the same import kind instead of silently dropping the first file", async () => {
    const data = new FormData();
    data.append("catalogue", new File(["sku,title,price\nSKU-1,First,10.00\n"], "first.csv"));
    data.append("catalogue", new File(["sku,title,price\nSKU-2,Second,12.00\n"], "second.csv"));

    await expect(previewImport(testTenant(), data)).rejects.toMatchObject({
      status: 422,
      code: "invalid",
      fields: { catalogue: expect.any(String) },
    });
  });
});

describe("non-money catalogue import edge cases", () => {
  it("imports UTF-8 BOM, UTF-16LE/BE BOM, CRLF/LF/CR/mixed line endings, TSV, and files without a trailing newline", async () => {
    const utf8Bom = new Uint8Array([
      0xef, 0xbb, 0xbf,
      ...new TextEncoder().encode(`isbn,title,price\r\n${ISBN1},Harbour Lights,20.00\r\n${ISBN2},Salt Orchard,18.00`),
    ]);
    const ctx1 = testTenant();
    const r1 = await previewImport(ctx1, form({ catalogue: utf8Bom }));
    expect(r1.apply.ready).toBe(true);
    expect(r1.files[0]?.encoding).toBe("utf-8-bom");
    expect(r1.counts.catalogue.create).toBe(2);
    await applyImport(ctx1, { plan_id: r1.plan_id });
    expect(getItem(ctx1.sql, ISBN1)?.title).toBe("Harbour Lights");
    expect(getItem(ctx1.sql, ISBN2)?.title).toBe("Salt Orchard");

    const tsv = `isbn\ttitle\tprice\r${ISBN1}\tTab Book\t15.00\n${ISBN2}\tMixed Line\t16.00`;
    for (const [label, bytes, expectedEncoding] of [
      ["utf-16le", encodeUtf16(tsv, true), "utf-16le"],
      ["utf-16be", encodeUtf16(tsv, false), "utf-16be"],
    ] as const) {
      const ctx = testTenant();
      const rep = await previewImport(ctx, form({ catalogue: bytes }, { delimiter: "tab" }));
      expect(rep.apply.ready, label).toBe(true);
      expect(rep.files[0]?.encoding, label).toBe(expectedEncoding);
      expect(rep.files[0]?.delimiter, label).toBe("\t");
      expect(rep.counts.catalogue.create, label).toBe(2);
    }
  });

  it("ignores blank lines and trims whitespace in headers, cells, and multi-contributor lists", async () => {
    const csv = [
      "",
      "   ",
      "  isbn ,  title  ,  contributors  ,  publisher  ,  format  ,  price  ",
      "",
      `  ${ISBN1}  ,  The Lantern Ferry  ," Marlowe Quillfeather ;  ; Priya Okonjo-Fable | ",  Invented Press  ,  paperback  ,  20.00  `,
      "   \t  ",
      `  ${ISBN2}  ,  Solo Book  ,   ,   ,  hardcover  ,  25.00  `,
      "",
    ].join("\r\n");

    const ctx = testTenant();
    const report = await previewImport(ctx, form({ catalogue: csv }));
    expect(report.apply.ready).toBe(true);
    expect(report.counts.catalogue.create).toBe(2);
    await applyImport(ctx, { plan_id: report.plan_id });

    expect(getItem(ctx.sql, ISBN1)).toMatchObject({
      title: "The Lantern Ferry",
      contributors: ["Marlowe Quillfeather", "Priya Okonjo-Fable"],
      publisher: "Invented Press",
      format: "paperback",
    });
    expect(getItem(ctx.sql, ISBN2)).toMatchObject({
      title: "Solo Book",
      contributors: null,
      publisher: null,
      format: "hardcover",
    });
  });

  it("handles malformed CSV rows, NUL bytes, ZIP uploads, and empty/header-only files safely", async () => {
    // Unclosed quote is fatal and prevents apply even with skip_bad_rows.
    const unclosed = await previewImport(testTenant(), form({ catalogue: `isbn,title,price\n${ISBN1},"Unclosed,20.00\n${ISBN2},After,15.00\n` }));
    expect(unclosed.apply.ready).toBe(false);
    expect(unclosed.codes.unclosed_quote).toBe(1);

    // Ragged rows, bare quotes, and text after closing quote reject only the bad rows; good rows apply with skip_bad_rows.
    const mixedBad = [
      "isbn,title,price",
      `${ISBN1},Valid Title,20.00`,
      `${ISBN2},Too,Many,Columns,15.00`,
      `${ISBN3},Bare "Quote" Here,15.00`,
      `${ISBN3},"Quoted"extra,15.00`,
    ].join("\n");
    const ctx = testTenant();
    const mixedReport = await previewImport(ctx, form({ catalogue: mixedBad }));
    expect(mixedReport.apply.ready).toBe(true);
    expect(mixedReport.counts.catalogue.create).toBe(1);
    expect(mixedReport.counts.catalogue.blocked).toBe(3);
    expect(mixedReport.codes.ragged_row).toBe(1);
    expect(mixedReport.codes.bare_quote).toBe(1);
    expect(mixedReport.codes.text_after_quote).toBe(1);
    await expect(applyImport(ctx, { plan_id: mixedReport.plan_id })).rejects.toMatchObject({ status: 409, code: "row_errors" });
    expect(await applyImport(ctx, { plan_id: mixedReport.plan_id, skip_bad_rows: true })).toMatchObject({ operations_written: 1 });
    expect(getItem(ctx.sql, ISBN1)?.title).toBe("Valid Title");

    // NUL bytes (UTF-16 without BOM) and ZIP magic bytes are fatal.
    const nulReport = await previewImport(testTenant(), form({ catalogue: new Uint8Array([0x69, 0x00, 0x73, 0x00]) }));
    expect(nulReport.apply.ready).toBe(false);
    expect(nulReport.codes.encoding_invalid).toBe(1);

    const zipReport = await previewImport(testTenant(), form({ catalogue: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00]) }));
    expect(zipReport.apply.ready).toBe(false);
    expect(zipReport.codes.not_csv).toBe(1);

    // Header-only file succeeds cleanly with 0 rows; blank-only file is fatal empty_file.
    const headerOnly = await previewImport(testTenant(), form({ catalogue: "isbn,title,price\n" }));
    expect(headerOnly.apply.ready).toBe(true);
    expect(headerOnly.counts.catalogue.rows).toBe(0);

    const blankOnly = await previewImport(testTenant(), form({ catalogue: "\n   \r\n" }));
    expect(blankOnly.apply.ready).toBe(false);
    expect(blankOnly.codes.empty_file).toBe(1);
  });

  it("handles missing optional metadata columns, duplicate headers, mapping overrides, and invalid form settings", async () => {
    // Minimal columns only (no contributors, publisher, format, product_type, publication_date, sku).
    const ctx = testTenant();
    const minimal = await previewImport(ctx, form({ catalogue: `isbn,title,price\n${ISBN1},Minimal Book,19.99\n` }));
    expect(minimal.apply.ready).toBe(true);
    await applyImport(ctx, { plan_id: minimal.plan_id });
    expect(getItem(ctx.sql, ISBN1)).toMatchObject({
      isbn13: ISBN1,
      sku: null,
      title: "Minimal Book",
      contributors: null,
      publisher: null,
      format: null,
      product_type: null,
      publication_date: null,
    });

    // Duplicate headers (two aliases matching contributors) are fatal until disambiguated by a mapping override.
    const dupCsv = `isbn,title,author,contributors,price\n${ISBN1},Two Authors,Primary Author,Extra Info,20.00\n`;
    const dup = await previewImport(testTenant(), form({ catalogue: dupCsv }));
    expect(dup.apply.ready).toBe(false);
    expect(dup.codes.duplicate_column).toBe(1);

    const resolvedCtx = testTenant();
    const resolved = await previewImport(resolvedCtx, form({ catalogue: dupCsv }, { "map.catalogue.contributors": "author" }));
    expect(resolved.apply.ready).toBe(true);
    await applyImport(resolvedCtx, { plan_id: resolved.plan_id });
    expect(getItem(resolvedCtx.sql, ISBN1)?.contributors).toEqual(["Primary Author"]);

    // Invalid setting or unknown mapping field returns 422.
    await expect(previewImport(testTenant(), form({ catalogue: `isbn,title,price\n${ISBN1},A,10\n` }, { delimiter: "space" }))).rejects.toMatchObject({
      status: 422,
      code: "invalid",
    });
    await expect(
      previewImport(testTenant(), form({ catalogue: `isbn,title,price\n${ISBN1},A,10\n` }, { "map.catalogue.bogus": "title" })),
    ).rejects.toMatchObject({
      status: 422,
      code: "invalid",
    });
  });

  it("handles valid, labelled, wrapped, unicode-dashed, placeholder, and malformed ISBN formats", async () => {
    const csv = [
      "isbn,sku,title,format,price",
      `"ISBN-13: ${ISBN1}",,Labelled ISBN,paperback,20.00`,
      `"=""978-0-00000-002-6""",,Formula Wrapped,paperback,20.00`,
      "978–0–00000–003–3,,Unicode En-Dash,paperback,20.00",
      "N/A,SKU-REAL,Placeholder ISBN Beside SKU,paperback,20.00",
      "9790000000012,,ISMN Printed Music,paperback,20.00",
      "9780000000010,,Bad Check Digit,paperback,20.00",
      "306406152,,Dropped Leading Zero,paperback,20.00",
      "9.78000E+12,,Scientific Notation,paperback,20.00",
      "9780000000019.0,,Decimal ISBN,paperback,20.00",
    ].join("\n");

    const ctx = testTenant();
    const report = await previewImport(ctx, form({ catalogue: csv }));
    expect(report.apply.ready).toBe(true);
    expect(report.counts.catalogue.create).toBe(5);
    expect(report.counts.catalogue.blocked).toBe(4);
    expect(report.codes.isbn_checksum).toBe(1);
    expect(report.codes.isbn_lost_leading_zero).toBe(1);
    expect(report.codes.scientific_notation).toBe(1);
    expect(report.codes.isbn_as_decimal).toBe(1);
    expect(report.codes.not_an_isbn).toBe(2); // N/A beside SKU + 979-0 ISMN kept as SKU

    await applyImport(ctx, { plan_id: report.plan_id, skip_bad_rows: true });
    expect(getItem(ctx.sql, ISBN1)?.title).toBe("Labelled ISBN");
    expect(getItem(ctx.sql, ISBN2)?.title).toBe("Formula Wrapped");
    expect(getItem(ctx.sql, ISBN3)?.title).toBe("Unicode En-Dash");
    expect(getItem(ctx.sql, "sku:SKU-REAL")).toMatchObject({ isbn13: null, sku: "SKU-REAL" });
    // 979-0 ISMN must not be stored as an ISBN-13.
    expect(getItem(ctx.sql, "sku:9790000000012")).toMatchObject({ isbn13: null, sku: "9790000000012" });
  });

  it("handles oversized fields, empty required fields, partial dates, and ambiguous date orders", async () => {
    const csv = [
      "isbn,title,publication date,price",
      `${ISBN1},Partial Year Book,2026,20.00`,
      `${ISBN2},Ambiguous Date Book,03/04/2026,20.00`,
      `${ISBN3},${"X".repeat(10_005)},2026-01-01,20.00`,
      `,,2026-01-01,20.00`,
    ].join("\n");

    const ctx = testTenant();
    const report = await previewImport(ctx, form({ catalogue: csv }));
    expect(report.apply.ready).toBe(true);
    expect(report.counts.catalogue.create).toBe(1);
    expect(report.counts.catalogue.blocked).toBe(3);
    expect(report.codes.date_partial).toBe(1);
    expect(report.codes.date_ambiguous).toBe(1);
    expect(report.codes.field_too_long).toBe(1);
    expect(report.codes.identifier_missing).toBe(1);
    expect(report.codes.title_missing).toBe(1);

    await applyImport(ctx, { plan_id: report.plan_id, skip_bad_rows: true });
    expect(getItem(ctx.sql, ISBN1)).toMatchObject({ title: "Partial Year Book", publication_date: null });

    // Declaring date_order disambiguates 03/04/2026 cleanly.
    const dmyCtx = testTenant();
    const dmy = await previewImport(dmyCtx, form({ catalogue: `isbn,title,publication date,price\n${ISBN2},DMY Book,03/04/2026,20.00\n` }, { date_order: "dmy" }));
    expect(dmy.apply.ready).toBe(true);
    await applyImport(dmyCtx, { plan_id: dmy.plan_id });
    expect(getItem(dmyCtx.sql, ISBN2)?.publication_date).toBe("2026-04-03");
  });
});
