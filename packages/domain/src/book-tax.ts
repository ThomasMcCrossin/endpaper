export type BookTaxClass = "book" | "standard" | "zero" | "needs_review";

export interface BookTaxInput {
  isbn?: string | null;
  format?: string | null;
  product_type?: string | null;
}

export type BookTaxReason =
  | "gift_card"
  | "digital_format"
  | "blank_or_write_in"
  | "activity_book"
  | "calendar_or_planner"
  | "non_book_merchandise"
  | "physical_audiobook"
  | "magazine_or_periodical"
  | "comic"
  | "newspaper"
  | "sheet_music"
  | "map_or_atlas"
  | "bundle_or_kit"
  | "printed_book"
  | "missing_isbn"
  | "invalid_isbn"
  | "format_unknown"
  | "unrecognized_format"
  | "unrecognized_product_type"
  | "unrecognized_item";

export interface BookTaxResult {
  tax_class: BookTaxClass;
  reason: BookTaxReason;
}

const GIFT_TERMS: ReadonlySet<string> = new Set(["gift-card", "gift-certificate"]);

const DIGITAL_TERMS: ReadonlySet<string> = new Set([
  "ebook",
  "e-book",
  "epub",
  "pdf",
  "digital",
  "kindle",
  "downloadable-audio",
  "digital-audiobook",
]);

const BLANK_TERMS: ReadonlySet<string> = new Set([
  "journal",
  "blank-journal",
  "notebook",
  "sketchbook",
  "diary",
  "address-book",
  "scrapbook",
  "album",
]);

const CALENDAR_TERMS: ReadonlySet<string> = new Set(["calendar", "planner", "agenda"]);

const ACTIVITY_TERMS: ReadonlySet<string> = new Set([
  "colouring-book",
  "coloring-book",
  "sticker-book",
  "cut-out",
  "cut-out-book",
  "press-out",
  "press-out-book",
]);

const MERCHANDISE_TERMS: ReadonlySet<string> = new Set([
  "puzzle",
  "jigsaw-puzzle",
  "game",
  "board-game",
  "toy",
  "giftware",
  "gift",
  "stationery",
  "greeting-card",
  "card",
  "tote",
  "tote-bag",
  "mug",
  "apparel",
  "plush",
  "candle",
]);

const AUDIOBOOK_TERMS: ReadonlySet<string> = new Set([
  "audiobook",
  "audio-book",
  "audio-cd",
  "cd-audiobook",
  "mp3-cd",
]);

const PERIODICAL_TERMS: ReadonlySet<string> = new Set(["magazine", "periodical"]);

const COMIC_TERMS: ReadonlySet<string> = new Set(["comic", "comic-book"]);

const NEWSPAPER_TERMS: ReadonlySet<string> = new Set(["newspaper"]);

const SHEET_MUSIC_TERMS: ReadonlySet<string> = new Set(["sheet-music"]);

const MAP_TERMS: ReadonlySet<string> = new Set(["map", "atlas"]);

const BUNDLE_TERMS: ReadonlySet<string> = new Set([
  "bundle",
  "kit",
  "boxed-set-with-merchandise",
  "book-and-toy",
]);

const PRINTED_TERMS: ReadonlySet<string> = new Set([
  "hardcover",
  "hardback",
  "paperback",
  "softcover",
  "trade-paperback",
  "mass-market",
  "mass-market-paperback",
  "board-book",
  "spiral-bound",
  "library-binding",
  "large-print",
  "leather-bound",
  "printed-book",
  "print",
  "boxed-set",
  "trade-paper",
  "pb",
  "hc",
  "tpb",
  "mmb",
  "mmpb",
  "tp",
  "hb",
]);

const GENERIC_BOOK_TERMS: ReadonlySet<string> = new Set(["book", "books"]);

function normalizeTerm(value: string | null | undefined): string {
  return (value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[ _-]+/g, "-");
}

export function isValidIsbn(value: string): boolean {
  const compact = value.replace(/[-\s]/g, "").toUpperCase();
  if (compact.length === 10) {
    if (!/^\d{9}[\dX]$/.test(compact)) return false;
    let sum = 0;
    for (let i = 0; i < 10; i++) {
      const ch = compact.charAt(i);
      const digit = ch === "X" ? 10 : Number(ch);
      sum += digit * (10 - i);
    }
    return sum % 11 === 0;
  }
  if (compact.length === 13) {
    if (!/^\d{13}$/.test(compact)) return false;
    if (!compact.startsWith("978") && !(compact.startsWith("979") && !compact.startsWith("9790"))) {
      return false;
    }
    let sum = 0;
    for (let i = 0; i < 13; i++) {
      const digit = Number(compact.charAt(i));
      sum += digit * (i % 2 === 0 ? 1 : 3);
    }
    return sum % 10 === 0;
  }
  return false;
}

export function classifyBookTax(input: BookTaxInput): BookTaxResult {
  const format = normalizeTerm(input.format);
  const productType = normalizeTerm(input.product_type);
  const terms = [format, productType].filter((term) => term.length > 0);
  const matches = (set: ReadonlySet<string>): boolean => terms.some((term) => set.has(term));

  if (matches(GIFT_TERMS)) {
    return { tax_class: "zero", reason: "gift_card" };
  }

  if (matches(BLANK_TERMS)) {
    return { tax_class: "standard", reason: "blank_or_write_in" };
  }
  if (matches(CALENDAR_TERMS)) {
    return { tax_class: "standard", reason: "calendar_or_planner" };
  }
  if (matches(MERCHANDISE_TERMS)) {
    return { tax_class: "standard", reason: "non_book_merchandise" };
  }

  // No HST book rebate, but some provinces exempt these from their own sales tax.
  if (matches(DIGITAL_TERMS)) {
    return { tax_class: "needs_review", reason: "digital_format" };
  }
  if (matches(ACTIVITY_TERMS)) {
    return { tax_class: "needs_review", reason: "activity_book" };
  }

  if (matches(AUDIOBOOK_TERMS)) {
    return { tax_class: "needs_review", reason: "physical_audiobook" };
  }
  if (matches(PERIODICAL_TERMS)) {
    return { tax_class: "needs_review", reason: "magazine_or_periodical" };
  }
  if (matches(COMIC_TERMS)) {
    return { tax_class: "needs_review", reason: "comic" };
  }
  if (matches(NEWSPAPER_TERMS)) {
    return { tax_class: "needs_review", reason: "newspaper" };
  }
  if (matches(SHEET_MUSIC_TERMS)) {
    return { tax_class: "needs_review", reason: "sheet_music" };
  }
  if (matches(MAP_TERMS)) {
    return { tax_class: "needs_review", reason: "map_or_atlas" };
  }
  if (matches(BUNDLE_TERMS)) {
    return { tax_class: "needs_review", reason: "bundle_or_kit" };
  }

  const isBookTerm = (term: string): boolean => PRINTED_TERMS.has(term) || GENERIC_BOOK_TERMS.has(term);
  if (format.length > 0 && !isBookTerm(format)) {
    return { tax_class: "needs_review", reason: "unrecognized_format" };
  }
  // A printed format must not turn an unknown product (a "wall-planner") into a book.
  if (format.length > 0 && productType.length > 0 && !isBookTerm(productType)) {
    return { tax_class: "needs_review", reason: "unrecognized_product_type" };
  }

  if (matches(PRINTED_TERMS)) {
    const isbn = (input.isbn ?? "").trim();
    if (isbn.length === 0) {
      return { tax_class: "needs_review", reason: "missing_isbn" };
    }
    if (!isValidIsbn(isbn)) {
      return { tax_class: "needs_review", reason: "invalid_isbn" };
    }
    return { tax_class: "book", reason: "printed_book" };
  }

  if (matches(GENERIC_BOOK_TERMS) || (input.isbn ?? "").trim().length > 0) {
    return { tax_class: "needs_review", reason: "format_unknown" };
  }

  return { tax_class: "needs_review", reason: "unrecognized_item" };
}
