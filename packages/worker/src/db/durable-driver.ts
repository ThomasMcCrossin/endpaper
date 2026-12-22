import type { SqlDriver, SqlValue } from "./sql.ts";

/** The tenant's SQLite database inside its Durable Object. */
export function durableDriver(storage: DurableObjectStorage): SqlDriver {
  return {
    exec(query, ...bindings) {
      const cursor = storage.sql.exec(query, ...bindings);
      const rows = cursor.toArray() as Record<string, SqlValue>[]; // read first: the counters settle as rows are consumed
      return { toArray: () => rows, rowsRead: cursor.rowsRead, rowsWritten: cursor.rowsWritten };
    },
    transaction: (fn) => storage.transactionSync(fn),
  };
}
