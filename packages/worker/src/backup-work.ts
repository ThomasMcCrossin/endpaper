// A backup being made or put back, set aside in the store's own database a piece at a time, so that
// neither the file nor what it unpacks to is ever whole in memory. Not part of the schema: the table is
// made when it is needed, is never in a backup, and is dropped each time the store wakes.
import { type TenantContext, nowIso } from "./context.ts";
import type { Sql } from "./db/sql.ts";

export const WORK_TABLE = "backup_work";
/** A SQLite value in a Durable Object holds at most 2 MB. */
const PIECE = 1_000_000;
/** Longer than any upload or download pauses for. */
const ABANDONED_MS = 60 * 60_000;

/** For when the store wakes: whatever was being made or put back then is lost. */
export function dropBackupWork(sql: Sql): void {
  sql.run(`DROP TABLE IF EXISTS ${WORK_TABLE}`);
}

/** Bytes written once from start to end, then read as often as needed. Small ones never leave memory. */
export class WorkFile {
  length = 0;
  private readonly id: string;
  private readonly last = new Uint8Array(PIECE);
  /** Full pieces in the table. The rest is in `last`. */
  private stored = 0;

  constructor(private readonly ctx: TenantContext) {
    this.id = ctx.id("work");
  }

  append(bytes: Uint8Array): void {
    for (let at = 0; at < bytes.length;) {
      const filled = this.length - this.stored * PIECE;
      const some = bytes.subarray(at, at + PIECE - filled);
      this.last.set(some, filled);
      this.length += some.length;
      at += some.length;
      if (filled + some.length === PIECE) this.store();
    }
  }

  private store(): void {
    const { ctx: { sql }, id } = this;
    if (this.stored === 0) {
      sql.run(`CREATE TABLE IF NOT EXISTS ${WORK_TABLE} (id TEXT NOT NULL, seq INTEGER NOT NULL, written_at TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (id, seq)) WITHOUT ROWID`);
      // A browser that goes away in the middle of a download does not always say so.
      const before = new Date(this.ctx.now().getTime() - ABANDONED_MS).toISOString();
      sql.run(`DELETE FROM ${WORK_TABLE} WHERE id IN (SELECT id FROM ${WORK_TABLE} GROUP BY id HAVING max(written_at) < ?) /* every row */`, before);
    }
    sql.run(`INSERT INTO ${WORK_TABLE} (id, seq, written_at, bytes) VALUES (?, ?, ?, ?)`, id, this.stored, nowIso(this.ctx), this.last);
    this.stored += 1;
  }

  /** The bytes between two positions, in pieces. Each is read when it is asked for. */
  *pieces(from = 0, to = this.length): Generator<Uint8Array> {
    for (let seq = Math.floor(from / PIECE); seq * PIECE < to; seq += 1) {
      const start = seq * PIECE;
      yield this.piece(seq).subarray(Math.max(0, from - start), to - start);
    }
  }

  private piece(seq: number): Uint8Array {
    if (seq >= this.stored) return this.last.slice(0, this.length - this.stored * PIECE);
    const row = this.ctx.sql.get<{ bytes: ArrayBuffer }>(`SELECT bytes FROM ${WORK_TABLE} WHERE id = ? AND seq = ?`, this.id, seq);
    if (!row) throw new Error("This backup was set aside too long ago and has been cleared.");
    return new Uint8Array(row.bytes);
  }

  /**
   * All of it, for one reader, and then it is discarded. Where the runtime can, the stream says how long it
   * is: R2 takes no other kind, and a browser can then tell a download that was cut short.
   */
  stream(): ReadableStream<Uint8Array> {
    const pieces = this.pieces();
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        const { value, done } = pieces.next();
        if (!done) { controller.enqueue(value); return; }
        controller.close();
        this.discard();
      },
      cancel: () => this.discard(),
    });
    if (typeof FixedLengthStream !== "function") return body;
    const { readable, writable } = new FixedLengthStream(this.length);
    body.pipeTo(writable).catch(() => undefined); // the reader sees the same failure
    return readable;
  }

  discard(): void {
    if (this.stored) this.ctx.sql.run(`DELETE FROM ${WORK_TABLE} WHERE id = ?`, this.id);
  }
}
