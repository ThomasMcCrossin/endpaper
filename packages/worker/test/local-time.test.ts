import { describe, expect, it } from "vitest";
import { localInstant, nextDate } from "../src/local-time.ts";

describe("clock times at the store", () => {
  it.each([
    ["2026-12-21", 8, "America/Halifax", "2026-12-21T12:00:00.000Z"],
    ["2026-07-01", 8, "America/Halifax", "2026-07-01T11:00:00.000Z"],
    ["2026-12-21", 8, "America/St_Johns", "2026-12-21T11:30:00.000Z"],
    // The days the clocks change: midnight and 8:00 fall on different sides.
    ["2026-03-08", 0, "America/Toronto", "2026-03-08T05:00:00.000Z"],
    ["2026-03-08", 8, "America/Toronto", "2026-03-08T12:00:00.000Z"],
    ["2026-11-01", 0, "America/Toronto", "2026-11-01T04:00:00.000Z"],
    ["2026-11-01", 8, "America/Toronto", "2026-11-01T13:00:00.000Z"],
  ])("%s %i:00 in %s", (date, hour, zone, expected) => {
    expect(localInstant(date, hour, zone).toISOString()).toBe(expected);
  });

  it("steps over month and year ends", () => {
    expect([nextDate("2026-12-31"), nextDate("2028-02-28")]).toEqual(["2027-01-01", "2028-02-29"]);
  });
});
