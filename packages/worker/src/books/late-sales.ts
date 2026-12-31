// Filed days that a till sale, refund, cash drawer change or stored value correction has reached since. A till can be offline for
// days, and until such a day is filed again the books do not include what reached it.
import type { AccountingSettings } from "@endpaper/admin";
import { nowIso, type TenantContext } from "../context.ts";
import { deleteSetting, readSetting, writeSetting } from "../db/store.ts";
import { isProvisional } from "./journal.ts";

/**
 * The days to look at, so that listing them reads no other day's records. Each mark names the filing
 * they missed: the clock cannot say which came first, as both may carry the same time.
 */
const KEY = "books.late_sales";
/** A mark that names neither kind was made for a sale. */
interface Mark { revision: number; since: string; sales?: boolean; refunds?: boolean; drawer?: boolean; stored_value?: boolean }
type Marks = Record<string, Mark>;
const kinds = (mark: Mark) => ({
  sales: mark.sales === true || (mark.refunds !== true && mark.drawer !== true && mark.stored_value !== true),
  refunds: mark.refunds === true, drawer: mark.drawer === true, stored_value: mark.stored_value === true,
});
const marked = (ctx: TenantContext): Marks => readSetting<Marks>(ctx.sql, KEY) ?? {};
const filedRevision = (ctx: TenantContext, date: string): number | null =>
  ctx.sql.get<{ revision: number }>("SELECT revision FROM journal_filings WHERE business_date = ? ORDER BY revision DESC LIMIT 1", date)?.revision ?? null;

function note(ctx: TenantContext, date: string, kind: "sales" | "refunds" | "drawer" | "stored_value"): void {
  const revision = filedRevision(ctx, date);
  if (revision === null) return;
  const days = marked(ctx);
  const standing = days[date]?.revision === revision ? days[date] : undefined;
  if (standing && kinds(standing)[kind]) return;
  const mark = standing ? { ...standing, ...kinds(standing), [kind]: true } : { revision, since: nowIso(ctx), [kind]: true };
  writeSetting(ctx, KEY, { ...days, [date]: mark });
}

/** Call inside the transaction that stores the sale. */
export const noteLateSale = (ctx: TenantContext, date: string): void => note(ctx, date, "sales");

/** Call inside the transaction that stores the refund. */
export const noteLateRefund = (ctx: TenantContext, date: string): void => note(ctx, date, "refunds");

/** Call inside the transaction that changes a day's cash in, cash out, or over or short. */
export const noteLateDrawer = (ctx: TenantContext, date: string): void => note(ctx, date, "drawer");

/**
 * Call inside the transaction that stores a gift card or store credit correction or cash-out. Those that come
 * with a sale or refund are noted with it.
 */
export const noteLateStoredValue = (ctx: TenantContext, date: string): void => note(ctx, date, "stored_value");

/** Call inside the transaction that files the day. */
export function clearLateSales(ctx: TenantContext, date: string): void {
  const { [date]: filed, ...rest } = marked(ctx);
  if (!filed) return;
  if (Object.keys(rest).length) writeSetting(ctx, KEY, rest);
  else deleteSetting(ctx.sql, KEY);
}

/**
 * Days to file again, newest first, with what arrived late and when the first of it did. Each is checked against its latest
 * filing, because a restore can bring back a mark for a day that has been filed again since. A day that is not
 * over yet is left out: it was filed early, and more were expected.
 */
export function lateDays(ctx: TenantContext): ({ date: string; since: string } & ReturnType<typeof kinds>)[] {
  const days = Object.entries(marked(ctx));
  if (!days.length) return [];
  const accounting = readSetting<AccountingSettings>(ctx.sql, "setup.accounting");
  const start = accounting?.export === "borealbooks" ? accounting.start_date : null;
  if (!start) return [];
  return days
    .filter(([date, mark]) => date >= start && !isProvisional(ctx, date) && filedRevision(ctx, date) === mark.revision)
    .map(([date, mark]) => ({ date, since: mark.since, ...kinds(mark) }))
    .sort((a, b) => b.date.localeCompare(a.date));
}
