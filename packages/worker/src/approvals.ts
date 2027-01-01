// Who may refund and who may approve. Refunds, stored value and the cash drawer call this inside the
// transaction that writes, and screens read the same answer.
import { type ApprovalChange, type ApprovalSettings, type ApprovalsView, type Permission, PERMISSIONS, type Permissions, type Role } from "@endpaper/admin";
import type { ApprovalArea, PosPermissions } from "@endpaper/pos/approvals";
import { z } from "zod";
import { requireRole } from "./auth.ts";
import { type Actor, type TenantContext, nowIso } from "./context.ts";
import { readSetting, writeSetting } from "./db/store.ts";
import { parseInput } from "./edi/partners.ts";
import { conflict } from "./errors.ts";
import { anyApproverHasPin, approversWithoutPin } from "./till.ts";

export type { ApprovalArea };

const SHOWN_CHANGES = 20;

const PERMISSION_NAMES = Object.keys(PERMISSIONS) as Permission[];
const byName = (allowed: (name: Permission) => boolean): Permissions =>
  Object.fromEntries(PERMISSION_NAMES.map((name) => [name, allowed(name)])) as Permissions;

export const roleDefaults = (role: Role): Permissions => byName((name) => (PERMISSIONS[name] as readonly Role[]).includes(role));

/** The person's own overrides, else their role's defaults. Owners always have everything. */
export function permissionsOf(ctx: TenantContext, person: { id: string; role: Role }): Permissions {
  const usual = roleDefaults(person.role);
  if (person.role === "owner") return usual;
  const own = new Map(ctx.sql.all<{ permission: string; allowed: number }>("SELECT permission, allowed FROM staff_permissions WHERE staff_id = ?", person.id)
    .map((row) => [row.permission, row.allowed === 1]));
  return byName((name) => own.get(name) ?? usual[name]);
}

/** Absent is off. */
const isOn = (ctx: TenantContext, area: ApprovalArea): boolean => readSetting<boolean>(ctx.sql, `approvals.${area}`) === true;

const needsApproval = (ctx: TenantContext, area: ApprovalArea, actor: Actor): boolean =>
  isOn(ctx, area) && (actor.unproven === true || !permissionsOf(ctx, actor).may_approve);

/**
 * Who approved an action in `area`, to record as approved_by: null while the area's setting is off, the
 * signed-in person when they may approve, else `ctx.approver`. Call inside the transaction that writes.
 */
export function approvalFor(ctx: TenantContext, area: ApprovalArea): Actor | null {
  // Looked up even when not needed, so a bad proof records nothing.
  const other = ctx.approver?.() ?? null;
  const actor = requireRole(ctx, "associate");
  if (!isOn(ctx, area)) return null;
  if (!needsApproval(ctx, area, actor)) return actor;
  if (other && permissionsOf(ctx, other).may_approve) return other;
  throw conflict("approval_needed", "This needs approval from someone who may approve.");
}

/** For refunds only, whatever the setting. Call inside the transaction that writes. */
export function assertMayRefund(ctx: TenantContext): void {
  const actor = requireRole(ctx, "associate");
  const { may_refund, may_approve } = permissionsOf(ctx, actor);
  // An approver picked without their PIN does not count as one where approval is asked for.
  const approver = may_approve && !(actor.unproven && isOn(ctx, "refunds"));
  if (!may_refund && !approver) throw conflict("refund_not_allowed", "You may not make refunds. Ask someone who may.");
}

export function posPermissions(ctx: TenantContext): PosPermissions {
  const actor = requireRole(ctx, "associate");
  const area = (name: ApprovalArea) => ({ needs_approval: needsApproval(ctx, name, actor) });
  const own = permissionsOf(ctx, actor);
  // Someone who may approve is never stopped, so the screen is told they may refund.
  return { ...own, may_refund: own.may_refund || own.may_approve, areas: { refunds: area("refunds"), stored_value: area("stored_value"), drawer: area("drawer") } };
}

// --- The owner's side ----------------------------------------------------------------------------

const settings = (ctx: TenantContext): ApprovalSettings =>
  ({ refunds: isOn(ctx, "refunds"), stored_value: isOn(ctx, "stored_value"), drawer: isOn(ctx, "drawer") });

export function approvalsView(ctx: TenantContext): ApprovalsView {
  requireRole(ctx, "owner");
  const changes = ctx.sql.all<Omit<ApprovalChange, "old_value" | "new_value"> & { old_value: number; new_value: number }>(
    "SELECT at, actor_id, actor_name, subject_id, subject_name, what, old_value, new_value FROM approval_changes WHERE id < '~' ORDER BY id DESC LIMIT ?",
    SHOWN_CHANGES,
  ).map((row) => ({ ...row, old_value: row.old_value === 1, new_value: row.new_value === 1 }));
  return { settings: settings(ctx), changes, without_pin: approversWithoutPin(ctx) };
}

/** Writes down a change by the signed-in person, if it is one. Call inside the transaction that makes it. */
export function recordApprovalChange(
  ctx: TenantContext, subject: { id: string; name: string } | null, what: ApprovalChange["what"], before: boolean, after: boolean,
): void {
  if (before === after) return;
  const by = requireRole(ctx, "owner");
  ctx.sql.run(
    "INSERT INTO approval_changes (id, at, actor_id, actor_name, subject_id, subject_name, what, old_value, new_value) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ctx.id("approval"), nowIso(ctx), by.id, by.name, subject?.id ?? null, subject?.name ?? null, what, Number(before), Number(after),
  );
}

const choice = z.boolean({ error: "Choose on or off." }).optional();
const settingsSchema = z.strictObject({ refunds: choice, stored_value: choice, drawer: choice });

/** Areas left out stay as they are. */
export function setApprovalSettings(ctx: TenantContext, input: unknown): ApprovalSettings {
  requireRole(ctx, "owner");
  const changes = parseInput(settingsSchema, input);
  return ctx.sql.tx(() => {
    requireRole(ctx, "owner");
    // Approval is a name and that person's PIN, so one approver needs a PIN first.
    if (Object.values(changes).includes(true) && !anyApproverHasPin(ctx)) {
      throw conflict("pin_needed", "Set a PIN for someone who may approve first.");
    }
    for (const area of ["refunds", "stored_value", "drawer"] as const) {
      const value = changes[area];
      if (value === undefined) continue;
      recordApprovalChange(ctx, null, area, isOn(ctx, area), value);
      // Off is written too: a choice made here outlasts a restore of an older backup.
      writeSetting(ctx, `approvals.${area}`, value);
    }
    return settings(ctx);
  });
}
