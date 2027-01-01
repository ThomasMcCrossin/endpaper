import type { Finding } from "./finding.ts";

export type CsvEncoding = "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be" | "windows-1252" | "string";
export type Delimiter = "," | "\t" | ";" | "|";

export interface CsvLimits {
  maxBytes: number;
  maxRows: number;
  maxColumns: number;
  maxFieldLength: number;
}

export const DEFAULT_CSV_LIMITS: CsvLimits = {
  maxBytes: 50 * 1024 * 1024,
  maxRows: 500_000,
  maxColumns: 200,
  maxFieldLength: 10_000,
};

export interface CsvOptions {
  delimiter?: Delimiter | undefined;
  limits?: Partial<CsvLimits> | undefined;
}

export interface CsvRow {
  /** Physical line on which the record starts, from 1. */
  line: number;
  fields: string[];
  /** True when a finding makes the row unusable. */
  bad: boolean;
}

export interface CsvTable {
  encoding: CsvEncoding;
  delimiter: Delimiter;
  header: string[];
  rows: CsvRow[];
  findings: Finding[];
}

const DELIMITERS: readonly Delimiter[] = [",", "\t", ";", "|"];

// Some runtimes decode "windows-1252" as Latin-1, so map the 0x80-0x9F block explicitly.
const CP1252_HIGH =
  "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ";

function error(code: string, message: string, fix: string, line?: number, fatal?: boolean): Finding {
  return {
    severity: "error",
    code,
    message,
    fix,
    ...(line === undefined ? {} : { line }),
    ...(fatal ? { fatal } : {}),
  };
}

function decodeFatal(label: string, bytes: Uint8Array): string | null {
  try {
    return new TextDecoder(label, { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function decode(bytes: Uint8Array, findings: Finding[]): { text: string; encoding: CsvEncoding } | null {
  const [a, b, c] = bytes;
  if (a === 0x50 && b === 0x4b && c === 0x03) {
    findings.push(error("not_csv", "This is a spreadsheet or zip file, not CSV.", "Export or save it as CSV.", undefined, true));
    return null;
  }
  if ((a === 0xff && b === 0xfe) || (a === 0xfe && b === 0xff)) {
    const bigEndian = a === 0xfe;
    let body = bytes.subarray(2);
    if (bigEndian) {
      const swapped = new Uint8Array(body.length);
      for (let i = 0; i < body.length; i += 2) {
        swapped[i] = body[i + 1] ?? 0;
        swapped[i + 1] = body[i]!;
      }
      body = swapped.subarray(0, body.length);
    }
    const text = body.length % 2 === 0 ? decodeFatal("utf-16le", body) : null;
    if (text === null) {
      findings.push(error("encoding_invalid", "The file starts like UTF-16 but does not decode.", "Export it again as UTF-8 CSV.", undefined, true));
      return null;
    }
    return { text, encoding: bigEndian ? "utf-16be" : "utf-16le" };
  }
  const bom = a === 0xef && b === 0xbb && c === 0xbf;
  const body = bom ? bytes.subarray(3) : bytes;
  const utf8 = decodeFatal("utf-8", body);
  if (utf8 !== null) return { text: utf8, encoding: bom ? "utf-8-bom" : "utf-8" };
  const text = new TextDecoder("windows-1252")
    .decode(body)
    .replace(/[\u0080-\u009f]/g, (ch) => CP1252_HIGH.charAt(ch.charCodeAt(0) - 0x80));
  findings.push({
    severity: "warning",
    code: "encoding_fallback",
    message: "The file is not valid UTF-8 and was read as Windows-1252.",
    fix: "Check accented characters in the preview, or export as UTF-8.",
  });
  return { text, encoding: "windows-1252" };
}

function detectDelimiter(text: string, findings: Finding[]): Delimiter {
  const counts = new Map<string, number>(DELIMITERS.map((d) => [d, 0]));
  let quoted = false;
  let seen = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') quoted = !quoted;
    if (!quoted && (ch === "\n" || ch === "\r")) {
      if (seen) break;
      continue;
    }
    seen = true;
    const count = quoted ? undefined : counts.get(ch);
    if (count !== undefined) counts.set(ch, count + 1);
  }
  const best = Math.max(...counts.values());
  if (best === 0) return ",";
  const winners = DELIMITERS.filter((d) => counts.get(d) === best);
  if (winners.length > 1) {
    findings.push({
      severity: "warning",
      code: "delimiter_ambiguous",
      message: `The header row has equal numbers of ${winners.map((d) => JSON.stringify(d)).join(" and ")}; ${JSON.stringify(winners[0])} was used.`,
      fix: "Set the delimiter explicitly.",
      line: 1,
    });
  }
  return winners[0]!;
}

export function readCsv(input: Uint8Array | string, options: CsvOptions = {}): CsvTable {
  const limits = { ...DEFAULT_CSV_LIMITS, ...options.limits };
  const findings: Finding[] = [];
  const table: CsvTable = {
    encoding: "string",
    delimiter: options.delimiter ?? ",",
    header: [],
    rows: [],
    findings,
  };
  if (input.length > limits.maxBytes) {
    findings.push(error("file_too_large", `The file is larger than the limit of ${limits.maxBytes} bytes.`, "Split the export.", undefined, true));
    return table;
  }
  let text: string;
  if (typeof input === "string") {
    text = input.startsWith("\ufeff") ? input.slice(1) : input;
  } else {
    const decoded = decode(input, findings);
    if (decoded === null) return table;
    text = decoded.text;
    table.encoding = decoded.encoding;
  }
  // UTF-16 without a byte-order mark decodes as UTF-8 text full of NULs.
  if (text.includes("\0")) {
    findings.push(error("encoding_invalid", "The file contains NUL characters, as UTF-16 without a byte-order mark does.", "Export it again as UTF-8 CSV.", undefined, true));
    return table;
  }
  const delimiter = options.delimiter ?? detectDelimiter(text, findings);
  table.delimiter = delimiter;

  const length = text.length;
  let pos = 0;
  let line = 1;
  let haveHeader = false;

  const isBreak = (ch: string | undefined) => ch === "\n" || ch === "\r";

  while (pos < length) {
    const startLine = line;
    const fields: string[] = [];
    const problems: Finding[] = [];
    let columns = 0;
    let quotedAny = false;
    let tooLong = false;

    for (;;) {
      let value = "";
      const append = (from: number, to: number) => {
        const room = limits.maxFieldLength - value.length;
        if (to - from > room) tooLong = true;
        if (room > 0) value += text.slice(from, Math.min(to, from + room));
      };

      if (text[pos] === '"') {
        quotedAny = true;
        const openedAt = line;
        pos++;
        let closed = false;
        while (pos < length) {
          let quote = text.indexOf('"', pos);
          if (quote === -1) quote = length;
          for (let i = pos; i < quote; i++) {
            const ch = text[i];
            if (ch === "\n" || (ch === "\r" && text[i + 1] !== "\n")) line++;
          }
          append(pos, quote);
          if (quote === length) {
            pos = length;
            break;
          }
          if (text[quote + 1] === '"') {
            append(quote, quote + 1);
            pos = quote + 2;
            continue;
          }
          pos = quote + 1;
          closed = true;
          break;
        }
        if (!closed) {
          // Fatal: skipping the one bad row would silently drop everything after it.
          const last = isBreak(text[length - 1]) ? line - 1 : line;
          problems.push(error("unclosed_quote", `A quoted field is never closed, so the rest of the file (lines ${openedAt} to ${last}) is inside it.`, "Add the closing quote on this record.", startLine, true));
        } else if (line > openedAt) {
          // Legitimate for notes and addresses, but a stray quote swallows rows the same way.
          findings.push({
            severity: "warning",
            code: "multiline_cell",
            message: `One quoted field runs from line ${openedAt} to line ${line}.`,
            fix: "Check that these lines are meant to be one cell.",
            line: startLine,
          });
        }
        if (pos < length && text[pos] !== delimiter && !isBreak(text[pos])) {
          problems.push(error("text_after_quote", "There is text after a closing quote.", "Quote the whole field and double any quote inside it.", startLine));
          while (pos < length && text[pos] !== delimiter && !isBreak(text[pos])) pos++;
        }
      } else {
        const from = pos;
        let bare = false;
        while (pos < length) {
          const ch = text[pos]!;
          if (ch === delimiter || ch === "\n" || ch === "\r") break;
          if (ch === '"') bare = true;
          pos++;
        }
        append(from, pos);
        if (bare) {
          problems.push(error("bare_quote", "A quote appears inside an unquoted field.", "Quote the whole field and double the quote inside it.", startLine));
        }
      }

      columns++;
      if (columns <= limits.maxColumns) fields.push(value);
      if (text[pos] !== delimiter) break;
      pos++;
      // A trailing delimiter at end of file still ends with an empty field.
      if (pos >= length) {
        columns++;
        if (columns <= limits.maxColumns) fields.push("");
        break;
      }
    }

    if (text[pos] === "\r") pos++;
    if (text[pos - 1] === "\r" && text[pos] === "\n") pos++;
    else if (text[pos] === "\n") pos++;
    line++;

    if (problems.length === 0 && !quotedAny && fields.every((f) => f.trim() === "")) continue;
    if (tooLong) {
      problems.push(error("field_too_long", `A field is longer than ${limits.maxFieldLength} characters.`, "Shorten the field.", startLine));
    }

    if (!haveHeader) {
      haveHeader = true;
      if (columns > limits.maxColumns) {
        problems.push(error("too_many_columns", `The header has more than ${limits.maxColumns} columns.`, "Export fewer columns.", startLine));
      }
      table.header = fields;
      if (problems.length > 0) {
        for (const problem of problems) findings.push({ ...problem, fatal: true });
        return table;
      }
      continue;
    }

    if (table.rows.length >= limits.maxRows) {
      findings.push(error("too_many_rows", `The file has more than ${limits.maxRows} rows.`, "Split the export.", startLine, true));
      return table;
    }
    if (columns !== table.header.length) {
      problems.push(error("ragged_row", `This row has ${columns} fields but the header has ${table.header.length}.`, "Check for a missing or unquoted delimiter.", startLine));
    }
    for (const problem of problems) findings.push(problem);
    table.rows.push({ line: startLine, fields, bad: problems.length > 0 });
  }

  if (!haveHeader) {
    findings.push(error("empty_file", "The file has no header row.", "Export the file again.", undefined, true));
  }
  return table;
}

export function writeCsv(rows: readonly (readonly string[])[], delimiter: Delimiter = ","): string {
  const line = (row: readonly string[]) => {
    // A wholly blank row would be skipped by the reader unless it is visibly quoted.
    const blank = row.every((value) => value.trim() === "");
    return row
      .map((value, i) =>
        // ; tab and | too: a spreadsheet set to another delimiter would split the cell there.
        value.includes(delimiter) || /["\r\n;\t|]/.test(value) || value.startsWith("\ufeff") || (blank && i === 0)
          ? `"${value.replaceAll('"', '""')}"`
          : value,
      )
      .join(delimiter);
  };
  return rows.map((row) => line(row) + "\r\n").join("");
}
