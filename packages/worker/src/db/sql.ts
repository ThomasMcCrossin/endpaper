// The one way services touch SQLite. Counts the rows each request visits, because visited rows are
// what Durable Objects bill. Pure over a driver, so tests run the same SQL on node:sqlite.

export type SqlValue = string | number | null | ArrayBuffer | Uint8Array;
export type SqlRow = Record<string, SqlValue>;

export interface SqlDriver {
  exec(query: string, ...bindings: SqlValue[]): { toArray(): SqlRow[]; readonly rowsRead: number; readonly rowsWritten: number };
  /** Runs `fn` atomically; a throw rolls back. Must support nesting. `fn` is synchronous. */
  transaction<T>(fn: () => T): T;
}

export class Sql {
  rowsRead = 0;
  rowsWritten = 0;

  constructor(private readonly driver: SqlDriver) {}

  all<T = SqlRow>(query: string, ...bindings: SqlValue[]): T[] {
    const cursor = this.driver.exec(query, ...bindings);
    const rows = cursor.toArray();
    this.rowsRead += cursor.rowsRead;
    this.rowsWritten += cursor.rowsWritten;
    return rows as T[];
  }

  get<T = SqlRow>(query: string, ...bindings: SqlValue[]): T | null {
    return this.all<T>(query, ...bindings)[0] ?? null;
  }

  /** For writes that need to know whether a row matched, add `RETURNING` and use `get`. */
  run(query: string, ...bindings: SqlValue[]): void {
    this.all(query, ...bindings);
  }

  tx<T>(fn: () => T): T {
    return this.driver.transaction(fn);
  }
}
