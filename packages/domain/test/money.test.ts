import { describe, expect, it } from "vitest";
import {
  allocateCents,
  applyRateBp,
  applyRateTenthsBp,
  assertCents,
  cashRound,
  cashRoundingDelta,
  fmtCad,
  type MoneyLocale,
} from "../src/money.ts";

function normalizeSpaces(value: string): string {
  return value.replace(/[\u00a0\u202f]/g, " ");
}

describe("assertCents", () => {
  it("returns safe integers unchanged", () => {
    expect(assertCents(0)).toBe(0);
    expect(assertCents(123)).toBe(123);
    expect(assertCents(-456)).toBe(-456);
    expect(assertCents(Number.MAX_SAFE_INTEGER)).toBe(9007199254740991);
    expect(assertCents(Number.MIN_SAFE_INTEGER)).toBe(-9007199254740991);
  });

  it("normalises negative zero", () => {
    expect(Object.is(assertCents(-0), 0)).toBe(true);
  });

  it("throws RangeError with the label for non-safe-integers", () => {
    for (const value of [NaN, 1.5, -1.5, 2 ** 53, -(2 ** 53), Infinity, -Infinity]) {
      expect(() => assertCents(value, "subtotal_cents")).toThrowError(RangeError);
      expect(() => assertCents(value, "subtotal_cents")).toThrowError(/subtotal_cents/);
    }
    expect(() => assertCents(1.5)).toThrowError(/cents/);
  });
});

describe("applyRateTenthsBp", () => {
  it("applies 9975 tenths of a basis point with half away from zero", () => {
    expect(applyRateTenthsBp(0, 9975)).toBe(0);
    expect(applyRateTenthsBp(1, 9975)).toBe(0);
    expect(applyRateTenthsBp(10, 9975)).toBe(1);
    expect(applyRateTenthsBp(100, 9975)).toBe(10);
    expect(applyRateTenthsBp(200, 9975)).toBe(20);
    expect(applyRateTenthsBp(300, 9975)).toBe(30);
    expect(applyRateTenthsBp(1000, 9975)).toBe(100);
    expect(applyRateTenthsBp(4000, 9975)).toBe(399);
    expect(applyRateTenthsBp(12345, 9975)).toBe(1231);
    expect(applyRateTenthsBp(99999, 9975)).toBe(9975);
  });

  it("rounds exact half-cent ties away from zero", () => {
    expect(applyRateTenthsBp(2000, 9975)).toBe(200);
    expect(applyRateTenthsBp(6000, 9975)).toBe(599);
    expect(applyRateTenthsBp(10000, 9975)).toBe(998);
    expect(applyRateTenthsBp(-2000, 9975)).toBe(-200);
    expect(applyRateTenthsBp(-6000, 9975)).toBe(-599);
    expect(applyRateTenthsBp(-10000, 9975)).toBe(-998);
  });

  it("mirrors refunds as the negation of sales", () => {
    expect(applyRateTenthsBp(-1, 9975)).toBe(0);
    expect(applyRateTenthsBp(-10, 9975)).toBe(-1);
    expect(applyRateTenthsBp(-100, 9975)).toBe(-10);
    expect(applyRateTenthsBp(-200, 9975)).toBe(-20);
    expect(applyRateTenthsBp(-300, 9975)).toBe(-30);
    expect(applyRateTenthsBp(-1000, 9975)).toBe(-100);
    expect(applyRateTenthsBp(-12345, 9975)).toBe(-1231);
    expect(applyRateTenthsBp(-99999, 9975)).toBe(-9975);
  });

  it("returns zero without negative zero for a zero rate", () => {
    expect(applyRateTenthsBp(10000, 0)).toBe(0);
    expect(Object.is(applyRateTenthsBp(-10000, 0), 0)).toBe(true);
  });

  it("keeps precision for large bases at low rates", () => {
    expect(applyRateTenthsBp(9_000_000_000_000_333, 15)).toBe(1_350_000_000_000);
    expect(applyRateTenthsBp(-9_000_000_000_000_333, 15)).toBe(-1_350_000_000_000);
    expect(applyRateTenthsBp(9_007_199_254_740_991, 1)).toBe(90_071_992_547);
    // Float arithmetic gets this one wrong by a cent.
    expect(applyRateTenthsBp(9_000_000_000_003_333, 15)).toBe(1_350_000_000_000);
  });

  it("rejects invalid cents, invalid rates and unsafe results", () => {
    expect(() => applyRateTenthsBp(NaN, 100)).toThrowError(RangeError);
    expect(() => applyRateTenthsBp(1.5, 100)).toThrowError(RangeError);
    expect(() => applyRateTenthsBp(2 ** 53, 100)).toThrowError(RangeError);
    expect(() => applyRateTenthsBp(100, NaN)).toThrowError(RangeError);
    expect(() => applyRateTenthsBp(100, 1.5)).toThrowError(RangeError);
    expect(() => applyRateTenthsBp(100, 2 ** 53)).toThrowError(RangeError);
    expect(() => applyRateTenthsBp(100, -1)).toThrowError(RangeError);
    expect(() => applyRateTenthsBp(Number.MAX_SAFE_INTEGER, 100_001)).toThrowError(
      RangeError,
    );
    expect(() => applyRateTenthsBp(Number.MIN_SAFE_INTEGER, 100_001)).toThrowError(
      RangeError,
    );
  });
});

describe("applyRateBp", () => {
  it("computes basis-point rates with half away from zero", () => {
    expect(applyRateBp(10000, 10000)).toBe(10000);
    expect(applyRateBp(1000, 500)).toBe(50);
    expect(applyRateBp(1234, 250)).toBe(31);
    expect(applyRateBp(999, 500)).toBe(50);
    expect(applyRateBp(10, 500)).toBe(1);
    expect(applyRateBp(-10, 500)).toBe(-1);
    expect(applyRateBp(5000, 1)).toBe(1);
    expect(applyRateBp(-5000, 1)).toBe(-1);
    expect(applyRateBp(-1234, 250)).toBe(-31);
  });

  it("returns zero without negative zero for a zero rate", () => {
    expect(applyRateBp(12345, 0)).toBe(0);
    expect(Object.is(applyRateBp(-12345, 0), 0)).toBe(true);
  });

  it("keeps precision for a large base at a low rate", () => {
    expect(applyRateBp(9_000_000_000_000_249, 20)).toBe(18_000_000_000_000);
    // Float arithmetic gets this one wrong by a cent.
    expect(applyRateBp(9_000_000_000_000_250, 20)).toBe(18_000_000_000_001);
    expect(applyRateBp(-9_000_000_000_000_249, 20)).toBe(-18_000_000_000_000);
  });

  it("rejects invalid cents, invalid rates and unsafe results", () => {
    expect(() => applyRateBp(NaN, 100)).toThrowError(RangeError);
    expect(() => applyRateBp(1.5, 100)).toThrowError(RangeError);
    expect(() => applyRateBp(2 ** 53, 100)).toThrowError(RangeError);
    expect(() => applyRateBp(100, NaN)).toThrowError(RangeError);
    expect(() => applyRateBp(100, 1.5)).toThrowError(RangeError);
    expect(() => applyRateBp(100, 2 ** 53)).toThrowError(RangeError);
    expect(() => applyRateBp(100, -1)).toThrowError(RangeError);
    expect(() => applyRateBp(Number.MAX_SAFE_INTEGER, 20_000)).toThrowError(RangeError);
    expect(() => applyRateBp(Number.MIN_SAFE_INTEGER, 20_000)).toThrowError(RangeError);
  });
});

describe("allocateCents", () => {
  it("splits by largest remainder and breaks remainder ties by earlier index", () => {
    expect(allocateCents(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(allocateCents(10, [1, 2, 3])).toEqual([2, 3, 5]);
    expect(allocateCents(5, [1, 1, 1])).toEqual([2, 2, 1]);
    expect(allocateCents(1, [1, 1])).toEqual([1, 0]);
    expect(allocateCents(7, [1, 1, 3])).toEqual([2, 1, 4]);
  });

  it("keeps zero-weight entries at zero", () => {
    expect(allocateCents(100, [0, 1, 3])).toEqual([0, 25, 75]);
    expect(allocateCents(10, [0, 1, 2])).toEqual([0, 3, 7]);
    expect(allocateCents(1, [0, 0, 5])).toEqual([0, 0, 1]);
  });

  it("allocates zero and negative totals without negative zero", () => {
    const zero = allocateCents(0, [1, 2]);
    expect(zero).toEqual([0, 0]);
    expect(zero.every((share) => Object.is(share, 0))).toBe(true);

    expect(allocateCents(-100, [1, 1, 1])).toEqual([-34, -33, -33]);
    expect(allocateCents(-5, [1, 1, 1])).toEqual([-2, -2, -1]);
    expect(allocateCents(-10, [1, 2, 3])).toEqual([-2, -3, -5]);

    const negativeZeroWeights = allocateCents(-100, [0, 1, 3]);
    expect(negativeZeroWeights).toEqual([0, -25, -75]);
    expect(Object.is(negativeZeroWeights[0], 0)).toBe(true);
  });

  it("handles weights whose products exceed safe integers", () => {
    expect(allocateCents(10, [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER])).toEqual([
      5, 5,
    ]);
    expect(allocateCents(1, [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER])).toEqual([
      1, 0,
    ]);
    expect(allocateCents(100, [Number.MAX_SAFE_INTEGER, 1])).toEqual([100, 0]);
    // Float arithmetic sees a tie here and returns [3, 2].
    expect(allocateCents(5, [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER])).toEqual([2, 3]);
  });

  it("rejects invalid totals and invalid weights", () => {
    expect(() => allocateCents(NaN, [1])).toThrowError(RangeError);
    expect(() => allocateCents(1.5, [1])).toThrowError(RangeError);
    expect(() => allocateCents(2 ** 53, [1])).toThrowError(RangeError);
    expect(() => allocateCents(100, [])).toThrowError(RangeError);
    expect(() => allocateCents(100, [-1, 2])).toThrowError(RangeError);
    expect(() => allocateCents(100, [1, 1.5])).toThrowError(RangeError);
    expect(() => allocateCents(100, [1, 2 ** 53])).toThrowError(RangeError);
    expect(() => allocateCents(100, [0, 0])).toThrowError(RangeError);
    expect(() => allocateCents(100, [0, -0])).toThrowError(RangeError);
  });
});

describe("cashRound and cashRoundingDelta", () => {
  it("rounds every cents ending 0-9 from 0 through 9", () => {
    const rounded = [0, 0, 0, 5, 5, 5, 5, 5, 10, 10];
    const delta = [0, -1, -2, 2, 1, 0, -1, -2, 2, 1];
    for (let cents = 0; cents <= 9; cents += 1) {
      expect(cashRound(cents)).toBe(rounded[cents]);
      expect(cashRoundingDelta(cents)).toBe(delta[cents]);
    }
  });

  it("rounds every cents ending 0-9 from 20 through 29", () => {
    const rounded = [20, 20, 20, 25, 25, 25, 25, 25, 30, 30];
    const delta = [0, -1, -2, 2, 1, 0, -1, -2, 2, 1];
    for (let cents = 20; cents <= 29; cents += 1) {
      expect(cashRound(cents)).toBe(rounded[cents - 20]);
      expect(cashRoundingDelta(cents)).toBe(delta[cents - 20]);
    }
  });

  it("mirrors negative values and never returns negative zero", () => {
    expect(cashRound(-1)).toBe(0);
    expect(cashRoundingDelta(-1)).toBe(1);
    expect(cashRound(-2)).toBe(0);
    expect(cashRoundingDelta(-2)).toBe(2);
    expect(cashRound(-3)).toBe(-5);
    expect(cashRoundingDelta(-3)).toBe(-2);
    expect(cashRound(-4)).toBe(-5);
    expect(cashRoundingDelta(-4)).toBe(-1);
    expect(cashRound(-8)).toBe(-10);
    expect(cashRoundingDelta(-8)).toBe(-2);
    expect(cashRound(-9)).toBe(-10);
    expect(cashRoundingDelta(-9)).toBe(-1);
    expect(cashRound(-23)).toBe(-25);
    expect(cashRoundingDelta(-23)).toBe(-2);
    expect(cashRound(-28)).toBe(-30);
    expect(cashRoundingDelta(-28)).toBe(-2);
    expect(Object.is(cashRound(-1), 0)).toBe(true);
    expect(Object.is(cashRoundingDelta(0), 0)).toBe(true);
    expect(Object.is(cashRoundingDelta(-0), 0)).toBe(true);
  });

  it("leaves exact multiples of five unchanged", () => {
    expect(cashRound(0)).toBe(0);
    expect(cashRound(5)).toBe(5);
    expect(cashRound(15)).toBe(15);
    expect(cashRound(-5)).toBe(-5);
    expect(cashRoundingDelta(5)).toBe(0);
    expect(cashRoundingDelta(15)).toBe(0);
    expect(cashRoundingDelta(-5)).toBe(0);
  });

  it("rounds large safe integers exactly", () => {
    expect(cashRound(9_000_000_000_000_002)).toBe(9_000_000_000_000_000);
    expect(cashRoundingDelta(9_000_000_000_000_002)).toBe(-2);
    expect(cashRound(9_000_000_000_000_003)).toBe(9_000_000_000_000_005);
    expect(cashRoundingDelta(9_000_000_000_000_003)).toBe(2);
    expect(cashRound(9_007_199_254_740_991)).toBe(9_007_199_254_740_990);
    expect(cashRoundingDelta(9_007_199_254_740_991)).toBe(-1);
  });

  it("rejects invalid cents", () => {
    for (const value of [NaN, 1.5, 2 ** 53]) {
      expect(() => cashRound(value)).toThrowError(RangeError);
      expect(() => cashRoundingDelta(value)).toThrowError(RangeError);
    }
  });
});

describe("fmtCad", () => {
  it("formats en-CA currency", () => {
    expect(fmtCad(123456)).toBe("$1,234.56");
    expect(fmtCad(123456, "en-CA")).toBe("$1,234.56");
    expect(fmtCad(0, "en-CA")).toBe("$0.00");
    expect(fmtCad(5, "en-CA")).toBe("$0.05");
    expect(fmtCad(-5, "en-CA")).toBe("-$0.05");
    expect(fmtCad(-123456, "en-CA")).toBe("-$1,234.56");
    expect(fmtCad(123456789012345, "en-CA")).toBe("$1,234,567,890,123.45");
    expect(fmtCad(9_007_199_254_740_991, "en-CA")).toBe("$90,071,992,547,409.91");
    expect(fmtCad(-9_007_199_254_740_991, "en-CA")).toBe("-$90,071,992,547,409.91");
  });

  it("formats fr-CA currency", () => {
    expect(normalizeSpaces(fmtCad(123456, "fr-CA"))).toBe("1 234,56 $");
    expect(normalizeSpaces(fmtCad(0, "fr-CA"))).toBe("0,00 $");
    expect(normalizeSpaces(fmtCad(5, "fr-CA"))).toBe("0,05 $");
    expect(normalizeSpaces(fmtCad(-5, "fr-CA"))).toBe("-0,05 $");
    expect(normalizeSpaces(fmtCad(-123456, "fr-CA"))).toBe("-1 234,56 $");
    expect(normalizeSpaces(fmtCad(123456789012345, "fr-CA"))).toBe(
      "1 234 567 890 123,45 $",
    );
    expect(normalizeSpaces(fmtCad(9_007_199_254_740_991, "fr-CA"))).toBe(
      "90 071 992 547 409,91 $",
    );
    expect(normalizeSpaces(fmtCad(-9_007_199_254_740_991, "fr-CA"))).toBe(
      "-90 071 992 547 409,91 $",
    );
  });

  it("formats zero without a negative sign", () => {
    expect(fmtCad(0)).toBe("$0.00");
    expect(fmtCad(-0)).toBe("$0.00");
    expect(normalizeSpaces(fmtCad(-0, "fr-CA"))).toBe("0,00 $");
  });

  it("rejects invalid cents and unsupported locales", () => {
    expect(() => fmtCad(NaN)).toThrowError(RangeError);
    expect(() => fmtCad(1.5)).toThrowError(RangeError);
    expect(() => fmtCad(2 ** 53)).toThrowError(RangeError);
    expect(() => fmtCad(100, "en-US" as MoneyLocale)).toThrowError(RangeError);
    expect(() => fmtCad(100, "de-DE" as unknown as MoneyLocale)).toThrowError(RangeError);
    expect(() => fmtCad(100, "" as unknown as MoneyLocale)).toThrowError(RangeError);
  });
});
