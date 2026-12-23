#!/usr/bin/env node
// The `endpaper` command: look inside an X12 file, or check that it is sound.
import { createReadStream, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openX12, utf8Text, type InspectorEnvelope, type InspectorSegment } from "./inspect.ts";
import { validateX12, type ValidationDocument, type ValidationFinding } from "./validate.ts";
import { MAX_X12_BYTES } from "./x12.ts";

export interface CliIo {
  stdin: AsyncIterable<Uint8Array>;
  stdout(text: string): void;
  stderr(text: string): void;
}

const USAGE = `Usage:
  endpaper edi inspect <file> [--json]       show every segment of an X12 file
  endpaper edi validate <file...> [--json]   check that X12 files are sound

Use - as the file to read standard input.

Exit codes: 0 sound, 1 problems found, 2 could not run.
`;

/** Control and formatting characters are written out, so a file cannot drive the terminal. */
function safe(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => {
    const code = c.codePointAt(0)!;
    return code < 0x100 ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u{${code.toString(16)}}`;
  });
}

/** JSON already escapes the low control characters; the rest are escaped the same way. */
function json(value: unknown, indent = 2): string {
  const readable = (key: string, item: unknown) => typeof item === "string" && key !== "file" ? utf8Text(item) : item;
  return `${JSON.stringify(value, readable, indent).replace(/[\x7f-\x9f\p{Cf}\u2028\u2029]/gu,
    (c) => [...Array(c.length).keys()].map((i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, "0")}`).join(""))}\n`;
}

class CannotRun extends Error {}

/** Reads a whole file, giving up as soon as it is larger than the reader accepts. */
async function read(file: string, io: CliIo): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of file === "-" ? io.stdin : createReadStream(file)) {
      size += chunk.length;
      if (size > MAX_X12_BYTES) break;
      chunks.push(chunk);
    }
  } catch (error) {
    const code = (error as { code?: string }).code;
    throw new CannotRun(code === "ENOENT" ? "There is no such file." : code === "EISDIR" ? "This is a folder, not a file." : `The file could not be read (${code ?? "unknown error"}).`);
  }
  if (size > MAX_X12_BYTES) throw new CannotRun(`The file is larger than ${MAX_X12_BYTES} bytes, the most that can be read.`);
  return Buffer.concat(chunks);
}

const name = (file: string) => file === "-" ? "stdin" : file;

function findingText(finding: ValidationFinding): string {
  const place = [
    finding.segment ? `segment ${finding.segment.index} (${finding.segment.id})` : "",
    finding.offset === null ? "" : `byte ${finding.offset}`,
  ].filter(Boolean).join(", ");
  // Without a segment, say which document it is about.
  const about = !place && finding.transaction ? `${finding.transaction.st01} ${finding.transaction.st02}` : place;
  return safe(`${about ? `${about}: ` : ""}${finding.severity === "warning" ? "warning: " : ""}${utf8Text(finding.message)} [${finding.code}]`);
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function documentText({ type, st02, po_numbers, facts }: ValidationDocument): string {
  const parts = [
    facts.invoice_number ? `invoice ${utf8Text(facts.invoice_number)}` : "",
    po_numbers.length ? `PO ${po_numbers.map(utf8Text).join(", ")}` : "",
    facts.total_cents ? `total $${facts.total_cents.padStart(3, "0").replace(/(..)$/, ".$1")}` : "",
    facts.cartons === undefined ? "" : count(facts.cartons, "carton"),
    facts.copies_ordered === undefined ? "" : `${count(facts.copies_ordered, "copy", "copies")} ordered`,
    facts.copies_shipping === undefined ? "" : `${facts.copies_shipping} shipping`,
    facts.copies_backordered === undefined ? "" : `${facts.copies_backordered} backordered`,
    facts.copies_cancelled === undefined ? "" : `${facts.copies_cancelled} cancelled`,
    facts.copies_separate ? `${facts.copies_separate} sent separately` : "",
    facts.result ? `result: ${facts.result}` : "",
  ].filter(Boolean);
  return safe(`${type} ${st02}${parts.length ? `: ${parts.join(", ")}` : ""}`);
}

async function validate(files: string[], asJson: boolean, io: CliIo): Promise<number> {
  let exit = 0;
  const results: object[] = [];
  for (const file of files) {
    let bytes: Uint8Array;
    try {
      bytes = await read(file, io);
    } catch (error) {
      if (!(error instanceof CannotRun)) throw error;
      exit = 2;
      io.stderr(`${safe(`${name(file)}: ${error.message}`)}\n`);
      results.push({ file: name(file), ok: false, error: error.message });
      continue;
    }
    const result = validateX12(bytes);
    if (!result.ok) exit = Math.max(exit, 1);
    if (asJson) results.push({ file: name(file), ...result });
    else for (const line of [...result.documents.map(documentText), ...result.findings.map(findingText)])
      io.stdout(`${safe(name(file))}: ${line}\n`);
  }
  if (asJson) io.stdout(json(results));
  return exit;
}

const envelopeText = (envelope: InspectorEnvelope): string[] => [
  `Interchange ${envelope.isa13} from ${envelope.sender} to ${envelope.receiver}, ${envelope.usage === "T" ? "test" : envelope.usage === "P" ? "production" : `usage ${envelope.usage}`}, ${envelope.created}`,
  `  Separators: element "${envelope.delimiters.element}", component "${envelope.delimiters.component}", segment "${envelope.delimiters.segment}"`,
];

async function inspect(file: string, asJson: boolean, io: CliIo): Promise<number> {
  const bytes = await read(file, io);
  const result = validateX12(bytes);
  const opened = openX12(bytes);
  const envelopes = opened.outline();

  // Segments come a page at a time; the findings shown are the same ones `validate` reports.
  const segments: InspectorSegment[] = [];
  const notes = new Map<string, ValidationFinding>();
  let preview: string | null = null;
  for (let offset: number | null = 0; offset !== null; ) {
    const view = opened.page({ offset, limit: 500 });
    for (const note of view.file_findings)
      if (note.code === "VIEW_TRUNCATED" || note.code === "TEXT_SHORTENED") notes.set(note.code, { ...note, segment: null, transaction: null });
    for (const segment of view.segments) segments.push({ ...segment, findings: [] });
    preview = view.raw_preview;
    offset = view.next_offset;
  }

  const onSegment = new Map<number, ValidationFinding[]>();
  const elsewhere: ValidationFinding[] = [...notes.values()];
  for (const finding of result.findings) {
    const at = finding.segment?.index;
    if (at === undefined || at > segments.length) elsewhere.push(finding);
    else onSegment.set(at, [...onSegment.get(at) ?? [], finding]);
  }

  if (asJson) {
    // One segment to a line, written as it goes: a large file is too long for one string.
    const rest = { file: name(file), ok: result.ok, byte_length: bytes.length, envelopes, file_findings: elsewhere, raw_preview: preview };
    io.stdout(`${json(rest).trimEnd().slice(0, -2)},\n  "segments": [`);
    segments.forEach((segment, i) => io.stdout(`${i ? "," : ""}\n    ${json({ ...segment, findings: onSegment.get(segment.index) ?? [] }, 0).trimEnd()}`));
    io.stdout("\n  ]\n}\n");
    return result.ok ? 0 : 1;
  }

  const line = (text: string) => io.stdout(`${safe(text)}\n`);
  line(`${name(file)}: ${count(bytes.length, "byte")}, ${count(segments.length, "segment")}`);
  for (const envelope of envelopes) {
    for (const text of envelopeText(envelope)) line(text);
    for (const group of envelope.groups) {
      line(`  Group ${group.gs01} ${group.gs06}, version ${group.gs08}`);
      for (const tx of group.transactions) line(`    ${tx.st01} ${tx.st02}: ${count(tx.segment_count, "segment")} from segment ${tx.first_segment}`);
    }
  }
  if (preview) line(`Start of the file: ${utf8Text(preview)}`);
  if (segments.length) line("");
  for (const segment of segments) {
    const indent = "  ".repeat(segment.depth);
    line(`${String(segment.index).padStart(4)}  ${indent}${segment.id}${segment.label ? `  ${segment.label}` : ""}`);
    for (const { ref, value } of segment.elements)
      if (value.trim()) line(`      ${indent}  ${ref}  ${utf8Text(value)}`);
    for (const finding of onSegment.get(segment.index) ?? []) io.stdout(`      ${indent}  ^ ${findingText(finding)}\n`);
  }
  if (elsewhere.length) {
    line("");
    line("About the file or a whole document:");
    for (const finding of elsewhere) io.stdout(`  ${findingText(finding)}\n`);
  }
  const errors = result.findings.filter((finding) => finding.severity === "error").length;
  line("");
  line(`${count(errors, "error")}, ${count(result.findings.length - errors, "warning")}`);
  return result.ok ? 0 : 1;
}

export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.stdout(USAGE);
    return 0;
  }
  const usage = (problem: string) => {
    io.stderr(`${safe(problem)}\n\n${USAGE}`);
    return 2;
  };
  const unknown = argv.find((arg) => arg.startsWith("-") && arg !== "-" && arg !== "--json");
  if (unknown) return usage(`Unknown option ${unknown}.`);
  const asJson = argv.includes("--json");
  const [area, command, ...files] = argv.filter((arg) => arg !== "--json");
  if (area !== "edi" || (command !== "inspect" && command !== "validate")) return usage("Say what to do: edi inspect or edi validate.");
  if (!files.length) return usage("Name a file.");
  if (command === "inspect" && files.length > 1) return usage("inspect takes one file.");
  try {
    return command === "validate" ? await validate(files, asJson, io) : await inspect(files[0]!, asJson, io);
  } catch (error) {
    if (!(error instanceof CannotRun)) throw error;
    io.stderr(`${safe(`${name(files[0]!)}: ${error.message}`)}\n`);
    return 2;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // A reader such as `head` may stop early; that is not a failure.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error;
  });
  process.exitCode = await runCli(process.argv.slice(2), {
    stdin: process.stdin,
    stdout: (text) => void process.stdout.write(text),
    stderr: (text) => void process.stderr.write(text),
  });
}
