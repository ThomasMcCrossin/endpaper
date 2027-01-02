// A whole store in one gzipped JSON file: export, restore and scheduled copies. Secrets and sign-in never
// leave the store. One record batch per line, and the file is made and read in pieces (`WorkFile`), so
// neither it nor what it unpacks to is ever whole in memory.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { pipeline, Readable } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";
import type { AttentionItem, BackupStatus, SendHold, StoredBackup, StoreProfile } from "@endpaper/admin";
import type { StoredValueRestoreWarning } from "@endpaper/pos/stored-value";
import { requireRole } from "./auth.ts";
import { type BackupArchive, selectExpiredBackups, type Snapshot, type StoredBackupData } from "./backup-storage.ts";
import { WORK_TABLE, WorkFile } from "./backup-work.ts";
import { type TenantContext, nowIso } from "./context.ts";
import { MIGRATIONS, migrate } from "./db/migrations.ts";
import type { Sql, SqlRow, SqlValue } from "./db/sql.ts";
import { deleteSetting, raiseCounter, readSetting, writeSetting } from "./db/store.ts";
import { placeSendHold } from "./edi/holds.ts";
import { LAST_PO, type PreparedBefore, preparedBefore, retiredPo } from "./edi/orders.ts";
import { credentialName, passphraseCredentialName } from "./edi/partners.ts";
import { AppError, conflict, notFound } from "./errors.ts";
import { reconcileStoredValueAfterRestore, snapshotStoredValueForRestore } from "./pos/stored-value.ts";

/** The file as it is sent and kept, which is compressed unless it was made before backups were. */
export const MAX_BACKUP_BYTES = 64_000_000;
/** What the file unpacks to. */
export const MAX_UNPACKED_BACKUP_BYTES = 200_000_000;
/** The longest line a restore will put together. A much longer one could never be parsed in a Worker's memory. */
const MAX_LINE_BYTES = 32_000_000;
/** An export starts a new line once it has this much. */
const LINE_LENGTH = 1_000_000;
const PAGE = 500;
/** A blob value is up to 1 MB, so few at a time. */
const BLOB_PAGE = 2;
const MAX_BINDINGS = 100;
const SENDING_TIMEOUT_MS = 5 * 60_000;
const SCHEDULE = "backup.schedule";
const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
/** Says whose records are in the store, once a restore has brought in records that were made elsewhere. */
const DATA_ID = "backup.store_id";

const EXCLUDED_TABLES = new Set(["sessions", "credentials", "schema_version", "till_devices", "staff_pins", "pin_key", "pin_tries"]);
const FTS_SHADOWS = ["data", "idx", "content", "docsize", "config"];
/** The one table whose rowid carries meaning: it is the catalogue item's id. */
const SEARCH = "catalogue_search";
const EXCLUDED_SETTINGS = "key IN ('owner_key_hash', 'tenant') OR (key >= 'backup.' AND key < 'backup/')";
const isExcludedSetting = (key: string): boolean => key === "owner_key_hash" || key === "tenant" || key.startsWith("backup.");
/** Numbers partners and shoppers have seen, so a restore never moves them back. */
const isKeptCounter = (name: string): boolean =>
  name === "restores_settled" || name === "shop_order" || name === "pos_refund" || name === "pos_drawer"
  || name === "sv_gift_card" || name === "sv_store_credit" || name === "sv_entry"
  || name.startsWith("isa13:") || name.startsWith("gs06:");

/** Files made before stores had a data id have no `store_id`. */
const HEADER = /^\{"format":"endpaper-backup\/1",(?:"store_id":"([A-Za-z0-9_.-]{1,80})",)?"schema_version":(\d{1,6}),"tables":\[$/;
/** Longer than any first line HEADER accepts. */
const HEADER_BYTES = 256;
const TAIL = /^\n\],"sha256":"([0-9a-f]{64})"\}\n$/;
/** The newline before the last line, then the last line. */
const TAIL_BYTES = 80;

const badBackup = (): AppError => new AppError(422, "bad_backup", "This is not a complete, unchanged Endpaper backup, so nothing was restored. Choose the file exactly as it was downloaded.");
const tooLargeToRestore = (): AppError => new AppError(413, "backup_too_large", `This backup holds more than the ${MAX_UNPACKED_BACKUP_BYTES / 1_000_000} MB Endpaper can restore, so nothing was restored. Ask whoever hosts this store for help.`);
const tooLargeToExport = (): AppError => new AppError(413, "backup_too_large", "This store is too large to back up into one file, so nothing was exported. Ask whoever hosts it for a copy.");

interface Table { name: string; sql: string }
interface Column { name: string; type: string; pk: number }

/** Every table that holds data, found in the schema so a new one is never silently left out. */
function tables(sql: Sql): Table[] {
  const found = sql.all<Table>("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name /* every row */");
  const virtual = found.filter(isVirtual);
  return found.filter(({ name }) => !/^(sqlite_|_cf_)/.test(name) && name !== WORK_TABLE && !virtual.some((v) => FTS_SHADOWS.some((s) => name === `${v.name}_${s}`)));
}
const isVirtual = (table: Table): boolean => /^CREATE VIRTUAL TABLE/i.test(table.sql);
/** Leaves out generated columns, which cannot be inserted. */
const columnsOf = (sql: Sql, table: string): Column[] =>
  sql.all<Column>("SELECT name, type, pk FROM pragma_table_info(?) ORDER BY cid /* every row */", table);
const quoted = (names: string[]): string => names.map((name) => `"${name}"`).join(", ");

// --- Export ------------------------------------------------------------------------------------

export interface Backup {
  filename: string;
  /** Of what the file unpacks to, up to its last line, which holds the same value. */
  sha256: string;
  /** Of the file itself. */
  byte_length: number;
  /** The file, once. */
  stream(): ReadableStream<Uint8Array>;
  /** Lets go of a file that was not read to its end. */
  discard(): void;
}

function encodeValue(value: SqlValue): unknown {
  if (value === null || typeof value !== "object") return value;
  return { b64: Buffer.from(new Uint8Array(value)).toString("base64") };
}

/**
 * FTS5 shadow content table when it matches the virtual table's columns (`id, c0, c1, ...`).
 * Paginating the virtual table directly scans from rowid 1 on every page (O(N²)); reading its
 * content shadow table seeks by INTEGER PRIMARY KEY (O(N)) and emits identical rows.
 */
function ftsContentSource(sql: Sql, table: Table, columns: Column[]): { name: string; selectCols: string } | null {
  if (!isVirtual(table)) return null;
  const contentName = `${table.name}_content`;
  const exists = sql.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? /* every row */",
    contentName,
  );
  if (!exists) return null;
  const contentCols = columnsOf(sql, contentName).map((c) => c.name);
  const expected = ["id", ...columns.map((_, i) => `c${i}`)];
  if (contentCols.length !== expected.length || contentCols.some((c, i) => c !== expected[i])) return null;
  const mapped = columns.map((col, i) => `"c${i}" AS "${col.name}"`);
  return {
    name: contentName,
    selectCols: [table.name === SEARCH ? `"id" AS "rowid"` : null, ...mapped].filter(Boolean).join(", "),
  };
}

/** A table's rows a page at a time, keyed rather than by OFFSET. */
function* pages(sql: Sql, table: Table, columns: Column[]): Generator<SqlRow[]> {
  const fts = ftsContentSource(sql, table, columns);
  if (fts) {
    const select = `SELECT "id" AS "#", ${fts.selectCols} FROM "${fts.name}"`;
    const order = `ORDER BY "id" LIMIT ? /* every row */`;
    let lastId: SqlValue | null = null;
    for (;;) {
      const rows: SqlRow[] = lastId !== null ? sql.all(`${select} WHERE "id" > ? ${order}`, lastId, PAGE) : sql.all(`${select} ${order}`, PAGE);
      yield rows;
      if (rows.length < PAGE) return;
      lastId = rows[rows.length - 1]!["#"]!;
    }
  }
  const size = columns.some((column) => column.type.toUpperCase() === "BLOB") ? BLOB_PAGE : PAGE;
  const rowid = !/WITHOUT\s+ROWID/i.test(table.sql);
  const key = rowid ? ["rowid"] : columns.filter((column) => column.pk).sort((a, b) => a.pk - b.pk).map((column) => column.name);
  const names = columns.map((column) => column.name);
  if (table.name === SEARCH) names.unshift("rowid");
  const select = `SELECT ${rowid ? `rowid AS "#", ` : ""}${quoted(names)} FROM "${table.name}"`;
  const order = `ORDER BY ${rowid ? "rowid" : quoted(key)} LIMIT ? /* every row */`;
  const after = `WHERE (${rowid ? "rowid" : quoted(key)}) > (${key.map(() => "?").join(", ")})`;
  let last: SqlValue[] | null = null;
  for (;;) {
    const rows: SqlRow[] = last ? sql.all(`${select} ${after} ${order}`, ...last, size) : sql.all(`${select} ${order}`, size);
    yield rows;
    if (rows.length < size) return;
    const end = rows[rows.length - 1]!;
    last = rowid ? [end["#"]!] : key.map((name) => end[name]!);
  }
}

const dataId = (ctx: TenantContext): string => readSetting<string>(ctx.sql, DATA_ID) ?? ctx.tenant_id;

/** Writes the whole store as the lines of a file and returns their checksum. Synchronous, so it is one consistent copy. */
function encode(sql: Sql, storeId: string, file: WorkFile): string {
  const encoder = new TextEncoder();
  const hash = createHash("sha256");
  const add = (text: string): void => {
    const bytes = encoder.encode(text);
    // The last line is still to come.
    if (file.length + bytes.length + TAIL_BYTES > MAX_UNPACKED_BACKUP_BYTES) throw tooLargeToExport();
    hash.update(bytes);
    file.append(bytes);
  };
  add(`{"format":"endpaper-backup/1","store_id":${JSON.stringify(storeId)},"schema_version":${MIGRATIONS.length},"tables":[\n`);
  let comma = "";
  for (const table of tables(sql)) {
    if (EXCLUDED_TABLES.has(table.name)) continue;
    const columns = columnsOf(sql, table.name);
    const names = columns.map((column) => column.name);
    if (table.name === SEARCH) names.unshift("rowid");
    const start = `[${JSON.stringify(table.name)},${JSON.stringify(names)},[`;
    let first = true;
    let rows: string[] = [], length = 0;
    const endLine = (): void => {
      add(`${comma}${start}${rows.join(",")}]]`);
      comma = ",\n";
      first = false;
      rows = [];
      length = 0;
    };
    for (const page of pages(sql, table, columns)) {
      for (const row of page) {
        if (table.name === "settings" && isExcludedSetting(row.key as string)) continue;
        const text = JSON.stringify(names.map((name) => (table.name === "staff" && name === "key_hash" ? null : encodeValue(row[name]!))));
        rows.push(text);
        length += text.length;
        if (length >= LINE_LENGTH) endLine();
      }
      // Every table has at least one line; a later page with nothing to say has none.
      if (rows.length || first) endLine();
    }
  }
  add("\n");
  const digest = hash.digest("hex");
  file.append(encoder.encode(`],"sha256":"${digest}"}\n`));
  return digest;
}

function join(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

/** No role check: for the scheduled copy, which nobody is signed in for. */
export async function buildBackup(ctx: TenantContext): Promise<Backup> {
  const filename = `endpaper-backup-${nowIso(ctx).slice(0, 10)}.json.gz`;
  const plain = new WorkFile(ctx), packed = new WorkFile(ctx);
  try {
    // The store goes on trading while its copy is compressed.
    const hash = encode(ctx.sql, dataId(ctx), plain);
    const gzip = createGzip();
    pipeline(Readable.from(plain.pieces()), gzip, () => undefined); // a failure reaches the loop
    for await (const part of gzip as AsyncIterable<Uint8Array>) {
      if (packed.length + part.length > MAX_BACKUP_BYTES) throw tooLargeToExport();
      packed.append(part);
    }
    return { filename, sha256: hash, byte_length: packed.length, stream: () => packed.stream(), discard: () => packed.discard() };
  } catch (error) {
    packed.discard();
    throw error;
  } finally {
    plain.discard();
  }
}

export async function exportBackup(ctx: TenantContext): Promise<Backup> {
  requireRole(ctx, "owner");
  return buildBackup(ctx);
}

// --- Restore -----------------------------------------------------------------------------------

/** A file to restore, in the pieces it arrives in. */
export type BackupSource = AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

/** What the file holds, whether it is gzipped or, as before backups were, plain. It is told by its first bytes, not its name. */
async function* unpack(source: BackupSource): AsyncGenerator<Uint8Array> {
  const parts = (async function* () { yield* source; })();
  try {
    let start: Uint8Array = new Uint8Array(0);
    while (start.length < 2) {
      const { value, done } = await parts.next();
      if (done) break;
      start = join([start, value]);
    }
    const whole = (async function* () { yield start; yield* parts; })();
    if (start[0] !== 0x1f || start[1] !== 0x8b) { yield* whole; return; }
    // Unlike `DecompressionStream`, this waits for its reader, so a small file that unpacks to a huge one never does so in memory.
    const gunzip = createGunzip();
    pipeline(Readable.from(whole), gunzip, () => undefined); // a failure reaches the loop
    for await (const part of gunzip as AsyncIterable<Uint8Array>) yield part;
  } catch (error) {
    throw /^Z_/.test(String((error as { code?: unknown } | null)?.code)) ? badBackup() : error;
  } finally {
    await parts.return(undefined); // lets a read already under way finish, so whoever reads on from the source misses nothing
  }
}

/** The file's lines up to byte `end`, one at a time. */
function* lines(file: WorkFile, end: number): Generator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let parts: Uint8Array[] = [];
  for (const piece of file.pieces(0, end)) {
    let from = 0;
    for (let newline = piece.indexOf(10); newline >= 0; newline = piece.indexOf(10, from)) {
      parts.push(piece.subarray(from, newline));
      yield decoder.decode(join(parts));
      parts = [];
      from = newline + 1;
    }
    if (from < piece.length) parts.push(piece.subarray(from));
  }
}

function readHeader(file: WorkFile): { version: number; storeId: string | null } {
  const header = HEADER.exec(new TextDecoder().decode(join([...file.pieces(0, HEADER_BYTES)])).split("\n")[0]!);
  if (!header) throw badBackup();
  return { version: Number(header[2]), storeId: header[1] ?? null };
}

/** An uploaded or stored file, unpacked, checked and set aside. Nothing in the store has changed yet. */
export interface ReceivedBackup {
  file: WorkFile;
  version: number;
  hash: string;
  /** Where the last line starts. */
  end: number;
  storeId: string | null;
}

/** Take in the file, and check its first and last lines, the checksum and the version. The caller discards it. */
export async function receiveBackup(ctx: TenantContext, source: BackupSource): Promise<ReceivedBackup> {
  const file = new WorkFile(ctx);
  try {
    let begun = false;
    for await (const part of unpack(source)) {
      if (file.length + part.length > MAX_UNPACKED_BACKUP_BYTES) throw tooLargeToRestore();
      file.append(part);
      // Something else entirely is refused before the rest of it is unpacked.
      if (!begun && file.length >= HEADER_BYTES) { readHeader(file); begun = true; }
    }
    if (file.length <= TAIL_BYTES) throw badBackup();
    const tail = TAIL.exec(new TextDecoder().decode(join([...file.pieces(file.length - TAIL_BYTES)])));
    if (!tail) throw badBackup();
    // Everything before the last line, including its newline.
    const end = file.length - TAIL_BYTES + 1;
    const { version, storeId } = readHeader(file);
    const hash = createHash("sha256");
    let line = 0;
    for (const piece of file.pieces(0, end)) {
      hash.update(piece);
      const first = piece.indexOf(10);
      line += first < 0 ? piece.length : first;
      if (line > MAX_LINE_BYTES) throw tooLargeToRestore();
      if (first >= 0) line = piece.length - piece.lastIndexOf(10) - 1;
    }
    if (hash.digest("hex") !== tail[1]) throw badBackup();
    if (version > MIGRATIONS.length)
      throw new AppError(422, "backup_too_new", "This backup was made by a newer version of Endpaper. Update Endpaper, then restore it.");
    if (version < 1) throw badBackup();
    return { file, version, hash: tail[1]!, end, storeId };
  } catch (error) {
    file.discard();
    throw error;
  }
}

function requireIdle(ctx: TenantContext): void {
  // An older `sending` row is an abandoned send and must not block a restore.
  const since = new Date(ctx.now().getTime() - SENDING_TIMEOUT_MS).toISOString();
  if (ctx.running.size || ctx.sql.get(
    "SELECT 1 FROM outbound WHERE status IN ('frozen', 'sending', 'manual', 'failed', 'unknown') AND status = 'sending' AND next_attempt_at > ? LIMIT 1", since,
  )) throw conflict("restore_busy", "The store is busy sending or importing. Wait a few minutes, then restore.");
}

function decodeValue(value: unknown): SqlValue {
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  const b64 = (value as { b64?: unknown }).b64;
  if (typeof b64 !== "string") throw badBackup();
  let text: string;
  try { text = atob(b64); } catch { throw badBackup(); }
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
  return bytes;
}

interface Batch { table: string; columns: string[]; rows: unknown[][] }

function parseBatch(text: string): Batch {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw badBackup(); }
  if (!Array.isArray(value) || value.length !== 3) throw badBackup();
  const [table, columns, rows] = value as unknown[];
  const isName = (name: unknown): boolean => typeof name === "string" && /^[a-z_0-9]+$/.test(name);
  if (!isName(table) || !Array.isArray(columns) || !columns.length || !columns.every(isName) || new Set(columns).size !== columns.length) throw badBackup();
  if (!Array.isArray(rows) || !rows.every((row) => Array.isArray(row) && row.length === columns.length)) throw badBackup();
  return { table: table as string, columns: columns as string[], rows: rows as unknown[][] };
}

/** Insert the file's batches into a schema at its own version, accepting only names that schema has. */
function load(sql: Sql, file: WorkFile, end: number): void {
  const known = new Map(tables(sql).filter(({ name }) => !EXCLUDED_TABLES.has(name)).map(({ name }) => {
    const columns = columnsOf(sql, name).map((column) => column.name);
    return [name, new Set(name === SEARCH ? ["rowid", ...columns] : columns)];
  }));
  const emptied = new Set<string>();
  let header = true, more = true;
  for (const line of lines(file, end)) {
    if (header) { header = false; continue; }
    if (!more) throw badBackup();
    more = line.endsWith(",");
    const { table, columns, rows } = parseBatch(more ? line.slice(0, -1) : line);
    const names = known.get(table);
    if (!names || !columns.every((column) => names.has(column))) throw badBackup();
    // The file is the whole table, so anything a migration put there goes first.
    if (!emptied.has(table)) sql.run(`DELETE FROM "${table}" /* every row */`);
    emptied.add(table);
    const perStatement = Math.floor(MAX_BINDINGS / columns.length);
    const places = `(${columns.map(() => "?").join(", ")})`;
    for (let at = 0; at < rows.length; at += perStatement) {
      const some = rows.slice(at, at + perStatement);
      sql.run(`INSERT INTO "${table}" (${quoted(columns)}) VALUES ${some.map(() => places).join(", ")} /* every row */`, ...some.flatMap((row) => row.map(decodeValue)));
    }
  }
  if (more && emptied.size) throw badBackup();
}

/** The file each order in the backup was put in, or null. */
function filesOfOrders(backup: WorkFile, end: number): Map<string, string | null> {
  const files = new Map<string, string | null>();
  for (const line of lines(backup, end)) {
    if (!line.startsWith('["orders",')) continue;
    const { columns, rows } = parseBatch(line.endsWith(",") ? line.slice(0, -1) : line);
    const id = columns.indexOf("id"), file = columns.indexOf("outbound_id");
    if (id < 0 || file < 0) throw badBackup();
    for (const row of rows) files.set(row[id] as string, row[file] as string | null);
  }
  return files;
}

interface Prepared { order: SqlRow; lines: SqlRow[]; cancelled: string | null }

/** Orders the backup knows, but which have been prepared again since. The supplier may have them already. */
function preparedSince(sql: Sql, backup: WorkFile, end: number): Prepared[] {
  const before = filesOfOrders(backup, end);
  return sql.all<{ id: string; outbound_id: string | null }>("SELECT id, outbound_id FROM orders WHERE status <> 'draft' /* every row */")
    .filter(({ id, outbound_id }) => before.has(id) && (before.get(id) === null || before.get(id) !== outbound_id))
    .map(({ id }) => {
      const file = before.get(id)!;
      return {
        order: sql.get<SqlRow>("SELECT * FROM orders WHERE id = ?", id)!,
        lines: sql.all("SELECT * FROM order_lines WHERE order_id = ?", id),
        cancelled: file && sql.get("SELECT 1 FROM outbound WHERE id = ? AND status = 'cancelled'", file) ? file : null,
      };
    });
}

/** Leave none of them as an order that could be sent a second time without anyone asking the supplier. */
function settlePrepared(ctx: TenantContext, prepared: Prepared[], askBefore: (order: SqlRow) => void): void {
  const { sql } = ctx;
  for (const { cancelled } of prepared) {
    if (!cancelled) continue;
    sql.run("UPDATE outbound SET status = 'cancelled', next_attempt_at = NULL WHERE id = ?", cancelled);
    sql.run("UPDATE orders SET status = 'draft', outbound_id = NULL, st02 = NULL, ack_result = NULL WHERE outbound_id = ?", cancelled);
  }
  const current = (id: SqlValue) => sql.get<{ status: string }>("SELECT status FROM orders WHERE id = ?", id)!;
  // Brought back as sent, unless its supplier is missing or its number is held by an order that stays.
  const back = new Map(prepared.filter(({ order }) => order.status !== "frozen" && ["draft", "rejected"].includes(current(order.id!).status)
    && sql.get("SELECT 1 FROM partners WHERE id = ?", order.partner_id!)).map((item) => [item.order.id, item]));
  for (let before = -1; before !== back.size;) {
    before = back.size;
    for (const { order } of [...back.values()]) {
      const holder = sql.get<{ id: string }>("SELECT id FROM orders WHERE po_number = ?", order.po_number!);
      if (holder && !back.has(holder.id)) back.delete(order.id);
    }
  }
  for (const { order } of prepared) if (!back.has(order.id)) askBefore(order);
  for (const id of back.keys()) {
    sql.run("DELETE FROM order_lines WHERE order_id = ?", id!);
    sql.run("DELETE FROM order_closed WHERE order_id = ?", id!); // closed on the rejected order the backup has
    sql.run("DELETE FROM orders WHERE id = ?", id!);
    deleteSetting(sql, preparedBefore(id as string));
  }
  for (const { order, lines: orderLines } of back.values()) {
    // Its file, what the supplier answered and what was counted are not in the backup.
    put(sql, "orders", { ...order, status: order.status === "rejected" ? "rejected" : "sent", outbound_id: null, st02: null, exceptions: "[]", exception_count: 0, counted: 0 });
    for (const row of orderLines) put(sql, "order_lines", row);
  }
}

/** The schema as it was at `version`. `migrate` finishes it from there. */
function migrateTo(sql: Sql, version: number): void {
  sql.run("CREATE TABLE schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)");
  for (const statements of MIGRATIONS.slice(0, version)) for (const statement of statements) sql.run(statement);
  sql.run("INSERT INTO schema_version (id, version) VALUES (1, ?)", version);
}

function put(sql: Sql, table: string, row: SqlRow, tail = ""): void {
  const names = Object.keys(row);
  sql.run(`INSERT INTO "${table}" (${quoted(names)}) VALUES (${names.map(() => "?").join(", ")}) ${tail}`, ...names.map((name) => row[name]!));
}

function storeName(ctx: TenantContext): string {
  return readSetting<StoreProfile>(ctx.sql, "setup.profile")?.store_name ?? readSetting<{ name: string }>(ctx.sql, "tenant")?.name ?? "Endpaper";
}

const phrases = (name: string) => ({ plain: name, own: `${name} from this store`, other: `${name} from another store` });

const wrongConfirm = (name: string): AppError => {
  const message = `Type the store's name, ${name}, to confirm.`;
  return new AppError(422, "invalid", message, { confirm: message });
};

/**
 * Whether the file holds this store's own records, so that the journals filed here stay. The name alone
 * confirms only a file known to be this store's; any other must also be told where it is from.
 */
function confirmedOwn(confirm: unknown, name: string, fileId: string | null, ownId: string): boolean {
  const { plain, own, other } = phrases(name);
  const refuse = (code: string, message: string): never => { throw new AppError(409, code, message, { confirm: message }); };
  if (fileId === ownId) {
    if (confirm !== plain) throw wrongConfirm(name);
    return true;
  }
  if (fileId !== null) {
    if (confirm !== other) refuse("other_store", `Nothing was restored, because this backup was made by another store. Restoring it replaces everything here, and the journals filed here are not kept. To go ahead, choose the file again and type exactly: ${other}`);
    return false;
  }
  if (confirm !== own && confirm !== other) refuse("store_unknown", `Nothing was restored, because this backup does not say which store it is from. Choose the file again. If it is this store's own backup, the journals filed here are kept: type exactly: ${own}. If it is from another store, restoring it replaces everything here and the journals filed here are not kept: type exactly: ${other}`);
  return confirm === own;
}

/**
 * What each stored credential opens, by its name. A password or signing secret given for one server must
 * never be sent to another, so one whose use is different after a restore is not kept.
 */
function credentialUses(sql: Sql): Map<string, string> {
  const uses = new Map<string, string>();
  for (const { id, transport } of sql.all<{ id: string; transport: string }>("SELECT id, transport FROM partners")) {
    const { kind, host, port, username, known_host_fingerprint } = JSON.parse(transport) as Record<string, unknown>;
    const normalizedFp = typeof known_host_fingerprint === "string" ? known_host_fingerprint.replace(/=+$/, "") : known_host_fingerprint;
    const binding = JSON.stringify([kind, host, port, username, normalizedFp]);
    uses.set(credentialName(id), binding);
    uses.set(passphraseCredentialName(id), binding);
  }
  for (const [area, settings] of Object.entries(readSetting<Record<string, unknown>>(sql, "setup.providers") ?? {})) uses.set(`provider:${area}`, JSON.stringify(settings));
  const webhook = readSetting<{ url: string }>(sql, "books.webhook");
  if (webhook) uses.set("books.webhook", new URL(webhook.url).origin);
  return uses;
}

export interface Restored { sha256: string; hold: SendHold; stored_value_warning?: StoredValueRestoreWarning }

/** Checked before the file is read through, which takes a while. */
function requireConfirm(ctx: TenantContext, confirm: unknown): void {
  const name = storeName(ctx);
  if (!Object.values(phrases(name)).some((phrase) => phrase === confirm)) throw wrongConfirm(name);
}

export async function restoreBackup(ctx: TenantContext, source: BackupSource, input: { confirm: unknown }): Promise<Restored> {
  requireRole(ctx, "owner");
  requireConfirm(ctx, input.confirm);
  requireIdle(ctx);
  const received = await receiveBackup(ctx, source);
  try { return putBack(ctx, received, input); } finally { received.file.discard(); }
}

/** Replace everything in the store with the file's records, or nothing. The caller discards the file. */
export function putBack(ctx: TenantContext, { file, version, hash, end, storeId }: ReceivedBackup, input: { confirm: unknown }): Restored {
  requireRole(ctx, "owner");
  requireConfirm(ctx, input.confirm);
  return ctx.sql.tx(() => {
    requireRole(ctx, "owner");
    requireIdle(ctx);
    const { sql } = ctx;
    // Decided here, where neither the name nor whose records these are can change before they are replaced.
    const own = confirmedOwn(input.confirm, storeName(ctx), storeId, dataId(ctx));
    const svBefore = snapshotStoredValueForRestore(sql);
    const settings = sql.all(`SELECT * FROM settings WHERE ${EXCLUDED_SETTINGS}`);
    const credentials = sql.all("SELECT * FROM credentials");
    const usesBefore = credentialUses(sql);
    const numbering = sql.all(`SELECT * FROM settings WHERE key = 'orders.last_po_number' OR key LIKE 'orders.retired_po:%' OR key LIKE 'orders.prepared_before:%' OR key LIKE 'edi.restore_missing:%'`);
    const orders = sql.all<{ id: string; po_number: string; partner_id: string; status: string }>("SELECT id, po_number, partner_id, status FROM orders /* every row */");
    const suppliers = new Map(sql.all<{ id: string; name: string }>("SELECT id, name FROM partners").map((row) => [row.id, row.name]));
    const prepared = preparedSince(sql, file, end);
    const sessions = sql.all("SELECT * FROM sessions /* every row */");
    const filings = sql.all("SELECT * FROM journal_filings /* every row */");
    const notices = sql.all("SELECT * FROM journal_notices /* every row */");
    const staff = sql.all("SELECT * FROM staff");
    const approvalSettings = sql.all(`SELECT * FROM settings WHERE (key >= 'till.' AND key < 'till/') OR (key >= 'approvals.' AND key < 'approvals/')`);
    // Never in the file, so the tills and PINs here stay as they are.
    const tills = (["till_devices", "staff_pins", "pin_key", "pin_tries"] as const).map((name) => [name, sql.all(`SELECT * FROM ${name} /* every row */`)] as const);
    const permissions = sql.all<SqlRow>("SELECT * FROM staff_permissions /* every row */");
    const approvalChanges = sql.all("SELECT * FROM approval_changes /* every row */");
    const counters = sql.all<{ name: string; value: number }>("SELECT name, value FROM counters").filter((row) => isKeptCounter(row.name));

    // Virtual tables first; their shadow tables go with them.
    for (const table of tables(sql).sort((a, b) => Number(isVirtual(b)) - Number(isVirtual(a)))) sql.run(`DROP TABLE "${table.name}"`);
    migrateTo(sql, version);
    load(sql, file, end);
    migrate(sql);

    sql.run(`DELETE FROM settings WHERE ${EXCLUDED_SETTINGS}`);
    for (const row of settings) put(sql, "settings", row);
    // Where tills or PINs are already set up here, only this store's till choices fit them.
    if (tills.some(([, rows]) => rows.length > 0)) sql.run("DELETE FROM settings WHERE key >= 'till.' AND key < 'till/'");
    // Nor loosen an approval choice made here, or drop the record of one.
    for (const row of approvalSettings) put(sql, "settings", row, "ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at");
    for (const row of approvalChanges) put(sql, "approval_changes", row, "ON CONFLICT DO NOTHING");
    // The records are now the file's. A file from elsewhere that does not say whose gets an id no store has:
    // none is made with a dot in it.
    const nowId = storeId ?? (own ? null : `file.${hash}`);
    if (nowId !== null) writeSetting(ctx, DATA_ID, nowId);
    const uses = credentialUses(sql);
    for (const row of credentials) if (uses.get(row.name as string) === usesBefore.get(row.name as string)) put(sql, "credentials", row);
    for (const row of sessions) put(sql, "sessions", row);
    for (const [name, rows] of tills) for (const row of rows) put(sql, name, row);
    // An old backup must never bring back access that was taken away.
    const restored = sql.all("SELECT * FROM staff ORDER BY id");
    sql.run("DELETE FROM staff");
    for (const row of staff) put(sql, "staff", row);
    for (const row of restored) put(sql, "staff", { ...row, active: 0, key_hash: null }, "ON CONFLICT DO NOTHING");
    // The people here now keep what they may do now.
    for (const row of staff) sql.run("DELETE FROM staff_permissions WHERE staff_id = ?", row.id!);
    for (const row of permissions) put(sql, "staff_permissions", row);
    // Nor is one left for a person the file had who could not be added.
    sql.run("DELETE FROM staff_permissions /* every row */ WHERE staff_id NOT IN (SELECT id FROM staff)");
    for (const { name: counter, value } of counters) raiseCounter(sql, counter, value);

    // Suppliers may have seen every PO number used since the backup, so none is offered again.
    // A store that never knew the backup's last number is behind it, so the backup's stands.
    const last = readSetting<string>(sql, LAST_PO);
    const behind = last !== null && !orders.some((row) => row.po_number === last) && !numbering.some((row) => row.key === retiredPo(last));
    for (const row of numbering) if (row.key !== LAST_PO || !behind) put(sql, "settings", row, "ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at");
    const askBefore = (order: SqlRow): void =>
      writeSetting(ctx, preparedBefore(order.id as string), { po_number: order.po_number as string, supplier: suppliers.get(order.partner_id as string) ?? "the supplier" } satisfies PreparedBefore);
    settlePrepared(ctx, prepared, askBefore);
    // One the backup lacks can still come back from another backup.
    for (const order of orders) if (order.status !== "draft" && !sql.get("SELECT 1 FROM orders WHERE id = ?", order.id)) askBefore(order);
    for (const { po_number } of orders)
      if (!sql.get("SELECT 1 FROM orders WHERE po_number = ?", po_number)) writeSetting(ctx, retiredPo(po_number), true);

    // A day filed since the backup is already in the accounting system, and its revision number is taken.
    // Days filed for another store's records are not part of these.
    for (const [table, rows] of own ? [["journal_filings", filings], ["journal_notices", notices]] as const : []) {
      for (const row of rows) {
        sql.run(`DELETE FROM ${table} WHERE business_date = ? AND revision = ?`, row.business_date!, row.revision!);
        put(sql, table, row);
      }
    }

    // Never silently bring spent stored value back: detect rolled-back balances, flag revived accounts, and record a plain warning.
    const stored_value_warning = reconcileStoredValueAfterRestore(ctx, svBefore, own, hash);

    // Never resend online order emails that were pending at backup time: they may already have gone out.
    sql.run(
      `UPDATE shop_order_emails
       SET status = 'review', next_attempt_at = NULL,
           error = 'Restored from a backup while sending was pending, so it was not sent again.',
           updated_at = ?
       WHERE status IN ('queued', 'retry', 'sending') /* every row */`,
      nowIso(ctx),
    );

    // Stops all sending: the partners have seen files and numbers this backup knows nothing about.
    deleteSetting(sql, "send_hold");
    const hold = placeSendHold(ctx, { reason: "restore", note: `Restored from a backup (${hash.slice(0, 12)}).` });
    return { sha256: hash, hold, ...(stored_value_warning ? { stored_value_warning } : {}) };
  });
}

// --- Scheduled copies --------------------------------------------------------------------------

const STALE_BACKUP_MS = 2 * DAY_MS;

export type SnapshotStore = (snapshot: Snapshot) => Promise<void>;

interface Schedule {
  last_at: string | null;
  last_size_bytes?: number | null;
  last_sha256: string | null;
  last_error: string | null;
  next_at: string | null;
  /** Something changed since the last copy was taken. */
  changed: boolean;
  /** When the store first changed since the last good copy. */
  changed_since?: string | null;
  /** When the store was last found too large to copy. */
  too_large_at?: string | null;
}
const schedule = (ctx: TenantContext): Schedule =>
  readSetting<Schedule>(ctx.sql, SCHEDULE) ?? {
    last_at: null, last_size_bytes: null, last_sha256: null, last_error: null, next_at: null, changed: false, changed_since: null,
  };
const later = (iso: string, ms: number): string => new Date(Date.parse(iso) + ms).toISOString();

export function backupDestination(ctx: TenantContext): string | null {
  if (ctx.snapshots) return "Custom backup store";
  if (ctx.backups) return ctx.backups.destination;
  return null;
}

export const hasBackupStorage = (ctx: TenantContext): boolean => backupDestination(ctx) !== null;

export function backupStatus(ctx: TenantContext, scheduled?: boolean): BackupStatus {
  const { changed: _changed, changed_since: _changedSince, too_large_at: _tooLargeAt, last_size_bytes, ...state } = schedule(ctx);
  const configured = backupDestination(ctx);
  const isScheduled = scheduled ?? configured !== null;
  const destination = isScheduled ? (configured ?? "Custom backup store") : null;
  return { scheduled: isScheduled, destination, ...state, last_size_bytes: last_size_bytes ?? null };
}

/** At most one copy a day, and none while nothing changes. */
export function noteChange(ctx: TenantContext): void {
  const state = schedule(ctx);
  const now = nowIso(ctx);
  // The first change without a good copy, however many follow and whether or not the last try failed.
  const changed_since = state.changed_since ?? now;
  if (state.changed && state.next_at !== null) {
    if (!state.changed_since) writeSetting(ctx, SCHEDULE, { ...state, changed_since });
    return;
  }
  const tried = state.too_large_at ?? state.last_at;
  const due = tried ? later(tried, DAY_MS) : now;
  writeSetting(ctx, SCHEDULE, {
    ...state,
    changed: true,
    changed_since,
    next_at: state.next_at ?? (due > now ? due : now),
  });
}

export const nextBackup = (ctx: TenantContext): string | null => schedule(ctx).next_at;

export async function runScheduledBackup(ctx: TenantContext, target: SnapshotStore | BackupArchive): Promise<void> {
  const state = schedule(ctx);
  const created_at = nowIso(ctx);
  if (state.next_at === null || state.next_at > created_at) return;
  const changedSince = state.changed_since ?? created_at;
  // `next_at` and `changed_since` stay until the copy is stored, so an interrupted run is retried
  // and still triggers the overdue warning. A change from here on sets `changed`, because this copy
  // will not have it.
  writeSetting(ctx, SCHEDULE, { ...state, changed: false, changed_since: changedSince });
  try {
    const backup = await buildBackup(ctx);
    const { filename, sha256: hash, byte_length, stream } = backup;
    const snapshot: Snapshot = { tenant_id: ctx.tenant_id, filename, sha256: hash, created_at, byte_length, stream };
    try {
      if (typeof target === "function") await target(snapshot);
      else await target.put(snapshot);
    } finally { backup.discard(); }
    const after = schedule(ctx);
    writeSetting(ctx, SCHEDULE, {
      last_at: created_at,
      last_size_bytes: byte_length,
      last_sha256: hash,
      last_error: null,
      next_at: after.changed ? later(created_at, DAY_MS) : null,
      changed: after.changed,
      changed_since: after.changed ? nowIso(ctx) : null,
    });
    // Only clear old copies after a good upload has succeeded. A prune failure never undoes the saved copy.
    if (typeof target !== "function") {
      try {
        const copies = await target.list(ctx.tenant_id);
        const expired = selectExpiredBackups(copies, ctx.now());
        if (expired.length) await target.delete(ctx.tenant_id, expired.map((copy) => copy.id));
      } catch (pruneError) {
        console.error("pruning old backups failed", pruneError);
      }
    }
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).slice(0, 400);
    // Trying again reads the whole store, so one that is too large waits for a change and a day.
    const tooLarge = error instanceof AppError && error.code === "backup_too_large";
    const at = nowIso(ctx), now = schedule(ctx);
    writeSetting(ctx, SCHEDULE, {
      ...now,
      changed: tooLarge ? now.changed : true,
      // Keep the first uncopied-change timestamp until an upload actually succeeds.
      changed_since: changedSince,
      last_error: reason,
      too_large_at: tooLarge ? at : null,
      next_at: !tooLarge ? later(at, HOUR_MS) : now.changed ? later(at, DAY_MS) : null,
    });
  }
}

/** Stored copies in the deployment's backup archive. Owner only. */
export async function listStoredBackups(ctx: TenantContext): Promise<{ supported: boolean; copies: StoredBackup[] }> {
  requireRole(ctx, "owner");
  if (!ctx.backups) return { supported: false, copies: [] };
  return { supported: true, copies: await ctx.backups.list(ctx.tenant_id) };
}

/** One stored copy for download or restore. Owner only; never crosses tenants. */
export async function getStoredBackup(ctx: TenantContext, id: string): Promise<StoredBackupData> {
  requireRole(ctx, "owner");
  if (!ctx.backups) throw notFound("That backup copy");
  const copy = await ctx.backups.get(ctx.tenant_id, id);
  if (!copy) throw notFound("That backup copy");
  return copy;
}

/** Restore one stored copy through the same confirmation and safety checks as an uploaded file. */
export async function restoreStoredBackup(
  ctx: TenantContext,
  id: string,
  input: { confirm: unknown },
): Promise<Restored> {
  requireRole(ctx, "owner");
  requireConfirm(ctx, input.confirm);
  const copy = await getStoredBackup(ctx, id);
  if (copy.byte_length > MAX_BACKUP_BYTES) throw tooLargeToRestore();
  return restoreBackup(ctx, copy.stream(), input);
}

/**
 * Warn the owner when no backup storage is set up, or when changes have gone more than two days
 * without a good copy.
 */
export function backupAttention(ctx: TenantContext): AttentionItem | null {
  if (ctx.actor !== null && ctx.actor.role !== "owner") return null;
  if (!hasBackupStorage(ctx)) {
    return {
      kind: "backup_problem",
      title: "Automatic backups are not set up",
      detail: "This installation has no backup storage configured, so no daily copies are kept. Download a backup regularly or configure an R2 bucket.",
      ref_id: "",
      partner_name: null,
      since: readSetting<string>(ctx.sql, "setup.published_at") ?? nowIso(ctx),
    };
  }
  const state = schedule(ctx);
  const pending = state.changed || state.changed_since != null || state.next_at !== null;
  if (!pending) return null;
  const activeSince = state.changed_since ?? state.next_at;
  if (!activeSince || ctx.now().getTime() - Date.parse(activeSince) <= STALE_BACKUP_MS) return null;
  if (state.last_at !== null) {
    return {
      kind: "backup_problem",
      title: "Automatic backups are overdue",
      detail: state.last_error
        ? `The last good copy is more than two days old. Last error: ${state.last_error}`
        : "The last good copy is more than two days old while the store is in use. Check the Backups page.",
      ref_id: "",
      partner_name: null,
      since: state.last_at,
    };
  }
  return {
    kind: "backup_problem",
    title: "No automatic backup has succeeded yet",
    detail: state.last_error
      ? `The store has been in use for more than two days with no good copy saved. Last error: ${state.last_error}`
      : "The store has been in use for more than two days with no good copy saved. Check the Backups page.",
    ref_id: "",
    partner_name: null,
    since: activeSince,
  };
}
