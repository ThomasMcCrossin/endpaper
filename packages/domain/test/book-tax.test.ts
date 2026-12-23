import { describe, expect, it } from "vitest";
import { classifyBookTax, type BookTaxClass, type BookTaxInput, type BookTaxReason } from "../src/book-tax.ts";

const isbn = "978-0-306-40615-7";

describe("book tax class", () => {
  it("classes a printed book with a valid ISBN as a book", () => {
    const book = { tax_class: "book", reason: "printed_book" };

    expect(classifyBookTax({ format: "Hardcover", isbn })).toEqual(book);
    expect(classifyBookTax({ product_type: "paperback", isbn: "0-8044-2957-X" })).toEqual(book);
    expect(classifyBookTax({ format: "trade_paperback", product_type: "Book", isbn: "979-1-0000-0000-8" }))
      .toEqual(book);
  });

  it.each<[string, BookTaxClass, BookTaxReason]>([
    ["gift card", "zero", "gift_card"],
    ["journal", "standard", "blank_or_write_in"],
    ["calendar", "standard", "calendar_or_planner"],
    ["puzzle", "standard", "non_book_merchandise"],
    ["e-book", "needs_review", "digital_format"],
    ["colouring book", "needs_review", "activity_book"],
    ["audiobook", "needs_review", "physical_audiobook"],
    ["magazine", "needs_review", "magazine_or_periodical"],
    ["comic", "needs_review", "comic"],
    ["newspaper", "needs_review", "newspaper"],
    ["sheet music", "needs_review", "sheet_music"],
    ["atlas", "needs_review", "map_or_atlas"],
    ["bundle", "needs_review", "bundle_or_kit"],
  ])("does not class a %s as a book, even with a paperback format and ISBN", (product_type, tax_class, reason) => {
    expect(classifyBookTax({ format: "paperback", product_type, isbn })).toEqual({ tax_class, reason });
  });

  it("recognises the common abbreviations for paperback and hardcover", () => {
    for (const format of ["PB", "HC", "HB", "TP", "TPB", "MMB", "MMPB", "Trade Paper", "Mass Market"]) {
      expect(classifyBookTax({ format, isbn }).tax_class, format).toBe("book");
    }
  });

  it.each<[string, BookTaxInput, BookTaxReason]>([
    ["no ISBN", { format: "paperback", isbn: "  " }, "missing_isbn"],
    ["an unknown format", { format: "bookmark", product_type: "hardcover", isbn }, "unrecognized_format"],
    ["an odd product type", { format: "paperback", product_type: "wall-planner", isbn }, "unrecognized_product_type"],
    ["only an ISBN", { isbn }, "format_unknown"],
    ["only the word book", { product_type: "book" }, "format_unknown"],
    ["nothing", {}, "unrecognized_item"],
  ])("sends an item with %s to review", (_facts, input, reason) => {
    expect(classifyBookTax(input)).toEqual({ tax_class: "needs_review", reason });
  });

  it("does not accept a number that fails the ISBN rules", () => {
    const wrong = [
      "978-0-306-40615-8", // bad check digit
      "0-306-40615-3", // bad ten-digit check digit
      "4006381333931", // a valid barcode, but not a book prefix
      "979-0-0000-0001-8", // printed music prefix
    ];
    for (const value of wrong) {
      expect(classifyBookTax({ format: "paperback", isbn: value }), value).toEqual({
        tax_class: "needs_review",
        reason: "invalid_isbn",
      });
    }
  });
});
