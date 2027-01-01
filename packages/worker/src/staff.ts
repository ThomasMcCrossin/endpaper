// Staff accounts, managed by the owner. Nobody is deleted, so a record's actor can always be looked up.
import { type Permission, PERMISSIONS, type Permissions, ROLES, type Role, type StaffMember, type StaffWithKey } from "@endpaper/admin";
import { z } from "zod";
import { permissionsOf, recordApprovalChange, roleDefaults } from "./approvals.ts";
import { hashKey, newStaffKey, requireRole } from "./auth.ts";
import { bumpAllTills, clearStaffAndBumpTills, dropTakenPin } from "./till.ts";
import { type TenantContext, nowIso } from "./context.ts";
import { invalid, parseInput } from "./edi/partners.ts";
import { conflict, notFound } from "./errors.ts";

const MAX_STAFF = 200;
const COLUMNS = "id, name, email, role, active, created_at, updated_at, last_sign_in_at";

const staffSchema = z.object({
  name: z.string({ error: "Enter the person's name." }).trim().min(1, "Enter the person's name.").max(80, "Use 80 characters or fewer."),
  email: z.string({ error: "Enter an email address." }).trim().pipe(z.email("Enter an email address.")),
  role: z.enum(ROLES, { error: "Choose a role." }),
});

interface StaffRow { id: string; name: string; email: string; role: Role; active: number; created_at: string; updated_at: string; last_sign_in_at: string | null }
const mapStaff = (ctx: TenantContext, row: StaffRow): StaffMember => ({ ...row, active: row.active === 1, ...permissionsOf(ctx, row) });

function readStaff(ctx: TenantContext, id: string): StaffMember {
  const row = ctx.sql.get<StaffRow>(`SELECT ${COLUMNS} FROM staff WHERE id = ?`, id);
  if (!row) throw notFound("That person");
  return mapStaff(ctx, row);
}

function assertEmailFree(ctx: TenantContext, email: string, id: string | null): void {
  const used = ctx.sql.get<{ id: string }>("SELECT id FROM staff WHERE email = ?", email);
  if (used && used.id !== id) throw invalid("email", "Someone else already uses this email address.");
}

/** An owner signed in as staff would lock themselves out mid-task. */
function assertNotSelf(ctx: TenantContext, id: string): void {
  if (ctx.actor?.id === id) throw conflict("staff_self", "You cannot deactivate yourself or change your own role. Ask another owner to do it.");
}

export function listStaff(ctx: TenantContext): StaffMember[] {
  requireRole(ctx, "owner");
  return ctx.sql.all<StaffRow>(`SELECT ${COLUMNS} FROM staff ORDER BY active DESC, name COLLATE NOCASE, id`).map((row) => mapStaff(ctx, row));
}

export function getStaff(ctx: TenantContext, id: string): StaffMember {
  requireRole(ctx, "owner");
  return readStaff(ctx, id);
}

const PERMISSION_NAMES = Object.keys(PERMISSIONS) as Permission[];

/** Stores only what differs from the role's default, and records what the person may now do that changed. */
function savePermissions(ctx: TenantContext, before: StaffMember, role: Role, wanted: Partial<Permissions>): void {
  const usual = roleDefaults(role);
  if (role === "owner") ctx.sql.run("DELETE FROM staff_permissions WHERE staff_id = ?", before.id);
  for (const name of role === "owner" ? [] : PERMISSION_NAMES) {
    const value = wanted[name];
    if (value === undefined) continue;
    if (value === usual[name]) ctx.sql.run("DELETE FROM staff_permissions WHERE staff_id = ? AND permission = ?", before.id, name);
    else ctx.sql.run(
      "INSERT INTO staff_permissions (staff_id, permission, allowed) VALUES (?, ?, ?) ON CONFLICT (staff_id, permission) DO UPDATE SET allowed = excluded.allowed",
      before.id, name, Number(value),
    );
  }
  const after = readStaff(ctx, before.id);
  for (const name of PERMISSION_NAMES) recordApprovalChange(ctx, before, name, before[name], after[name]);
}

const permissionSchema = z.strictObject(Object.fromEntries(
  PERMISSION_NAMES.map((name) => [name, z.boolean({ error: "Choose yes or no." }).optional()]),
));

export function setStaffPermissions(ctx: TenantContext, id: string, input: unknown): StaffMember {
  requireRole(ctx, "owner");
  const wanted = parseInput(permissionSchema, input) as Partial<Permissions>;
  ctx.sql.tx(() => {
    requireRole(ctx, "owner");
    const current = readStaff(ctx, id);
    if (current.role === "owner" && Object.values(wanted).includes(false))
      throw conflict("owner_permissions", "Owners may always refund and approve.");
    savePermissions(ctx, current, current.role, wanted);
    const after = readStaff(ctx, id);
    if (PERMISSION_NAMES.some((name) => current[name] !== after[name])) bumpAllTills(ctx);
    ctx.sql.run("UPDATE staff SET updated_at = ? WHERE id = ?", nowIso(ctx), id);
  });
  return readStaff(ctx, id);
}

export async function createStaff(ctx: TenantContext, input: unknown): Promise<StaffWithKey> {
  requireRole(ctx, "owner");
  const data = parseInput(staffSchema, input);
  const id = ctx.id("staff"), sign_in_key = newStaffKey();
  const hash = await hashKey(sign_in_key);
  ctx.sql.tx(() => {
    requireRole(ctx, "owner");
    if (ctx.sql.all("SELECT id FROM staff").length >= MAX_STAFF) throw conflict("too_many_staff", `A store can have at most ${MAX_STAFF} people.`);
    assertEmailFree(ctx, data.email, null);
    const at = nowIso(ctx);
    ctx.sql.run(
      "INSERT INTO staff (id, name, email, role, active, key_hash, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)",
      id, data.name, data.email, data.role, hash, at, at,
    );
  });
  return { staff: readStaff(ctx, id), sign_in_key };
}

export function updateStaff(ctx: TenantContext, id: string, input: unknown): StaffMember {
  requireRole(ctx, "owner");
  const changes = parseInput(staffSchema.partial(), input);
  ctx.sql.tx(() => {
    const current = readStaff(ctx, id);
    const next = { name: changes.name ?? current.name, email: changes.email ?? current.email, role: changes.role ?? current.role };
    if (next.role !== current.role) assertNotSelf(ctx, id);
    assertEmailFree(ctx, next.email, id);
    ctx.sql.run("UPDATE staff SET name = ?, email = ?, role = ?, updated_at = ? WHERE id = ?", next.name, next.email, next.role, nowIso(ctx), id);
    if (next.name !== current.name || next.role !== current.role) bumpAllTills(ctx);
    if (next.role === current.role) return;
    // Their own overrides stay. One that matches the new role's default is no longer an override.
    const own = ctx.sql.all<{ permission: Permission; allowed: number }>("SELECT permission, allowed FROM staff_permissions WHERE staff_id = ?", id);
    savePermissions(ctx, current, next.role, Object.fromEntries(own.map((row) => [row.permission, row.allowed === 1])));
  });
  return readStaff(ctx, id);
}

export async function setStaffActive(ctx: TenantContext, id: string, active: boolean): Promise<StaffMember> {
  requireRole(ctx, "owner");
  ctx.sql.tx(() => {
    readStaff(ctx, id);
    if (!active) {
      assertNotSelf(ctx, id);
      ctx.sql.run("UPDATE staff SET key_hash = NULL WHERE id = ?", id);
      ctx.sql.run("DELETE FROM sessions WHERE staff_id = ?", id);
      clearStaffAndBumpTills(ctx, id);
    } else {
      // Reactivating restores no key: the owner issues a new one.
      dropTakenPin(ctx, id);
      bumpAllTills(ctx);
    }
    ctx.sql.run("UPDATE staff SET active = ?, updated_at = ? WHERE id = ?", active ? 1 : 0, nowIso(ctx), id);
  });
  return readStaff(ctx, id);
}

export async function resetStaffKey(ctx: TenantContext, id: string): Promise<StaffWithKey> {
  requireRole(ctx, "owner");
  const sign_in_key = newStaffKey();
  const hash = await hashKey(sign_in_key);
  ctx.sql.tx(() => {
    requireRole(ctx, "owner");
    if (!readStaff(ctx, id).active) throw conflict("staff_inactive", "Reactivate this person before giving them a new key.");
    ctx.sql.run("UPDATE staff SET key_hash = ?, updated_at = ? WHERE id = ?", hash, nowIso(ctx), id);
    ctx.sql.run("DELETE FROM sessions WHERE staff_id = ?", id);
  });
  return { staff: readStaff(ctx, id), sign_in_key };
}
