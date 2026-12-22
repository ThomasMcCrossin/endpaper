import { describe, expect, it } from "vitest";
import { Cents, CurrencyCode, IanaTimezone, IsoDate, IsoTimestamp, ProviderError } from "../src/common.ts";

describe("shared primitives", () => {
  it.each(["America/Toronto", "America/St_Johns", "America/Vancouver", "America/Whitehorse", "UTC"])("accepts timezone %s", (tz) => {
    expect(IanaTimezone.parse(tz)).toBe(tz);
  });

  it.each(["", "Atlantic", "America/Nowhere", "+05:00", "-0330"])("rejects timezone %j", (tz) => {
    expect(IanaTimezone.safeParse(tz).success).toBe(false);
  });

  it("rejects dates that do not exist", () => {
    expect(IsoDate.safeParse("2024-02-29").success).toBe(true);
    expect(IsoDate.safeParse("2026-02-29").success).toBe(false);
    expect(IsoDate.safeParse("2026-1-5").success).toBe(false);
  });

  it("requires an offset on instants", () => {
    expect(IsoTimestamp.safeParse("2026-01-15T10:00:00-03:30").success).toBe(true);
    expect(IsoTimestamp.safeParse("2026-01-15T10:00:00").success).toBe(false);
  });

  it("rejects fractional, unsafe, and non-finite cents", () => {
    for (const bad of [1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) expect(Cents.safeParse(bad).success).toBe(false);
    expect(Cents.parse(-250)).toBe(-250);
  });

  it("requires upper-case currency codes", () => {
    expect(CurrencyCode.safeParse("CAD").success).toBe(true);
    expect(CurrencyCode.safeParse("cad").success).toBe(false);
  });
});

describe("ProviderError", () => {
  it("is retryable only when the provider certainly did nothing", () => {
    expect(new ProviderError("rate_limited", "mock", "slow down", { retryAfterSeconds: 30 })).toMatchObject({ retryable: true, retryAfterSeconds: 30 });
    expect(new ProviderError("unavailable", "mock", "down").retryable).toBe(true);
    expect(new ProviderError("unknown_outcome", "mock", "timed out").retryable).toBe(false);
    expect(new ProviderError("declined", "mock", "no").retryable).toBe(false);
  });

  it("keeps the cause", () => {
    const cause = new Error("socket closed");
    expect(new ProviderError("unknown_outcome", "mock", "timed out", { cause }).cause).toBe(cause);
  });
});
