// Filed days that a till sale has reached since. A till can be offline for days, and until such a day is
// filed again the books are short by that sale.
import type { AccountingSettings } from "@endpaper/admin";
import { nowIso, type TenantContext } from "../context.ts";
import { deleteSetting, readSetting, writeSetting } from "../db/store.ts";
import { isProvisional } from "./journal.ts";

/**
 * The days to look at, so that listing them reads no other day's sales. Each mark names the filing the sale
 * missed: the clock cannot say which came first, as both may carry the same time.
 */
const KEY = "books.late_sales";
type Marks = Record<string, { revision: number; since: string }>;
const marked = (ctx: TenantContext): Marks => readSetting<Marks>(ctx.sql, KEY) ?? {};
const filedRevision = (ctx: TenantContext, date: string): number | null =>
  ctx.sql.get<{ revision: number }>("SELECT revision FROM journal_filings WHERE business_date = ? ORDER BY revision DESC LIMIT 1", date)?.revision ?? null;

/** Call inside the transaction that stores the sale. */
export function noteLateSale(ctx: TenantContext, date: string): void {
  const days = marked(ctx);
  const revision = filedRevision(ctx, date);
  if (revision !== null && days[date]?.revision !== revision) writeSetting(ctx, KEY, { ...days, [date]: { revision, since: nowIso(ctx) } });
}

/** Call inside the transaction that files the day. */
export function clearLateSales(ctx: TenantContext, date: string): void {
  const { [date]: filed, ...rest } = marked(ctx);
  if (!filed) return;
  if (Object.keys(rest).length) writeSetting(ctx, KEY, rest);
  else deleteSetting(ctx.sql, KEY);
}

/**
 * Days to file again, newest first, with when the first late sale arrived. Each is checked against its latest
 * filing, because a restore can bring back a mark for a day that has been filed again since. A day that is not
 * over yet is left out: it was filed early, and more sales were expected.
 */
export function lateDays(ctx: TenantContext): { date: string; since: string }[] {
  const days = Object.entries(marked(ctx));
  if (!days.length) return [];
  const accounting = readSetting<AccountingSettings>(ctx.sql, "setup.accounting");
  const start = accounting?.export === "borealbooks" ? accounting.start_date : null;
  if (!start) return [];
  return days
    .filter(([date, mark]) => date >= start && !isProvisional(ctx, date) && filedRevision(ctx, date) === mark.revision)
    .map(([date, { since }]) => ({ date, since }))
    .sort((a, b) => b.date.localeCompare(a.date));
}
