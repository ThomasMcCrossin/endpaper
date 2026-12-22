import { describe, expect, it } from "vitest";
import {
  classifyBookTax,
  isValidIsbn,
  type BookTaxClass,
  type BookTaxInput,
  type BookTaxReason,
} from "../src/book-tax.ts";

const ISBN13 = "978-0-306-40615-7";
const ISBN10 = "0306406152";
const ISBN10_X = "0-8044-2957-X";

describe("isValidIsbn", () => {
  it.each([
    ["978-0-306-40615-7", true],
    ["9780306406157", true],
    ["0306406152", true],
    ["0-8044-2957-X", true],
    ["979-1-0000-0000-8", true],
    ["0-306-40615-3", false],
    ["978-0-306-40615-8", false],
    ["9790260000438", false],
    ["9790000000018", false],
    ["979-0-0000-0001-8", false],
    ["9791000000008", true],
    ["9798000000007", true],
    ["0-8044-2957-1", false],
    ["978030640615", false],
    ["97803064061571", false],
    ["978-0-306-40615-A", false],
    ["", false],
  ])("%s -> %s", (value, expected) => {
    expect(isValidIsbn(value)).toBe(expected);
  });
});

describe("classifyBookTax", () => {
  type Case = [string, BookTaxInput, BookTaxClass, BookTaxReason];
  const cases: Case[] = [
    // 1. gift cards / certificates
    ["gift card product", { product_type: "Gift Card" }, "zero", "gift_card"],
    ["gift certificate format", { format: "GIFT__CERTIFICATE" }, "zero", "gift_card"],
    [
      "gift card over printed book",
      { format: "paperback", product_type: "gift card", isbn: ISBN13 },
      "zero",
      "gift_card",
    ],

    // digital formats: provinces differ
    ["ebook", { format: "E-Book", isbn: ISBN13 }, "needs_review", "digital_format"],
    ["ebook no hyphen", { format: "ebook" }, "needs_review", "digital_format"],
    ["epub product", { product_type: "ePub" }, "needs_review", "digital_format"],
    ["pdf", { format: "PDF" }, "needs_review", "digital_format"],
    ["digital", { product_type: "digital" }, "needs_review", "digital_format"],
    ["kindle", { format: "kindle" }, "needs_review", "digital_format"],
    ["downloadable audio", { format: "downloadable_audio" }, "needs_review", "digital_format"],
    ["digital audiobook", { product_type: "digital-audiobook" }, "needs_review", "digital_format"],
    ["e-book from underscores", { format: "E___Book" }, "needs_review", "digital_format"],

    // 2. non-qualifying: blank / write-in
    [
      "paperback journal contradiction",
      { format: "paperback", product_type: "journal", isbn: ISBN13 },
      "standard",
      "blank_or_write_in",
    ],
    ["notebook does not match book", { product_type: "Notebook" }, "standard", "blank_or_write_in"],
    ["blank journal", { format: "blank-journal" }, "standard", "blank_or_write_in"],
    ["sketchbook", { format: "sketchbook" }, "standard", "blank_or_write_in"],
    ["diary", { format: "diary" }, "standard", "blank_or_write_in"],
    ["address book normalized", { format: "Address  Book" }, "standard", "blank_or_write_in"],

    // 2. non-qualifying: calendar / planner
    [
      "paperback colouring book",
      { format: "paperback", product_type: "colouring book", isbn: ISBN13 },
      "needs_review",
      "activity_book",
    ],
    ["calendar", { product_type: "Calendar" }, "standard", "calendar_or_planner"],
    ["planner with isbn", { format: "planner", isbn: ISBN13 }, "standard", "calendar_or_planner"],
    ["agenda", { format: "agenda" }, "standard", "calendar_or_planner"],

    // activity books: provinces differ
    ["colouring book", { format: "colouring-book", isbn: ISBN13 }, "needs_review", "activity_book"],
    ["coloring book", { format: "coloring_book" }, "needs_review", "activity_book"],
    ["sticker book", { format: "sticker-book" }, "needs_review", "activity_book"],
    ["cut-out book", { format: "cut-out-book" }, "needs_review", "activity_book"],
    ["press-out", { format: "press-out" }, "needs_review", "activity_book"],
    ["scrapbook", { product_type: "scrapbook" }, "standard", "blank_or_write_in"],
    ["album", { format: "album" }, "standard", "blank_or_write_in"],
    ["colouring book spaced hyphen", { format: "colouring - book" }, "needs_review", "activity_book"],

    // 2. non-qualifying: merchandise
    ["puzzle", { product_type: "Puzzle" }, "standard", "non_book_merchandise"],
    ["jigsaw puzzle", { format: "jigsaw-puzzle" }, "standard", "non_book_merchandise"],
    ["game", { product_type: "game" }, "standard", "non_book_merchandise"],
    ["board game", { format: "Board  Game" }, "standard", "non_book_merchandise"],
    ["toy", { product_type: "toy" }, "standard", "non_book_merchandise"],
    ["giftware", { format: "giftware" }, "standard", "non_book_merchandise"],
    ["gift", { product_type: "gift" }, "standard", "non_book_merchandise"],
    ["stationery", { format: "stationery" }, "standard", "non_book_merchandise"],
    ["greeting card", { product_type: "greeting-card" }, "standard", "non_book_merchandise"],
    ["card", { format: "card" }, "standard", "non_book_merchandise"],
    ["tote", { product_type: "tote" }, "standard", "non_book_merchandise"],
    ["tote bag", { format: "tote-bag" }, "standard", "non_book_merchandise"],
    ["mug", { product_type: "mug" }, "standard", "non_book_merchandise"],
    ["apparel", { format: "apparel" }, "standard", "non_book_merchandise"],
    ["plush", { product_type: "plush" }, "standard", "non_book_merchandise"],
    ["candle", { format: "candle" }, "standard", "non_book_merchandise"],

    // 3. needs review: physical audiobooks, periodicals, services, bundles
    [
      "audiobook",
      { format: "audiobook", isbn: ISBN13 },
      "needs_review",
      "physical_audiobook",
    ],
    [
      "paperback + audiobook contradiction",
      { format: "paperback", product_type: "audiobook", isbn: ISBN13 },
      "needs_review",
      "physical_audiobook",
    ],
    ["audio-book", { format: "audio-book" }, "needs_review", "physical_audiobook"],
    ["audio-cd from run", { format: "audio---cd" }, "needs_review", "physical_audiobook"],
    ["cd-audiobook", { product_type: "cd-audiobook" }, "needs_review", "physical_audiobook"],
    ["mp3-cd", { format: "mp3-cd" }, "needs_review", "physical_audiobook"],
    ["magazine", { product_type: "magazine" }, "needs_review", "magazine_or_periodical"],
    ["periodical", { format: "periodical" }, "needs_review", "magazine_or_periodical"],
    ["comic", { product_type: "comic" }, "needs_review", "comic"],
    ["comic-book", { format: "comic-book" }, "needs_review", "comic"],
    ["newspaper", { product_type: "newspaper" }, "needs_review", "newspaper"],
    ["sheet music", { format: "sheet-music", isbn: ISBN13 }, "needs_review", "sheet_music"],
    ["map", { format: "map" }, "needs_review", "map_or_atlas"],
    ["atlas", { product_type: "atlas" }, "needs_review", "map_or_atlas"],
    ["bundle", { product_type: "bundle" }, "needs_review", "bundle_or_kit"],
    ["kit", { format: "kit" }, "needs_review", "bundle_or_kit"],
    [
      "boxed set with merchandise",
      { format: "boxed-set-with-merchandise" },
      "needs_review",
      "bundle_or_kit",
    ],
    ["book and toy", { product_type: "book-and-toy" }, "needs_review", "bundle_or_kit"],

    // 4. printed formats
    ["hardcover", { format: "Hardcover", isbn: ISBN13 }, "book", "printed_book"],
    ["hardback", { format: "hardback", isbn: ISBN10 }, "book", "printed_book"],
    [
      "paperback in product_type with X isbn",
      { product_type: "paperback", isbn: ISBN10_X },
      "book",
      "printed_book",
    ],
    [
      "trade paperback underscore",
      { format: "trade_paperback", isbn: ISBN13 },
      "book",
      "printed_book",
    ],
    [
      "mass market",
      { format: "mass market", isbn: ISBN13 },
      "book",
      "printed_book",
    ],
    [
      "mass market paperback",
      { format: "mass-market-paperback", isbn: ISBN13 },
      "book",
      "printed_book",
    ],
    ["softcover", { format: "softcover", isbn: ISBN13 }, "book", "printed_book"],
    ["board book", { format: "board-book", isbn: ISBN13 }, "book", "printed_book"],
    [
      "spiral bound",
      { format: "spiral-bound", isbn: ISBN13 },
      "book",
      "printed_book",
    ],
    [
      "library binding",
      { format: "library-binding", isbn: ISBN13 },
      "book",
      "printed_book",
    ],
    ["large print", { format: "large-print", isbn: ISBN13 }, "book", "printed_book"],
    [
      "leather bound",
      { format: "leather-bound", isbn: ISBN13 },
      "book",
      "printed_book",
    ],
    ["printed book", { format: "printed-book", isbn: ISBN13 }, "book", "printed_book"],
    ["print", { format: "print", isbn: ISBN13 }, "book", "printed_book"],
    ["boxed set", { format: "boxed-set", isbn: ISBN13 }, "book", "printed_book"],
    [
      "printed book missing isbn",
      { format: "paperback" },
      "needs_review",
      "missing_isbn",
    ],
    [
      "printed book blank isbn",
      { format: "paperback", isbn: "   " },
      "needs_review",
      "missing_isbn",
    ],
    [
      "printed book bad isbn",
      { format: "paperback", isbn: "978-0-306-40615-8" },
      "needs_review",
      "invalid_isbn",
    ],
    [
      "printed book bad isbn via product_type",
      { product_type: "hardcover", isbn: "not-an-isbn" },
      "needs_review",
      "invalid_isbn",
    ],
    [
      "printed book rejects 9790",
      { format: "paperback", isbn: "9790260000438" },
      "needs_review",
      "invalid_isbn",
    ],

    [
      "printed book with a correct 979-0 code",
      { format: "paperback", isbn: "979-0-0000-0001-8" },
      "needs_review",
      "invalid_isbn",
    ],

    // common abbreviations
    ...["Trade Paper", "TRADE PAPER", "PB", "pb", "HC", "TPB", "MMB", "Mass Market", "Hardcover", "Paperback"].map(
      (format): Case => [`abbreviation ${format}`, { format, isbn: ISBN13 }, "book", "printed_book"],
    ),
    ["abbreviation without isbn", { format: "PB" }, "needs_review", "missing_isbn"],
    ["abbreviated e-book", { format: "PB", product_type: "e-book", isbn: ISBN13 }, "needs_review", "digital_format"],
    [
      "abbreviated colouring book",
      { format: "PB", product_type: "colouring book", isbn: ISBN13 },
      "needs_review",
      "activity_book",
    ],
    [
      "abbreviated audiobook",
      { format: "HC", product_type: "audiobook", isbn: ISBN13 },
      "needs_review",
      "physical_audiobook",
    ],
    [
      "abbreviated magazine",
      { format: "TP", product_type: "magazine", isbn: ISBN13 },
      "needs_review",
      "magazine_or_periodical",
    ],

    // 5. generic book / bare ISBN
    ["generic book with isbn", { product_type: "book", isbn: ISBN13 }, "needs_review", "format_unknown"],
    ["generic books with isbn", { product_type: "Books", isbn: ISBN13 }, "needs_review", "format_unknown"],
    ["bare isbn", { isbn: ISBN13 }, "needs_review", "format_unknown"],
    ["generic book without isbn", { product_type: "book" }, "needs_review", "format_unknown"],
    ["generic book in format", { format: "books", isbn: ISBN13 }, "needs_review", "format_unknown"],

    // 6. unrecognised format and empty/unrecognised input
    [
      "unrecognised format over printed product_type",
      { format: "Unknown Format", product_type: "hardcover", isbn: ISBN13 },
      "needs_review",
      "unrecognized_format",
    ],
    ["unrecognised format alone", { format: "wombat" }, "needs_review", "unrecognized_format"],
    ["bookmark not book", { format: "Bookmark" }, "needs_review", "unrecognized_format"],
    [
      "unrecognised product_type over printed format",
      { format: "paperback", product_type: "wall-planner", isbn: ISBN13 },
      "needs_review",
      "unrecognized_product_type",
    ],
    [
      "generic book product_type with printed format",
      { format: "paperback", product_type: "book", isbn: ISBN13 },
      "book",
      "printed_book",
    ],
    ["unrecognised product_type", { product_type: "mystery-widget" }, "needs_review", "unrecognized_item"],
    ["empty input", {}, "needs_review", "unrecognized_item"],
    [
      "whitespace and nulls",
      { format: "  ", product_type: null, isbn: null },
      "needs_review",
      "unrecognized_item",
    ],
  ];

  it.each(cases)("%s", (_name, input, taxClass, reason) => {
    expect(classifyBookTax(input)).toEqual({ tax_class: taxClass, reason });
  });
});
