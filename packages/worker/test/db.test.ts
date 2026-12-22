import { describe, expect, it } from "vitest";
import { migrate, MIGRATIONS } from "../src/db/migrations.ts";
import { putBytes, raiseCounter, readBytes, takeNumbers } from "../src/db/store.ts";
import { testTenant } from "./support/tenant.ts";

describe("tenant database", () => {
  it("migrates once and again without change", () => {
    const { sql } = testTenant();
    migrate(sql);
    expect(sql.get("SELECT version FROM schema_version WHERE id = 1")).toEqual({ version: MIGRATIONS.length });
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
