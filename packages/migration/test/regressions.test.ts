import { describe, expect, it } from "vitest";
import { applyPlan, buildReport, parseFile, parseIdentifier, parseMoney, rejectedCsv, renderReportText } from "../src/index.ts";
import { isbn, plan } from "./helpers.ts";
import { MemorySink } from "./support/memory-sink.ts";

const codes = (p: Awaited<ReturnType<typeof plan>>) => p.findings.filter((f) => f.severity === "error").map((f) => f.code);

describe("bugs found while testing", () => {
  it.each(["--5", "(-5)", "-$-5", "(5", "$$5"])("does not read %j as an amount", (text) => {
    expect(parseMoney(text)).toMatchObject({ ok: false, code: "not_a_number" });
  });

  it("does not turn a 12-digit barcode into an ISBN", () => {
    expect(parseIdentifier("000000001905")).toEqual({ ok: true, value: { isbn13: null, sku: "000000001905" } });
  });

  it("keeps a printed-music code (979-0) as a SKU instead of calling it a bad ISBN", () => {
    expect(parseIdentifier("9790000000001")).toEqual({ ok: true, value: { isbn13: null, sku: "9790000000001" } });
  });

  it("keeps a SKU such as 12E45", () => {
    expect(parseIdentifier("12E45")).toEqual({ ok: true, value: { isbn13: null, sku: "12E45" } });
  });

  it("does not throw when a source total overflows", () => {
    const file = parseFile("inventory", { data: `ISBN,Qty,Cost\n${isbn(1)},9000000000,9000000000.00\n` });
    expect(file.totals).toMatchObject({ units_on_hand: 0, rows_not_counted: 1 });
  });

  it("does not plan two writes to one existing item", async () => {
    const sink = new MemorySink();
    const first = await plan({ catalogue: `ISBN,SKU,Title,Price\n${isbn(1)},S-1,A,1.00\n` });
    await applyPlan(first, sink, { confirm_plan_id: first.plan_id });
    const p = await plan({ catalogue: `ISBN,SKU,Title,Price\n${isbn(1)},,A,2.00\n,S-1,A,3.00\n` }, undefined, sink.snapshot);
    expect(codes(p)).toEqual(["identifier_conflict", "identifier_conflict"]);
    expect(p.operations).toEqual([]);
  });

  it("does not guess between two existing items sharing a SKU", async () => {
    const sink = new MemorySink();
    const first = await plan({ catalogue: `ISBN,Title,Price\n${isbn(1)},A,1.00\n${isbn(2)},B,1.00\n` });
    await applyPlan(first, sink, { confirm_plan_id: first.plan_id });
    for (const item of sink.snapshot.catalogue) item.sku = "S-1";
    const p = await plan({ inventory: "SKU,Qty\nS-1,2\n" }, undefined, sink.snapshot);
    expect(codes(p)).toEqual(["identifier_conflict"]);
  });

  it("does not collapse stock rows that differ in a column it does not import", async () => {
    const p = await plan({ catalogue: `ISBN,Title,Price\n${isbn(1)},A,1.00\n`, inventory: `ISBN,Condition,Qty\n${isbn(1)},new,3\n${isbn(1)},used,3\n` });
    expect(codes(p)).toEqual(["conflicting_rows"]);
    expect(p.creates.filter((c) => c.entity === "inventory")).toEqual([]);
  });

  it("forgets a customer's old card code once the import replaces it", async () => {
    const sink = new MemorySink();
    const first = await plan({ customers: "ID,Card Code,Name\nC-1,CARD-1,A B\n" });
    await applyPlan(first, sink, { confirm_plan_id: first.plan_id });
    const p = await plan({ customers: "ID,Card Code,Name\nC-1,CARD-2,A B\n", store_credit: "Card Code,Balance\nCARD-1,1.00\n" }, undefined, sink.snapshot);
    expect(codes(p)).toEqual(["unknown_customer"]);
  });

  it("will not apply when blocked rows are hidden by editing the counts", async () => {
    const p = await plan({ catalogue: `ISBN,Title,Price\n${isbn(1)},A,1.00\nbad,,x\n` });
    const edited = { ...p, error_count: 0, findings: [] };
    await expect(applyPlan(edited, new MemorySink(), { confirm_plan_id: p.plan_id })).rejects.toMatchObject({ code: "row_errors" });
  });

  it("writes a very large rejected file", { timeout: 60_000 }, async () => {
    const p = await plan({ store_credit: `Customer ID,Balance\n${"C-1,x\n".repeat(200_000)}` });
    expect(rejectedCsv(p).length).toBeGreaterThan(1_000_000);
  });

  it("does not fail a catalogue that has both Title and Description", async () => {
    expect(codes(await plan({ catalogue: `ISBN,Title,Description,Price\n${isbn(1)},A,Long text,1.00\n` }))).toEqual([]);
  });

  it("masks names in an unrecognized header row, short card codes and email ids", async () => {
    const headerless = await plan({ customers: "Pat Placeholder,Invented Lane\n" });
    expect(renderReportText(buildReport(headerless))).not.toContain("Placeholder");
    const p = await plan({ customers: "ID,Card Code,Name\npat@example.com,77,Pat Placeholder\n" });
    const text = renderReportText(buildReport(p)) + JSON.stringify(buildReport(p));
    expect(text).not.toContain("pat@example.com");
    expect(text).not.toContain("***77");
  });
});
