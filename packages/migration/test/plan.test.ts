import { describe, expect, it } from "vitest";
import {
  applyPlan,
  emptySnapshot,
  parseSnapshot,
  planId,
  planImport,
  type Snapshot,
  type Wanted,
  wantedMatcher,
} from "../src/index.ts";
import {
  apply,
  BOOK_A,
  BOOK_B,
  BOOK_C,
  BOOK_D,
  BOOK_E,
  BOOK_F,
  errorCodes,
  fixtureFiles,
  MemoryStore,
  plan,
  storeWith,
} from "./helpers.ts";

const CATALOGUE = `ISBN,Title,Price,Format\n${BOOK_A},A,10.00,Paperback\n`;
const CUSTOMERS = "ID,Card Code,Name\nC-1,CARD-1,Pat Placeholder\n";
const ALL = {
  catalogue: CATALOGUE,
  inventory: `ISBN,Qty,Location,Cost\n${BOOK_A},3,floor,4.00\n`,
  customers: CUSTOMERS,
  store_credit: "Customer ID,Balance\nC-1,25.00\n",
};

describe("planning an import", () => {
  it("finds nothing left to do when the same files are imported again", async () => {
    const files = fixtureFiles("generic");
    const first = await planImport({ files });
    expect(first.totals).toMatchObject({ units_on_hand: 12, stock_value_cents: 9000, store_credit_cents: 3250 });
    const store = new MemoryStore();
    await apply(first, store);
    const second = await planImport({ files, existing: store.snapshot });
    expect(errorCodes(second)).toEqual([]);
    expect(second.operations).toEqual([]);
    expect(second.unchanged).toHaveLength(first.creates.length);
  });

  it("never erases stored data with a blank cell", async () => {
    const header = "ISBN,Title,Price,Publisher,Format";
    const store = await storeWith({ catalogue: `${header}\n${BOOK_A},A,10.00,Invented House,Paperback\n` });
    const p = await plan({ catalogue: `${header}\n${BOOK_A},A,12.00,,\n` }, store.snapshot);
    expect(p.updates[0]!.before).toMatchObject({ price_cents: 1000 });
    expect(p.updates[0]!.after).toMatchObject({ price_cents: 1200, publisher: "Invented House", format: "Paperback" });
  });

  it("keeps the tax class staff chose until the facts about the item change", async () => {
    const file = (format: string, type = "") => ({
      catalogue: `ISBN,Title,Price,Format,Product Type\n${BOOK_A},A,10.00,${format},${type}\n`,
    });
    const later = async (from: string, staff: "book" | "standard" | "zero", to: string, type = "") => {
      const store = await storeWith(file(from));
      store.snapshot.catalogue[0]!.tax_class = staff;
      const p = await plan(file(to, type), store.snapshot);
      const after = [...p.updates.map((u) => u.after), ...store.snapshot.catalogue][0] as { tax_class: string };
      return [after.tax_class, ...p.findings.map((f) => f.code).filter((c) => c.startsWith("tax_class_"))];
    };
    expect(await later("Paperback", "standard", "Paperback")).toEqual(["standard"]);
    expect(await later("Paperback", "standard", "PB")).toEqual(["standard"]);
    expect(await later("", "standard", "Paperback")).toEqual(["standard", "tax_class_kept"]);
    expect(await later("Paperback", "book", "Paperback", "Calendar")).toEqual(["book", "tax_class_kept"]);
    expect(await later("Paperback", "zero", "Calendar")).toEqual(["zero", "tax_class_kept"]);
    expect(await later("Paperback", "book", "Calendar")).toEqual(["standard", "tax_class_changed"]);
  });

  it("warns to re-check a staff tax class when the item changes to a different needs_review reason", async () => {
    const file = (format: string) => ({
      catalogue: `ISBN,Title,Price,Format\n${BOOK_A},A,10.00,${format}\n`,
    });
    const store = await storeWith(file("Comic"));
    store.snapshot.catalogue[0]!.tax_class = "book";
    const p = await plan(file("Atlas"), store.snapshot);
    expect(p.updates[0]!.after).toMatchObject({ tax_class: "book" });
    expect(p.findings.map((f) => f.code)).toContain("tax_class_kept");
  });

  it("replaces a stored needs_review tax class once the new facts classify the item", async () => {
    const file = (format: string) => ({
      catalogue: `ISBN,Title,Price,Format\n${BOOK_A},A,10.00,${format}\n`,
    });
    const store = await storeWith(file(""));
    expect(store.snapshot.catalogue[0]!.tax_class).toBe("needs_review");
    const p = await plan(file("Paperback"), store.snapshot);
    expect(p.updates[0]!.after).toMatchObject({ tax_class: "book" });
  });

  it("warns and does not add an ISBN when matching an existing SKU-only item", async () => {
    const store = await storeWith({ catalogue: "SKU,Title,Price,Format\nS-1,A,10.00,Paperback\n" });
    const p = await plan({ catalogue: `ISBN,SKU,Title,Price,Format\nISBN ${BOOK_A},S-1,A,12.00,Paperback\n` }, store.snapshot);
    expect(p.findings.map((f) => f.code)).toContain("isbn_not_added");
    expect(p.updates[0]!.after).toMatchObject({ isbn13: null, sku: "S-1" });
  });

  it("refuses to fold two labelled ISBNs onto one item stored by its SKU alone", async () => {
    const store = await storeWith({ catalogue: "SKU,Title,Price,Format\nS-1,A,10.00,Paperback\n" });
    const rows = [
      `ISBN ${BOOK_A},S-1,A,10.00,Paperback`,
      `ISBN ${BOOK_B},S-1,A,10.00,Paperback`,
      `,S-1,A,11.00,Paperback`,
    ].join("\n");
    const p = await plan({ catalogue: `ISBN,SKU,Title,Price,Format\n${rows}\n` }, store.snapshot);
    expect(errorCodes(p)).toEqual(["identifier_conflict"]);
    expect(p.blocked.map((b) => b.line)).toEqual([2, 3, 4]);
    expect(p.findings.map((f) => f.code)).not.toContain("isbn_not_added");
    expect(p.operations).toEqual([]);

    const inv = await plan(
      {
        inventory: `ISBN,SKU,Qty,Location\nISBN ${BOOK_A},S-1,3,floor\nISBN ${BOOK_B},S-1,4,back\n`,
      },
      store.snapshot,
    );
    expect(errorCodes(inv)).toEqual(["identifier_conflict"]);
    expect(inv.blocked.map((b) => b.line)).toEqual([2, 3]);
    expect(inv.operations).toEqual([]);

    const both = await plan(
      {
        catalogue: `ISBN,SKU,Title,Price,Format\n${rows}\n`,
        inventory: `ISBN,SKU,Qty,Location\nISBN ${BOOK_A},S-1,3,floor\n`,
      },
      store.snapshot,
    );
    expect(both.operations).toEqual([]);
    expect(both.blocked.some((b) => b.entity === "inventory" && b.line === 2)).toBe(true);
  });

  it("reports identifier_conflict for inventory rows whose catalogue SKU is conflicted", async () => {
    const store = await storeWith({ catalogue: "SKU,Title,Price\nS-1,A,10.00\n" });
    const p = await plan(
      {
        catalogue: `ISBN,SKU,Title,Price\nISBN ${BOOK_A},S-1,A,10.00\nISBN ${BOOK_B},S-1,A,10.00\n`,
        inventory: `ISBN,SKU,Qty\nISBN ${BOOK_A},S-1,3\n`,
      },
      store.snapshot,
    );
    expect(p.operations).toEqual([]);
    expect(p.blocked.filter((b) => b.entity === "inventory").map((b) => [b.line, b.codes])).toEqual([
      [2, ["identifier_conflict"]],
    ]);
    expect(p.findings.filter((f) => f.file === "inventory" && f.severity === "error")).toMatchObject([
      { code: "identifier_conflict", message: "The catalogue rows for this SKU give conflicting ISBNs.", fix: "Fix the catalogue first." },
    ]);
  });

  it("blocks different ISBNs across catalogue and inventory for one stored SKU-only item", async () => {
    const store = await storeWith({ catalogue: "SKU,Title,Price,Format\nS-1,A,10.00,Paperback\n" });
    const p = await plan(
      {
        catalogue: `ISBN,SKU,Title,Price,Format\nISBN ${BOOK_A},S-1,A,10.00,Paperback\n`,
        inventory: `ISBN,SKU,Qty,Location\nISBN ${BOOK_B},S-1,3,floor\n,S-1,4,back\n`,
      },
      store.snapshot,
    );
    expect(errorCodes(p)).toEqual(["identifier_conflict", "identifier_conflict"]);
    expect(p.operations).toEqual([]);
    expect(p.blocked.filter((b) => b.entity === "catalogue").map((b) => [b.line, b.codes])).toEqual([
      [2, ["identifier_conflict"]],
    ]);
    expect(p.blocked.filter((b) => b.entity === "inventory").map((b) => [b.line, b.codes])).toEqual([
      [2, ["identifier_conflict"]],
      [3, ["identifier_conflict"]],
    ]);
    expect(p.findings.map((f) => f.code)).not.toContain("isbn_not_added");
  });

  it("keeps a single ISBN shared by catalogue and inventory matching a stored SKU-only item", async () => {
    const store = await storeWith({ catalogue: "SKU,Title,Price,Format\nS-1,A,10.00,Paperback\n" });
    const p = await plan(
      {
        catalogue: `ISBN,SKU,Title,Price,Format\nISBN ${BOOK_A},S-1,A,10.00,Paperback\n`,
        inventory: `ISBN,SKU,Qty,Location\nISBN ${BOOK_A},S-1,3,floor\n`,
      },
      store.snapshot,
    );
    expect(errorCodes(p)).toEqual([]);
    expect(p.operations.map((op) => [op.entity, op.action, op.after])).toMatchObject([
      ["inventory", "create", { item: "sku:S-1", location: "floor", on_hand: 3 }],
    ]);
    expect(p.findings.filter((f) => f.code === "isbn_not_added").map((f) => f.file)).toEqual([
      "catalogue",
      "inventory",
    ]);
  });

  it("handles plain unlabelled ISBNs against a stored SKU-only item like labelled ones", async () => {
    const store = await storeWith({ catalogue: "SKU,Title,Price\nS-1,A,10.00\n" });

    const single = await plan({ inventory: `ISBN,SKU,Qty\n${BOOK_A},S-1,3\n` }, store.snapshot);
    expect(errorCodes(single)).toEqual([]);
    expect(single.creates.map((c) => c.after)).toMatchObject([{ item: "sku:S-1", on_hand: 3 }]);
    expect(single.findings.filter((f) => f.code === "isbn_not_added").map((f) => f.line)).toEqual([2]);

    const two = await plan(
      { inventory: `ISBN,SKU,Qty,Location\n${BOOK_A},S-1,3,floor\n${BOOK_B},S-1,4,back\n` },
      store.snapshot,
    );
    expect(errorCodes(two)).toEqual(["identifier_conflict"]);
    expect(two.operations).toEqual([]);
    expect(two.blocked.map((b) => [b.line, b.codes])).toEqual([
      [2, ["identifier_conflict"]],
      [3, ["identifier_conflict"]],
    ]);
    expect(two.findings.map((f) => f.code)).not.toContain("isbn_not_added");

    const bothPlain = await plan(
      {
        catalogue: `ISBN,SKU,Title,Price\n${BOOK_A},S-1,A,10.00\n`,
        inventory: `ISBN,SKU,Qty\n${BOOK_B},S-1,3\n`,
      },
      store.snapshot,
    );
    expect(errorCodes(bothPlain)).toEqual(["identifier_conflict", "identifier_conflict"]);
    expect(bothPlain.operations).toEqual([]);
    expect(bothPlain.findings.map((f) => f.code)).not.toContain("isbn_not_added");

    const mixed = await plan(
      {
        catalogue: `ISBN,SKU,Title,Price\nISBN ${BOOK_A},S-1,A,10.00\n`,
        inventory: `ISBN,SKU,Qty\n${BOOK_B},S-1,3\n`,
      },
      store.snapshot,
    );
    expect(errorCodes(mixed)).toEqual(["identifier_conflict", "identifier_conflict"]);
    expect(mixed.operations).toEqual([]);
    expect(mixed.findings.map((f) => f.code)).not.toContain("isbn_not_added");
  });

  it("blocks a new customer from taking an existing customer's card code", async () => {
    const store = await storeWith({ customers: CUSTOMERS });
    const p = await plan({ customers: "ID,Card Code,Name\nC-2,CARD-1,Robin Madeup\n" }, store.snapshot);
    expect(errorCodes(p)).toEqual(["card_code_conflict"]);
    expect(p.operations).toEqual([]);
  });

  it("never puts a book on another item that shares its SKU", async () => {
    const store = await storeWith({ catalogue: `ISBN,SKU,Title,Price\n${BOOK_A},S-1,A,1.00\n,S-2,B,1.00\n` });
    const wrong = await plan({ inventory: `ISBN,SKU,Qty\n${BOOK_B},S-1,4\n` }, store.snapshot);
    expect(errorCodes(wrong)).toEqual(["identifier_conflict"]);
    expect(wrong.operations).toEqual([]);
    const both = await plan({ inventory: `ISBN,SKU,Qty\n${BOOK_A},S-2,4\n` }, store.snapshot);
    expect(errorCodes(both)).toEqual(["identifier_conflict"]);
    const rekey = await plan({ catalogue: `ISBN,SKU,Title,Price\n${BOOK_B},S-2,New,1.00\n` }, store.snapshot);
    expect(errorCodes(rekey)).toEqual(["identifier_conflict"]);
    const gains = await plan({ inventory: `ISBN,SKU,Qty\n${BOOK_B},S-2,4\n` }, store.snapshot);
    expect(gains.creates.map((c) => c.after)).toMatchObject([{ item: "sku:S-2", on_hand: 4 }]);
  });

  it("never matches a placeholder beside a real code to an item with that SKU", async () => {
    const store = await storeWith({ catalogue: "SKU,Title,Price\nN/A,Bookmark,2.00\n#N/A,Pin,2.00\n" });
    for (const row of [`N/A,${BOOK_A},4`, `${BOOK_A},N/A,4`, `${BOOK_A},#N/A,4`, "000000001905,N/A,4"]) {
      const p = await plan({ inventory: `ISBN,SKU,Qty\n${row}\n` }, store.snapshot);
      expect(errorCodes(p), row).toEqual(["unknown_title"]);
      expect(p.operations, row).toEqual([]);
    }
    const kit = await plan({ catalogue: `UPC,SKU,Title,Price\n000000001905,${BOOK_A},Kit,9.00\n` });
    expect(kit.creates.map((c) => c.after)).toMatchObject([{ isbn13: BOOK_A, sku: "000000001905" }]);
  });

  it("refuses to choose when an identifier could mean two records", async () => {
    const fresh = await plan({
      catalogue: `ISBN,SKU,Title,Price\n${BOOK_A},S-1,A,1.00\n${BOOK_B},S-1,B,1.00\n`,
      customers: "ID,Card Code,Name\nC-1,CARD-1,A B\nC-2,CARD-1,C D\n",
    });
    expect(errorCodes(fresh)).toEqual([
      "identifier_conflict",
      "identifier_conflict",
      "card_code_conflict",
      "card_code_conflict",
    ]);
    expect(fresh.operations).toEqual([]);

    const item = (isbn13: string) => ({ isbn13, sku: "S-1", title: "A", price_cents: 100 });
    const person = (source_id: string) => ({ source_id, card_code: "CARD-1" });
    const shared = parseSnapshot({
      catalogue: [item(BOOK_A), item(BOOK_B)],
      customers: [person("C-1"), person("C-2")],
    });
    const later = await plan(
      { inventory: "SKU,Qty\nS-1,2\n", store_credit: "Card Code,Balance\nCARD-1,3.00\n" },
      shared,
    );
    expect(errorCodes(later)).toEqual(["identifier_conflict", "card_code_conflict"]);
    expect(later.operations).toEqual([]);

    const one = parseSnapshot({ catalogue: [item(BOOK_A)] });
    const twice = await plan({ catalogue: `ISBN,SKU,Title,Price\n${BOOK_A},,A,2.00\n,S-1,A,3.00\n` }, one);
    expect(errorCodes(twice)).toEqual(["identifier_conflict", "identifier_conflict"]);
    expect(twice.operations).toEqual([]);
  });

  it("matches an item an earlier import stored under its ISBN cell as written", async () => {
    for (const cell of [`ISBN ${BOOK_A}`, '="12345"']) {
      const item = { sku: cell, title: "A", price_cents: 100 };
      const inventory = [{ item: `sku:${cell}`, location: "", on_hand: 3 }];
      const quoted = `"${cell.replaceAll('"', '""')}"`;
      const files = { catalogue: `ISBN,Title,Price\n${quoted},A,1.00\n`, inventory: `ISBN,Qty\n${quoted},3\n` };
      const p = await plan(files, parseSnapshot({ catalogue: [item], inventory }));
      expect(errorCodes(p), cell).toEqual([]);
      expect(p.operations, cell).toEqual([]);
      expect(p.unchanged.map((u) => u.entity), cell).toEqual(["catalogue", "inventory"]);
    }
    const label = `ISBN ${BOOK_A}`;
    const both = parseSnapshot({ catalogue: [{ sku: label, title: "A", price_cents: 100 }, { isbn13: BOOK_A, title: "A", price_cents: 100 }] });
    const unclear = await plan({ catalogue: `ISBN,Title,Price\n${label},A,2.00\n` }, both);
    expect(errorCodes(unclear)).toEqual(["identifier_conflict"]);
    expect(unclear.operations).toEqual([]);

    const placeholder = parseSnapshot({ catalogue: [{ sku: "N/A", title: "Other", price_cents: 200 }] });
    const own = await plan({ catalogue: "ISBN,SKU,Title,Price\nN/A,TOTE-1,Tote,25.00\n" }, placeholder);
    expect(own.updates).toEqual([]);
    expect(own.creates.map((c) => c.after)).toMatchObject([{ sku: "TOTE-1", title: "Tote" }]);
    const book = await plan({ catalogue: `ISBN,SKU,Title,Price\nN/A,${BOOK_A},A Novel,25.00\n` }, placeholder);
    expect(book.updates).toEqual([]);
  });

  it("counts identical rows once and reports rows that disagree", async () => {
    const row = `${BOOK_A},A,1.00\n`;
    const same = await plan({ catalogue: `ISBN,Title,Price\n${row}${row}` });
    expect(same.creates).toHaveLength(1);
    expect(same.findings.map((f) => f.code)).toContain("duplicate_row");
    const differs = await plan({ catalogue: `ISBN,Title,Price\n${row}${BOOK_A},A,2.00\n` });
    expect(errorCodes(differs)).toEqual(["conflicting_rows"]);
    expect(differs.operations).toEqual([]);
    // Alike in every imported column, yet possibly two real counts or two certificates.
    const amounts = await plan({
      catalogue: CATALOGUE,
      inventory: `ISBN,Condition,Qty\n${BOOK_A},new,3\n${BOOK_A},used,3\n`,
      customers: CUSTOMERS,
      store_credit: "Customer ID,Certificate,Balance\nC-1,G1,25.00\nC-1,G2,25.00\n",
    });
    expect(errorCodes(amounts)).toEqual(["conflicting_rows", "conflicting_rows"]);
    expect(amounts.creates.map((c) => c.entity)).toEqual(["catalogue", "customers"]);
  });

  it("catches credit given to one customer by id and again by card", async () => {
    const header = "Customer ID,Card Code,Balance";
    const twice = await plan({ customers: CUSTOMERS, store_credit: `${header}\nC-1,,1.00\n,CARD-1,2.00\n` });
    expect(errorCodes(twice)).toEqual(["conflicting_rows"]);
    const customers = `${CUSTOMERS}C-2,CARD-2,Robin Madeup\n`;
    const mixed = await plan({ customers, store_credit: `${header}\nC-1,CARD-2,1.00\n` });
    expect(errorCodes(mixed)).toEqual(["customer_mismatch"]);
    const store = await storeWith({ customers: CUSTOMERS });
    const replaced = await plan(
      { customers: "ID,Card Code,Name\nC-1,CARD-9,Pat Placeholder\n", store_credit: `${header}\n,CARD-1,1.00\n` },
      store.snapshot,
    );
    expect(errorCodes(replaced)).toEqual(["unknown_customer"]);
  });

  it("blocks opening balances over existing stock or credit unless allowed", async () => {
    const store = await storeWith(ALL);
    const files = {
      inventory: `ISBN,Qty,Location\n${BOOK_A},5,floor\n`,
      store_credit: "Customer ID,Balance\nC-1,30.00\n",
    };
    const blocked = await plan(files, store.snapshot);
    expect(errorCodes(blocked)).toEqual(["existing_balance", "existing_balance"]);
    expect(blocked.operations).toEqual([]);
    const allowed = await plan(files, store.snapshot, { allow_existing_balances: true });
    expect(allowed.updates.map((u) => u.after)).toMatchObject([{ on_hand: 5 }, { balance_cents: 3000 }]);
  });

  it("blocks the same stock arriving under another location name", async () => {
    const store = await storeWith(ALL);
    const p = await plan({ inventory: `ISBN,Qty,Location\n${BOOK_A},3,shop\n` }, store.snapshot);
    expect(errorCodes(p)).toEqual(["existing_balance"]);
    expect(p.operations).toEqual([]);
  });

  it("blocks stock for an unknown title and credit for an unknown customer", async () => {
    const p = await plan({
      inventory: `ISBN,Qty\n${BOOK_A},3\n`,
      store_credit: "Customer ID,Balance\nC-9,1.00\n",
    });
    expect(errorCodes(p)).toEqual(["unknown_title", "unknown_customer"]);
    expect(p.operations).toEqual([]);
  });

  it("does not put stock on an item under a SKU the same import replaces", async () => {
    const store = await storeWith({ catalogue: `ISBN,SKU,Title,Price\n${BOOK_A},OLD,A,10.00\n` });
    const p = await plan({ catalogue: `ISBN,SKU,Title,Price\n${BOOK_A},NEW,A,10.00\n`, inventory: "SKU,Qty\nOLD,3\n" }, store.snapshot);
    expect(errorCodes(p)).toEqual(["unknown_title"]);
    expect(p.operations.map((op) => op.entity)).toEqual(["catalogue"]);
  });

  it("gives one plan id for any row order and another for other content", async () => {
    const rows = [`${BOOK_A},A,1.00`, `${BOOK_B},B,2.00`, `${BOOK_C},C,x`, `${BOOK_D},D,4.00`, `${BOOK_D},D,5.00`];
    const csv = (lines: string[]) => ({ catalogue: `ISBN,Title,Price\n${lines.join("\n")}\n` });
    const id = async (lines: string[]) => (await plan(csv(lines))).plan_id;
    expect(await id([...rows].reverse())).toBe(await id(rows));
    expect(await id([`${BOOK_A},A,1.01`, ...rows.slice(1)])).not.toBe(await id(rows));
  });

  it("changes the plan id when blocked rows change", async () => {
    const base = await plan({ catalogue: CATALOGUE });
    const changed = { ...base, blocked: [{ entity: "catalogue" as const, key: "", line: 2, codes: ["price_missing"], raw: [] }] };
    expect(await planId(changed)).not.toBe(await planId(base));
  });

  it("changes the plan id when totals change", async () => {
    const base = await plan({ catalogue: CATALOGUE });
    const changed = { ...base, totals: { ...base.totals, store_credit_cents: 100 } };
    expect(await planId(changed)).not.toBe(await planId(base));
  });

  it("changes the plan id when fatal findings change", async () => {
    const base = await plan({ catalogue: CATALOGUE });
    const changed = {
      ...base,
      findings: [{ severity: "error" as const, code: "missing_column", message: "m", fix: "f", file: "catalogue" as const, fatal: true }],
    };
    expect(await planId(changed)).not.toBe(await planId(base));
  });

  it("never assumes consent, and withdraws it on a blank cell but not when the column is absent", async () => {
    const store = await storeWith({ customers: "ID,Name,Newsletter\nC-1,A B,yes\n" });
    const absent = await plan({ customers: "ID,Name\nC-1,A B\nC-2,C D\n" }, store.snapshot);
    expect(absent.operations.map((op) => op.after)).toMatchObject([{ source_id: "C-2", marketing_consent: false }]);
    const blank = await plan({ customers: "ID,Name,Newsletter\nC-1,A B,\n" }, store.snapshot);
    expect(blank.updates[0]!.after).toMatchObject({ marketing_consent: false });
  });

  it("plans from only the matching records exactly as from the whole store", async () => {
    const item = (sku: string | null, isbn13: string | null) => ({ isbn13, sku, title: "Held", price_cents: 100 });
    const stored = parseSnapshot({
      catalogue: [
        item("SHARED", BOOK_A),
        item("SHARED", BOOK_B),
        item(`ISBN ${BOOK_C}`, null),
        item(BOOK_D, null),
        item("S-5", BOOK_E),
        item("UNNAMED", BOOK_F),
      ],
      inventory: [{ item: BOOK_E, location: "BACK", on_hand: 2 }, { item: BOOK_F, location: "", on_hand: 2 }],
      customers: [1, 2, 3, 4].map((n) => ({ source_id: `u${n}`, card_code: `CARD-${n}` })),
      store_credit: [{ customer: "u2", balance_cents: 500 }, { customer: "u3", balance_cents: 500 }],
    });
    const narrow = (wanted: Wanted): Snapshot => {
      const match = wantedMatcher(wanted);
      const catalogue = stored.catalogue.filter(match.item);
      const items = new Set(catalogue.map((i) => i.isbn13 ?? `sku:${i.sku}`));
      const customers = stored.customers.filter(match.customer);
      const people = new Set(customers.map((c) => c.source_id));
      return {
        catalogue,
        customers,
        inventory: stored.inventory.filter((row) => items.has(row.item)),
        store_credit: stored.store_credit.filter((row) => people.has(row.customer) || match.named(row.customer)),
      };
    };
    const books = `,SHARED,A,1.00\nISBN ${BOOK_C},,B,1.00\n${BOOK_D},,C,1.00\n,S-5,D,1.00\n`;
    const files = {
      catalogue: { data: `ISBN,SKU,Title,Price\n${books}` },
      inventory: { data: "ISBN,SKU,Qty,Location\n,S-5,3,MAIN\n,SHARED,1,MAIN\n" },
      customers: { data: "Customer ID,Card Code,Name\nu1,CARD-2,Rowan Vale\n" },
      store_credit: { data: "Card Code,Balance\nCARD-3,7.00\n" },
    };
    let narrowed!: Snapshot;
    const some = await planImport({ files, existing: (wanted) => (narrowed = narrow(wanted)) });
    const all = await planImport({ files, existing: stored });
    expect(narrowed.catalogue).toHaveLength(5);
    expect(narrowed.customers.map((c) => c.source_id)).toEqual(["u1", "u2", "u3"]);
    for (const part of ["operations", "unchanged", "blocked", "findings"] as const) {
      expect(some[part], part).toEqual(all[part]);
    }
  });

  it("refuses a damaged snapshot instead of planning against it", () => {
    const item = { isbn13: BOOK_A, title: "A", price_cents: 100 };
    for (const damaged of [
      { stock: [] },
      { store_credit: [{ customer: "C-1", balance_cents: 1.5 }] },
      { catalogue: [{ ...item, isbn13: "978-0000000019" }] },
      { catalogue: [{ ...item, isbn13: null }] },
      { catalogue: [{ ...item, tax_class: "bogus" }] },
      { catalogue: [item, item] },
    ]) {
      expect(() => parseSnapshot(damaged), JSON.stringify(damaged)).toThrow(TypeError);
    }
  });
});

describe("applying a plan", () => {
  const books = [BOOK_A, BOOK_B, BOOK_C, BOOK_D, BOOK_E].map((isbn) => `${isbn},T,1.00`).join("\n");
  const many = () =>
    plan({ catalogue: `ISBN,Title,Price\n${books}\n`, customers: CUSTOMERS }, undefined, { batch_size: 2 });
  const refused = (code: string) => ({ name: "ApplyRefused", code });

  it("writes in bounded batches with stable keys", async () => {
    const p = await many();
    const store = new MemoryStore();
    expect(await apply(p, store)).toEqual({ batches_written: 4, batches_skipped: 0, operations_written: 6 });
    expect(store.batches.map((b) => [b.idempotency_key, b.entity, b.operations.length])).toEqual([
      [`${p.plan_id}:0`, "catalogue", 2],
      [`${p.plan_id}:1`, "catalogue", 2],
      [`${p.plan_id}:2`, "catalogue", 1],
      [`${p.plan_id}:3`, "customers", 1],
    ]);
  });

  it("resumes an interrupted apply, and writes nothing when a finished one is repeated", async () => {
    const p = await many();
    const store = new MemoryStore();
    store.failAfter = 2;
    await expect(apply(p, store)).rejects.toThrow("write failed");
    store.failAfter = Infinity;
    expect(await apply(p, store)).toMatchObject({ batches_written: 2, batches_skipped: 2 });
    expect(store.snapshot.catalogue).toHaveLength(5);
    expect(await apply(p, store)).toEqual({ batches_written: 0, batches_skipped: 4, operations_written: 0 });
  });

  it("refuses a wrong confirmation, an altered plan and data that has changed", async () => {
    const p = await many();
    const store = new MemoryStore();
    await expect(applyPlan(p, store, { confirm_plan_id: "nope" })).rejects.toMatchObject(refused("confirm_mismatch"));
    const altered = structuredClone(p);
    (altered.operations[0]!.after as { price_cents: number }).price_cents = 1;
    await expect(apply(altered, store)).rejects.toMatchObject(refused("plan_altered"));
    const moved = new MemoryStore({ ...emptySnapshot(), store_credit: [{ customer: "C-7", balance_cents: 1 }] });
    await expect(apply(p, moved)).rejects.toMatchObject(refused("snapshot_changed"));
    store.failAfter = 2;
    await expect(apply(p, store)).rejects.toThrow("write failed");
    store.failAfter = Infinity;
    store.snapshot.catalogue[0]!.price_cents = 999;
    await expect(apply(p, store)).rejects.toMatchObject(refused("snapshot_changed"));
    expect(store.batches).toHaveLength(2);
    expect(moved.batches).toEqual([]);
  });

  it("skips bad rows only when told to, and never skips a whole bad file", async () => {
    const p = await plan({ catalogue: `${CATALOGUE}bad,,x,\n` });
    const store = new MemoryStore();
    await expect(apply(p, store)).rejects.toMatchObject(refused("row_errors"));
    await expect(apply({ ...p, error_count: 0, findings: [] }, store)).rejects.toMatchObject(refused("row_errors"));
    expect(await apply(p, store, true)).toMatchObject({ operations_written: 1 });
    const fatal = await plan({ catalogue: `${CATALOGUE}"${BOOK_B},B,1.00,\n` });
    await expect(apply(fatal, new MemoryStore(), true)).rejects.toMatchObject(refused("file_errors"));
  });

  it("refuses a plan with error_count above zero even when blocked is empty", async () => {
    const base = await plan({ catalogue: CATALOGUE });
    const withErrors = { ...base, error_count: 1 };
    withErrors.plan_id = await planId(withErrors);
    await expect(apply(withErrors, new MemoryStore())).rejects.toMatchObject(refused("row_errors"));
  });
});
