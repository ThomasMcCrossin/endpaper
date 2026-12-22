import { describe, expect, it } from "vitest";
import { isValidIsbn13, normalizeIsbn } from "../src/isbn.ts";

describe("979 codes", () => {
  it.each(["9780306406157", "9791000000008", "9798000000007"])("accepts %s", (isbn) => {
    expect(isValidIsbn13(isbn)).toBe(true);
    expect(normalizeIsbn(isbn)).toBe(isbn);
  });

  // The check digit is correct: only the 979-0 (printed music) prefix is wrong.
  it("rejects 979-0, plain or hyphenated", () => {
    expect(isValidIsbn13("9790000000018")).toBe(false);
    expect(normalizeIsbn("9790000000018")).toBeNull();
    expect(normalizeIsbn("979-0-0000-0001-8")).toBeNull();
  });

  it("rejects 979-0 followed by a price add-on", () => {
    expect(normalizeIsbn("9790000000018 51700")).toBeNull();
    expect(normalizeIsbn("979000000001851700")).toBeNull();
  });
});
