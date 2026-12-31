import { describe, expect, it } from "vitest";
import { CatalogueRecord } from "../src/catalogue-feeds.ts";

describe("catalogue feed records", () => {
  it("requires a valid ISBN-13", () => {
    const record = {
      title: "Example Title",
      contributors: [],
      languages: [],
      subjects: [],
      prices: [],
      source: { feed: "onix", record_reference: "ref-1" },
    };
    const accepts = (isbn13: string) => CatalogueRecord.safeParse({ ...record, isbn13 }).success;
    expect(accepts("9780306406157")).toBe(true);
    // In order: wrong check digit, printed music (979-0), hyphenated.
    for (const bad of ["9780306406158", "9790000000018", "978-0-306-40615-7"]) {
      expect(accepts(bad), bad).toBe(false);
    }
  });
});
