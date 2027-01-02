import { readFileSync } from "node:fs";
import { planBatches, planImport } from "@endpaper/migration";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyImport, importSink, MAX_IMPORT_BYTES, MAX_IMPORT_ROWS, previewImport, readImportForm, stockGuard } from "../src/catalogue/import.ts";
import { getItem, putStock, setTaxClass, takeStock } from "../src/catalogue/items.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const ISBN = "9780000000019";
const fixture = (name: string) => readFileSync(new URL(`../../migration/test/fixtures/bookmanager/${name}.csv`, import.meta.url), "utf8");

function form(files: Record<string, string>, text: Record<string, string> = {}): FormData {
  const out = new FormData();
  for (const [name, body] of Object.entries(files)) out.set(name, new File([body], `${name}.csv`));
  for (const [name, value] of Object.entries(text)) out.set(name, value);
  return out;
}
const bookmanager = () =>
  form({ catalogue: fixture("catalogue"), inventory: fixture("inventory"), customers: fixture("customers"), store_credit: fixture("credit") }, { profile: "bookmanager" });
const snapshot = (ctx: TestTenant) => importSink(ctx).readSnapshot();
const load = async (ctx: TestTenant, data: FormData) => applyImport(ctx, { plan_id: (await previewImport(ctx, data)).plan_id });
const catalogue = `isbn,title,price\n${ISBN},The Lantern Orchard,24.99\n9780000000026,Northern Leaf Almanac,10.00\n`;
const stock = (count: number) => `isbn,on hand\n${ISBN},${count}\n`;
const recount = { allow_existing_balances: "on" };

describe("import", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("previews without writing or showing personal details, applies once and reports a repeat", async () => {
    const ctx = testTenant();
    const report = await previewImport(ctx, bookmanager());
    expect(await snapshot(ctx)).toEqual({ catalogue: [], inventory: [], customers: [], store_credit: [] });
    expect(JSON.stringify(report)).not.toMatch(/pat@example\.com|Placeholder/);
    expect(JSON.stringify(report)).toContain("p***@example.com");

    const first = await applyImport(ctx, { plan_id: report.plan_id });
    expect(first).toMatchObject({ already_applied: false, operations_written: 4 });
    const after = await snapshot(ctx);
    expect(after.catalogue).toMatchObject([{ isbn13: ISBN, price_cents: 2499 }]);
    expect(after.inventory).toMatchObject([{ item: ISBN, on_hand: 4, unit_cost_cents: 1250 }]);
    expect(after.customers).toMatchObject([{ source_id: "B-1", email: "pat@example.com", marketing_consent: true }]);
    expect(after.store_credit).toEqual([{ customer: "B-1", balance_cents: 1500 }]);
    expect(getItem(ctx.sql, ISBN)?.on_hand).toBe(4);

    expect(await applyImport(ctx, { plan_id: report.plan_id })).toEqual({ ...first, already_applied: true });
    expect(await snapshot(ctx)).toEqual(after);
  });

  it("runs one at a time", async () => {
    const ctx = testTenant();
    const { plan_id } = await previewImport(ctx, bookmanager());
    const [first, ...others] = await Promise.allSettled([applyImport(ctx, { plan_id }), applyImport(ctx, { plan_id }), previewImport(ctx, bookmanager())]);
    expect(first).toMatchObject({ status: "fulfilled", value: { operations_written: 4 } });
    for (const other of others) expect(other).toMatchObject({ status: "rejected", reason: { status: 409, code: "import_running" } });
    expect(await applyImport(ctx, { plan_id })).toMatchObject({ already_applied: true });
  });

  it("finishes an interrupted apply", async () => {
    const ctx = testTenant();
    const { plan_id } = await previewImport(ctx, bookmanager());
    const run = ctx.sql.run.bind(ctx.sql);
    const spy = vi.spyOn(ctx.sql, "run").mockImplementation((query, ...bindings) => {
      if (query.includes("INTO customers")) throw new Error("interrupted");
      run(query, ...bindings);
    });
    await expect(applyImport(ctx, { plan_id })).rejects.toThrow("interrupted");
    spy.mockRestore();
    expect(await applyImport(ctx, { plan_id })).toMatchObject({ batches_skipped: 1, batches_written: 3 });
    expect((await snapshot(ctx)).store_credit).toHaveLength(1);
  });

  it("refuses a plan made before a sale and keeps the sale's stock", async () => {
    const ctx = testTenant();
    await load(ctx, form({ catalogue, inventory: stock(4) }));
    const { plan_id } = await previewImport(ctx, form({ inventory: stock(9) }, recount));
    ctx.sql.tx(() => takeStock(ctx.sql, ISBN, 1));
    await expect(applyImport(ctx, { plan_id })).rejects.toMatchObject({ status: 409, code: "snapshot_changed" });
    expect(getItem(ctx.sql, ISBN)?.on_hand).toBe(3);
  });

  it("applies a file again after the data has gone back to what it was", async () => {
    const ctx = testTenant();
    await load(ctx, form({ catalogue, inventory: stock(4) }));
    for (const count of [9, 4, 9]) {
      expect(await load(ctx, form({ inventory: stock(count) }, recount))).toMatchObject({ already_applied: false });
      expect(getItem(ctx.sql, ISBN)?.on_hand).toBe(count);
    }
  });

  it("rolls back a whole batch when one record changed, and ignores a repeated batch", async () => {
    const ctx = testTenant();
    const two = (a: number, b: number) => `isbn,on hand\n${ISBN},${a}\n9780000000026,${b}\n`;
    await load(ctx, form({ catalogue, inventory: two(4, 4) }));
    const plan = await planImport({ files: { inventory: { data: two(9, 9) } }, existing: await snapshot(ctx), options: { allow_existing_balances: true } });
    const [batch] = planBatches(plan);
    const sink = importSink(ctx, stockGuard(plan.operations, []));
    const counts = async () => (await snapshot(ctx)).inventory.map((e) => e.on_hand);
    ctx.sql.tx(() => takeStock(ctx.sql, "9780000000026", 1));
    await expect(sink.writeBatch(batch!)).rejects.toMatchObject({ status: 409, code: "import_conflict" });
    expect(await counts()).toEqual([4, 3]);

    ctx.sql.tx(() => putStock(ctx.sql, { item: "9780000000026", location: "", on_hand: 4, unit_cost_cents: null }));
    await sink.writeBatch(batch!);
    ctx.sql.tx(() => takeStock(ctx.sql, ISBN, 2));
    await sink.writeBatch(batch!);
    expect(await counts()).toEqual([7, 9]);
  });

  it("refuses stock that appeared at another location, in any batch", async () => {
    const ctx = testTenant();
    // 499 titles sort before the last one, so its two locations fall in different batches of 500.
    const skus = Array.from({ length: 499 }, (_, i) => `A${String(i).padStart(3, "0")}`);
    const { plan_id } = await previewImport(ctx, form({
      catalogue: `sku,title,price\n${[...skus, "Z"].map((sku) => `${sku},Title,1.00`).join("\n")}\n`,
      inventory: `sku,on hand,location\n${skus.map((sku) => `${sku},1,MAIN`).join("\n")}\nZ,2,BACK\nZ,3,MAIN\n`,
    }));
    const run = ctx.sql.run.bind(ctx.sql);
    let batches = 0;
    vi.spyOn(ctx.sql, "run").mockImplementation((query, ...bindings) => {
      run(query, ...bindings);
      // A first count at a third location, after the catalogue batch and the first batch of stock.
      if (query.includes("INTO import_batches") && ++batches === 2)
        ctx.sql.tx(() => putStock(ctx.sql, { item: "sku:Z", location: "", on_hand: 7, unit_cost_cents: null }));
    });
    await expect(applyImport(ctx, { plan_id })).rejects.toMatchObject({ status: 409, code: "import_conflict" });
    expect(ctx.sql.all("SELECT location, on_hand FROM inventory WHERE item = ? ORDER BY location", "sku:Z"))
      .toEqual([{ location: "", on_hand: 7 }, { location: "BACK", on_hand: 2 }]);
  });

  it("keeps a tax class a person settled when the file is imported again", async () => {
    const ctx = testTenant();
    const file = () => form({ catalogue: "sku,title,price\nMUG-1,Harbour Mug,12.00\n" });
    await load(ctx, file());
    expect(getItem(ctx.sql, "sku:MUG-1")?.tax_class).toBe("needs_review");
    setTaxClass(ctx, { key: "sku:MUG-1", tax_class: "standard" });
    await load(ctx, file());
    expect(getItem(ctx.sql, "sku:MUG-1")?.tax_class).toBe("standard");
  });

  it("skips bad rows only when asked, and never applies an unreadable file", async () => {
    const ctx = testTenant();
    const { plan_id } = await previewImport(ctx, form({ catalogue: `${catalogue}9780000000033,,5.00\n` }));
    await expect(applyImport(ctx, { plan_id })).rejects.toMatchObject({ status: 409, code: "row_errors" });
    expect(await applyImport(ctx, { plan_id, skip_bad_rows: true })).toMatchObject({ operations_written: 2 });

    const unreadable = await previewImport(ctx, form({ catalogue: "nothing,useful\n1,2\n" }));
    expect(unreadable.apply.ready).toBe(false);
    await expect(applyImport(ctx, { plan_id: unreadable.plan_id, skip_bad_rows: true })).rejects.toMatchObject({ status: 409, code: "file_errors" });
  });
});

describe("import size limits", () => {
  const tooLarge = { status: 413, code: "too_large" };
  const rows = (count: number) => `sku,title,price\n${Array.from({ length: count }, (_, i) => `s${i},a,1`).join("\n")}\n`;

  it("stops reading an upload at the byte limit, whatever length it declares", async () => {
    for (const declared of [{}, { "content-length": "10" }] as Record<string, string>[]) {
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({ pull(controller) { sent += 100_000; controller.enqueue(new Uint8Array(100_000)); } });
      const request = new Request("https://books.example.com/api/import/preview", {
        method: "POST", headers: { "content-type": "multipart/form-data; boundary=x", ...declared }, body, duplex: "half",
      } as RequestInit);
      await expect(readImportForm(request)).rejects.toMatchObject(tooLarge);
      expect(sent).toBeLessThan(MAX_IMPORT_BYTES + 300_000);
    }
  });

  it("takes exactly the row limit and refuses more, counted over all the files", async () => {
    const report = await previewImport(testTenant(), form({ catalogue: rows(MAX_IMPORT_ROWS) }));
    expect(report.counts.catalogue.create).toBe(25_000);
    const half = rows(MAX_IMPORT_ROWS / 2 + 1);
    await expect(previewImport(testTenant(), form({ catalogue: half, inventory: half }))).rejects.toMatchObject(tooLarge);
  }, 60_000);

  it("uses indexed lookups for catalogue, inventory, customers, and store credit instead of scanning unrelated rows", async () => {
    const ctx = testTenant();
    // Seed an existing customer, store credit, and unrelated items + inventory.
    ctx.sql.run(
      "INSERT INTO catalogue_items (id, key, isbn13, sku, title, price_cents, tax_class, on_hand, held) VALUES (1, '9780000000019', '9780000000019', 'SKU-1', 'Existing', 1500, 'book', 4, 0)",
    );
    ctx.sql.run(
      "INSERT INTO catalogue_items (id, key, isbn13, sku, title, price_cents, tax_class, on_hand, held) VALUES (2, 'sku:MUG-1', NULL, 'MUG-1', 'Harbour Mug', 1200, 'standard', 2, 0)",
    );
    ctx.sql.run("INSERT INTO inventory (item, location, on_hand, unit_cost_cents) VALUES ('9780000000019', 'floor', 4, 900)");
    ctx.sql.run("INSERT INTO customers (source_id, name, email) VALUES ('cust-1', 'Claire Roy', 'claire@example.test')");
    ctx.sql.run(
      "INSERT INTO stored_value_accounts (id, account_number, kind, status, customer_id, balance_cents, created_at, updated_at) VALUES ('sv-1', 'SC-1', 'store_credit', 'active', 'cust-1', 2500, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')",
    );

    const queries: string[] = [];
    const origAll = ctx.sql.all.bind(ctx.sql);
    ctx.sql.all = ((query: string, ...bindings: unknown[]) => {
      queries.push(query);
      return origAll(query, ...(bindings as never[]));
    }) as typeof ctx.sql.all;

    // Catalogue-only import touching a single new SKU and updating one existing ISBN + one existing SKU-only item.
    const report = await previewImport(ctx, form({
      catalogue: "isbn,sku,title,price\n,NEW-1,Brand New,19.95\n9780000000019,SKU-1,Existing Updated,16.00\n,MUG-1,Harbour Mug Updated,13.00\n",
    }));
    expect(report.counts.catalogue).toEqual({ rows: 3, create: 1, update: 2, unchanged: 0, blocked: 0 });
    expect(queries.some((q) => q.includes("FROM catalogue_items WHERE id > ?"))).toBe(false);
    expect(queries.some((q) => q.includes("FROM catalogue_items WHERE key IN"))).toBe(true);
    expect(queries.some((q) => q.includes("FROM catalogue_items INDEXED BY catalogue_sku WHERE sku IS NOT NULL AND sku IN"))).toBe(true);
    expect(queries.some((q) => q.includes("FROM customers"))).toBe(false);
    expect(queries.some((q) => q.includes("FROM stored_value_accounts"))).toBe(false);

    queries.length = 0;
    const applied = await applyImport(ctx, { plan_id: report.plan_id });
    expect(applied).toMatchObject({ already_applied: false, operations_written: 3 });
    expect(queries.some((q) => q.includes("FROM catalogue_items WHERE id > ?"))).toBe(false);
    expect(getItem(ctx.sql, "9780000000019")?.price_cents).toBe(1600);
    expect(getItem(ctx.sql, "sku:MUG-1")?.price_cents).toBe(1300);
    expect(getItem(ctx.sql, "sku:NEW-1")?.price_cents).toBe(1995);

    // Customer-only import does not touch catalogue_items at all.
    queries.length = 0;
    const customerReport = await previewImport(ctx, form({ customers: "id,name\ncust-2,Noah Fraser\n" }));
    expect(customerReport.counts.customers.create).toBe(1);
    expect(queries.some((q) => q.includes("FROM catalogue_items"))).toBe(false);
  });

  it("preserves SKU-only ISBN conflict detection and shared-SKU checks under indexed lookups", async () => {
    const ctx = testTenant();
    // Seed a stored SKU-only item, two ISBN items sharing a SKU, and an item whose SKU holds a labelled ISBN.
    await load(ctx, form({
      catalogue: [
        "isbn,sku,title,price,format",
        ",S-1,Sku Only Book,10.00,Paperback",
        "9780000000019,SHARED-1,First Shared,20.00,Paperback",
        "9780000000026,SHARED-2,Second Shared,22.00,Paperback",
      ].join("\n") + "\n",
    }));
    // Force a shared SKU across two ISBN items, as legacy data can contain.
    ctx.sql.run("UPDATE catalogue_items SET sku = 'SHARED-1' WHERE key = '9780000000026'");
    // Legacy item whose SKU literally stored a labelled ISBN.
    ctx.sql.run(
      "INSERT INTO catalogue_items (key, isbn13, sku, title, price_cents, tax_class) VALUES ('sku:ISBN 9780000000040', NULL, 'ISBN 9780000000040', 'Legacy Labelled', 1800, 'book')",
    );

    // 1. Conflicting ISBNs across catalogue and inventory for a stored SKU-only item (#103) — labelled.
    const labelledConflict = await previewImport(ctx, form({
      catalogue: "ISBN,SKU,Title,Price,Format\nISBN 9780000000033,S-1,Sku Only Book,10.00,Paperback\n",
      inventory: "ISBN,SKU,Qty,Location\nISBN 9780000000057,S-1,3,floor\n",
    }));
    expect(labelledConflict.counts.catalogue.blocked).toBe(1);
    expect(labelledConflict.counts.inventory.blocked).toBe(1);
    expect(labelledConflict.findings.filter((f) => f.severity === "error").map((f) => f.code)).toEqual([
      "identifier_conflict",
      "identifier_conflict",
    ]);
    expect(labelledConflict.findings.map((f) => f.code)).not.toContain("isbn_not_added");

    // 2. Conflicting plain unlabelled ISBNs across catalogue and inventory for a stored SKU-only item (#103).
    const plainConflict = await previewImport(ctx, form({
      catalogue: "ISBN,SKU,Title,Price,Format\n9780000000033,S-1,Sku Only Book,10.00,Paperback\n",
      inventory: "ISBN,SKU,Qty,Location\n9780000000057,S-1,3,floor\n",
    }));
    expect(plainConflict.counts.catalogue.blocked).toBe(1);
    expect(plainConflict.counts.inventory.blocked).toBe(1);
    expect(plainConflict.findings.filter((f) => f.severity === "error").map((f) => f.code)).toEqual([
      "identifier_conflict",
      "identifier_conflict",
    ]);

    // 3. Shared SKU across two stored ISBN items blocks an ambiguous SKU-only update.
    const sharedConflict = await previewImport(ctx, form({
      catalogue: "SKU,Title,Price\nSHARED-1,Ambiguous Update,25.00\n",
    }));
    expect(sharedConflict.counts.catalogue.blocked).toBe(1);
    expect(sharedConflict.findings.filter((f) => f.severity === "error").map((f) => f.code)).toEqual(["identifier_conflict"]);

    // 4. Labelled ISBN stored as a SKU is adopted via catalogue_sku lookup.
    const adopted = await previewImport(ctx, form({
      catalogue: "ISBN,Title,Price\nISBN 9780000000040,Legacy Labelled Updated,19.00\n",
    }));
    expect(adopted.counts.catalogue.update).toBe(1);
    expect(adopted.counts.catalogue.blocked).toBe(0);
    expect(adopted.findings.map((f) => f.code)).toContain("sku_holds_isbn");
  });
});
