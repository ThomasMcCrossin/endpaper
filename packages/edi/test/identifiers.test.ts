import { describe, expect, it } from "vitest";
import { computeSanCheckDigit, isValidIsbn13, isValidSan, isValidSscc, normalizeIsbn } from "../src/index.ts";

describe("check digits", () => {
  it("checks SAN, including the check character X, and SSCC", () => {
    expect(computeSanCheckDigit("100001")).toBe("2");
    expect(computeSanCheckDigit("100008")).toBe("X");
    expect(isValidSan("100008X")).toBe(true);
    expect(isValidSan("1000080")).toBe(false);
    expect(isValidSan("1000013")).toBe(false);
    expect(isValidSscc("106141411234567897")).toBe(true);
    expect(isValidSscc("106141411234567890")).toBe(false);
  });
});

describe("ISBN", () => {
  it("normalises ISBN-13 and ISBN-10 to ISBN-13 and returns null for a bad check digit", () => {
    expect(normalizeIsbn("978-0-306-40615-7")).toBe("9780306406157");
    expect(normalizeIsbn("979 10 0000000 8")).toBe("9791000000008");
    expect(normalizeIsbn("0-306-40615-2")).toBe("9780306406157");
    expect(normalizeIsbn("000000006x")).toBe("9780000000064");
    expect(normalizeIsbn("9780306406158")).toBeNull();
    expect(normalizeIsbn("0306406153")).toBeNull();
  });

  it("treats 979-0 as printed music, not a book", () => {
    expect(isValidIsbn13("9790000000018")).toBe(false);
    expect(normalizeIsbn("979-0-0000-0001-8")).toBeNull();
    expect(normalizeIsbn("9790000000018 51700")).toBeNull();
  });

  it("drops a scanned add-on but never reads a damaged barcode as another book's ISBN-10", () => {
    expect(normalizeIsbn("9780306406157 51700")).toBe("9780306406157");
    expect(normalizeIsbn("978030640615751700")).toBe("9780306406157");
    expect(normalizeIsbn("9780306406157 51")).toBe("9780306406157");
    expect(normalizeIsbn("0306406152 51700")).toBe("9780306406157");
    expect(normalizeIsbn("978000000300012")).toBeNull();
    expect(normalizeIsbn("978000000300")).toBeNull();
    expect(normalizeIsbn("012345678905")).toBeNull();
  });

  it("drops a typed label without reading its digits as part of the number", () => {
    expect(normalizeIsbn("ISBN-13: 978-0-306-40615-7")).toBe("9780306406157");
    expect(normalizeIsbn("ISBN10 3001979755")).toBe("9783001979759");
    expect(normalizeIsbn("ISBN103001979755")).toBeNull();
  });

  it("does not take price-like text for an ISBN", () => {
    for (const text of ["$0,306,406,152", "0.306.40615.2", "#9780306406157", "0306406152 USD"])
      expect(normalizeIsbn(text)).toBeNull();
  });
});
