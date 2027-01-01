// The cash drawer of each till: open, cash in and out, close with a count, correct. One SQLite transaction
// each, safe to repeat by `command_id`. Records are only ever added; nothing here deletes one.
//
// A sale belongs to the drawer of its till that was open when it was rung up, by the till's own clock, so
// expected cash is worked out whenever it is read and a sale that arrives late lands where it should.
// Opening needs a connection, so a sale the server received before the open was rung before it, whatever
// its date says.
// A refund is recorded online, so it is tied to the drawer open at that moment.
import type { Page, StoreProfile } from "@endpaper/admin";
import {
  type Drawer, type DrawerCount, type DrawerFlag, type DrawerMovement, expectedCash, isCashAmount,
  MAX_DRAWER_REASON, refundCashPaid, saleCashKept, type UncountedCash,
} from "@endpaper/pos/drawer";
import type { RefundDocument } from "@endpaper/pos/refund";
import { storeDate, type SaleDocument } from "@endpaper/pos/sale";
import { z } from "zod";
import { approvalFor } from "../approvals.ts";
import { hasRole, requireRole } from "../auth.ts";
import { noteLateDrawer } from "../books/late-sales.ts";
import { type Actor, nowIso, type TenantContext } from "../context.ts";
import { type PageRequest, pageLimit, readSetting, takeNumbers } from "../db/store.ts";
import { IsoDate } from "@endpaper/contracts";
import { AppError, conflict, notFound } from "../errors.ts";
import { drawerCashOutCents, uncountedCashOuts } from "./stored-value.ts";

/** A till's clock further than this from the server's is pointed out. An open or close dated further ahead uses now. */
const CLOCK_SLACK_MS = 10 * 60_000;
/** A sale the server already holds, dated no further ahead of it than this, was rung before the count. */
const HELD_SALE_MS = 60 * 60_000;

const commandId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const registerId = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
const instant = z.string().refine((value) => {
  const at = new Date(value);
  return !Number.isNaN(at.getTime()) && at.toISOString() === value;
});
const amount = z.int().refine(isCashAmount);
const line = z.string().trim().max(MAX_DRAWER_REASON).regex(/^[^\u0000-\u001f\u007f]*$/);
const openSchema = z.strictObject({ command_id: commandId, register_id: registerId, at: instant, opening_cents: amount, note: line.default("") });
const movementSchema = z.strictObject({ command_id: commandId, kind: z.enum(["in", "out"]), amount_cents: amount.min(5), reason: line.min(1) });
const closeSchema = z.strictObject({ command_id: commandId, at: instant, counted_cents: amount, left_cents: amount, note: line.default("") });
const correctionSchema = z.strictObject({
  command_id: commandId, counted_cents: amount, left_cents: amount, opening_cents: amount.optional(), reason: line.min(1),
});

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const path = parsed.error.issues[0]!.path.join(".") || "the request";
  throw new AppError(422, "bad_drawer", `This could not be read. Check "${path}". Cash is entered in whole multiples of 5 cents.`);
}

interface Row {
  id: string; drawer_number: string; register_id: string; starts_at: string; ends_at: string | null; opening_cents: number;
  counted_cents: number | null; left_cents: number | null; business_date: string | null; previous_id: string | null;
  clock_off: number; late_at: string | null;
}
interface Event {
  kind: "open" | "in" | "out" | "close" | "correct"; cents: number; left_cents: number | null; opening_cents: number | null;
  reason: string; received_at: string; actor_id: string | null; actor_name: string | null;
  approved_by_id: string | null; approved_by_name: string | null;
}
export interface DrawerResult { status: 200 | 201; body: { status: "accepted" | "already_accepted"; drawer: Drawer } }

const actorNow = (ctx: TenantContext) => (ctx.current ? ctx.current() : ctx.actor);
const today = (ctx: TenantContext): string =>
  storeDate(ctx.now(), readSetting<StoreProfile>(ctx.sql, "setup.profile")?.timezone ?? "UTC");
const rowById = (ctx: TenantContext, id: string): Row | null => ctx.sql.get<Row>("SELECT * FROM drawers WHERE id = ?", id);
const openRow = (ctx: TenantContext, register: string): Row | null =>
  ctx.sql.get<Row>("SELECT * FROM drawers WHERE register_id = ? AND ends_at IS NULL", register);
const lastRow = (ctx: TenantContext, register: string): Row | null =>
  ctx.sql.get<Row>("SELECT * FROM drawers WHERE register_id = ? ORDER BY starts_at DESC LIMIT 1", register);

/** Holds for a sale the server did not already have when the drawer (`?`, its id) was opened. */
const SINCE_OPEN = "received_at >= (SELECT received_at FROM drawer_events WHERE drawer_id = ? AND kind = 'open')";

/** The drawer this sale belongs to, if any. */
function coveringRow(ctx: TenantContext, sale: { register_id: string; sold_at: string; received_at: string }): Row | null {
  const row = ctx.sql.get<Row>("SELECT * FROM drawers WHERE register_id = ? AND starts_at <= ? ORDER BY starts_at DESC LIMIT 1", sale.register_id, sale.sold_at);
  if (!row || (row.ends_at !== null && sale.sold_at >= row.ends_at)) return null;
  return ctx.sql.get(`SELECT 1 WHERE ? >= (SELECT received_at FROM drawer_events WHERE drawer_id = ? AND kind = 'open')`, sale.received_at, row.id) ? row : null;
}

/** The drawer a refund recorded now on this till comes out of. */
export const openDrawerId = (ctx: TenantContext, register: string): string | null => openRow(ctx, register)?.id ?? null;

/** What a drawer's expected cash is made of, worked out from the records as they are now. */
function cashOf(ctx: TenantContext, row: Row) {
  const sales = ctx.sql.all<{ body: string }>(
    `SELECT body FROM sales WHERE register_id = ? AND sold_at >= ? AND sold_at < ? AND ${SINCE_OPEN}`,
    row.register_id, row.starts_at, row.ends_at ?? "~", row.id,
  ).reduce((sum, { body }) => sum + saleCashKept(JSON.parse(body) as SaleDocument), 0);
  const refunds = ctx.sql.all<{ body: string }>("SELECT body FROM refunds WHERE drawer_id = ?", row.id)
    .map((r) => JSON.parse(r.body) as RefundDocument);
  const events = ctx.sql.all<Event>(
    "SELECT kind, cents, left_cents, opening_cents, reason, received_at, actor_id, actor_name, approved_by_id, approved_by_name FROM drawer_events WHERE drawer_id = ? ORDER BY rowid",
    row.id,
  );
  const moved = (kind: "in" | "out") => events.filter((e) => e.kind === kind).reduce((sum, e) => sum + e.cents, 0);
  const cash = {
    opening_cents: row.opening_cents, sales_cash_cents: sales,
    refunds_cash_cents: refunds.reduce((sum, refund) => sum + refundCashPaid(refund), 0) + drawerCashOutCents(ctx.sql, row.id),
    cash_in_cents: moved("in"), cash_out_cents: moved("out"),
  };
  return { ...cash, expected_cents: expectedCash(cash), refunds, events };
}

/** Cash refunded from this drawer on sales that no drawer ever took in, as a made-up sale would be. */
function refundsOfUncounted(ctx: TenantContext, refunds: RefundDocument[]): boolean {
  return refunds.some((refund) => {
    if (refundCashPaid(refund) === 0) return false;
    const sale = ctx.sql.get<{ register_id: string; sold_at: string; received_at: string }>(
      "SELECT register_id, sold_at, received_at FROM sales WHERE command_id = ?", refund.sale_id);
    return !sale || !coveringRow(ctx, sale);
  });
}

/** Everything about a drawer. While it is open, only a manager or owner is told what should be in it. */
function view(ctx: TenantContext, row: Row, manager: boolean): Drawer {
  const { events, refunds, sales_cash_cents, refunds_cash_cents, expected_cents } = cashOf(ctx, row);
  const who = ({ actor_id, actor_name, received_at }: Event) => ({ actor_id, actor_name, received_at });
  const open = events.find((e) => e.kind === "open")!;
  const movements = events.filter((e) => e.kind === "in" || e.kind === "out")
    .map((e): DrawerMovement => ({ kind: e.kind as "in" | "out", amount_cents: e.cents, reason: e.reason, ...who(e) }));
  const counts = events.filter((e) => e.kind === "close" || e.kind === "correct").map((e): DrawerCount => ({
    kind: e.kind as "close" | "correct", counted_cents: e.cents, left_cents: e.left_cents!, opening_cents: e.opening_cents, reason: e.reason, ...who(e),
    ...(e.approved_by_id !== null && { approved_by: { id: e.approved_by_id, name: e.approved_by_name! } }),
  }));
  const previous = row.previous_id ? rowById(ctx, row.previous_id) : null;
  const opening_difference_cents = previous ? row.opening_cents - previous.left_cents! : 0;
  const closed = row.ends_at !== null;
  const shown = closed || manager;
  const difference_cents = closed ? row.counted_cents! - expected_cents : 0;
  const flags: DrawerFlag[] = [];
  if (difference_cents !== 0) flags.push("difference");
  if (row.late_at !== null) flags.push("late_sales");
  if (opening_difference_cents !== 0) flags.push("opening_difference");
  if (row.clock_off) flags.push("clock_off");
  if (shown && refundsOfUncounted(ctx, refunds)) flags.push("refund_of_uncounted_sale");
  if (counts.some((c) => c.kind === "correct")) flags.push("corrected");
  return {
    id: row.id, drawer_number: row.drawer_number, register_id: row.register_id, status: closed ? "closed" : "open",
    opened_at: row.starts_at, closed_at: row.ends_at, opened_by: who(open), note: open.reason, opening_cents: row.opening_cents,
    movements, counts, counted_cents: row.counted_cents, left_cents: row.left_cents,
    previous: previous ? { drawer_number: previous.drawer_number, left_cents: previous.left_cents! } : null,
    opening_difference_cents, flags,
    ...(shown && { sales_cash_cents, refunds_cash_cents, expected_cents }),
    ...(closed && { difference_cents }),
  };
}

/** Answer with a drawer. */
function answer(ctx: TenantContext, id: string): Drawer {
  const row = rowById(ctx, id);
  if (!row) throw notFound("That drawer");
  return view(ctx, row, hasRole(actorNow(ctx), "manager"));
}

/**
 * One command, once. The same `command_id` with the same content is answered from what is stored; with other
 * content it is refused.
 */
function once(ctx: TenantContext, command: { command_id: string }, what: string, run: (request: string) => string): DrawerResult {
  const request = JSON.stringify([what, command]);
  return ctx.sql.tx(() => {
    const stored = ctx.sql.get<{ drawer_id: string; request: string }>("SELECT drawer_id, request FROM drawer_events WHERE command_id = ?", command.command_id);
    if (stored) {
      if (stored.request !== request) throw conflict("idempotency_conflict", "Something else is already recorded under this number. Reload and try again.");
      return { status: 200 as const, body: { status: "already_accepted" as const, drawer: answer(ctx, stored.drawer_id) } };
    }
    return { status: 201 as const, body: { status: "accepted" as const, drawer: answer(ctx, run(request)) } };
  });
}

interface NewEvent {
  command_id: string; drawer_id: string; kind: Event["kind"]; cents: number; left_cents?: number; opening_cents?: number | null;
  reason: string; request: string; business_date?: string; approved_by?: Actor | null;
}

function record(ctx: TenantContext, event: NewEvent): void {
  const actor = actorNow(ctx);
  ctx.sql.run(
    `INSERT INTO drawer_events (command_id, drawer_id, kind, cents, left_cents, opening_cents, reason, business_date, received_at, actor_id, actor_name, request, approved_by_id, approved_by_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    event.command_id, event.drawer_id, event.kind, event.cents, event.left_cents ?? null, event.opening_cents ?? null,
    event.reason, event.business_date ?? today(ctx), nowIso(ctx), actor?.id ?? null, actor?.name ?? null, event.request,
    event.approved_by?.id ?? null, event.approved_by?.name ?? null,
  );
}

const clockOff = (ctx: TenantContext, at: string): boolean => Math.abs(Date.parse(at) - ctx.now().getTime()) > CLOCK_SLACK_MS;
const notFuture = (ctx: TenantContext, at: string): string => {
  const now = ctx.now().getTime();
  const claimed = Date.parse(at);
  return new Date(claimed > now + CLOCK_SLACK_MS ? now : claimed).toISOString();
};
const later = (a: string, b: string): string => (a > b ? a : b);
const after = (at: string): string => new Date(Date.parse(at) + 1).toISOString();

export function openDrawer(ctx: TenantContext, input: unknown): DrawerResult {
  const command = parse(openSchema, input);
  return once(ctx, command, "open", (request) => {
    if (openRow(ctx, command.register_id)) throw conflict("drawer_open", "A drawer is already open on this till. Count and close it first.");
    const previous = lastRow(ctx, command.register_id);
    // Drawers of one till never overlap, even after its clock is set back. A time far ahead is not taken.
    const opened = notFuture(ctx, command.at);
    const starts = previous ? later(opened, previous.ends_at!) : opened;
    ctx.sql.run(
      "INSERT INTO drawers (id, drawer_number, register_id, starts_at, opening_cents, previous_id, clock_off) VALUES (?, ?, ?, ?, ?, ?, ?)",
      command.command_id, `D-${takeNumbers(ctx.sql, "pos_drawer")}`, command.register_id, starts, command.opening_cents,
      previous?.id ?? null, clockOff(ctx, command.at) ? 1 : 0,
    );
    record(ctx, { command_id: command.command_id, drawer_id: command.command_id, kind: "open", cents: command.opening_cents, reason: command.note, request });
    return command.command_id;
  });
}

function stillOpen(ctx: TenantContext, id: string): Row {
  const row = rowById(ctx, id);
  if (!row) throw notFound("That drawer");
  if (row.ends_at !== null) {
    const by = ctx.sql.get<{ actor_name: string | null }>("SELECT actor_name FROM drawer_events WHERE drawer_id = ? AND kind = 'close' LIMIT 1", id);
    throw conflict("drawer_closed", `Drawer ${row.drawer_number} has already been closed by ${by?.actor_name ?? "someone else"}. Nothing was changed.`);
  }
  return row;
}

export function moveCash(ctx: TenantContext, id: string, input: unknown): DrawerResult {
  const command = parse(movementSchema, input);
  return once(ctx, command, `move ${id}`, (request) => {
    stillOpen(ctx, id);
    const date = today(ctx);
    record(ctx, { command_id: command.command_id, drawer_id: id, kind: command.kind, cents: command.amount_cents, reason: command.reason, request, business_date: date });
    noteLateDrawer(ctx, date);
    return id;
  });
}

function requireLeft(counted: number, left: number): void {
  if (left > counted) throw new AppError(422, "bad_drawer", "The cash left in the drawer cannot be more than the cash counted.");
}

/**
 * Where a drawer ends by the till's clock. A sale the server already holds was rung before this count, so
 * an earlier time does not push it out. A time far ahead is not taken, or later sales would fall in here.
 */
function endOf(ctx: TenantContext, row: Row, at: string): string {
  let end = later(notFuture(ctx, at), after(row.starts_at));
  const held = ctx.sql.get<{ sold_at: string }>(
    `SELECT sold_at FROM sales WHERE register_id = ? AND sold_at >= ? AND sold_at <= ? AND ${SINCE_OPEN} ORDER BY sold_at DESC LIMIT 1`,
    row.register_id, row.starts_at, new Date(ctx.now().getTime() + HELD_SALE_MS).toISOString(), row.id,
  );
  if (held) end = later(end, after(held.sold_at));
  return end;
}

export function closeDrawer(ctx: TenantContext, id: string, input: unknown): DrawerResult {
  const command = parse(closeSchema, input);
  requireLeft(command.counted_cents, command.left_cents);
  return once(ctx, command, `close ${id}`, (request) => {
    const row = stillOpen(ctx, id);
    const date = today(ctx);
    const end = endOf(ctx, row, command.at);
    ctx.sql.run(
      "UPDATE drawers SET ends_at = ?, counted_cents = ?, left_cents = ?, business_date = ?, clock_off = max(clock_off, ?) WHERE id = ?",
      end, command.counted_cents, command.left_cents, date, clockOff(ctx, command.at) ? 1 : 0, id,
    );
    record(ctx, { command_id: command.command_id, drawer_id: id, kind: "close", cents: command.counted_cents, left_cents: command.left_cents, reason: command.note, request });
    if (command.counted_cents !== cashOf(ctx, rowById(ctx, id)!).expected_cents) noteLateDrawer(ctx, date);
    return id;
  });
}

export function correctCount(ctx: TenantContext, id: string, input: unknown): DrawerResult {
  const command = parse(correctionSchema, input);
  requireLeft(command.counted_cents, command.left_cents);
  return once(ctx, command, `correct ${id}`, (request) => {
    const row = rowById(ctx, id);
    if (!row) throw notFound("That drawer");
    if (row.ends_at === null) throw conflict("drawer_open", "This drawer has not been counted yet. Close it with the count instead.");
    const approved_by = approvalFor(ctx, "drawer");
    const opening = command.opening_cents ?? row.opening_cents;
    const before = row.counted_cents! - cashOf(ctx, row).expected_cents;
    ctx.sql.run("UPDATE drawers SET opening_cents = ?, counted_cents = ?, left_cents = ? WHERE id = ?", opening, command.counted_cents, command.left_cents, id);
    record(ctx, {
      command_id: command.command_id, drawer_id: id, kind: "correct", cents: command.counted_cents, left_cents: command.left_cents,
      opening_cents: opening === row.opening_cents ? null : opening, reason: command.reason, request, approved_by,
    });
    if (command.counted_cents - cashOf(ctx, rowById(ctx, id)!).expected_cents !== before) noteLateDrawer(ctx, row.business_date!);
    return id;
  });
}

/** Call inside the transaction that stores a sale. A counted drawer keeps its count and is pointed out. */
export function noteDrawerSale(ctx: TenantContext, sale: SaleDocument): void {
  if (saleCashKept(sale) === 0) return;
  // It is arriving now, so after every open there is.
  const row = coveringRow(ctx, { ...sale, received_at: nowIso(ctx) });
  if (!row || row.ends_at === null) return;
  ctx.sql.run("UPDATE drawers SET late_at = ? WHERE id = ?", nowIso(ctx), row.id);
  noteLateDrawer(ctx, row.business_date!);
}

export interface DrawerJournal { cash_in_cents: number; cash_out_cents: number; over_cents: number }

/** A day's cash in and out, and the over (or short, below zero) of the drawers counted that day. */
export function drawerDay(ctx: TenantContext, date: string): DrawerJournal {
  const moved = ctx.sql.all<{ kind: "in" | "out"; cents: number }>(
    "SELECT kind, cents FROM drawer_events WHERE business_date = ? AND kind IN ('in', 'out')", date,
  );
  const total = (kind: "in" | "out") => moved.filter((m) => m.kind === kind).reduce((sum, m) => sum + m.cents, 0);
  const over = ctx.sql.all<Row>("SELECT * FROM drawers WHERE business_date = ?", date)
    .reduce((sum, row) => sum + row.counted_cents! - cashOf(ctx, row).expected_cents, 0);
  return { cash_in_cents: total("in"), cash_out_cents: total("out"), over_cents: over };
}

export function getDrawer(ctx: TenantContext, id: string): Drawer {
  requireRole(ctx, "associate");
  return answer(ctx, id);
}

/** The till's open drawer, if any, and what the last close left in it. */
export function currentDrawer(ctx: TenantContext, register: string | null): { drawer: Drawer | null; last_left_cents: number | null } {
  if (!register || !registerId.safeParse(register).success) throw new AppError(400, "bad_query", "Add the till, such as register_id=R1.");
  const open = openRow(ctx, register);
  if (open) return { drawer: view(ctx, open, hasRole(actorNow(ctx), "manager")), last_left_cents: null };
  return { drawer: null, last_left_cents: lastRow(ctx, register)?.left_cents ?? null };
}

/** Newest opened first, for a manager. The cursor is the last rowid of the page before. */
export function listDrawers(ctx: TenantContext, page: PageRequest = {}): Page<Drawer> {
  requireRole(ctx, "manager");
  const limit = pageLimit(page);
  if (page.cursor && !/^\d{1,15}$/.test(page.cursor)) throw new AppError(400, "bad_cursor", "This page of drawers could not be found. Start again from the first page.");
  const rows = ctx.sql.all<Row & { seq: number }>(
    "SELECT rowid AS seq, * FROM drawers WHERE rowid < ? ORDER BY rowid DESC LIMIT ?",
    page.cursor ? Number(page.cursor) : Number.MAX_SAFE_INTEGER, limit + 1,
  );
  const items = rows.slice(0, limit);
  return { items: items.map((row) => view(ctx, row, true)), next_cursor: rows.length > limit ? String(items[items.length - 1]!.seq) : null };
}

/** One day's cash that is in no drawer, so it is seen rather than lost. */
export function uncountedCash(ctx: TenantContext, date: string | null): { date: string; total_cents: number; items: UncountedCash[] } {
  requireRole(ctx, "manager");
  if (!date || !IsoDate.safeParse(date).success) throw new AppError(400, "bad_query", "Add the day, such as date=2026-01-31.");
  const items: UncountedCash[] = [];
  for (const { body, received_at } of ctx.sql.all<{ body: string; received_at: string }>("SELECT body, received_at FROM sales WHERE business_date = ?", date)) {
    const sale = JSON.parse(body) as SaleDocument;
    const cash_cents = saleCashKept(sale);
    if (cash_cents === 0 || coveringRow(ctx, { ...sale, received_at })) continue;
    items.push({ kind: "sale", id: sale.sale_id, receipt_number: sale.receipt_number, register_id: sale.register_id, at: sale.sold_at, cash_cents, why: "no_open_drawer" });
  }
  for (const row of ctx.sql.all<{ body: string; drawer_id: string | null; register_id: string | null }>(
    "SELECT body, drawer_id, register_id FROM refunds WHERE business_date = ?", date,
  )) {
    const refund = JSON.parse(row.body) as RefundDocument;
    const paid = refundCashPaid(refund);
    if (paid === 0 || row.drawer_id !== null) continue;
    items.push({
      kind: "refund", id: refund.refund_id, receipt_number: refund.receipt_number, register_id: row.register_id, at: refund.refunded_at,
      cash_cents: -paid, why: row.register_id === null ? "till_not_recorded" : "no_open_drawer",
    });
  }
  for (const out of uncountedCashOuts(ctx.sql, date)) {
    items.push({
      kind: "refund", id: out.id, receipt_number: out.account_number, register_id: out.register_id, at: out.created_at,
      cash_cents: -out.cash_paid_cents, why: out.register_id === null ? "till_not_recorded" : "no_open_drawer",
    });
  }
  items.sort((a, b) => (a.at < b.at ? -1 : 1));
  return { date, total_cents: items.reduce((sum, item) => sum + item.cash_cents, 0), items };
}
