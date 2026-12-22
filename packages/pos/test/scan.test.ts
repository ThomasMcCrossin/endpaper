import { describe, expect, it } from "vitest";
import { createScanCollector, parseScan, type FocusTarget } from "../src/scan.ts";
import { fakeIsbn } from "./support/catalogue.ts";

const isbn = fakeIsbn(7);
const badCheck = isbn.slice(0, 12) + ((Number(isbn[12]) + 1) % 10);

describe("parseScan", () => {
  it("reads ISBN-13, hyphenated, ISBN-10 and price add-ons as one ISBN-13", () => {
    for (const raw of [isbn, `${isbn.slice(0, 3)}-${isbn.slice(3)}`, `${isbn}52499`, `${isbn} 52499`]) {
      expect(parseScan(raw)).toEqual({ kind: "isbn", isbn });
    }
    expect(parseScan("0-306-40615-2")).toEqual({ kind: "isbn", isbn: "9780306406157" });
    expect(parseScan("030640615251700")).toEqual({ kind: "isbn", isbn: "9780306406157" });
  });

  it("normalizes UPC-A to 13 digits and keeps EAN-13", () => {
    expect(parseScan("036000291452")).toEqual({ kind: "ean", ean: "0036000291452" });
    expect(parseScan("4006381333931")).toEqual({ kind: "ean", ean: "4006381333931" });
    expect(parseScan("400638133393151")).toEqual({ kind: "ean", ean: "4006381333931" });
  });

  it("reports bad check digits and partial reads instead of guessing", () => {
    for (const raw of [badCheck, `${badCheck}52499`, "036000291453", "4006381333932", "0306406153"]) {
      expect(parseScan(raw), raw).toMatchObject({ kind: "unreadable", reason: "bad_check_digit" });
    }
    expect(parseScan(isbn.slice(0, 11))).toMatchObject({ reason: "bad_length" });
    expect(parseScan("  ")).toMatchObject({ reason: "empty" });
    expect(parseScan("héllo world")).toMatchObject({ reason: "bad_characters" });
  });

  it("treats short numbers and alphanumerics as store SKUs", () => {
    expect(parseScan("NL-1001")).toEqual({ kind: "sku", sku: "NL-1001" });
    expect(parseScan("12345")).toEqual({ kind: "sku", sku: "12345" });
  });
});

describe("scan collector", () => {
  let now = 0;
  const collector = () => createScanCollector({ now: () => now });
  function type(handle: ReturnType<typeof collector>, text: string, gap: number, target: FocusTarget = "other") {
    const out = [];
    for (const key of text) {
      now += gap;
      out.push(handle({ key, target }));
    }
    return out;
  }
  const press = (handle: ReturnType<typeof collector>, key: string, gap: number, target: FocusTarget = "other") => {
    now += gap;
    return handle({ key, target });
  };

  it("emits a burst ending in Enter or Tab and never consumes characters", () => {
    for (const suffix of ["Enter", "Tab"]) {
      const handle = collector();
      expect(type(handle, isbn, 8).every((o) => !o.consume)).toBe(true);
      expect(press(handle, suffix, 8)).toEqual({ consume: true, scan: { code: isbn, typedIntoField: false } });
    }
  });

  it("ignores human typing, so Enter and Tab keep working", () => {
    const handle = collector();
    type(handle, "lantern", 180);
    expect(press(handle, "Enter", 180)).toEqual({ consume: false });
    type(handle, "ab", 8);
    expect(press(handle, "Tab", 8)).toEqual({ consume: false });
  });

  it("leaves typing in a text field alone and flags a scan that landed there", () => {
    const handle = collector();
    expect(type(handle, "gift note", 150, "text-field").every((o) => !o.consume)).toBe(true);
    expect(press(handle, "Enter", 150, "text-field").consume).toBe(false);
    type(handle, isbn, 8, "text-field");
    expect(press(handle, "Enter", 8, "text-field").scan).toEqual({ code: isbn, typedIntoField: true });
  });

  it("resets on a pause, a modifier or a change of focus", () => {
    const handle = collector();
    type(handle, "9999", 8);
    now += 500;
    type(handle, "NL-1001", 8);
    expect(press(handle, "Enter", 8).scan?.code).toBe("NL-1001");

    type(handle, isbn, 8);
    expect(press(handle, "Enter", 500).scan).toBeUndefined();

    type(handle, "NL-10", 8);
    now += 8;
    handle({ key: "a", ctrlKey: true, target: "other" });
    expect(press(handle, "Enter", 8).scan).toBeUndefined();

    type(handle, "NL-10", 8);
    expect(press(handle, "Enter", 8, "text-field").scan).toBeUndefined();
  });

  it("keeps capitals sent with Shift", () => {
    const handle = collector();
    for (const key of ["Shift", "N", "Shift", "L", "-", "1", "0"]) press(handle, key, 8);
    expect(press(handle, "Enter", 8).scan?.code).toBe("NL-10");
  });
});

describe("found in review", () => {
  it("reads an ISBN-10 ending in X with a two-digit add-on", () => {
    expect(parseScan("000000006X12")).toEqual({ kind: "isbn", isbn: "9780000000064" });
  });
});

describe("add-on codes", () => {
  it.each(["03600029145212", "03600029145212345"])("reads the UPC-A in %s", (code) => {
    expect(parseScan(code)).toEqual({ kind: "ean", ean: "0036000291452" });
  });

  it("checks the UPC-A digits before an add-on", () => {
    expect(parseScan("03600029145312")).toMatchObject({ kind: "unreadable", reason: "bad_check_digit" });
  });

  it.each(["978", "979"])("does not read a damaged %s barcode as an ISBN-10", (prefix) => {
    // The first ten digits are a valid ISBN-10; the first thirteen are not a valid EAN-13.
    const nine = `${prefix}000000`;
    const sum = [...nine].reduce((total, d, i) => total + Number(d) * (10 - i), 0);
    const check = [...Array(10).keys()].find((d) => (sum + d) % 11 === 0)!;
    const ean = [...`${nine}${check}00`].reduce((total, d, i) => total + Number(d) * (i % 2 ? 3 : 1), 0);
    const code = `${nine}${check}00${(11 - (ean % 10)) % 10}12`;
    expect(parseScan(code)).toMatchObject({ kind: "unreadable", reason: "bad_check_digit" });
  });
});
