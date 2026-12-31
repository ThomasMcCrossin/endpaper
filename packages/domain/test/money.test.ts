import { describe, expect, it } from "vitest";
import {
  allocateCents,
  applyRateBp,
  applyRateTenthsBp,
  assertCents,
  cashRound,
  cashRoundingDelta,
  fmtCad,
} from "../src/money.ts";

describe("money", () => {
  it("rounds an exact half cent away from zero on sales and refunds alike", () => {
    expect([applyRateTenthsBp(6000, 9975), applyRateTenthsBp(-6000, 9975)]).toEqual([599, -599]);
    expect([applyRateBp(10, 500), applyRateBp(-10, 500)]).toEqual([1, -1]);
  });

  it("applies the 9.975% QST rate exactly to very large amounts", () => {
    expect(applyRateTenthsBp(9_000_000_000_002_401, 9975)).toBe(897_750_000_000_239);
  });

  it("splits a total to the exact cent, giving ties to the earlier share", () => {
    expect(allocateCents(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(allocateCents(10, [1, 2, 3])).toEqual([2, 3, 5]);
    expect(allocateCents(100, [0, 1, 3])).toEqual([0, 25, 75]);
    expect(allocateCents(-100, [1, 1, 1])).toEqual([-34, -33, -33]);
  });

  it("rounds cash to the nearest five cents for sales and refunds", () => {
    const endings = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

    expect(endings.map((n) => cashRound(20 + n))).toEqual([20, 20, 20, 25, 25, 25, 25, 25, 30, 30]);
    expect(endings.map((n) => cashRound(-20 - n))).toEqual([-20, -20, -20, -25, -25, -25, -25, -25, -30, -30]);
    expect(endings.map((n) => cashRoundingDelta(20 + n))).toEqual([0, -1, -2, 2, 1, 0, -1, -2, 2, 1]);
    expect(endings.map((n) => cashRoundingDelta(-20 - n))).toEqual([0, 1, 2, -2, -1, 0, 1, 2, -2, -1]);
  });

  it("never produces negative zero", () => {
    expect(assertCents(-0)).toBe(0);
    expect(cashRound(-1)).toBe(0);
    expect(cashRoundingDelta(-0)).toBe(0);
    expect(allocateCents(-100, [0, 1])).toEqual([0, -100]);
  });

  it("refuses amounts that are not whole, safe cents", () => {
    for (const value of [1.5, Number.NaN, 2 ** 53]) {
      expect(() => assertCents(value)).toThrow(RangeError);
    }
    expect(() => applyRateTenthsBp(1.5, 5000)).toThrow(RangeError);
    expect(() => allocateCents(1.5, [1])).toThrow(RangeError);
    expect(() => cashRound(1.5)).toThrow(RangeError);
    expect(() => fmtCad(1.5)).toThrow(RangeError);
  });

  it("formats Canadian dollars in English and French", () => {
    expect(fmtCad(-123456)).toBe("-$1,234.56");
    expect(fmtCad(123456, "fr-CA").replace(/\s/g, " ")).toBe("1 234,56 $");
  });
});
