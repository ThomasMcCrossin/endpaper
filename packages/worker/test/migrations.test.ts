import { describe, expect, it } from "vitest";
import { migrate, MIGRATIONS } from "../src/db/migrations.ts";
import { recomputeOrder } from "../src/edi/reconcile.ts";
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
  sql.run("INSERT INTO import_plans (id, status, created_at, applied_at) VALUES (?, ?, 'x', ?)", id, appliedAt ? "applied" : "planned", appliedAt);
  for (let i = 0; i < batches; i += 1) sql.run("INSERT INTO import_batches (plan_id, idempotency_key) VALUES (?, ?)", id, `${id}-${i}`);
}
const importedAt = (sql: Sql) => sql.get<{ value: string }>("SELECT value FROM settings WHERE key = 'stock.imported_at'")?.value;

describe("tenant database migrations", () => {
  it("run once, and again without change", () => {
    const { sql } = testTenant();
    migrate(sql);
    migrate(sql);
    expect(sql.get("SELECT version FROM schema_version WHERE id = 1")).toEqual({ version: MIGRATIONS.length });
  });

  it("record when the latest applied import set stock, keeping what was there", () => {
    const sql = databaseAt(5);
    plan(sql, "a", "2026-12-10T09:00:00.000Z");
    plan(sql, "b", "2026-12-12T11:30:00.250Z", 2);
    plan(sql, "c", "2026-12-11T09:00:00.000Z");
    migrate(sql);
    expect(importedAt(sql)).toBe("\"2026-12-12T11:30:00.250Z\"");
    expect(sql.all("SELECT id FROM import_plans ORDER BY id /* every row */")).toEqual([{ id: "a" }, { id: "b" }, { id: "c" }]);
  });

  it("record no import time when an import was only previewed", () => {
    const sql = databaseAt(6);
    plan(sql, "a", null, 0);
    migrate(sql);
    expect(importedAt(sql)).toBeUndefined();
  });

  it("take the time of the upgrade for an interrupted import", () => {
    const sql = databaseAt(6);
    plan(sql, "a", "2020-01-01T00:00:00.000Z");
    plan(sql, "b", null);
    migrate(sql);
    // Within a minute of now, not the 2020 time of the import that finished.
    expect(Math.abs(Date.parse(JSON.parse(importedAt(sql)!) as string) - Date.now())).toBeLessThan(60_000);
  });

  it("leave an already recorded import time as it is", () => {
    const sql = databaseAt(6);
    sql.run("INSERT INTO settings (key, value, updated_at) VALUES ('stock.imported_at', '\"2026-12-05\"', 'x')");
    plan(sql, "a", "2026-12-12T11:30:00.000Z");
    migrate(sql);
    expect(importedAt(sql)).toBe("\"2026-12-05\"");
  });

  it("upgrade from V7 to V8, keeping sales and indexing receipt and refund lookups", () => {
    const sql = databaseAt(7);
    sql.run(
      `INSERT INTO sales (
        command_id, register_id, receipt_number, sold_at, business_date,
        tax_cents, total_cents, body, received_at, actor_id, actor_name, flag
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      "sale-v7", "TILL-1", "TILL-1-42", "2026-12-20T18:00:00.000Z", "2026-12-20",
      100, 2100, "{}", "2026-12-20T18:00:01.000Z", "staff_1", "Casey", null,
    );
    migrate(sql);
    expect(sql.get("SELECT version FROM schema_version WHERE id = 1")).toEqual({ version: MIGRATIONS.length });
    expect(sql.all("SELECT command_id, receipt_number, total_cents FROM sales WHERE receipt_number = ?", "TILL-1-42"))
      .toEqual([{ command_id: "sale-v7", receipt_number: "TILL-1-42", total_cents: 2100 }]);
    expect(sql.all("SELECT command_id FROM refunds WHERE sale_id = ?", "sale-v7")).toEqual([]);
    expect(sql.all("SELECT command_id FROM refunds WHERE business_date = ?", "2026-12-20")).toEqual([]);
  });

  it("upgrade from V8, keeping refunds that named no till and allowing one open drawer a till", () => {
    const sql = databaseAt(8);
    sql.run(
      `INSERT INTO refunds (command_id, refund_number, sale_id, receipt_number, refunded_at, business_date, tax_cents, total_cents, reason, request_body, body, received_at)
       VALUES ('ref-v8', 'R-1', 'sale-v8', 'T1-1', 'x', '2026-12-20', 0, 500, 'r', '{}', '{}', 'x')`,
    );
    migrate(sql);
    expect(sql.get("SELECT version FROM schema_version WHERE id = 1")).toEqual({ version: MIGRATIONS.length });
    expect(sql.all("SELECT command_id, total_cents, register_id, drawer_id FROM refunds WHERE business_date = ?", "2026-12-20"))
      .toEqual([{ command_id: "ref-v8", total_cents: 500, register_id: null, drawer_id: null }]);
    const open = (id: string) => sql.run(
      "INSERT INTO drawers (id, drawer_number, register_id, starts_at, opening_cents, clock_off) VALUES (?, ?, 'T1', 'x', 0, 0)", id, id,
    );
    open("a");
    expect(() => open("b")).toThrow(/UNIQUE/);
  });

  it("upgrade from V9 to V10, migrating existing store_credit balances into the unified ledger", () => {
    const sql = databaseAt(9);
    sql.run("INSERT INTO customers (source_id, name, email) VALUES ('C-1', 'Pat Example', 'pat@example.com')");
    sql.run("INSERT INTO customers (source_id, name, email) VALUES ('C-2', 'Sam Example', 'sam@example.com')");
    sql.run("INSERT INTO store_credit (customer, balance_cents) VALUES ('C-1', 1500)");
    sql.run("INSERT INTO store_credit (customer, balance_cents) VALUES ('C-2', 0)");
    migrate(sql);
    expect(sql.get("SELECT version FROM schema_version WHERE id = 1")).toEqual({ version: MIGRATIONS.length });
    const accounts = sql.all<{ account_number: string; customer_id: string; balance_cents: number }>(
      "SELECT account_number, customer_id, balance_cents FROM stored_value_accounts /* every row */ ORDER BY customer_id",
    );
    expect(accounts).toEqual([
      { account_number: "SC-1", customer_id: "C-1", balance_cents: 1500 },
      { account_number: "SC-2", customer_id: "C-2", balance_cents: 0 },
    ]);
    const entries = sql.all<{ entry_type: string; delta_cents: number }>(
      "SELECT entry_type, delta_cents FROM stored_value_entries /* every row */",
    );
    expect(entries).toEqual([{ entry_type: "import", delta_cents: 1500 }]);
    expect(sql.get("SELECT active_count, open_count, balance_cents FROM stored_value_summary WHERE kind = 'store_credit'")).toEqual({
      active_count: 2,
      open_count: 1,
      balance_cents: 1500,
    });
    expect(takeNumbers(sql, "sv_store_credit")).toBe(3);
    expect(takeNumbers(sql, "sv_entry")).toBe(2);
  });
});

describe("upgrade to closing short", () => {
  it.each([
    { counted: 7, status: "closed" },
    { counted: 8, status: "closed" },
    { counted: 10, status: "complete" },
  ])("keeps a finished order finished when $counted of 10 arrived and 3 were cancelled", ({ counted, status }) => {
    const sql = databaseAt(10);
    sql.run(
      `INSERT INTO orders (id, partner_id, po_number, order_date, currency, backorder, status, line_count, unit_count, exception_count, exceptions, counted, created_at, updated_at)
       VALUES ('o1', 'p1', 'PO-1', '2026-12-20', 'CAD', 'N', 'complete', 1, 10, 1, '[{"code":"CANCELLED"}]', 1, 'x', '2026-12-21')`,
    );
    sql.run("INSERT INTO order_lines (order_id, line_no, isbn13, description, qty, price_basis, unit_price_cents) VALUES ('o1', 1, '9780000000019', 'A book', 10, 'SR', 1000)");
    sql.run("INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipping, cancelled) VALUES ('o1', 't1', 0, '855', '9780000000019', 7, 3)");
    sql.run("INSERT INTO order_received (order_id, isbn13, received) VALUES ('o1', '9780000000019', ?)", counted);
    migrate(sql);
    const order = () => sql.get("SELECT status, exception_count FROM orders WHERE id = 'o1'");
    expect(order()).toEqual({ status, exception_count: 0 });
    recomputeOrder({ ...testTenant(), sql }, "o1");
    expect(order()).toEqual({ status, exception_count: 0 });
    expect(sql.get("SELECT kind, unit_count FROM order_closures WHERE command_id = 'upgrade-o1'")).toEqual({ kind: "close", unit_count: 3 });
  });

  it("closes nothing on an order that was not finished, and puts its open copies back on the way", () => {
    const sql = databaseAt(10);
    sql.run(
      `INSERT INTO orders (id, partner_id, po_number, order_date, currency, backorder, status, line_count, unit_count, counted, created_at, updated_at)
       VALUES ('o1', 'p1', 'PO-1', '2026-12-20', 'CAD', 'N', 'invoiced', 1, 10, 1, 'x', 'x')`,
    );
    sql.run("INSERT INTO order_lines (order_id, line_no, isbn13, description, qty, price_basis, unit_price_cents) VALUES ('o1', 1, '9780000000019', 'A book', 10, 'SR', 1000)");
    sql.run("INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipping, cancelled) VALUES ('o1', 't1', 0, '855', '9780000000019', 7, 3)");
    migrate(sql);
    expect(sql.all("SELECT closed FROM order_closed WHERE order_id = 'o1'")).toEqual([]);
    expect(sql.get("SELECT counted FROM orders WHERE id = 'o1'")).toEqual({ counted: 0 });
  });
});

describe("upgrade to named replacements", () => {
  it("keeps acknowledgements filed before it, with no replacement named", () => {
    const sql = databaseAt(13);
    sql.run("INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, substituted) VALUES ('o1', 't1', 0, '855', '9780000000019', 1)");
    migrate(sql);
    expect(sql.all("SELECT substituted, substitute_isbns FROM order_facts WHERE order_id = 'o1'")).toEqual([{ substituted: 1, substitute_isbns: null }]);
  });
});

describe("upgrade to approvals", () => {
  it("keeps staff on their role's permissions, every area off and no changes recorded", () => {
    const sql = databaseAt(14);
    sql.run("INSERT INTO staff (id, name, email, role, active, created_at, updated_at) VALUES ('s1', 'Robin', 'robin@example.com', 'associate', 1, 'x', 'x')");
    migrate(sql);
    expect(sql.all("SELECT staff_id FROM staff_permissions /* every row */")).toEqual([]);
    expect(sql.all("SELECT key FROM settings WHERE key >= 'approvals.' AND key < 'approvals/'")).toEqual([]);
    expect(sql.all("SELECT id FROM approval_changes /* every row */")).toEqual([]);
  });
});

describe("upgrade to catalogue lookup indexes", () => {
  it("upgrades from V16 to V17 and indexes barcode-SKU and SKU lookups", () => {
    const sql = databaseAt(16);
    sql.run(
      "INSERT INTO catalogue_items (key, isbn13, sku, title, price_cents, tax_class) VALUES ('9780000000019', '9780000000019', '036-000-291452', 'A book', 2000, 'book')",
    );
    sql.run(
      "INSERT INTO catalogue_items (key, isbn13, sku, title, price_cents, tax_class) VALUES ('sku:NL-MUG', NULL, 'NL-MUG', 'A mug', 1200, 'standard')",
    );
    migrate(sql);
    expect(sql.get("SELECT version FROM schema_version WHERE id = 1")).toEqual({ version: MIGRATIONS.length });

    const barcodePlan = sql.all<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT id, key FROM catalogue_items INDEXED BY catalogue_isbn_bare_sku
       WHERE isbn13 IS NOT NULL AND sku IS NOT NULL
         AND replace(replace(upper(sku), '-', ''), ' ', '') IN (?, ?) LIMIT 2`,
      "0036000291452", "036000291452",
    );
    expect(barcodePlan.map((row) => row.detail).join("\n")).toContain("SEARCH catalogue_items USING INDEX catalogue_isbn_bare_sku");
    expect(sql.all(
      `SELECT key FROM catalogue_items INDEXED BY catalogue_isbn_bare_sku
       WHERE isbn13 IS NOT NULL AND sku IS NOT NULL
         AND replace(replace(upper(sku), '-', ''), ' ', '') IN (?, ?) LIMIT 2`,
      "0036000291452", "036000291452",
    )).toEqual([{ key: "9780000000019" }]);

    const skuPlan = sql.all<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT id, key FROM catalogue_items INDEXED BY catalogue_sku WHERE sku IS NOT NULL AND sku IN (?, ?)",
      "NL-MUG", "036-000-291452",
    );
    expect(skuPlan.map((row) => row.detail).join("\n")).toContain("SEARCH catalogue_items USING INDEX catalogue_sku");
    expect(sql.all(
      "SELECT key FROM catalogue_items INDEXED BY catalogue_sku WHERE sku IS NOT NULL AND sku IN (?, ?) ORDER BY id",
      "NL-MUG", "036-000-291452",
    )).toEqual([{ key: "9780000000019" }, { key: "sku:NL-MUG" }]);
  });
});

describe("tenant storage", () => {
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
    const { largest } = sql.get<{ largest: number }>("SELECT max(length(bytes)) AS largest FROM blob_chunks WHERE owner_id = 'f'")!;
    expect(largest).toBeLessThanOrEqual(2_000_000);
  });
});
