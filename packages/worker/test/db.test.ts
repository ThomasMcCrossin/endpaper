import { describe, expect, it } from "vitest";
import { migrate, MIGRATIONS } from "../src/db/migrations.ts";
import { Sql } from "../src/db/sql.ts";
import { putBytes, raiseCounter, readBytes, takeNumbers } from "../src/db/store.ts";
import { NodeSqlDriver, testTenant } from "./support/tenant.ts";

/** A database as the code at schema `version` left it. */
function databaseAt(version: number): Sql {
  const sql = new Sql(new NodeSqlDriver());
  sql.run("CREATE TABLE schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)");
  for (const statements of MIGRATIONS.slice(0, version)) for (const statement of statements) sql.run(statement);
  sql.run("INSERT INTO schema_version (id, version) VALUES (1, ?)", version);
  return sql;
}

function plan(sql: Sql, id: string, appliedAt: string | null, batches = 1): void {
  sql.run("INSERT INTO import_plans (id, status, created_at, applied_at) VALUES (?, ?, '2026-12-01T00:00:00.000Z', ?)", id, appliedAt ? "applied" : "planned", appliedAt);
  for (let i = 0; i < batches; i += 1) sql.run("INSERT INTO import_batches (plan_id, idempotency_key) VALUES (?, ?)", id, `${id}-${i}`);
}

const importedAt = (sql: Sql) => sql.get<{ value: string }>("SELECT value FROM settings WHERE key = 'stock.imported_at'")?.value;

describe("tenant database", () => {
  it("migrates once and again without change", () => {
    const { sql } = testTenant();
    migrate(sql);
    expect(sql.get("SELECT version FROM schema_version WHERE id = 1")).toEqual({ version: MIGRATIONS.length });
  });
  describe.each([5, 6])("upgrading from schema %i", (version) => {
    it("records when the latest applied import set stock", () => {
      const sql = databaseAt(version);
      plan(sql, "a", "2026-12-10T09:00:00.000Z");
      plan(sql, "b", "2026-12-12T11:30:00.250Z", 2);
      plan(sql, "c", "2026-12-11T09:00:00.000Z");
      migrate(sql);
      expect(importedAt(sql)).toBe('"2026-12-12T11:30:00.250Z"');
    });
    it("records nothing without an import, or for one only previewed", () => {
      const none = databaseAt(version);
      migrate(none);
      expect(importedAt(none)).toBeUndefined();
      const previewed = databaseAt(version);
      plan(previewed, "a", null, 0);
      migrate(previewed);
      expect(importedAt(previewed)).toBeUndefined();
    });
    it("takes the time of the upgrade for an interrupted import", () => {
      const sql = databaseAt(version);
      plan(sql, "a", "2020-01-01T00:00:00.000Z");
      plan(sql, "b", null);
      const before = new Date(Date.now() - 1).toISOString();
      migrate(sql);
      const at = JSON.parse(importedAt(sql)!) as string;
      expect(at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      expect(at >= before && at <= new Date(Date.now() + 1).toISOString()).toBe(true);
    });
    it("leaves a recorded time as it is", () => {
      const sql = databaseAt(version);
      sql.run("INSERT INTO settings (key, value, updated_at) VALUES ('stock.imported_at', ?, ?)", '"2026-12-05T00:00:00.000Z"', "2026-12-05T00:00:00.000Z");
      plan(sql, "a", "2026-12-12T11:30:00.000Z");
      migrate(sql);
      expect(importedAt(sql)).toBe('"2026-12-05T00:00:00.000Z"');
    });
  });
  it("hands out each control number once and never goes back", () => {
    const { sql } = testTenant();
    expect(takeNumbers(sql, "a")).toBe(1);
    expect(takeNumbers(sql, "a", 3)).toBe(2);
    raiseCounter(sql, "a", 2);
    expect(takeNumbers(sql, "a")).toBe(5);
    raiseCounter(sql, "a", 100);
    expect(takeNumbers(sql, "a")).toBe(101);
  });
  it("stores more bytes than one SQLite value can hold", () => {
    const { sql } = testTenant();
    const bytes = Uint8Array.from({ length: 2_500_001 }, (_, i) => i % 251);
    putBytes(sql, "f", bytes);
    expect(Buffer.compare(readBytes(sql, "f"), bytes)).toBe(0);
    expect(readBytes(sql, "none").length).toBe(0);
  });
  it("catches a full scan of a growing table", () => {
    const { sql } = testTenant();
    expect(() => sql.all("SELECT id FROM orders WHERE order_date = ?", "x")).toThrow("Full scan");
    expect(() => sql.all("SELECT id FROM orders WHERE id < ? ORDER BY id DESC LIMIT 5", "~")).not.toThrow();
  });
});
