import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  computeSanCheckDigit, computeSscc18, isbn10to13, isValidIsbn10, isValidIsbn13, isValidSan, isValidSscc,
  normalizeIsbn, parse810, parse850, parse855, parse856,
} from "../../src/index.ts";
import { check } from "./support/config.ts";
import { digits, isbn13, looseTx, san } from "./support/gen.ts";

const isbn13Arb = fc.tuple(fc.constantFrom("978", "9791", "9798", "9799"), fc.nat(99_999)).map(([p, n]) => isbn13(n, p));
const isbn10Arb = digits(9).map((d) => {
  const sum = [...d].reduce((n, c, i) => n + Number(c) * (10 - i), 0);
  const check = (11 - (sum % 11)) % 11;
  return d + (check === 10 ? "X" : String(check));
});
const sanArb = fc.nat(999_999).map(san);
const ssccArb = digits(17).map(computeSscc18);

const replaced = (s: string, i: number, c: string) => s.slice(0, i) + c + s.slice(i + 1);
const swapped = (s: string, i: number) => s.slice(0, i) + s[i + 1] + s[i] + s.slice(i + 2);

const SCHEMES: [string, fc.Arbitrary<string>, (s: string) => boolean, "mod11" | "mod10"][] = [
  ["ISBN-13", isbn13Arb, isValidIsbn13, "mod10"],
  ["ISBN-10", isbn10Arb, isValidIsbn10, "mod11"],
  ["SAN", sanArb, isValidSan, "mod11"],
  ["SSCC-18", ssccArb, isValidSscc, "mod10"],
];

describe.each(SCHEMES)("%s check digit", (_, arb, valid, scheme) => {
  it("accepts generated values", () => check(fc.property(arb, (s) => valid(s))));

  it("catches any single character change", () => {
    check(fc.property(arb, fc.nat(), fc.constantFrom(..."0123456789X"), (s, at, c) => {
      const i = at % s.length;
      fc.pre(s[i] !== c);
      expect(valid(replaced(s, i, c))).toBe(false);
    }), 500);
  });

  // Mod 10 with weights 1 and 3 cannot see a swap of two neighbours that differ by exactly 5.
  it(scheme === "mod11" ? "catches every swap of neighbours" : "catches swaps of neighbours unless they differ by 5", () => {
    check(fc.property(arb, fc.nat(), (s, at) => {
      const i = at % (s.length - 1);
      fc.pre(s[i] !== s[i + 1]);
      const blind = scheme === "mod10" && Math.abs(Number(s[i]) - Number(s[i + 1])) === 5;
      // Inside the 978/979 prefix the range check rejects what the checksum would not.
      fc.pre(!(valid === isValidIsbn13 && blind && i < 4));
      expect(valid(swapped(s, i))).toBe(blind);
    }), 500);
  });
});

describe("normalizeIsbn", () => {
  const spaced = (s: string, sep: string) => `${s.slice(0, 3)}${sep}${s.slice(3, 8)}${sep}${s.slice(8)}`;

  it("accepts separators and a 2 or 5 digit add-on on either form", () => {
    const addon = fc.oneof(fc.constant(""), digits(2), digits(5));
    check(fc.property(isbn13Arb, addon, fc.constantFrom("", "-", " "), (s, extra, sep) => {
      expect(normalizeIsbn(`${spaced(s, sep)}${sep}${extra}`)).toBe(s);
    }));
    check(fc.property(isbn10Arb, addon, (s, extra) => {
      expect(normalizeIsbn(`${s} ${extra}`)).toBe(isbn10to13(s));
      expect(isValidIsbn13(isbn10to13(s))).toBe(true);
    }));
  });

  it("returns null for a wrong check digit", () => {
    check(fc.property(isbn13Arb, fc.integer({ min: 1, max: 9 }), (s, by) => {
      expect(normalizeIsbn(replaced(s, 12, String((Number(s[12]) + by) % 10)))).toBeNull();
    }));
  });

  it("takes 9791-9799 as ISBN and never 9790 (ISMN)", () => {
    check(fc.property(digits(8), (d) => {
      const ismn = isbn13(Number(d), "9790");
      expect(isValidIsbn13(ismn)).toBe(false);
      expect(normalizeIsbn(ismn)).toBeNull();
      expect(normalizeIsbn(isbn13(Number(d), "9791"))).not.toBeNull();
    }));
  });
});

describe("SAN", () => {
  it("uses X for a remainder of ten", () => {
    const base = Array.from({ length: 1000 }, (_, i) => String(i).padStart(6, "0")).find((b) => computeSanCheckDigit(b) === "X")!;
    expect(isValidSan(`${base}X`)).toBe(true);
    expect(isValidSan(`${base}0`)).toBe(false);
  });
});

describe("product identifier qualifiers on documents", () => {
  const ISBN = isbn13(1);
  const read = (qualifier: string, id: string) => ({
    850: parse850(looseTx("850", [["PO1", "1", "1", "UN", "10.00", "NT", qualifier, id]])).lines[0]!.isbn13,
    855: parse855(looseTx("855", [["PO1", "1", "1", "UN", "10.00", "NT", qualifier, id]])).lines[0]!.isbn13,
    856: parse856(looseTx("856", [["HL", "1", "", "I"], ["LIN", "1", qualifier, id]])).items[0]!.isbn13,
    810: parse810(looseTx("810", [["IT1", "1", "1", "EA", "10.00", "NT", qualifier, id]])).lines[0]!.isbn13,
  });
  const all = (value: string | null) => ({ 850: value, 855: value, 856: value, 810: value });

  it.each([["EN", ISBN], ["UK", `0${ISBN}`], ["IB", "0000000019"]])("reads %s", (qualifier, id) => {
    expect(read(qualifier, id)).toEqual(all(qualifier === "IB" ? isbn10to13(id) : ISBN));
  });

  it.each([["UP", "036000291452"], ["UK", `1${ISBN}`], ["EN", "9790000000001"], ["EN", "036000291452"], ["VN", ISBN]])(
    "takes no ISBN from %s %s", (qualifier, id) => {
      expect(read(qualifier, id)).toEqual(all(null));
    });
});
