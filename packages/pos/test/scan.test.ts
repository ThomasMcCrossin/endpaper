import { expect, it } from "vitest";
import { createScanCollector, parseScan, type FocusTarget } from "../src/scan.ts";

const isbn = (value: string) => ({ kind: "isbn", isbn: value });
const ean = (value: string) => ({ kind: "ean", ean: value });

it("reads ISBN-13, ISBN-10, UPC and EAN barcodes with or without price add-ons", () => {
  expect(parseScan("978-0306406157")).toEqual(isbn("9780306406157"));
  expect(parseScan("978030640615752499")).toEqual(isbn("9780306406157"));
  expect(parseScan("030640615251700")).toEqual(isbn("9780306406157"));
  expect(parseScan("080442957X")).toEqual(isbn("9780804429573"));
  expect(parseScan("080442957X12")).toEqual(isbn("9780804429573"));
  expect(parseScan("036000291452")).toEqual(ean("0036000291452"));
  expect(parseScan("03600029145212")).toEqual(ean("0036000291452"));
  expect(parseScan("03600029145212345")).toEqual(ean("0036000291452"));
  expect(parseScan("400638133393151")).toEqual(ean("4006381333931"));
});

it("reports a bad check digit instead of guessing", () => {
  // The last two are damaged 978 and 979 barcodes whose first ten digits spell a valid ISBN-10.
  const damaged = ["9780306406158", "036000291453", "03600029145312", "0306406153", "978000000300412", "979000000600412"];
  for (const raw of damaged) {
    expect(parseScan(raw), raw).toMatchObject({ kind: "unreadable", reason: "bad_check_digit" });
  }
});

it("treats store codes as SKUs", () => {
  expect(parseScan("NL-1001")).toEqual({ kind: "sku", sku: "NL-1001" });
  expect(parseScan("12345")).toEqual({ kind: "sku", sku: "12345" });
});

it("handles empty input, bad lengths, bad characters, lowercase X ISBN-10, and 979-0 ISMN codes", () => {
  expect(parseScan("")).toEqual({ kind: "unreadable", reason: "empty", raw: "" });
  expect(parseScan("   \t\n  ")).toEqual({ kind: "unreadable", reason: "empty", raw: "" });

  expect(parseScan("080442957x")).toEqual(isbn("9780804429573"));
  expect(parseScan("080442957x12345")).toEqual(isbn("9780804429573"));

  // 979-0 is ISMN (printed music) with a valid EAN-13 check digit: parsed as ean, never isbn.
  expect(parseScan("9790000000018")).toEqual(ean("9790000000018"));

  for (const wrongLength of ["12345678901", "1234567890123456", "1234567890123456789"]) {
    expect(parseScan(wrongLength), wrongLength).toMatchObject({ kind: "unreadable", reason: "bad_length" });
  }
  for (const invalidChars of ["NL 1001", "A%B", "<script>", "A".repeat(33)]) {
    expect(parseScan(invalidChars), invalidChars).toMatchObject({ kind: "unreadable", reason: "bad_characters" });
  }
});

it("tells a scanner burst from typing", () => {
  let now = 0;
  const handle = createScanCollector({ now: () => now });
  const press = (key: string, gap: number, target: FocusTarget = "other") => {
    now += gap;
    return handle({ key, target });
  };
  const type = (text: string, gap: number, target?: FocusTarget) => [...text].map((key) => press(key, gap, target));

  expect(type("lantern", 180).some((key) => key.consume)).toBe(false);
  expect(press("Enter", 180)).toEqual({ consume: false });

  type("9780306406157", 8);
  expect(press("Enter", 8)).toEqual({ consume: true, scan: { code: "9780306406157", typedIntoField: false } });

  for (const key of ["Shift", "N", "Shift", "L", "-", "1"]) press(key, 8, "text-field");
  expect(press("Tab", 8, "text-field").scan).toEqual({ code: "NL-1", typedIntoField: true });

  type("999999", 8);
  expect(press("Enter", 500)).toEqual({ consume: false });
});
