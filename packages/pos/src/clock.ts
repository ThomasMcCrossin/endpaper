const SLACK_MS = 60 * 60 * 1000;

/** The catalogue was made at a known time, so a device clock well before it is wrong. */
export function clockProblem(now: Date, catalogueAt: string | undefined): "behind" | null {
  if (catalogueAt === undefined) return null;
  return Date.parse(catalogueAt) - now.getTime() > SLACK_MS ? "behind" : null;
}
