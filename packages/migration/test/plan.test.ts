import { describe, expect, it } from "vitest";
import { applyPlan, emptySnapshot, parseSnapshot, planImport, PROFILE_NAMES, writeCsv, type ImportKind, type Plan } from "../src/index.ts";
import { fixtureFiles, isbn, plan, random, shuffle } from "./helpers.ts";
import { MemorySink } from "./support/memory-sink.ts";

const codes = (p: Plan) => p.findings.filter((f) => f.severity === "error").map((f) => f.code);
const apply = (p: Plan, sink: MemorySink, skip_bad_rows = false) => applyPlan(p, sink, { confirm_plan_id: p.plan_id, skip_bad_rows });

const CATALOGUE = `ISBN,Title,Price,Format\n${isbn(1)},A,10.00,Paperback\n`;
const INVENTORY = `ISBN,Qty,Location,Cost\n${isbn(1)},3,floor,4.00\n`;
const CUSTOMERS = "ID,Card Code,Name\nC-1,CARD-1,Pat Placeholder\n";
const CREDIT = "Customer ID,Balance\nC-1,25.00\n";
const ALL = { catalogue: CATALOGUE, inventory: INVENTORY, customers: CUSTOMERS, store_credit: CREDIT };

describe("planImport", () => {
  it.each(PROFILE_NAMES)("imports the %s fixtures, then finds nothing left to do", async (profile) => {
    const files = fixtureFiles(profile);
    const first = await planImport({ files, options: { profile } });
    expect(codes(first)).toEqual([]);
    expect(first.updates).toEqual([]);
    expect(new Set(first.creates.map((c) => c.entity))).toEqual(new Set(["catalogue", "inventory", "customers", "store_credit"]));
    const sink = new MemorySink();
    await apply(first, sink);
    const second = await planImport({ files, options: { profile }, existing: sink.snapshot });
    expect(second.operations).toEqual([]);
    expect(codes(second)).toEqual([]);
    expect(second.unchanged).toHaveLength(first.creates.length);
  });

  it("totals the generic fixtures from the source rows", async () => {
    const p = await planImport({ files: fixtureFiles("generic") });
    expect(p.totals).toEqual({ units_on_hand: 12, stock_value_cents: 9000, rows_without_cost: 0, store_credit_cents: 3250, rows_not_counted: 0 });
  });

  it("gives field-level before and after, and blank cells do not erase data", async () => {
    const sink = new MemorySink();
    await apply(await plan({ catalogue: `ISBN,Title,Price,Publisher,Format\n${isbn(1)},A,10.00,Invented House,Paperback\n` }), sink);
    const p = await plan({ catalogue: `ISBN,Title,Price,Publisher\n${isbn(1)},A,12.00,\n` }, undefined, sink.snapshot);
    expect(p.updates).toHaveLength(1);
    expect(p.updates[0]!.after).toMatchObject({ publisher: "Invented House", format: "Paperback", tax_class: "book", price_cents: 1200 });
    expect(p.updates[0]!.before).toMatchObject({ price_cents: 1000 });
  });

  describe("tax class on a later import", () => {
    const row = (format: string, type = "") => ({ catalogue: `ISBN,Title,Price,Format,Product Type\n${isbn(1)},A,10.00,${format},${type}\n` });
    const chosen = async (format: string, tax_class: "book" | "standard" | "zero" | "needs_review") => {
      const sink = new MemorySink();
      await apply(await plan(row(format)), sink);
      sink.snapshot.catalogue[0]!.tax_class = tax_class;
      return sink.snapshot;
    };

    it("keeps the class staff chose while format and product type are unchanged", async () => {
      for (const format of ["Paperback", "paperback", ""]) {
        const p = await plan(row(format), undefined, await chosen("Paperback", "standard"));
        expect([...p.updates, ...p.unchanged]).toHaveLength(1);
        for (const u of p.updates) expect(u.after).toMatchObject({ tax_class: "standard" });
        expect(p.findings.filter((f) => f.code.startsWith("tax_class_"))).toEqual([]);
      }
    });

    it("works the class out again when either changes, including needs_review", async () => {
      const format = await plan(row("Audiobook CD"), undefined, await chosen("Paperback", "book"));
      expect(format.updates[0]!.after).toMatchObject({ tax_class: "needs_review" });
      const before = await chosen("Paperback", "book");
      before.catalogue[0]!.product_type = "Book";
      const type = await plan(row("Paperback", "Calendar"), undefined, before);
      expect(type.updates[0]!.after).toMatchObject({ tax_class: "standard" });
    });

    it("keeps a settled class when a blank field is only filled in, and says so if the facts disagree", async () => {
      // As receiving leaves a book: no format or product type.
      const agreeing = await plan(row("Paperback"), undefined, await chosen("", "book"));
      expect(agreeing.findings.filter((f) => f.code === "tax_class_kept")).toEqual([]);
      for (const [format, type] of [["Paperback", ""], ["", "Book"]] as const) {
        const p = await plan(row(format, type), undefined, await chosen("", "standard"));
        expect(p.updates[0]!.after).toMatchObject({ tax_class: "standard" });
        const [warning] = p.findings.filter((f) => f.code === "tax_class_kept");
        expect(warning).toMatchObject({ severity: "warning", file: "catalogue", line: 2 });
        expect(warning!.message).toMatch(/Line 2.*"(book|needs_review)".*"standard"/);
      }
    });

    const reimport = async (from: string, to: string, stored: "book" | "standard" | "zero") => {
      const p = await plan(row(to), undefined, await chosen(from, stored));
      expect(p.updates).toHaveLength(1);
      return {
        tax_class: (p.updates[0]!.after as { tax_class: string }).tax_class,
        warnings: p.findings.filter((f) => f.code === "tax_class_kept" || f.code === "tax_class_changed"),
      };
    };

    it("keeps the class through a rewording that gives the same class", async () => {
      for (const stored of ["standard", "book"] as const) {
        expect(await reimport("Paperback", "PB", stored)).toEqual({ tax_class: stored, warnings: [] });
      }
      expect(await reimport("Audio CD", "MP3 CD", "standard")).toEqual({ tax_class: "standard", warnings: [] });
    });

    it("keeps a class someone chose when the details now give another, and warns unless they give that one", async () => {
      const kept = await reimport("Paperback", "Calendar", "zero");
      expect(kept.tax_class).toBe("zero");
      expect(kept.warnings).toEqual([
        {
          severity: "warning",
          code: "tax_class_kept",
          message: 'Line 2: these details suggest "standard", but the stored class "zero" was kept.',
          fix: "Decide which class is right and set it on the item.",
          file: "catalogue",
          line: 2,
        },
      ]);
      expect(await reimport("Paperback", "Calendar", "standard")).toEqual({ tax_class: "standard", warnings: [] });
    });

    it("says so when it replaces the class the old details gave", async () => {
      expect(await reimport("Paperback", "Audiobook CD", "book")).toEqual({
        tax_class: "needs_review",
        warnings: [
          {
            severity: "warning",
            code: "tax_class_changed",
            message: 'Line 2: the format or product type changed, so the tax class changed from "book" to "needs_review".',
            fix: "Check the item's tax class.",
            file: "catalogue",
            line: 2,
          },
        ],
      });
    });

    it("warns when the reason for review changes under a chosen class", async () => {
      // "Audiobook CD" is not a format the classifier knows, so naming it as "MP3 CD" gives a new reason.
      for (const [from, to, stored] of [["Comic", "Ebook", "book"], ["Audiobook CD", "MP3 CD", "standard"]] as const) {
        const { tax_class, warnings } = await reimport(from, to, stored);
        expect(tax_class).toBe(stored);
        expect(warnings.map((w) => [w.code, w.message])).toEqual([
          ["tax_class_kept", `Line 2: these details suggest "needs_review", but the stored class "${stored}" was kept.`],
        ]);
      }
    });

    it("gives an item still at needs_review a newly settled class", async () => {
      const p = await plan(row("Paperback"), undefined, await chosen("Paperback", "needs_review"));
      expect(p.updates[0]!.after).toMatchObject({ tax_class: "book" });
    });
  });

  it("does not put stock on a book with a different ISBN that shares the SKU", async () => {
    const sink = new MemorySink();
    await apply(await plan({ catalogue: `ISBN,SKU,Title,Price\n${isbn(1)},S-1,A,1.00\n,S-2,B,1.00\n` }), sink);
    const wrong = await plan({ inventory: `ISBN,SKU,Qty\n${isbn(9)},S-1,4\n` }, undefined, sink.snapshot);
    expect(codes(wrong)).toEqual(["identifier_conflict"]);
    expect(wrong.operations).toEqual([]);
    // An item with no ISBN is still matched by its SKU.
    const gained = await plan({ inventory: `ISBN,SKU,Qty\n${isbn(9)},S-2,4\n` }, undefined, sink.snapshot);
    expect(codes(gained)).toEqual([]);
    expect(gained.creates.map((c) => c.after)).toMatchObject([{ item: "sku:S-2", on_hand: 4 }]);
  });

  describe("re-importing an item whose SKU an earlier import stored as written", () => {
    const earlier = (sku: string) =>
      parseSnapshot({
        catalogue: [{ isbn13: null, sku, title: "A", price_cents: 100, tax_class: "needs_review" }],
        inventory: [{ item: `sku:${sku}`, location: "", on_hand: 3, unit_cost_cents: null }],
      });
    const files = (cell: string) => {
      const quoted = `"${cell.replaceAll('"', '""')}"`;
      return { catalogue: `ISBN,Title,Price\n${quoted},A,1.00\n`, inventory: `ISBN,Qty\n${quoted},3\n` };
    };

    it.each([
      `ISBN ${isbn(1)}`,
      `="${isbn(1)}"`,
      `${isbn(1).slice(0, 3)}\u2013${isbn(1).slice(3)}`,
      "12\u201334",
      '="12345"',
    ])("creates nothing and leaves stock alone for %j", async (cell) => {
      const p = await plan(files(cell), undefined, earlier(cell));
      expect(codes(p)).toEqual([]);
      expect(p.operations).toEqual([]);
      expect(p.unchanged.map((u) => u.entity)).toEqual(["catalogue", "inventory"]);
    });

    it("warns, in both files, that the SKU holds an ISBN", async () => {
      const p = await plan(files(`ISBN ${isbn(1)}`), undefined, earlier(`ISBN ${isbn(1)}`));
      expect(p.findings.filter((f) => f.code === "sku_holds_isbn")).toMatchObject([
        { severity: "warning", file: "catalogue", line: 2 },
        { severity: "warning", file: "inventory", line: 2 },
      ]);
    });

    it("blocks when another item already has the ISBN", async () => {
      const snapshot = earlier(`ISBN ${isbn(1)}`);
      snapshot.catalogue.push({ ...snapshot.catalogue[0]!, isbn13: isbn(1), sku: null });
      const p = await plan(files(`ISBN ${isbn(1)}`), undefined, snapshot);
      expect(codes(p)).toEqual(["identifier_conflict", "identifier_conflict"]);
      expect(p.operations).toEqual([]);
    });

    it("names the row's own SKU when it is not stored", async () => {
      const cell = `ISBN ${isbn(1)}`;
      const p = await plan({ catalogue: `ISBN,SKU,Title,Price\n${cell},S-9,A,2.00\n` }, undefined, earlier(cell));
      expect(codes(p)).toEqual([]);
      expect(p.updates.map((u) => u.after)).toMatchObject([{ isbn13: null, sku: cell, price_cents: 200 }]);
      expect(p.findings.find((f) => f.code === "sku_holds_isbn")!.message).toContain('"S-9"');
    });

    it("updates an item stored by its SKU alone, and says the ISBN was not added", async () => {
      const p = await plan({ catalogue: `ISBN,SKU,Title,Price\nISBN ${isbn(1)},S-1,A,2.00\n` }, undefined, earlier("S-1"));
      expect(codes(p)).toEqual([]);
      expect(p.creates).toEqual([]);
      expect(p.updates.map((u) => u.after)).toMatchObject([{ isbn13: null, sku: "S-1", price_cents: 200 }]);
      expect(p.findings.find((f) => f.code === "isbn_not_added")!.message).toContain(isbn(1));
    });
  });

  describe("an ISBN cell that is also some other item's SKU", () => {
    const stored = (sku: string, more: object[] = []) =>
      parseSnapshot({ catalogue: [{ isbn13: null, sku, title: "Other", price_cents: 200, tax_class: "zero" }, ...more] });

    it.each(["N/A", "012345678905"])("does not match %j when the row has a SKU of its own", async (cell) => {
      const files = { catalogue: `ISBN,SKU,Title,Price\n${cell},TOTE-1,Tote,25.00\n`, inventory: `ISBN,SKU,Qty\n${cell},TOTE-1,7\n` };
      const p = await plan(files, undefined, stored(cell));
      expect(codes(p)).toEqual([]);
      expect(p.updates).toEqual([]);
      expect(p.creates.map((c) => c.after)).toMatchObject([{ sku: "TOTE-1", title: "Tote" }, { item: "sku:TOTE-1", on_hand: 7 }]);
    });

    it("imports, then re-imports, a file that repeats a placeholder", async () => {
      const files = {
        catalogue: "ISBN,SKU,Title,Price\nN/A,,Bookmark,2.00\nN/A,MUG-1,Mug,9.00\n",
        inventory: "ISBN,SKU,Qty\nN/A,MUG-1,4\n",
      };
      const sink = new MemorySink();
      const first = await plan(files);
      expect(codes(first)).toEqual([]);
      await apply(first, sink);
      const second = await plan(files, undefined, sink.snapshot);
      expect(codes(second)).toEqual([]);
      expect(second.operations).toEqual([]);
    });

    it("does not put a book whose ISBN is in the SKU column on that item", async () => {
      const p = await plan({ catalogue: `ISBN,SKU,Title,Price\nN/A,${isbn(1)},A Novel,25.00\n` }, undefined, stored("N/A"));
      expect(codes(p)).toEqual(["identifier_conflict"]);
      expect(p.operations).toEqual([]);
    });

    it.each(["0306406152", '"=""0306406152"""'])("keeps the ISBN %s on its own book", async (cell) => {
      const book = { isbn13: "9780306406157", sku: null, title: "New", price_cents: 100, tax_class: "book" };
      const files = { catalogue: `ISBN,Title,Price\n${cell},New,3.00\n` };
      const known = await plan(files, undefined, stored("0306406152", [book]));
      expect(codes(known)).toEqual([]);
      expect(known.updates.map((u) => u.after)).toMatchObject([{ isbn13: "9780306406157", title: "New", price_cents: 300 }]);
      const unknown = await plan(files, undefined, stored("0306406152"));
      expect(unknown.updates).toEqual([]);
      expect(unknown.creates.map((c) => c.after)).toMatchObject([{ isbn13: "9780306406157" }]);
    });
  });

  it("applies nothing from a file with an unclosed quote, even when skipping bad rows", async () => {
    const p = await plan({ catalogue: `${CATALOGUE}"${isbn(2)},B,1.00,\n${isbn(3)},C,1.00,\n` });
    expect(p.operations).toEqual([]);
    await expect(apply(p, new MemorySink(), true)).rejects.toMatchObject({ code: "file_errors" });
  });

  it("withdraws consent on a blank cell, but not when the column is absent", async () => {
    const sink = new MemorySink();
    await apply(await plan({ customers: "ID,Name,Email,Newsletter\nC-1,A B,a@example.com,yes\n" }), sink);
    const absent = await plan({ customers: "ID,Name\nC-1,A B\n" }, undefined, sink.snapshot);
    expect(absent.operations).toEqual([]);
    const blank = await plan({ customers: "ID,Name,Newsletter\nC-1,A B,\n" }, undefined, sink.snapshot);
    expect(blank.updates[0]!.after).toMatchObject({ marketing_consent: false, email: "a@example.com" });
  });

  it("blocks stock for an unknown title and credit for an unknown customer", async () => {
    const p = await plan({
      catalogue: `ISBN,Title,Price\n${isbn(1)},A,bad\n`,
      inventory: `ISBN,Qty\n${isbn(1)},3\n`,
      store_credit: "Customer ID,Balance\nC-9,1.00\n",
    });
    expect(codes(p)).toEqual(["not_a_number", "unknown_title", "unknown_customer"]);
    expect(p.operations).toEqual([]);
  });

  it("finds titles by SKU and customers by card code, including existing ones", async () => {
    const sink = new MemorySink();
    await apply(await plan({ catalogue: `ISBN,SKU,Title,Price\n${isbn(1)},S-1,A,1.00\n`, customers: CUSTOMERS }), sink);
    const p = await plan({ inventory: "SKU,Qty\nS-1,2\n", store_credit: "Card Code,Balance\nCARD-1,3.00\n" }, undefined, sink.snapshot);
    expect(codes(p)).toEqual([]);
    expect(p.creates.map((c) => c.after)).toMatchObject([{ item: isbn(1), on_hand: 2 }, { customer: "C-1", balance_cents: 300 }]);
  });

  it("refuses to tie a SKU or card code to two records", async () => {
    const p = await plan({
      catalogue: `ISBN,SKU,Title,Price\n${isbn(1)},S-1,A,1.00\n${isbn(2)},S-1,B,1.00\n`,
      customers: "ID,Card Code,Name\nC-1,CARD-1,A B\nC-2,CARD-1,C D\n",
    });
    expect(codes(p)).toEqual(["identifier_conflict", "identifier_conflict", "card_code_conflict", "card_code_conflict"]);
    expect(p.operations).toEqual([]);
  });

  it("collapses identical rows and names both lines of conflicting ones", async () => {
    const same = `${isbn(1)},A,1.00\n`;
    const collapsed = await plan({ catalogue: `ISBN,Title,Price\n${same}${same}` });
    expect(collapsed.creates).toHaveLength(1);
    expect(collapsed.findings.map((f) => f.code)).toContain("duplicate_row");
    const conflicting = await plan({ catalogue: `ISBN,Title,Price\n${same}${isbn(1)},A,2.00\n` });
    expect(conflicting.operations).toEqual([]);
    expect(conflicting.findings.find((f) => f.code === "conflicting_rows")!.message).toContain("Lines 2, 3");
  });

  it("does not merge two credit rows that differ in a column it does not import", async () => {
    const p = await plan({ customers: CUSTOMERS, store_credit: "Customer ID,Certificate,Balance\nC-1,G1,25.00\nC-1,G2,25.00\n" });
    expect(codes(p)).toEqual(["conflicting_rows"]);
    expect(p.creates.filter((c) => c.entity === "store_credit")).toEqual([]);
  });

  it("catches one customer credited by id and by card", async () => {
    const p = await plan({ customers: CUSTOMERS, store_credit: "Customer ID,Card Code,Balance\nC-1,,1.00\n,CARD-1,2.00\n" });
    expect(codes(p)).toEqual(["conflicting_rows"]);
  });

  it("blocks opening balances on top of existing ones unless allowed", async () => {
    const sink = new MemorySink();
    await apply(await plan(ALL), sink);
    const changed = { inventory: `ISBN,Qty,Location\n${isbn(1)},5,floor\n`, store_credit: "Customer ID,Balance\nC-1,30.00\n" };
    const blocked = await plan(changed, undefined, sink.snapshot);
    expect(codes(blocked)).toEqual(["existing_balance", "existing_balance"]);
    expect(blocked.operations).toEqual([]);
    const allowed = await plan(changed, { allow_existing_balances: true }, sink.snapshot);
    expect(allowed.updates.map((u) => u.after)).toMatchObject([{ on_hand: 5 }, { balance_cents: 3000 }]);
  });

  it("blocks the same stock arriving under another location name", async () => {
    const sink = new MemorySink();
    await apply(await plan(ALL), sink);
    const p = await plan({ inventory: `ISBN,Qty,Location\n${isbn(1)},3,shop\n` }, undefined, sink.snapshot);
    expect(codes(p)).toEqual(["existing_balance"]);
  });

  it("gives the same plan id for any row order, and another for other content", async () => {
    const header: Record<ImportKind, string[]> = {
      catalogue: ["ISBN", "Title", "Price"],
      inventory: ["ISBN", "Qty"],
      customers: ["ID", "Name"],
      store_credit: ["Customer ID", "Balance"],
    };
    const rows: Record<ImportKind, string[][]> = {
      catalogue: Array.from({ length: 30 }, (_, i) => [isbn(i), `Title ${i}`, `${i}.25`]),
      inventory: Array.from({ length: 30 }, (_, i) => [isbn(i), String(i)]),
      customers: Array.from({ length: 30 }, (_, i) => [`C-${i}`, `Person ${i}`]),
      store_credit: Array.from({ length: 30 }, (_, i) => [`C-${i}`, "1.00"]),
    };
    // Bad, duplicate and conflicting rows must not make the order matter.
    rows.catalogue.push([isbn(1), "Title 1", "1.25"], [isbn(2), "Other", "9.00"], ["9.78E+12", "Sci", "1.00"]);
    const build = (next?: () => number) =>
      plan(Object.fromEntries(Object.entries(rows).map(([k, r]) => [k, writeCsv([header[k as ImportKind], ...(next ? shuffle(r, next) : r)])])));
    const base = await build();
    expect(base.plan_id).toMatch(/^[0-9a-f]{64}$/);
    for (let seed = 1; seed <= 25; seed++) {
      const other = await build(random(seed));
      expect(other.plan_id, `seed ${seed}`).toBe(base.plan_id);
      expect(other.operations.map((o) => o.after), `seed ${seed}`).toEqual(base.operations.map((o) => o.after));
    }
    rows.store_credit[0] = ["C-0", "1.01"];
    expect((await build()).plan_id).not.toBe(base.plan_id);
  });

  it("rejects an out-of-range batch size", async () => {
    await expect(plan(ALL, { batch_size: 0 })).rejects.toThrow(RangeError);
  });

  it("plans 100,000 rows in reasonable time", { timeout: 120_000 }, async () => {
    const rows = Array.from({ length: 100_000 }, (_, i) => `${isbn(i)},Title ${i},12.99,Paperback`);
    const started = Date.now();
    const p = await plan({ catalogue: `ISBN,Title,Price,Format\n${rows.join("\n")}\n` });
    expect(p.creates).toHaveLength(100_000);
    expect(Date.now() - started).toBeLessThan(60_000);
  });
});

describe("applyPlan", () => {
  const many = { catalogue: `ISBN,Title,Price\n${Array.from({ length: 5 }, (_, i) => `${isbn(i)},T,1.00`).join("\n")}\n`, customers: CUSTOMERS };
  const refused = (code: string) => ({ name: "ApplyRefused", code });

  it("writes bounded batches with stable keys", async () => {
    const p = await plan(many, { batch_size: 2 });
    const sink = new MemorySink();
    expect(await apply(p, sink)).toEqual({ batches_written: 4, batches_skipped: 0, operations_written: 6 });
    expect(sink.batches.map((b) => [b.idempotency_key, b.entity, b.operations.length])).toEqual([
      [`${p.plan_id}:0`, "catalogue", 2],
      [`${p.plan_id}:1`, "catalogue", 2],
      [`${p.plan_id}:2`, "catalogue", 1],
      [`${p.plan_id}:3`, "customers", 1],
    ]);
  });

  it("resumes an interrupted apply, and repeating a finished one writes nothing", async () => {
    const p = await plan(many, { batch_size: 2 });
    const sink = new MemorySink();
    sink.failAfter = 2;
    await expect(apply(p, sink)).rejects.toThrow("sink failed");
    sink.failAfter = Infinity;
    expect(await apply(p, sink)).toMatchObject({ batches_written: 2, batches_skipped: 2 });
    expect(sink.snapshot.catalogue).toHaveLength(5);
    expect(await apply(p, sink)).toMatchObject({ batches_written: 0, batches_skipped: 4 });
  });

  it("will not resume over data that changed in between", async () => {
    const p = await plan(many, { batch_size: 2 });
    for (const edit of [
      (s: MemorySink) => (s.snapshot.catalogue[0]!.price_cents = 999),
      (s: MemorySink) => s.snapshot.store_credit.push({ customer: "C-8", balance_cents: 1 }),
    ]) {
      const sink = new MemorySink();
      sink.failAfter = 2;
      await expect(apply(p, sink)).rejects.toThrow("sink failed");
      sink.failAfter = Infinity;
      edit(sink);
      await expect(apply(p, sink)).rejects.toMatchObject(refused("snapshot_changed"));
    }
  });

  it("refuses a wrong confirmation, an altered plan and a changed store", async () => {
    const p = await plan(ALL);
    const sink = new MemorySink();
    await expect(applyPlan(p, sink, { confirm_plan_id: "nope" })).rejects.toMatchObject(refused("confirm_mismatch"));
    const altered = structuredClone(p);
    (altered.operations[0]!.after as { price_cents: number }).price_cents = 1;
    await expect(apply(altered, sink)).rejects.toMatchObject(refused("plan_altered"));
    const moved = new MemorySink({ ...emptySnapshot(), store_credit: [{ customer: "C-7", balance_cents: 1 }] });
    await expect(apply(p, moved)).rejects.toMatchObject(refused("snapshot_changed"));
    expect(sink.batches).toEqual([]);
  });

  it("refuses bad rows until told to skip them, and never skips a whole bad file", async () => {
    const p = await plan({ catalogue: `${CATALOGUE}bad,,x,\n` });
    const sink = new MemorySink();
    await expect(apply(p, sink)).rejects.toMatchObject(refused("row_errors"));
    expect(await apply(p, sink, true)).toMatchObject({ operations_written: 1 });
    const fatal = await plan({ catalogue: CATALOGUE, inventory: "ISBN\n1\n" });
    await expect(apply(fatal, new MemorySink(), true)).rejects.toMatchObject(refused("file_errors"));
  });
});
