import { readFileSync } from "node:fs";
import { planBatches, planImport } from "@endpaper/migration";
import { describe, expect, it, vi } from "vitest";
import { applyImport, importSink, previewImport } from "../src/catalogue/import.ts";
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
const operations = (report: Awaited<ReturnType<typeof previewImport>>) =>
  Object.values(report.counts).reduce((sum, c) => sum + c.create + c.update, 0);
const load = async (ctx: TestTenant, data: FormData) => {
  const report = await previewImport(ctx, data);
  return applyImport(ctx, { plan_id: report.plan_id });
};
const empty = { catalogue: [], inventory: [], customers: [], store_credit: [] };

const catalogue = `isbn,title,price\n${ISBN},The Lantern Orchard,24.99\n9780000000026,Northern Leaf Almanac,10.00\n`;
const stock = (count: number) => `isbn,on hand\n${ISBN},${count}\n`;

describe("import", () => {
  it("previews without writing, applies once, and reports a repeat", async () => {
    const ctx = testTenant();
    const report = await previewImport(ctx, bookmanager());
    expect(report.apply.ready).toBe(true);
    expect(operations(report)).toBe(4);
    expect(await snapshot(ctx)).toEqual(empty);

    const first = await applyImport(ctx, { plan_id: report.plan_id });
    expect(first).toMatchObject({ plan_id: report.plan_id, already_applied: false, operations_written: 4 });
    const after = await snapshot(ctx);
    expect(after.catalogue).toMatchObject([{ isbn13: ISBN, price_cents: 2499 }]);
    expect(after.inventory).toMatchObject([{ item: ISBN, on_hand: 4, unit_cost_cents: 1250 }]);
    expect(after.customers).toMatchObject([{ source_id: "B-1", email: "pat@example.com", marketing_consent: true }]);
    expect(after.store_credit).toEqual([{ customer: "B-1", balance_cents: 1500 }]);
    expect(getItem(ctx.sql, ISBN)?.on_hand).toBe(4);

    expect(await applyImport(ctx, { plan_id: report.plan_id })).toEqual({ ...first, already_applied: true });
    expect(await snapshot(ctx)).toEqual(after);
    expect(ctx.sql.all("SELECT seq FROM blob_chunks WHERE owner_id = ?", `import:${report.plan_id}`)).toEqual([]);
    expect(operations(await previewImport(ctx, bookmanager()))).toBe(0);
  });

  it("applies a plan again when the data went back to what it was planned on", async () => {
    const ctx = testTenant();
    await load(ctx, form({ catalogue, inventory: stock(4) }));
    const recount = () => form({ inventory: stock(5) }, { allow_existing_balances: "on" });
    const first = await previewImport(ctx, recount());
    await applyImport(ctx, { plan_id: first.plan_id });
    ctx.sql.tx(() => takeStock(ctx.sql, ISBN, 1));
    const second = await previewImport(ctx, recount());
    expect(second.plan_id).toBe(first.plan_id);
    expect(await applyImport(ctx, { plan_id: second.plan_id })).toMatchObject({ already_applied: false, operations_written: 1 });
    expect(getItem(ctx.sql, ISBN)?.on_hand).toBe(5);
  });

  it("runs one import at a time and lets go after a failure", async () => {
    const ctx = testTenant();
    const report = await previewImport(ctx, bookmanager());
    const [first, second, third] = await Promise.allSettled([applyImport(ctx, { plan_id: report.plan_id }), applyImport(ctx, { plan_id: report.plan_id }), previewImport(ctx, bookmanager())]);
    expect(first).toMatchObject({ status: "fulfilled", value: { already_applied: false, operations_written: 4 } });
    for (const refused of [second, third]) expect(refused).toMatchObject({ status: "rejected", reason: { status: 409, code: "import_running" } });
    await expect(applyImport(ctx, { plan_id: "missing" })).rejects.toMatchObject({ status: 404 });
    expect(await applyImport(ctx, { plan_id: report.plan_id })).toMatchObject({ already_applied: true });
  });

  it("masks personal details in the preview", async () => {
    const report = JSON.stringify(await previewImport(testTenant(), bookmanager()));
    expect(report).not.toContain("pat@example.com");
    expect(report).not.toContain("Placeholder");
    expect(report).toContain("p***@example.com");
  });

  it("keeps only the latest preview", async () => {
    const ctx = testTenant();
    const old = await previewImport(ctx, form({ catalogue }));
    const fresh = await previewImport(ctx, bookmanager());
    expect((await previewImport(ctx, bookmanager())).plan_id).toBe(fresh.plan_id);
    await expect(applyImport(ctx, { plan_id: old.plan_id })).rejects.toMatchObject({ status: 404 });
    expect(await applyImport(ctx, { plan_id: fresh.plan_id })).toMatchObject({ operations_written: 4 });
  });

  it("finishes an interrupted apply", async () => {
    const ctx = testTenant();
    const report = await previewImport(ctx, bookmanager());
    const run = ctx.sql.run.bind(ctx.sql);
    const spy = vi.spyOn(ctx.sql, "run").mockImplementation((query, ...bindings) => {
      if (query.includes("INTO customers")) throw new Error("interrupted");
      run(query, ...bindings);
    });
    await expect(applyImport(ctx, { plan_id: report.plan_id })).rejects.toThrow("interrupted");
    spy.mockRestore();
    expect((await snapshot(ctx)).customers).toEqual([]);
    expect(await applyImport(ctx, { plan_id: report.plan_id })).toMatchObject({ batches_skipped: 1, batches_written: 3, already_applied: false });
    expect((await snapshot(ctx)).store_credit).toHaveLength(1);
  });

  it("refuses a plan made before a sale and keeps the sale's stock", async () => {
    const ctx = testTenant();
    await load(ctx, form({ catalogue, inventory: stock(4) }));
    const report = await previewImport(ctx, form({ inventory: stock(9) }, { allow_existing_balances: "on" }));
    ctx.sql.tx(() => takeStock(ctx.sql, ISBN, 1));
    await expect(applyImport(ctx, { plan_id: report.plan_id })).rejects.toMatchObject({ status: 409, code: "snapshot_changed" });
    expect(getItem(ctx.sql, ISBN)?.on_hand).toBe(3);
  });

  it("rolls back a whole batch when one record changed, and ignores a repeated batch", async () => {
    const ctx = testTenant();
    const two = (a: number, b: number) => `isbn,on hand\n${ISBN},${a}\n9780000000026,${b}\n`;
    await load(ctx, form({ catalogue, inventory: two(4, 4) }));
    const plan = await planImport({
      files: { inventory: { data: two(9, 9) } }, existing: await snapshot(ctx), options: { allow_existing_balances: true },
    });
    const [batch] = planBatches(plan);
    ctx.sql.tx(() => takeStock(ctx.sql, "9780000000026", 1));
    await expect(importSink(ctx).writeBatch(batch!)).rejects.toMatchObject({ status: 409, code: "import_conflict" });
    expect((await snapshot(ctx)).inventory.map((e) => e.on_hand)).toEqual([4, 3]);
    expect(await importSink(ctx).appliedKeys(plan.plan_id)).toEqual([]);

    ctx.sql.tx(() => putStock(ctx.sql, { item: "9780000000026", location: "", on_hand: 4, unit_cost_cents: null }));
    await importSink(ctx).writeBatch(batch!);
    ctx.sql.tx(() => takeStock(ctx.sql, ISBN, 2));
    await importSink(ctx).writeBatch(batch!);
    expect((await snapshot(ctx)).inventory.map((e) => e.on_hand)).toEqual([7, 9]);
  });

  it("keeps a tax class a person settled when the file is imported again", async () => {
    const ctx = testTenant();
    const file = () => form({ catalogue: "sku,title,price\nMUG-1,Northern Leaf Books Mug,12.00\n" });
    await load(ctx, file());
    expect(getItem(ctx.sql, "sku:MUG-1")?.tax_class).toBe("needs_review");
    setTaxClass(ctx, { key: "sku:MUG-1", tax_class: "standard" });
    const report = await previewImport(ctx, file());
    expect(operations(report)).toBe(0);
    await applyImport(ctx, { plan_id: report.plan_id });
    expect(getItem(ctx.sql, "sku:MUG-1")?.tax_class).toBe("standard");
  });

  it("applies the good rows only when asked to skip bad ones", async () => {
    const ctx = testTenant();
    const report = await previewImport(ctx, form({ catalogue: `${catalogue}9780000000033,,5.00\n` }));
    await expect(applyImport(ctx, { plan_id: report.plan_id })).rejects.toMatchObject({ status: 409, code: "row_errors" });
    expect(await applyImport(ctx, { plan_id: report.plan_id, skip_bad_rows: true })).toMatchObject({ operations_written: 2 });
  });

  it("marks a file it cannot read as not ready and will not apply it", async () => {
    const ctx = testTenant();
    const report = await previewImport(ctx, form({ catalogue: "nothing,useful\n1,2\n" }));
    expect(report.apply.ready).toBe(false);
    await expect(applyImport(ctx, { plan_id: report.plan_id })).rejects.toMatchObject({ status: 409, code: "file_errors" });
  });

  it("uses a column mapping and a delimiter from the form, ignoring blank inputs", async () => {
    const ctx = testTenant();
    const data = form(
      { catalogue: `isbn;Book Name;price\n${ISBN};The Lantern Orchard;24.99\n`, customers: "" },
      { delimiter: "semicolon", "map.catalogue.title": "Book Name", "map.catalogue.sku": "", locale: "" },
    );
    await load(ctx, data);
    expect(getItem(ctx.sql, ISBN)?.title).toBe("The Lantern Orchard");
  });

  it("rejects bad input", async () => {
    const ctx = testTenant();
    await expect(previewImport(ctx, form({ catalogue: "" }))).rejects.toMatchObject({ status: 422, code: "no_files", fields: { catalogue: expect.any(String) } });
    for (const [name, value] of [["profile", "other"], ["delimiter", ";"], ["allow_existing_balances", "maybe"], ["colour", "red"], ["map.catalogue.nope", "x"], ["inventory", "text"]] as const) {
      await expect(previewImport(ctx, form({ catalogue }, { [name]: value }))).rejects.toMatchObject({ status: 422, fields: { [name]: expect.any(String) } });
    }
    await expect(applyImport(ctx, { plan_id: "missing" })).rejects.toMatchObject({ status: 404 });
    await expect(applyImport(ctx, {})).rejects.toMatchObject({ status: 422 });
    await expect(applyImport(ctx, { plan_id: "missing", skip_bad_rows: "yes" })).rejects.toMatchObject({ status: 422 });
  });
});
