// A tenant database on node:sqlite for fast service tests. Every statement is planned first, and a
// full scan of a table that grows fails the test, because a Durable Object bills each visited row.
import type { DatabaseSync } from "node:sqlite";
import type { EmailProvider } from "@endpaper/contracts";
import type { SftpConnect } from "@endpaper/edi";
import type { SnapshotStore } from "../../src/backup.ts";
import type { BackupArchive } from "../../src/backup-storage.ts";
import { type Actor, OWNER, type SftpIdentity, type TenantContext, timeOrderedId, type Vault } from "../../src/context.ts";
import { migrate } from "../../src/db/migrations.ts";
import { Sql, type SqlDriver, type SqlRow, type SqlValue } from "../../src/db/sql.ts";

const { DatabaseSync: Database } = process.getBuiltinModule("node:sqlite") as { DatabaseSync: typeof DatabaseSync };

/** Bounded by what one store sets up, so reading all of them is fine. */
const SMALL_TABLES = new Set(["partners", "staff", "till_devices", "staff_pins", "pin_key", "pin_tries", "settings", "credentials", "counters", "schema_version", "json_each", "CONSTANT"]);

export class NodeSqlDriver implements SqlDriver {
  readonly db = new Database(":memory:");
  private depth = 0;
  private readonly planned = new Set<string>();

  exec(query: string, ...bindings: SqlValue[]) {
    const params = bindings.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value));
    if (/^\s*(SELECT|UPDATE|DELETE|WITH|INSERT)/i.test(query) && !this.planned.has(query)) {
      this.planned.add(query);
      const plan = this.db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params) as { detail: string }[];
      for (const { detail } of plan) {
        const table = /^SCAN (\w+)/.exec(detail)?.[1];
        // An ordered index scan is fine under a LIMIT; without one it reads the whole table.
        // In a full-text index, a MATCH (M) visits only its matches and `=` is one rowid.
        const bounded = (/ USING /.test(detail) && /\bLIMIT\b/i.test(query)) || / VIRTUAL TABLE INDEX \d+:\S*[M=]/.test(detail);
        // A backup reads everything on purpose, and says so.
        if (query.includes("/* every row */")) continue;
        if (table && !SMALL_TABLES.has(table) && !bounded) throw new Error(`Full scan: ${detail}\n${query}`);
      }
    }
    const rows = this.db.prepare(query).all(...params) as SqlRow[];
    return { toArray: () => rows.map((row) => ({ ...row })), rowsRead: 0, rowsWritten: 0 };
  }

  transaction<T>(fn: () => T): T {
    const name = `s${this.depth++}`;
    this.db.exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      this.db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      this.db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
      throw error;
    } finally {
      this.depth -= 1;
    }
  }
}

export interface TestTenant extends TenantContext {
  /** Move the clock. */
  at(iso: string): void;
}

const NOOP_SNAPSHOT: SnapshotStore = async () => undefined;

export function testTenant(options: {
  now?: string;
  actor?: Actor | null;
  vault?: Vault | null;
  snapshots?: SnapshotStore | null;
  backups?: BackupArchive | null;
  sftp?: (identity: SftpIdentity) => SftpConnect;
  fetch?: TenantContext["fetch"];
  email?: EmailProvider;
} = {}): TestTenant {
  const sql = new Sql(new NodeSqlDriver());
  migrate(sql);
  let clock = new Date(options.now ?? "2026-12-21T15:00:00.000Z");
  const snapshots = options.snapshots !== undefined ? options.snapshots : (options.backups ? null : NOOP_SNAPSHOT);
  return {
    tenant_id: "tenant_test",
    actor: options.actor === undefined ? OWNER : options.actor,
    sql,
    now: () => new Date(clock),
    id: (prefix) => timeOrderedId(prefix, clock.getTime()),
    running: new Set(),
    vault: options.vault ?? null,
    sftp: options.sftp ?? null,
    fetch: options.fetch ?? (() => Promise.reject(new Error("This test gave no fetch."))),
    email: () => options.email ?? null,
    snapshots,
    backups: options.backups ?? null,
    at: (iso) => { clock = new Date(iso); },
  };
}
