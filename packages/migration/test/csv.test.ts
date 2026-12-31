import { describe, expect, it } from "vitest";
import { readCsv, writeCsv } from "../src/index.ts";

const utf8 = (text: string) => new TextEncoder().encode(text);
const codes = (data: Uint8Array | string, limits = {}) => readCsv(data, { limits }).findings.map((f) => f.code);

describe("reading CSV", () => {
  it("reads quotes, doubled quotes, newlines inside cells and the line each row starts on", () => {
    const table = readCsv('a,b\r\n"x\r\ny","say ""hi"", ok"\r\n\r\nlast,\n');
    expect(table.header).toEqual(["a", "b"]);
    expect(table.rows.map((r) => [r.line, r.fields])).toEqual([
      [2, ["x\r\ny", 'say "hi", ok']],
      [5, ["last", ""]],
    ]);
  });

  it("marks a row with shifted or stray text as bad instead of repairing it", () => {
    const table = readCsv('a,b\n1\n1,2,3\n"1"x,2\n12" ruler,2\nok,2\n');
    expect(table.rows.map((r) => r.bad)).toEqual([true, true, true, true, false]);
    expect(table.findings.map((f) => f.code)).toEqual(["ragged_row", "ragged_row", "text_after_quote", "bare_quote"]);
  });

  it("decodes UTF-8, both UTF-16 byte orders and Windows-1252", () => {
    const cases: [string, number[]][] = [
      ["utf-8-bom", [0xef, 0xbb, 0xbf, 0x61, 0x0a, 0xc3, 0xa9]],
      ["utf-16le", [0xff, 0xfe, 0x61, 0, 0x0a, 0, 0xe9, 0]],
      ["utf-16be", [0xfe, 0xff, 0, 0x61, 0, 0x0a, 0, 0xe9]],
      ["windows-1252", [0x61, 0x0a, 0xe9]],
    ];
    for (const [encoding, bytes] of cases) {
      const table = readCsv(new Uint8Array(bytes));
      expect([table.encoding, table.header, table.rows[0]!.fields]).toEqual([encoding, ["a"], ["é"]]);
    }
    expect(readCsv(new Uint8Array([0x61, 0x0a, 0x92, 0x80])).rows[0]!.fields).toEqual(["’€"]);
  });

  it("refuses a spreadsheet, an empty file and UTF-16 it cannot trust", () => {
    expect(codes(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toEqual(["not_csv"]);
    expect(codes("")).toEqual(["empty_file"]);
    expect(codes(new Uint8Array([0x61, 0, 0x0a, 0]))).toEqual(["encoding_invalid"]);
    expect(codes(new Uint8Array([0xff, 0xfe, 0x61]))).toEqual(["encoding_invalid"]);
  });

  it("detects the delimiter from the header and lets the caller override it", () => {
    for (const d of [",", "\t", ";", "|"]) {
      const table = readCsv(`"x,;|\ty"${d}b\n1${d}2\n`);
      expect([table.delimiter, table.rows[0]!.fields]).toEqual([d, ["1", "2"]]);
    }
    expect(readCsv('"a,b,c";d\n').delimiter).toBe(";");
    expect(codes("a,b;c\n")).toEqual(["delimiter_ambiguous"]);
    expect(readCsv("a,b;c\n", { delimiter: ";" }).header).toEqual(["a,b", "c"]);
  });

  it("refuses the whole file when a quote is never closed", () => {
    const table = readCsv('a,b\n1,2\n"open,3\n4,5\n');
    expect(table.findings[0]).toMatchObject({ code: "unclosed_quote", fatal: true, line: 3 });
  });

  it("holds files to their byte, row, column and field limits", () => {
    expect(codes("a\n1\n", { maxBytes: 3 })).toEqual(["file_too_large"]);
    expect(codes("a\n1\n2\n", { maxRows: 1 })).toEqual(["too_many_rows"]);
    expect(codes("a,b,c\n", { maxColumns: 2 })).toEqual(["too_many_columns"]);
    const long = readCsv("a\n123456\n", { limits: { maxFieldLength: 5 } });
    expect(long.findings.map((f) => f.code)).toEqual(["field_too_long"]);
    expect(long.rows[0]).toMatchObject({ bad: true, fields: ["12345"] });
  });

  it("reads back exactly what it writes", () => {
    const rows = [
      ["x,y", 'say "hi"', "line\r\nbreak"],
      ["a;b", "tab\there", "\ufeffmark"],
      ["", "", ""],
    ];
    for (const delimiter of [",", "\t", ";", "|"] as const) {
      const table = readCsv(writeCsv([["a", "b", "c"], ...rows], delimiter), { delimiter });
      expect(table.rows.map((r) => r.fields)).toEqual(rows);
    }
    expect(readCsv(writeCsv([["\ufeffa"]])).header).toEqual(["\ufeffa"]);
    expect(writeCsv([["x;y", "z"]])).toBe('"x;y",z\r\n');
  });
});
