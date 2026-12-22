import { describe, expect, it } from "vitest";
import { readCsv, writeCsv, type Delimiter } from "../src/index.ts";
import { random } from "./helpers.ts";

const bytes = (...b: number[]) => new Uint8Array(b);
const utf8 = (s: string) => new TextEncoder().encode(s);
const codes = (t: ReturnType<typeof readCsv>) => t.findings.map((f) => f.code);

function utf16(text: string, bigEndian: boolean): Uint8Array {
  const out = [bigEndian ? 0xfe : 0xff, bigEndian ? 0xff : 0xfe];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    out.push(...(bigEndian ? [c >> 8, c & 255] : [c & 255, c >> 8]));
  }
  return new Uint8Array(out);
}

describe("readCsv", () => {
  it("handles quoting, escapes, embedded newlines and physical line numbers", () => {
    const t = readCsv('a,b\r\n"x\r\ny","say ""hi"", ok"\r\nlast,"\n"\r\nz,\n');
    expect(t.header).toEqual(["a", "b"]);
    expect(t.rows.map((r) => r.fields)).toEqual([["x\r\ny", 'say "hi", ok'], ["last", "\n"], ["z", ""]]);
    expect(t.rows.map((r) => r.line)).toEqual([2, 4, 6]);
    expect(t.findings).toEqual([]);
  });

  it.each(["\n", "\r\n", "\r"])("reads %j line endings and a trailing delimiter at end of file", (eol) => {
    const t = readCsv(["a,b", "1,2", "", "3,"].join(eol));
    expect(t.rows.map((r) => [r.line, r.fields])).toEqual([[2, ["1", "2"]], [4, ["3", ""]]]);
  });

  it("reads UTF-8 with and without a BOM and both UTF-16 byte orders", () => {
    const text = "name,city\nÉlodie,Trois-Rivières 📚\n";
    const rows = [["Élodie", "Trois-Rivières 📚"]];
    for (const [data, encoding] of [
      [utf8(text), "utf-8"],
      [bytes(0xef, 0xbb, 0xbf, ...utf8(text)), "utf-8-bom"],
      [utf16(text, false), "utf-16le"],
      [utf16(text, true), "utf-16be"],
    ] as const) {
      const t = readCsv(data);
      expect(t.encoding).toBe(encoding);
      expect(t.header).toEqual(["name", "city"]);
      expect(t.rows.map((r) => r.fields)).toEqual(rows);
    }
  });

  it("falls back to Windows-1252 and says so", () => {
    const t = readCsv(bytes(...utf8("a\n"), 0x92, 0x80, 0xe9, 0x0a));
    expect(t.encoding).toBe("windows-1252");
    expect(t.rows[0]!.fields).toEqual(["’€é"]);
    expect(codes(t)).toEqual(["encoding_fallback"]);
  });

  it("refuses a zip-based spreadsheet, truncated UTF-16 and an empty file", () => {
    expect(codes(readCsv(bytes(0x50, 0x4b, 0x03, 0x04)))).toEqual(["not_csv"]);
    expect(codes(readCsv(bytes(0xff, 0xfe, 0x61)))).toEqual(["encoding_invalid"]);
    expect(codes(readCsv(""))).toEqual(["empty_file"]);
  });

  it.each([",", "\t", ";", "|"] as Delimiter[])("detects %j from the header, ignoring quoted text", (d) => {
    const t = readCsv(`"x,;|\ty"${d}b${d}c\n1${d}2${d}3\n`);
    expect(t.delimiter).toBe(d);
    expect(t.rows[0]!.fields).toEqual(["1", "2", "3"]);
  });

  it("warns on an ambiguous header and accepts an override", () => {
    expect(codes(readCsv("a,b;c\n"))).toEqual(["delimiter_ambiguous"]);
    expect(readCsv("a,b;c\n", { delimiter: ";" }).header).toEqual(["a,b", "c"]);
  });

  it.each([
    ["ragged_row", "a,b\n1\n2,3\n"],
    ["ragged_row", "a,b\n1,2,3\n2,3\n"],
    ["text_after_quote", 'a,b\n"1"x,2\n2,3\n'],
    ["bare_quote", 'a,b\n12" ruler,2\n2,3\n'],
  ])("reports %s without repairing the row", (code, text) => {
    const t = readCsv(text);
    expect(t.findings).toMatchObject([{ code, line: 2, severity: "error" }]);
    expect(t.rows.map((r) => r.bad)).toEqual([true, false]);
  });

  it("reports an unclosed quote at the line it opened", () => {
    const t = readCsv('a,b\n1,2\n"open,3\n4,5\n');
    expect(codes(t)).toContain("unclosed_quote");
    expect(t.findings[0]!.line).toBe(3);
    expect(t.rows.map((r) => r.bad)).toEqual([false, true]);
  });

  it("enforces byte, row, column and field bounds", () => {
    expect(codes(readCsv("a\n1\n", { limits: { maxBytes: 3 } }))).toEqual(["file_too_large"]);
    expect(codes(readCsv("a\n1\n2\n", { limits: { maxRows: 1 } }))).toEqual(["too_many_rows"]);
    expect(codes(readCsv("a,b,c\n", { limits: { maxColumns: 2 } }))).toEqual(["too_many_columns"]);
    const wide = readCsv("a\n1,2,3,4\n", { limits: { maxColumns: 2 } });
    expect(wide.rows[0]!.fields).toHaveLength(2);
    const long = readCsv('a,b\n123456,"1234""56"\n', { limits: { maxFieldLength: 5 } });
    expect(codes(long)).toEqual(["field_too_long"]);
    expect(long.rows[0]!.fields).toEqual(["12345", '1234"']);
  });

  it("reads back what writeCsv wrote, for seeded random tables", () => {
    const alphabet = ["a", "é", " ", ",", ";", "|", "\t", '"', "\r", "\n", "\r\n", "=", "📚", "\ufeff"];
    for (let seed = 1; seed <= 200; seed++) {
      const next = random(seed);
      const pick = () => Array.from({ length: Math.floor(next() * 6) }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
      const width = 1 + Math.floor(next() * 4);
      const header = Array.from({ length: width }, (_, i) => `h${i}`);
      const rows = Array.from({ length: 1 + Math.floor(next() * 6) }, () => header.map(pick));
      const delimiter = ([",", "\t", ";", "|"] as const)[seed % 4]!;
      const table = readCsv(utf8(writeCsv([header, ...rows], delimiter)), { delimiter });
      expect(table.findings, `seed ${seed}`).toEqual([]);
      expect(table.rows.map((r) => r.fields), `seed ${seed}`).toEqual(rows);
    }
  });
});
