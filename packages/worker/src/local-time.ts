// Clock times at the store. Dates there come from `localDate` in setup/tax-preview.ts.

/** Minutes the zone is ahead of UTC at an instant. */
function offsetMinutes(at: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(at);
  const part = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const wall = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"));
  return Math.round((wall - Math.floor(at.getTime() / 60_000) * 60_000) / 60_000);
}

/** The instant a clock at the store shows `hour`:00 on `date` (YYYY-MM-DD). */
export function localInstant(date: string, hour: number, timezone: string): Date {
  const wall = Date.parse(`${date}T${String(hour).padStart(2, "0")}:00:00.000Z`);
  // The second pass corrects a guess that fell on the other side of a clock change.
  const guess = wall - offsetMinutes(new Date(wall), timezone) * 60_000;
  return new Date(wall - offsetMinutes(new Date(guess), timezone) * 60_000);
}

export function nextDate(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10);
}
