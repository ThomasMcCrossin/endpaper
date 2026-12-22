import { describe, expect, it } from "vitest";
import {
  applyPlan, buildReport, neutralizeFormula, parseFile, parseIdentifier, parseMoney, parseQuantity, parseSnapshot, planImport, rejectedCsv, renderReportText, type Snapshot, wantedMatcher,
} from "../src/index.ts";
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

  it("blocks credit for a card two existing customers share, in either snapshot order", async () => {
    const people = ["C-1", "C-2"].map((source_id) => ({ source_id, card_code: "CARD-1", name: source_id }));
    for (const customers of [people, [...people].reverse()]) {
      const p = await plan({ store_credit: "Card Code,Balance\nCARD-1,25.00\n" }, undefined, parseSnapshot({ customers }));
      expect(codes(p)).toEqual(["card_code_conflict"]);
      expect(p.operations).toEqual([]);
      const update = await plan({ customers: "ID,Card Code,Name\nC-1,CARD-1,New Name\n" }, undefined, parseSnapshot({ customers }));
      expect(update.updates.map((u) => u.key)).toEqual(["C-1"]);
    }
  });

  it("forgets a SKU once the catalogue replaces it, so planning again gives the same answer", async () => {
    const existing = parseSnapshot({ catalogue: [{ isbn13: isbn(1), sku: "OLD", title: "A", price_cents: 100 }] });
    const p = await plan({ catalogue: `ISBN,SKU,Title,Price\n${isbn(1)},NEW,A,1.00\n`, inventory: "SKU,Qty\nOLD,5\n" }, undefined, existing);
    expect(codes(p)).toEqual(["unknown_title"]);
  });

  it("masks a personal-looking header in the column mapping", async () => {
    const p = await planImport({ files: { customers: { data: "ID,pat@example.com\nC-1,Pat\n", mapping: { name: "pat@example.com" } } } });
    expect(renderReportText(buildReport(p)) + JSON.stringify(buildReport(p))).not.toContain("pat@example.com");
  });

  it("neutralizes a formula behind a newline or byte-order mark", () => {
    expect(neutralizeFormula("\n=1+1")).toBe("'\n=1+1");
    expect(neutralizeFormula("\ufeff=1+1")).toBe("'\ufeff=1+1");
  });

  it("does not read a currency amount as a quantity", () => {
    expect(parseQuantity("5 CAD").ok).toBe(false);
  });
});

describe("planning from only the records the files can match", () => {
  const item = (sku: string | null, isbn13: string | null) => ({ isbn13, sku, title: "Held", price_cents: 100, tax_class: "book" });
  const stored = parseSnapshot({
    catalogue: [
      item("SHARED", isbn(1)), item("SHARED", isbn(2)), item(`ISBN ${isbn(3)}`, null), item(isbn(4), null), item("S-5", isbn(5)), item("UNNAMED", isbn(9)),
    ],
    inventory: [{ item: isbn(5), location: "BACK", on_hand: 2 }, { item: isbn(9), location: "", on_hand: 2 }],
    customers: [{ source_id: "u1", card_code: "CARD-1" }, { source_id: "u2", card_code: "CARD-2" }, { source_id: "u3", card_code: "CARD-3" }],
    store_credit: [{ customer: "u2", balance_cents: 500 }, { customer: "u3", balance_cents: 500 }],
  });
  const narrowed = (wanted: Parameters<typeof wantedMatcher>[0]): Snapshot => {
    const match = wantedMatcher(wanted);
    const catalogue = stored.catalogue.filter(match.item), items = new Set(catalogue.map((i) => i.isbn13 ?? `sku:${i.sku}`));
    const customers = stored.customers.filter(match.customer), people = new Set(customers.map((c) => c.source_id));
    return {
      catalogue, customers, inventory: stored.inventory.filter((row) => items.has(row.item)),
      store_credit: stored.store_credit.filter((row) => people.has(row.customer) || match.named(row.customer)),
    };
  };

  it("plans as the whole store would", async () => {
    const files = {
      catalogue: { data: `ISBN,SKU,Title,Price\n,SHARED,A,1.00\nISBN ${isbn(3)},,B,1.00\n${isbn(4)},,C,1.00\n,S-5,D,1.00\n` },
      inventory: { data: `ISBN,SKU,Qty,Location\n,S-5,3,MAIN\n,SHARED,1,MAIN\n` },
      customers: { data: "Customer ID,Card Code,Name\nu1,CARD-2,Rowan Vale\n" },
      store_credit: { data: "Card Code,Balance\nCARD-2,7.00\n" },
    };
    let read!: Snapshot;
    const some = await planImport({ files, existing: (wanted) => (read = narrowed(wanted)) });
    const all = await planImport({ files, existing: stored });
    expect(read.catalogue).toHaveLength(5);
    expect(read.customers.map((c) => c.source_id)).toEqual(["u1", "u2"]);
    const outcome = ({ operations, unchanged, blocked, findings }: typeof all) => ({ operations, unchanged, blocked, findings });
    expect(outcome(some)).toEqual(outcome(all));
    expect(all.blocked.map((b) => b.codes[0])).toEqual(expect.arrayContaining(["identifier_conflict", "card_code_conflict", "existing_balance"]));
  });
});
