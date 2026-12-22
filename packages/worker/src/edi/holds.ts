// A send hold stops every transmission for the store.
import type { SendHold } from "@endpaper/admin";
import { z } from "zod";
import { requireRole } from "../auth.ts";
import { type TenantContext, nowIso } from "../context.ts";
import { deleteSetting, groupCounter, isaCounter, raiseCounter, readSetting, takeNumbers, writeSetting } from "../db/store.ts";
import { AppError, conflict } from "../errors.ts";
import { parseInput } from "./partners.ts";

const KEY = "send_hold";
const RESTORES = "restores_settled";

const holdSchema = z.object({
  reason: z.enum(["operator", "restore"], { error: "Choose why sending is held." }),
  note: z.string({ error: "Say why sending is held." }).trim().max(500, "Use 500 characters or fewer."),
});
const numberMessage = "Enter the last control number the partner received, or 0 if none.";
const releaseSchema = z.object({
  last_control_numbers: z.record(
    z.string(),
    z.number({ error: numberMessage }).int(numberMessage).min(0, numberMessage).max(999_999_000, numberMessage),
  ).default({}),
});

export function getSendHold(ctx: TenantContext): SendHold | null {
  return readSetting<SendHold>(ctx.sql, KEY);
}

export function placeSendHold(ctx: TenantContext, input: unknown): SendHold {
  const data = parseInput(holdSchema, input);
  return ctx.sql.tx(() => {
    const current = getSendHold(ctx);
    // A later operator hold must not replace a restore hold and so skip its control-number check.
    if (current?.reason === "restore") return current;
    const hold: SendHold = { ...data, since: current?.since ?? nowIso(ctx) };
    writeSetting(ctx, KEY, hold);
    return hold;
  });
}

/** Goes up each time a restore hold is released. */
export const restoresSettled = (ctx: TenantContext): number =>
  ctx.sql.get<{ value: number }>("SELECT value FROM counters WHERE name = ?", RESTORES)?.value ?? 0;

/**
 * The backup says these files were never sent, but the partner has already seen their numbers. Ask
 * a person about each instead of risking a second copy of an order.
 */
function questionUnsent(ctx: TenantContext, partnerId: string, last: number): void {
  const reason = "The supplier has already received this control number, so this file may have been sent before the restore. Ask them, then mark it delivered or send it again.";
  ctx.sql.run(
    "UPDATE outbound SET status = 'unknown', next_attempt_at = NULL, last_error = ? WHERE status = 'queued' AND partner_id = ? AND isa13 <= ?",
    reason, partnerId, last,
  );
  ctx.sql.run(
    `UPDATE outbound SET status = 'unknown', next_attempt_at = NULL, last_error = ?
     WHERE status IN ('frozen', 'sending', 'manual', 'failed', 'unknown') AND status IN ('frozen', 'sending', 'manual', 'failed') AND partner_id = ? AND isa13 <= ?`,
    reason, partnerId, last,
  );
}

export function releaseSendHold(ctx: TenantContext, input: unknown = {}): void {
  const { last_control_numbers: numbers } = parseInput(releaseSchema, input);
  ctx.sql.tx(() => {
    const hold = getSendHold(ctx);
    if (!hold) return;
    // Only the owner can say that a restored store may trade again.
    requireRole(ctx, hold.reason === "restore" ? "owner" : "manager");
    if (hold.reason === "restore") {
      const partners = ctx.sql.all<{ id: string; name: string; status: string }>("SELECT id, name, status FROM partners ORDER BY id");
      const fields: Record<string, string> = {};
      for (const { id, name, status } of partners) {
        // The backup may be older than a partner's first file, so having none here proves nothing.
        if (numbers[id] === undefined && (status !== "setup" || ctx.sql.get("SELECT 1 FROM outbound WHERE partner_id = ? LIMIT 1", id)))
          fields[`last_control_numbers.${id}`] = `Ask ${name} for the last interchange control number (ISA13) they received from you.`;
      }
      for (const id of Object.keys(numbers)) {
        if (!partners.some((partner) => partner.id === id)) fields[`last_control_numbers.${id}`] = "This trading partner does not exist.";
      }
      if (Object.keys(fields).length)
        throw new AppError(422, "invalid", "Each partner's last control number is needed before sending can resume.", fields);
      // The restored counters are behind what partners have already seen.
      for (const [id, last] of Object.entries(numbers)) {
        raiseCounter(ctx.sql, isaCounter(id), last);
        raiseCounter(ctx.sql, groupCounter(id), last);
        questionUnsent(ctx, id, last);
      }
      takeNumbers(ctx.sql, RESTORES);
    }
    deleteSetting(ctx.sql, KEY);
  });
}

/** Release the hold a restore placed, and no other. */
export function releaseRestoreHold(ctx: TenantContext, input: unknown): void {
  requireRole(ctx, "owner");
  if (getSendHold(ctx)?.reason !== "restore") throw conflict("no_restore_hold", "Sending is not held because of a restore.");
  releaseSendHold(ctx, input);
}
