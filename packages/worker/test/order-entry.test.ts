import type { CatalogueRecord } from "@endpaper/migration";
import { describe, expect, it } from "vitest";
import { putItem } from "../src/catalogue/items.ts";
import { writeSetting } from "../src/db/store.ts";
import { lookupIsbn, parseIsbnList, prepareOrderForm, previewOrder } from "../src/edi/order-entry.ts";
import { createPartner } from "../src/edi/partners.ts";
import { testTenant } from "./support/tenant.ts";

const [A, B, C] = ["9780000000002", "9780000000019", "9780000000026"];
const lines = (text: string) => parseIsbnList(text).lines;
const refused = (line: string) => {
  const { lines: read, problems } = parseIsbnList(line);
  expect(read, line).toEqual([]);
  expect(problems, line).toEqual([{ text: line, message: expect.any(String) }]);
  return problems[0]!.message;
};

describe("a pasted list", () => {
  it.each([
    [B, 1], [`${B}, 3`, 3], [`${B};3`, 3], [`${B}\t3`, 3], [`${B} 3`, 3], [`${B} x3`, 3], [`${B} x 3`, 3], [`"${B}","3"`, 3],
    [`${B},`, 1], [`${B} 3,`, 3], ["978-0-00-000001-9, 3", 3], ["978 0 00 000001 9", 1], ["978 0 00 000001 9 4", 4], ["0-00-000001-9 2", 2],
    [`${B} 12`, 12], [`${B} 999999`, 999_999], ["978000000001951700", 1],
  ])("reads %j", (line, qty) => {
    expect(parseIsbnList(line)).toEqual({ lines: [{ isbn13: B, qty }], problems: [], merged: [] });
  });

  it("skips blank lines and a heading, with either line ending", () => {
    expect(lines(`ISBN, Copies\r\n\r\n${A}, 2\r\n   \n${B}\n`)).toEqual([{ isbn13: A, qty: 2 }, { isbn13: B, qty: 1 }]);
    for (const heading of ["ISBN13, Qty", '"ISBN-13"\t"Copies"', "EAN13;Qty", "ISBN 10 Qty"]) expect(parseIsbnList(`${heading}\n${A}`), heading).toMatchObject({ lines: [{ isbn13: A }], problems: [] });
    expect(refused(`ISBN13 ${B}`)).toBe("This is not a valid ISBN.");
    // Text that is not a heading is never dropped, on its own or above good lines.
    for (const line of ["The Great Gatsby", "ISBN13, 3", "Eanes"]) expect(refused(line)).toBeTruthy();
    expect(parseIsbnList(`Titles\n${A}`)).toMatchObject({ lines: [{ isbn13: A }], problems: [{ text: "Titles" }] });
    expect(refused("not a heading 1")).toBe("This is not a valid ISBN.");
    expect(parseIsbnList(`${A}\nTitles`).problems).toHaveLength(1);
  });

  it.each([
    "9780000000003", "9780000000003, 2", "978 0 00 000001 8 2", `${B} 51700, 2`, `${B}, 1,000`, `${B},,5`, `${B}, 2, A Title`,
    `${B}, 0`, `${B}, -1`, `${B}, 1.5`, `${B}, 1000000`, `${B} 0`, `${B} two`, `${B} 2 3`,
    // A 978 number cut short must not become an ISBN-10 and a count.
    "978 0 306 40615 8",
  ])("refuses %j", (line) => { refused(line); });

  it("does not take a price add-on for a quantity", () => {
    expect(refused(`${B} 51700`)).toContain("comma");
    expect(lines(`${B}, 51700`)).toEqual([{ isbn13: B, qty: 51_700 }]);
  });

  it("adds up repeats and says so", () => {
    expect(parseIsbnList(`${A}, 2\n${B}\n978-0-00-000000-2, 3`)).toEqual({
      lines: [{ isbn13: A, qty: 5 }, { isbn13: B, qty: 1 }], problems: [], merged: [{ isbn13: A, qty: 5 }],
    });
    const over = parseIsbnList(`${A}, 999999\n${A}`);
    expect(over.lines).toEqual([{ isbn13: A, qty: 999_999 }]);
    expect(over.problems).toEqual([{ text: A, message: expect.stringContaining("999999") }]);
  });
});

async function setup() {
  const ctx = testTenant();
  writeSetting(ctx, "setup.profile", { store_name: "Northern Leaf Books", san: "1000012", timezone: "America/Halifax" });
  const partner = await createPartner(ctx, { name: "Maple Book Distribution", san: "2000024", distributor_id: "raincoast", environment: "sandbox", transport: { kind: "manual" } });
  const add = (isbn13: string, over: Partial<CatalogueRecord> = {}) => ctx.sql.tx(() => putItem(ctx.sql, isbn13, {
    isbn13, sku: null, title: "A Quiet Harbour", contributors: ["A. Writer"], publisher: "Raincoast Books", format: null,
    product_type: null, price_cents: 2495, tax_class: "book", publication_date: null, ...over,
  }));
  add(A!);
  add(B!, { title: "Salt Marsh", publisher: "Northern Leaf Press", price_cents: 0 });
  return { ctx, partner };
}

describe("looking up a title", () => {
  it("joins the catalogue, the directory and this store's suppliers, without guessing", async () => {
    const { ctx, partner } = await setup();
    expect(lookupIsbn(ctx, A!)).toEqual({
      isbn13: A, in_catalogue: true, title: "A Quiet Harbour", contributors: ["A. Writer"], publisher: "Raincoast Books",
      price_cents: 2495, on_hand: null, distributor: { id: "raincoast", name: "Raincoast Books" }, partner_ids: [partner.id],
    });
    expect(lookupIsbn(ctx, B!)).toMatchObject({ in_catalogue: true, distributor: null, partner_ids: [] });
    expect(lookupIsbn(ctx, C!)).toMatchObject({ in_catalogue: false, title: null, price_cents: null, distributor: null });
  });

  it("previews a list without writing, with no Canadian price on a US order", async () => {
    const { ctx } = await setup();
    const preview = previewOrder(ctx, { text: `${A}, 2\nbad 1` });
    expect(preview).toMatchObject({ lines: [{ isbn13: A, qty: 2, title: "A Quiet Harbour", price_cents: 2495 }], problems: [{ text: "bad 1" }], merged: [] });
    expect(previewOrder(ctx, { text: A, currency: "USD" }).lines[0]!.price_cents).toBeNull();
    expect(() => previewOrder(ctx, {})).toThrow(expect.objectContaining({ status: 422 }));
    expect(ctx.sql.all("SELECT id FROM orders WHERE id < ? LIMIT 1", "~")).toEqual([]);
  });
});

describe("preparing the order form", () => {
  it("adds titles to unused rows, fills blanks and keeps what was typed", async () => {
    const { ctx, partner } = await setup();
    const out = prepareOrderForm(ctx, {
      step: "check", partner_id: "", currency: "CAD",
      "lines.0.isbn13": "978-0-00-000000-2", "lines.0.qty": "1", "lines.0.description": "My title", "lines.0.unit_price": "10.00",
      "lines.1.isbn13": "", "lines.1.price_basis": "SR", "lines.2.description": "half typed",
      paste: `${A}, 2\n${B}\n${C}\nnonsense 1`,
    });
    expect(out.values).toMatchObject({
      "lines.0.isbn13": "978-0-00-000000-2", "lines.0.qty": "3", "lines.0.description": "My title", "lines.0.unit_price": "10.00",
      "lines.1.isbn13": B, "lines.1.qty": "1", "lines.1.description": "Salt Marsh", "lines.2.description": "half typed",
      "lines.3.isbn13": C, "lines.3.price_basis": "SR", paste: "nonsense 1", partner_id: partner.id,
    });
    expect(out.errors).toEqual({
      paste: expect.stringContaining("nonsense 1"),
      "lines.1.unit_price": "Your catalogue has no price for this title. Enter the price.",
      "lines.3.unit_price": "Not in your catalogue. Enter the price.",
    });
    expect(out.notes.join(" ")).toMatch(/Added 2 titles.*Raincoast Books \(1 title\).*Supplier set to Maple Book Distribution/);
  });

  it("never fills a net or US price, nor the copies of a typed row", async () => {
    const { ctx } = await setup();
    const net = prepareOrderForm(ctx, { step: "check", "lines.0.isbn13": A!, "lines.0.price_basis": "NT" });
    expect(net.values["lines.0.unit_price"]).toBeUndefined();
    expect(net.values["lines.0.qty"]).toBeUndefined();
    expect(net.errors["lines.0.unit_price"]).toContain("net price");
    const usd = prepareOrderForm(ctx, { currency: "USD", paste: A! });
    expect(usd.values["lines.0.unit_price"]).toBeUndefined();
    expect(usd.errors["lines.0.unit_price"]).toContain("Canadian dollars");
    expect(prepareOrderForm(ctx, { paste: A! }).values["lines.0.unit_price"]).toBe("24.95");
  });

  it("keeps a chosen supplier, chooses only when checking, and merges with totals", async () => {
    const { ctx } = await setup();
    expect(prepareOrderForm(ctx, { step: "check", partner_id: "tp_mine", paste: A! }).values.partner_id).toBe("tp_mine");
    const saving = prepareOrderForm(ctx, { paste: `${A}\n${A}, 4` });
    expect(saving.values.partner_id).toBeUndefined();
    expect(saving.notes.join(" ")).toContain(`${A} (5 copies)`);
  });

  it("leaves the pasted copies in the box when the typed ones cannot be added to", async () => {
    const { ctx } = await setup();
    const out = prepareOrderForm(ctx, { "lines.0.isbn13": A!, "lines.0.qty": "lots", paste: `${A}, 2` });
    expect(out.values).toMatchObject({ "lines.0.qty": "lots", paste: `${A}, 2` });
    expect(out.errors.paste).toContain("line 1");
  });

  it("adds nothing from a list with more titles than an order holds", async () => {
    const { ctx } = await setup();
    const isbn = (n: number) => {
      const core = `978100${String(n).padStart(6, "0")}`;
      return core + ((10 - ([...core].reduce((sum, d, i) => sum + Number(d) * (i % 2 ? 3 : 1), 0) % 10)) % 10);
    };
    const paste = Array.from({ length: 2001 }, (_, n) => isbn(n)).join("\n");
    const out = prepareOrderForm(ctx, { paste });
    expect(out.errors).toEqual({ paste: expect.stringContaining("2000") });
    expect(out.values).toEqual({ paste });
  });
});
