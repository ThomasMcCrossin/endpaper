// Closing remaining copies of a sent supplier order short, and undoing a close.
// Closing only updates Endpaper: nothing is sent to the supplier, and received/billed figures never change.
import { CLOSE_REASONS, type CloseReason, type OrderClosure, type OrderClosureLine, type OrderDetail } from "@endpaper/admin";
import { normalizeIsbn } from "@endpaper/edi";
import { z } from "zod";
import { type TenantContext, nowIso } from "../context.ts";
import { conflict } from "../errors.ts";
import { getOrder, orderLines, readOrderRow } from "./orders.ts";
import { invalid, parseInput } from "./partners.ts";
import { closedCopies, lineProgress, openLineCopies, receivedCopies, recomputeOrder, substitutesToCome, supplierCancelledOpen } from "./reconcile.ts";

const commandId = z.string({ error: "This form has no usable id." }).regex(/^[A-Za-z0-9_-]{1,64}$/, "This form has no usable id.");
const noteField = z.string().trim().max(500, "Use 500 characters or fewer.").nullable().optional().transform((v) => v || null);
const lineTarget = z.strictObject({
  isbn13: z.string({ error: "Enter an ISBN." }).transform((value, check) => {
    const isbn = normalizeIsbn(value);
    if (isbn) return isbn;
    check.addIssue({ code: "custom", message: "This is not a valid ISBN." });
    return z.NEVER;
  }),
  quantity: z.number({ error: "Enter a whole number of copies, at least 1." }).int("Enter a whole number of copies, at least 1.").min(1, "Enter a whole number of copies, at least 1.").max(999_999, "Enter a whole number of copies, at most 999999.").optional(),
});

const closeSchema = z.strictObject({
  command_id: commandId,
  reason: z.enum(CLOSE_REASONS, { error: "Choose a reason for closing." }),
  note: noteField,
  mode: z.enum(["remaining", "supplier_cancelled"]).optional(),
  lines: z.array(lineTarget).min(1, "Choose at least one line to close.").max(2_000).optional(),
});

const reopenSchema = z.strictObject({
  command_id: commandId,
  note: noteField,
  lines: z.array(lineTarget).min(1, "Choose at least one line to reopen.").max(2_000).optional(),
});

interface ClosureRow {
  id: string;
  command_id: string;
  order_id: string;
  kind: "close" | "reopen";
  reason: CloseReason | "reopened";
  note: string | null;
  unit_count: number;
  lines: string;
  body: string;
  created_at: string;
  actor_id: string | null;
  actor_name: string | null;
}

export interface ClosureResult {
  status: "recorded" | "already_recorded";
  closure: OrderClosure;
  order: OrderDetail;
}

const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v);

const toClosure = (row: ClosureRow): OrderClosure => ({
  id: row.id,
  command_id: row.command_id,
  order_id: row.order_id,
  kind: row.kind,
  reason: row.reason,
  note: row.note,
  unit_count: row.unit_count,
  lines: JSON.parse(row.lines) as OrderClosureLine[],
  created_at: row.created_at,
  actor_id: row.actor_id,
  actor_name: row.actor_name,
});

/** Ordered total per ISBN (an ISBN may appear on more than one line). */
function orderedByIsbn(ctx: TenantContext, orderId: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of orderLines(ctx, orderId)) out.set(line.isbn13, (out.get(line.isbn13) ?? 0) + line.qty);
  return out;
}

/** Merge repeated ISBNs in a request list. */
function mergeTargets(targets: readonly { isbn13: string; quantity?: number | undefined }[]): Map<string, number | undefined> {
  const out = new Map<string, number | undefined>();
  for (const target of targets) {
    if (!out.has(target.isbn13)) { out.set(target.isbn13, target.quantity); continue; }
    const prev = out.get(target.isbn13);
    out.set(target.isbn13, prev === undefined || target.quantity === undefined ? undefined : prev + target.quantity);
  }
  return out;
}

export function listOrderClosures(ctx: TenantContext, orderId: string): OrderClosure[] {
  return ctx.sql.all<ClosureRow>(
    "SELECT * FROM order_closures INDEXED BY order_closures_order WHERE order_id = ? ORDER BY id ASC",
    orderId,
  ).map(toClosure);
}

/**
 * Close remaining open copies of a sent order (all remaining, supplier-cancelled copies, or chosen lines).
 * Idempotent on `command_id`; concurrent closes by different people never double-close.
 */
export function closeOrderShort(ctx: TenantContext, orderId: string, input: unknown): ClosureResult {
  const data = parseInput(closeSchema, input);
  if (data.reason === "other" && !data.note) {
    throw invalid("note", "Enter a short note explaining why these copies are being closed.");
  }
  const body = stable({ kind: "close", order_id: orderId, reason: data.reason, note: data.note, mode: data.mode ?? null, lines: data.lines ?? null });

  const recorded = ctx.sql.tx(() => {
    const existing = ctx.sql.get<ClosureRow>("SELECT * FROM order_closures WHERE command_id = ?", data.command_id);
    if (existing) {
      if (existing.body !== body) {
        throw conflict("idempotency_conflict", "This form was already used for a different change, so nothing was changed.");
      }
      return { status: "already_recorded" as const, closure: toClosure(existing) };
    }

    const row = readOrderRow(ctx, orderId);
    const po = `PO ${row.po_number}`;
    if (row.status === "draft") {
      throw conflict("order_not_sent", `${po} is still a draft. Delete or edit it instead of closing it short.`);
    }
    if (row.status === "frozen") {
      throw conflict("order_not_sent", `${po} has not been sent yet. Cancel its unsent file instead of closing it short.`);
    }
    // A 997 rejection with later supplier documents leaves the order in progress, so it can still be closed.
    if (row.status === "rejected") {
      throw conflict("order_rejected", `${po} was rejected by the supplier. Reopen it as a draft if you need to change it.`);
    }

    const rawLines = orderLines(ctx, orderId);
    const ordered = orderedByIsbn(ctx, orderId);
    const progress = lineProgress(ctx, orderId);
    const received = receivedCopies(ctx, orderId);
    const closed = closedCopies(ctx, orderId);
    let subsLeft = substitutesToCome(rawLines, progress, received, closed);

    const openOf = (isbn13: string, consumeSubs: boolean): number => {
      const qty = ordered.get(isbn13) ?? 0;
      const sub = Math.min(progress.get(isbn13)?.substituted ?? 0, qty);
      const rec = received.get(isbn13) ?? 0;
      const cl = closed.get(isbn13) ?? 0;
      const openOrig = openLineCopies(qty, sub, rec, cl);
      const closedSubs = Math.min(sub, Math.max(0, cl - Math.max(0, qty - sub - rec)));
      const openSub = Math.min(Math.max(0, sub - closedSubs), subsLeft);
      if (consumeSubs) subsLeft -= openSub;
      return openOrig + openSub;
    };

    const applied: OrderClosureLine[] = [];
    if (data.lines) {
      for (const [isbn13, requested] of mergeTargets(data.lines)) {
        if (!ordered.has(isbn13)) throw invalid("lines", `ISBN ${isbn13} is not on ${po}.`);
        const open = openOf(isbn13, false);
        if (open === 0) throw conflict("nothing_to_close", `ISBN ${isbn13} on ${po} has no open copies left to close.`);
        const qty = requested ?? open;
        if (qty > open) {
          throw conflict("quantity_changed", `Only ${open} ${open === 1 ? "copy" : "copies"} of ${isbn13} ${open === 1 ? "is" : "are"} still open on ${po}. Refresh the page and try again.`);
        }
        const sub = Math.min(progress.get(isbn13)?.substituted ?? 0, ordered.get(isbn13) ?? 0);
        const openOrig = openLineCopies(ordered.get(isbn13) ?? 0, sub, received.get(isbn13) ?? 0, closed.get(isbn13) ?? 0);
        subsLeft = Math.max(0, subsLeft - Math.max(0, qty - openOrig));
        applied.push({ isbn13, quantity: qty });
      }
    } else if (data.mode === "supplier_cancelled") {
      for (const [isbn13, qty] of ordered) {
        const p = progress.get(isbn13);
        const count = supplierCancelledOpen(qty, p?.substituted ?? 0, received.get(isbn13) ?? 0, closed.get(isbn13) ?? 0, p?.cancelled ?? 0);
        if (count > 0) applied.push({ isbn13, quantity: count });
      }
      if (!applied.length) {
        throw conflict("nothing_to_close", `There are no supplier-cancelled copies left to close on ${po}.`);
      }
    } else {
      for (const [isbn13] of ordered) {
        const open = openOf(isbn13, true);
        if (open > 0) applied.push({ isbn13, quantity: open });
      }
      if (!applied.length) {
        throw conflict("nothing_to_close", `${po} has no open copies left to close.`);
      }
    }

    for (const { isbn13, quantity } of applied) {
      ctx.sql.run(
        "INSERT INTO order_closed (order_id, isbn13, closed) VALUES (?, ?, ?) ON CONFLICT (order_id, isbn13) DO UPDATE SET closed = closed + excluded.closed",
        orderId, isbn13, quantity,
      );
    }

    const closure: OrderClosure = {
      id: ctx.id("cl"),
      command_id: data.command_id,
      order_id: orderId,
      kind: "close",
      reason: data.reason,
      note: data.note,
      unit_count: applied.reduce((sum, line) => sum + line.quantity, 0),
      lines: applied,
      created_at: nowIso(ctx),
      actor_id: ctx.actor?.id ?? null,
      actor_name: ctx.actor?.name ?? null,
    };
    ctx.sql.run(
      `INSERT INTO order_closures (id, command_id, order_id, kind, reason, note, unit_count, lines, body, created_at, actor_id, actor_name)
       VALUES (?, ?, ?, 'close', ?, ?, ?, ?, ?, ?, ?, ?)`,
      closure.id, closure.command_id, closure.order_id, closure.reason, closure.note, closure.unit_count,
      JSON.stringify(closure.lines), body, closure.created_at, closure.actor_id, closure.actor_name,
    );
    recomputeOrder(ctx, orderId);
    return { status: "recorded" as const, closure };
  });

  return { ...recorded, order: getOrder(ctx, orderId) };
}

/**
 * Undo a close short (all closed copies on the order, or chosen lines), recording who, when, how many and why.
 * Idempotent on `command_id`; concurrent reopens never go below zero.
 */
export function reopenOrderShort(ctx: TenantContext, orderId: string, input: unknown): ClosureResult {
  const data = parseInput(reopenSchema, input);
  const body = stable({ kind: "reopen", order_id: orderId, note: data.note, lines: data.lines ?? null });

  const recorded = ctx.sql.tx(() => {
    const existing = ctx.sql.get<ClosureRow>("SELECT * FROM order_closures WHERE command_id = ?", data.command_id);
    if (existing) {
      if (existing.body !== body) {
        throw conflict("idempotency_conflict", "This form was already used for a different change, so nothing was changed.");
      }
      return { status: "already_recorded" as const, closure: toClosure(existing) };
    }

    const row = readOrderRow(ctx, orderId);
    const po = `PO ${row.po_number}`;
    const ordered = orderedByIsbn(ctx, orderId);
    const closed = closedCopies(ctx, orderId);

    const applied: OrderClosureLine[] = [];
    if (data.lines) {
      for (const [isbn13, requested] of mergeTargets(data.lines)) {
        if (!ordered.has(isbn13)) throw invalid("lines", `ISBN ${isbn13} is not on ${po}.`);
        const current = closed.get(isbn13) ?? 0;
        if (current === 0) throw conflict("nothing_to_reopen", `ISBN ${isbn13} on ${po} has no closed copies to reopen.`);
        const qty = requested ?? current;
        if (qty > current) {
          throw conflict("quantity_changed", `Only ${current} closed ${current === 1 ? "copy" : "copies"} of ${isbn13} ${current === 1 ? "is" : "are"} left to reopen on ${po}. Refresh the page and try again.`);
        }
        applied.push({ isbn13, quantity: qty });
      }
    } else {
      for (const [isbn13] of ordered) {
        const current = closed.get(isbn13) ?? 0;
        if (current > 0) applied.push({ isbn13, quantity: current });
      }
      if (!applied.length) {
        throw conflict("nothing_to_reopen", `${po} has no closed copies to reopen.`);
      }
    }

    for (const { isbn13, quantity } of applied) {
      const remaining = (closed.get(isbn13) ?? 0) - quantity;
      if (remaining <= 0) ctx.sql.run("DELETE FROM order_closed WHERE order_id = ? AND isbn13 = ?", orderId, isbn13);
      else ctx.sql.run("UPDATE order_closed SET closed = ? WHERE order_id = ? AND isbn13 = ?", remaining, orderId, isbn13);
    }

    const closure: OrderClosure = {
      id: ctx.id("cl"),
      command_id: data.command_id,
      order_id: orderId,
      kind: "reopen",
      reason: "reopened",
      note: data.note,
      unit_count: applied.reduce((sum, line) => sum + line.quantity, 0),
      lines: applied,
      created_at: nowIso(ctx),
      actor_id: ctx.actor?.id ?? null,
      actor_name: ctx.actor?.name ?? null,
    };
    ctx.sql.run(
      `INSERT INTO order_closures (id, command_id, order_id, kind, reason, note, unit_count, lines, body, created_at, actor_id, actor_name)
       VALUES (?, ?, ?, 'reopen', 'reopened', ?, ?, ?, ?, ?, ?, ?)`,
      closure.id, closure.command_id, closure.order_id, closure.note, closure.unit_count,
      JSON.stringify(closure.lines), body, closure.created_at, closure.actor_id, closure.actor_name,
    );
    recomputeOrder(ctx, orderId);
    return { status: "recorded" as const, closure };
  });

  return { ...recorded, order: getOrder(ctx, orderId) };
}
