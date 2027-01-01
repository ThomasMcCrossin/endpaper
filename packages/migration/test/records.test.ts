import { describe, expect, it } from "vitest";
import { parseDate, parseFile, parseIdentifier, parseMoney, parseQuantity, type ImportKind } from "../src/index.ts";
import { BOOK_A, BOOK_B, fixtureFiles } from "./helpers.ts";

const parse = <K extends ImportKind>(kind: K, data: string) => parseFile(kind, { data });
/** The value read, or the code it was refused with. */
const read = (result: ReturnType<typeof parseMoney | typeof parseIdentifier | typeof parseDate>) =>
  result.ok ? result.value : result.code;

describe("reading records", () => {
  it.each(["bookmanager", "wordstock", "generic"] as const)("reads the %s files without errors", (profile) => {
    for (const [kind, input] of Object.entries(fixtureFiles(profile))) {
      const file = parseFile(kind as ImportKind, input, { profile });
      expect(file.findings.filter((f) => f.severity === "error"), kind).toEqual([]);
      expect(file.rows.length, kind).toBeGreaterThan(0);
      expect(file.rows.length, kind).toBe(file.row_count);
    }
  });

  it("matches column names loosely and stops on a missing or ambiguous column", () => {
    const loose = parse("catalogue", ` I.S.B.N ,TÍTLE,list_price,Colour\n${BOOK_A},A,1.00,red\n`);
    expect(loose.rows.map((r) => [r.record.isbn13, r.record.title, r.record.price_cents])).toEqual([[BOOK_A, "A", 100]]);
    expect(loose.unmapped).toEqual(["Colour"]);
    const missing = parse("catalogue", `ISBN,Title\n${BOOK_A},A\n`);
    expect(missing.findings).toMatchObject([{ code: "missing_column", fatal: true }]);
    expect(missing.rows).toEqual([]);
    const twice = `ISBN,Title,Price,List Price\n${BOOK_A},A,1.00,2.00\n`;
    const ambiguous = parse("catalogue", twice);
    expect(ambiguous.findings).toMatchObject([{ code: "duplicate_column", fatal: true }]);
    expect(ambiguous.rows).toEqual([]);
    const chosen = parseFile("catalogue", { data: twice, mapping: { price: "list price" } });
    expect(chosen.rows[0]!.record.price_cents).toBe(200);
  });

  it("reads common money formats to the exact cent and refuses the rest", () => {
    expect(read(parseMoney("1,234.56", "en-CA"))).toBe(123456);
    expect(read(parseMoney("1\u00a0234,56 $", "fr-CA"))).toBe(123456);
    expect(read(parseMoney("$1,234", "en-CA"))).toBe(123400);
    expect(read(parseMoney("12,50"))).toBe(1250);
    expect(read(parseMoney(".99"))).toBe(99);
    expect(read(parseMoney("(3.00)"))).toBe(-300);
    expect(read(parseMoney("-$3"))).toBe(-300);
    expect(read(parseMoney("1,234"))).toBe("ambiguous_number");
    expect(read(parseMoney("1.234"))).toBe("too_many_decimals");
    for (const text of ["1.234,56", "--5", "(-5)", "-$-5", "(5", "$$5", ""]) {
      expect(read(parseMoney(text)), text).toBe("not_a_number");
    }
    expect(read(parseMoney("12,34.00", "en-CA"))).toBe("not_a_number");
    expect(read(parseMoney("99999999999999999"))).toBe("number_too_large");
  });

  it("takes only whole quantities", () => {
    expect(read(parseQuantity("-2"))).toBe(-2);
    expect(read(parseQuantity("3.00"))).toBe(3);
    expect(read(parseQuantity("1.5"))).toBe("not_a_whole_number");
    expect(read(parseQuantity("$3"))).toBe("not_a_whole_number");
    expect(read(parseQuantity("5 CAD"))).toBe("not_a_whole_number");
    expect(read(parseQuantity("1,000"))).toBe("ambiguous_number");
  });

  it("accepts trailing zeros beyond two decimals on a whole quantity", () => {
    expect(read(parseQuantity("3.000"))).toBe(3);
  });

  it("reads ISBNs in their usual forms and keeps other codes as SKUs", () => {
    const book = { isbn13: BOOK_A, sku: null };
    const forms = ["0000000019", `ISBN ${BOOK_A}`, `ISBN-13: ${BOOK_A}`, `="${BOOK_A}"`, "978\u20130000000019"];
    for (const text of forms) {
      expect(read(parseIdentifier(text)), text).toEqual(book);
    }
    // A UPC, printed music (979-0) and shop codes that only look numeric.
    for (const sku of ["000000001905", "9790000000001", "12E45", "NLB-9"]) {
      expect(read(parseIdentifier(sku)), sku).toEqual({ isbn13: null, sku });
    }
    const file = parse("inventory", `SKU,Qty\n${BOOK_A},1\n`);
    expect(file.rows[0]!.record).toMatchObject(book);
  });

  it("never reads a run of zeros as an ISBN", () => {
    for (const zeros of ["000000000", "0000000000"]) {
      const beside = parse("inventory", `ISBN,SKU,Qty\n${zeros},S-1,4\n`);
      expect(beside.rows.map((r) => r.record), zeros).toMatchObject([{ isbn13: null, sku: "S-1" }]);
      expect(beside.findings.map((f) => f.code), zeros).toEqual(["not_an_isbn"]);
      const alone = parse("inventory", `ISBN,Qty\n${zeros},4\n`);
      expect(alone.rows.map((r) => r.record), zeros).toMatchObject([{ isbn13: null, sku: zeros }]);
    }
  });

  it("never repairs an identifier a spreadsheet damaged", () => {
    expect(read(parseIdentifier("9.78E+12"))).toBe("scientific_notation");
    expect(read(parseIdentifier("000000019"))).toBe("isbn_lost_leading_zero");
    expect(read(parseIdentifier("9780000000019.0"))).toBe("isbn_as_decimal");
    expect(read(parseIdentifier("9780000000018"))).toBe("isbn_checksum");
    expect(parse("inventory", "SKU,Qty\n9.78E+12,1\n").rejected[0]!.codes).toEqual(["scientific_notation"]);
  });

  it("warns when a barcode lost its first zero, unless the row has an ISBN to scan", () => {
    const warned = (header: string, codes: string) => parse("catalogue", `${header},Title,Price,Format\n${codes},Mug,15.00,Paperback\n`)
      .findings.map((finding) => finding.code).filter((code) => code !== "tax_needs_review");
    expect(warned("SKU", "12345678905")).toEqual(["barcode_lost_leading_zero"]);
    expect(warned("ISBN", "12345678905")).toEqual(["barcode_lost_leading_zero"]);
    // A whole barcode, 11 digits that are no barcode, and a book's house number.
    expect([...warned("SKU", "012345678905"), ...warned("SKU", "12345678901"), ...warned("ISBN,SKU", `${BOOK_A},12345678905`)]).toEqual([]);
  });

  it("refuses an ambiguous date and treats a partial one as no date", () => {
    expect(read(parseDate("03/04/2025"))).toBe("date_ambiguous");
    expect(read(parseDate("03/04/2025", "mdy"))).toBe("2025-03-04");
    expect(read(parseDate("03/04/2025", "dmy"))).toBe("2025-04-03");
    expect(read(parseDate("13/04/2025"))).toBe("2025-04-13");
    expect(read(parseDate("2025-02-29"))).toBe("date_invalid");
    for (const partial of ["2019", "03/2019", "March 2019", "2019-00-00"]) {
      const file = parse("catalogue", `ISBN,Title,Price,Pub Date\n${BOOK_A},A,1.00,${partial}\n`);
      expect(file.rows.map((r) => r.record.publication_date), partial).toEqual([null]);
    }
  });

  it("records marketing consent only from a clear yes", () => {
    const consent = (answer: string) =>
      parse("customers", `ID,Name,Newsletter\nC-1,A B,${answer}\n`).rows[0]!.record.marketing_consent;
    for (const yes of ["yes", "Y", "TRUE", "1", "Oui"]) expect(consent(yes), yes).toBe(true);
    for (const other of ["", "no", "maybe", "subscribed", "x"]) expect(consent(other), other).toBe(false);
  });

  it("sends an unclear tax class to review", () => {
    const file = parse("catalogue", `ISBN,Title,Price,Format\n${BOOK_A},A,1.00,Paperback\n${BOOK_B},B,1.00,\n`);
    expect(file.rows.map((r) => r.record.tax_class)).toEqual(["book", "needs_review"]);
    expect(file.findings).toMatchObject([{ code: "tax_needs_review", line: 3 }]);
  });

  it("refuses a negative price or cost, and negative, over-precise or blank credit", () => {
    expect(parse("catalogue", `ISBN,Title,Price\n${BOOK_A},A,-1.00\n`).rejected[0]!.codes).toEqual(["negative_amount"]);
    expect(parse("inventory", `ISBN,Qty,Cost\n${BOOK_A},1,-1.00\n`).rejected[0]!.codes).toEqual(["negative_amount"]);
    const credit = parse("store_credit", "Customer ID,Balance\nC-1,-5.00\nC-2,1.005\nC-3,\n");
    expect(credit.rows).toEqual([]);
    expect(credit.rejected.map((r) => r.codes)).toEqual([["negative_amount"], ["too_many_decimals"], ["balance_missing"]]);
  });

  it("warns about a price of zero, which many systems export for a missing one", () => {
    const file = parse("catalogue", `ISBN,Title,Price,Format\n${BOOK_A},A,0.00,Paperback\n${BOOK_B},B,0.01,Paperback\n`);
    expect(file.rows.map((row) => row.record.price_cents)).toEqual([0, 1]);
    expect(file.findings).toMatchObject([{ severity: "warning", code: "price_zero", line: 2 }]);
  });

  it("totals stock from every source row, even rejected ones, and counts what it cannot add", () => {
    const rows = [`9.78E+12,5,2.00`, `${BOOK_A},3,1.50`, `${BOOK_B},2,`, `${BOOK_B},lots,1.00`];
    const file = parse("inventory", `ISBN,Qty,Cost\n${rows.join("\n")}\n${BOOK_A},9000000000,9000000000.00\n`);
    expect(file.totals).toEqual({
      units_on_hand: 10,
      stock_value_cents: 1450,
      rows_without_cost: 1,
      store_credit_cents: 0,
      rows_not_counted: 2,
    });
  });

  it("keeps store credit from a row rejected for another reason in the total", () => {
    const file = parse("store_credit", "Customer ID,Balance\n,15.00\nC-1,10.00\n");
    expect(file.rejected).toHaveLength(1);
    expect(file.totals.store_credit_cents).toBe(2500);
  });

  it("leaves an overflowing store credit sum out of the total", () => {
    const file = parse("store_credit", "Customer ID,Balance\nC-1,90071992547409.90\nC-2,1.00\n");
    expect(file.totals.store_credit_cents).toBe(9007199254740990);
  });

  it("counts store credit rows whose balance cannot be added", () => {
    const file = parse("store_credit", "Customer ID,Balance\nC-1,not-money\nC-2,5.00\n");
    expect(file.totals).toMatchObject({ store_credit_cents: 500, rows_not_counted: 1 });
  });

  it("rejects a store credit row with neither customer id nor card code", () => {
    const file = parse("store_credit", "Customer ID,Card Code,Balance\n,,10.00\n");
    expect(file.rows).toEqual([]);
    expect(file.rejected[0]!.codes).toEqual(["customer_missing"]);
  });

  it("accepts a store credit row with a zero balance", () => {
    const file = parse("store_credit", "Customer ID,Balance\nC-1,0.00\n");
    expect(file.rows.map((row) => row.record.balance_cents)).toEqual([0]);
    expect(file.rejected).toEqual([]);
  });
});
