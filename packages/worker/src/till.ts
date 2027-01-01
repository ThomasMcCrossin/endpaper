// Trusted tills, the name picked on each, and PINs. A till's device token lets it do till work and nothing
// else; a PIN only counts when it arrives with one.
import type { Role, TillsView } from "@endpaper/admin";
import type { TillNames, TillPerson } from "@endpaper/pos/till-names";
import { z } from "zod";
import { permissionsOf } from "./approvals.ts";
import { hashKey, person, randomText, requireRole, sameHash } from "./auth.ts";
import { type Actor, OWNER, type TenantContext, nowIso } from "./context.ts";
import { readSetting, writeSetting } from "./db/store.ts";
import { parseInput } from "./edi/partners.ts";
import { AppError, conflict, notFound } from "./errors.ts";

const MAX_TILLS = 50;
export const PIN_TRIES = 5;
export const PIN_WAIT_MS = 60_000;
/** The most the Workers runtime allows. A short PIN is protected by the wait and the trusted till, not by this. */
const ITERATIONS = 100_000;
const PIN_TO_PICK = "till.pin_to_pick";

const pinText = z.string({ error: "Use 4 to 8 digits." }).regex(/^\d{4,8}$/, "Use 4 to 8 digits.");
const idText = z.string({ error: "Choose a name." }).min(1).max(80);

export const pinToPick = (ctx: TenantContext): boolean => readSetting<boolean>(ctx.sql, PIN_TO_PICK) !== false;
const approvalOn = (ctx: TenantContext): boolean =>
  (["refunds", "stored_value", "drawer"] as const).some((area) => readSetting<boolean>(ctx.sql, `approvals.${area}`) === true);
const mayApprove = (ctx: TenantContext, who: Actor): boolean => permissionsOf(ctx, who).may_approve;

const everyone = (ctx: TenantContext): Actor[] =>
  [OWNER, ...ctx.sql.all<{ id: string; name: string; role: Role }>("SELECT id, name, role FROM staff WHERE active = 1 ORDER BY name, id")];

interface PinRow { salt: string; hash: string; set_at_till: number }
/**
 * The PIN that counts for this person. One chosen at a till does not count for someone who may approve:
 * anyone standing there could have chosen it.
 */
function pinOf(ctx: TenantContext, who: Actor): PinRow | null {
  const row = ctx.sql.get<PinRow>("SELECT salt, hash, set_at_till FROM staff_pins WHERE staff_id = ?", who.id);
  return row && !(row.set_at_till === 1 && mayApprove(ctx, who)) ? row : null;
}

/**
 * Whether picking this name asks for a PIN, or for one to be chosen. Someone who may approve and has no PIN
 * yet is not held up: they work the till, and are treated as someone who may not approve.
 */
function asksPin(ctx: TenantContext, who: Actor): boolean {
  const approver = mayApprove(ctx, who);
  if (!pinToPick(ctx) && !(approvalOn(ctx) && approver)) return false;
  return !approver || pinOf(ctx, who) !== null;
}

/** People who may approve and have no PIN that counts yet. */
export const approversWithoutPin = (ctx: TenantContext): string[] =>
  everyone(ctx).filter((who) => mayApprove(ctx, who) && !pinOf(ctx, who)).map((who) => who.name);
export const anyApproverHasPin = (ctx: TenantContext): boolean =>
  everyone(ctx).some((who) => mayApprove(ctx, who) && pinOf(ctx, who) !== null);

const hex = (bytes: ArrayBuffer | Uint8Array): string => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function derive(pin: string, salt: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: ITERATIONS }, key, 256));
}

// --- Trusted tills ---------------------------------------------------------------------------------

export async function trustTill(ctx: TenantContext, input: unknown): Promise<{ token: string; id: string; name: string }> {
  const { name } = parseInput(z.strictObject({
    name: z.string({ error: "Name this till." }).trim().min(1, "Name this till.").max(40, "Use 40 characters or fewer."),
  }), input);
  const token = randomText(), hash = await hashKey(token);
  return ctx.sql.tx(() => {
    const by = requireRole(ctx, "owner");
    const { n } = ctx.sql.get<{ n: number }>("SELECT COUNT(*) AS n FROM till_devices WHERE removed_at IS NULL")!;
    if (n >= MAX_TILLS) throw conflict("too_many_tills", "Remove a till you no longer use first.");
    const id = ctx.id("till"), now = nowIso(ctx);
    ctx.sql.run("INSERT INTO till_devices (id, name, token_hash, created_at, created_by) VALUES (?, ?, ?, ?, ?)", id, name, hash, now, by.name);
    return { token, id, name };
  });
}

export function listTills(ctx: TenantContext): { items: { id: string; name: string; created_at: string; created_by: string }[] } {
  requireRole(ctx, "owner");
  return { items: ctx.sql.all("SELECT id, name, created_at, created_by FROM till_devices WHERE removed_at IS NULL ORDER BY id") };
}

export function removeTill(ctx: TenantContext, id: string): { ok: true } {
  return ctx.sql.tx(() => {
    requireRole(ctx, "owner");
    if (!ctx.sql.get("SELECT id FROM till_devices WHERE id = ? AND removed_at IS NULL", id)) throw notFound("That till");
    ctx.sql.run("UPDATE till_devices SET removed_at = ?, staff_id = NULL, staff_proven = 0 WHERE id = ?", nowIso(ctx), id);
    return { ok: true as const };
  });
}

/** What the office pages show about tills and PINs. */
export function tillsView(ctx: TenantContext): TillsView {
  requireRole(ctx, "owner");
  return {
    tills: listTills(ctx).items, pin_to_pick: pinToPick(ctx),
    has_pin: everyone(ctx).filter((who) => pinOf(ctx, who) !== null).map((who) => who.id),
  };
}

interface DeviceRow { id: string; name: string; staff_id: string | null; staff_proven: number }
const device = (ctx: TenantContext, hash: string): DeviceRow | null =>
  ctx.sql.get<DeviceRow>("SELECT id, name, staff_id, staff_proven FROM till_devices WHERE token_hash = ? AND removed_at IS NULL", hash);

/**
 * Who a trusted till is acting as: the picked name, or the till itself while nobody is picked. The name is
 * the one picked when the request arrived; `current` still notices a removed till or a removed person.
 */
export function tillSession(ctx: TenantContext, hash: string): { device: { id: string; name: string }; actor: Actor; current: () => Actor | null } | null {
  const found = device(ctx, hash);
  if (!found) return null;
  const current = (): Actor | null => {
    if (!device(ctx, hash)) return null;
    const who = found.staff_id === null ? null : person(ctx, found.staff_id);
    if (!who) return { id: found.id, name: found.name, role: "associate", unpicked: true };
    return found.staff_proven === 1 ? who : { ...who, unproven: true };
  };
  return { device: { id: found.id, name: found.name }, actor: current()!, current };
}

/** The person a queued sale was rung under, even if they have left since: the sale happened. */
export function rungUnder(ctx: TenantContext, id: string): Actor | null {
  if (id === OWNER.id) return OWNER;
  return ctx.sql.get<{ id: string; name: string; role: Role }>("SELECT id, name, role FROM staff WHERE id = ?", id);
}

function onTill(ctx: TenantContext): { id: string; name: string } {
  if (!ctx.device) throw new AppError(403, "not_a_till", "This computer is not set up as a till.");
  return ctx.device;
}

function heldPick(ctx: TenantContext, deviceId: string): { staff_id: string | null; proven: boolean } {
  const row = ctx.sql.get<{ staff_id: string | null; staff_proven: number }>("SELECT staff_id, staff_proven FROM till_devices WHERE id = ?", deviceId)!;
  return { staff_id: row.staff_id, proven: row.staff_proven === 1 };
}

/** Names to tap, and who is picked. */
export function tillNames(ctx: TenantContext): TillNames {
  const till = onTill(ctx);
  const held = heldPick(ctx, till.id);
  const { staff_id } = held;
  const people = everyone(ctx).map((who): TillPerson => {
    const has_pin = pinOf(ctx, who) !== null, may_approve = mayApprove(ctx, who);
    // A PIN is asked when the person changes, not of the one already proved here.
    const needs_pin = asksPin(ctx, who) && !(held.staff_id === who.id && held.proven);
    return { id: who.id, name: who.name, has_pin, may_approve, needs_pin };
  });
  return { till: till.name, picked: people.find((p) => p.id === staff_id)?.id ?? null, people };
}

// --- PINs ------------------------------------------------------------------------------------------

/**
 * Checks a PIN from this till. The try is counted before anything is awaited, so guesses sent together
 * cannot get past the wait.
 */
async function checkPin(ctx: TenantContext, who: Actor, pin: string): Promise<void> {
  const till = onTill(ctx);
  const row = pinOf(ctx, who);
  if (!row) throw conflict("pin_not_set", "This name has no PIN yet.");
  ctx.sql.tx(() => {
    const now = nowIso(ctx);
    const tries = ctx.sql.get<{ fails: number; locked_until: string | null }>(
      "SELECT fails, locked_until FROM pin_tries WHERE device_id = ? AND staff_id = ?", till.id, who.id,
    );
    if (tries?.locked_until && tries.locked_until > now) throw new AppError(429, "pin_wait", "Too many wrong tries. Wait one minute and try again.");
    const fails = tries && !tries.locked_until ? tries.fails + 1 : 1;
    const locked = fails >= PIN_TRIES ? new Date(ctx.now().getTime() + PIN_WAIT_MS).toISOString() : null;
    ctx.sql.run(
      "INSERT INTO pin_tries (device_id, staff_id, fails, locked_until) VALUES (?, ?, ?, ?) ON CONFLICT (device_id, staff_id) DO UPDATE SET fails = excluded.fails, locked_until = excluded.locked_until",
      till.id, who.id, fails, locked,
    );
  });
  if (!sameHash(await derive(pin, row.salt), row.hash)) throw conflict("pin_wrong", "That PIN is not right.");
  ctx.sql.run("DELETE FROM pin_tries WHERE device_id = ? AND staff_id = ?", till.id, who.id);
}

function named(ctx: TenantContext, id: string): Actor {
  const who = person(ctx, id);
  if (!who) throw notFound("That person");
  return who;
}

export async function pick(ctx: TenantContext, input: unknown): Promise<TillNames> {
  const till = onTill(ctx);
  const { staff_id, pin } = parseInput(z.strictObject({ staff_id: idText, pin: pinText.optional() }), input);
  const who = named(ctx, staff_id);
  const held = heldPick(ctx, till.id);
  if (pin === undefined && held.staff_id === who.id && held.proven) return tillNames(ctx);
  if (pin === undefined && asksPin(ctx, who)) {
    if (!pinOf(ctx, who)) throw conflict("pin_not_set", "This name has no PIN yet.");
    throw conflict("pin_needed", "Enter your PIN.");
  }
  if (pin !== undefined) await checkPin(ctx, who, pin);
  ctx.sql.tx(() => {
    // The till, the person or the settings may have changed while the PIN was being checked.
    requireRole(ctx, "associate");
    const still = named(ctx, staff_id);
    const now = heldPick(ctx, till.id);
    if (pin === undefined && asksPin(ctx, still) && !(now.staff_id === still.id && now.proven)) throw conflict("pin_needed", "Enter your PIN.");
    ctx.sql.run("UPDATE till_devices SET staff_id = ?, staff_proven = ? WHERE id = ?", still.id, Number(pin !== undefined), till.id);
  });
  return tillNames(ctx);
}

/** The approver named on a request, once their PIN is right. Only a trusted till gets this far. */
export async function approverFrom(ctx: TenantContext, staffId: string, pin: string): Promise<() => Actor> {
  const who = named(ctx, staffId);
  if (!pinText.safeParse(pin).success) throw conflict("pin_wrong", "That PIN is not right.");
  await checkPin(ctx, who, pin);
  return () => named(ctx, staffId);
}

/** Saves a PIN. Any pick made with the old one no longer counts as proven. */
async function savePin(ctx: TenantContext, staffId: string, pin: string, atTill: boolean, check: () => void): Promise<{ ok: true }> {
  const salt = randomText(), hash = await derive(pin, salt);
  return ctx.sql.tx(() => {
    check();
    ctx.sql.run(
      "INSERT INTO staff_pins (staff_id, salt, hash, set_at_till, set_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (staff_id) DO UPDATE SET salt = excluded.salt, hash = excluded.hash, set_at_till = excluded.set_at_till, set_at = excluded.set_at",
      staffId, salt, hash, Number(atTill), nowIso(ctx),
    );
    ctx.sql.run("UPDATE till_devices SET staff_proven = 0 WHERE staff_id = ?", staffId);
    ctx.sql.run("DELETE FROM pin_tries WHERE staff_id = ?", staffId);
    return { ok: true as const };
  });
}

/**
 * At a till: change a PIN by giving the old one, or choose a first one. Someone who may approve cannot
 * choose their first here, since anyone could do it for them.
 */
export async function setPinAtTill(ctx: TenantContext, input: unknown): Promise<{ ok: true }> {
  onTill(ctx);
  const { staff_id, pin, old_pin } = parseInput(z.strictObject({ staff_id: idText, pin: pinText, old_pin: pinText.optional() }), input);
  const who = named(ctx, staff_id);
  const existing = pinOf(ctx, who);
  if (existing) {
    if (old_pin === undefined) throw conflict("pin_needed", "Enter the PIN you have now.");
    await checkPin(ctx, who, old_pin);
  } else if (mayApprove(ctx, who)) {
    throw conflict("pin_owner_sets", "The owner sets this PIN in admin.");
  }
  // A PIN its owner proved stays as trusted as it was.
  const atTill = existing ? existing.set_at_till === 1 : true;
  return savePin(ctx, staff_id, pin, atTill, () => {
    requireRole(ctx, "associate");
    const still = named(ctx, staff_id);
    const now = pinOf(ctx, still);
    if ((now?.hash ?? null) !== (existing?.hash ?? null) || (!existing && mayApprove(ctx, still))) {
      throw conflict("pin_changed", "This PIN changed meanwhile. Start again.");
    }
  });
}

/** The owner sets anyone's PIN. */
export function setPinByOwner(ctx: TenantContext, staffId: string, input: unknown): Promise<{ ok: true }> {
  requireRole(ctx, "owner");
  const { pin } = parseInput(z.strictObject({ pin: pinText }), input);
  named(ctx, staffId);
  return savePin(ctx, staffId, pin, false, () => { requireRole(ctx, "owner"); named(ctx, staffId); });
}

/** A signed-in person sets their own. A till has no way here. */
export function setOwnPin(ctx: TenantContext, input: unknown): Promise<{ ok: true }> {
  const me = requireRole(ctx, "associate");
  if (ctx.device) throw new AppError(403, "forbidden", "Change your PIN on the till's own screen.");
  const { pin } = parseInput(z.strictObject({ pin: pinText }), input);
  return savePin(ctx, me.id, pin, false, () => { requireRole(ctx, "associate"); });
}

export function resetPin(ctx: TenantContext, staffId: string): { ok: true } {
  return ctx.sql.tx(() => {
    requireRole(ctx, "owner");
    named(ctx, staffId);
    ctx.sql.run("DELETE FROM staff_pins WHERE staff_id = ?", staffId);
    ctx.sql.run("DELETE FROM pin_tries WHERE staff_id = ?", staffId);
    ctx.sql.run("UPDATE till_devices SET staff_proven = 0 WHERE staff_id = ?", staffId);
    return { ok: true as const };
  });
}

export function setTillSettings(ctx: TenantContext, input: unknown): { pin_to_pick: boolean } {
  requireRole(ctx, "owner");
  const { pin_to_pick } = parseInput(z.strictObject({ pin_to_pick: z.boolean({ error: "Choose on or off." }) }), input);
  return ctx.sql.tx(() => {
    requireRole(ctx, "owner");
    writeSetting(ctx, PIN_TO_PICK, pin_to_pick);
    return { pin_to_pick };
  });
}

export const pinState = (ctx: TenantContext): { pin_to_pick: boolean; owner_has_pin: boolean } =>
  ({ pin_to_pick: pinToPick(ctx), owner_has_pin: pinOf(ctx, OWNER) !== null });

/** The setup step: the owner's own PIN, and whether the till asks. A blank PIN leaves the one there is. */
export async function savePinStep(ctx: TenantContext, input: unknown): Promise<void> {
  requireRole(ctx, "owner");
  const { pin, pin_to_pick } = parseInput(z.strictObject({ pin: pinText.optional(), pin_to_pick: z.boolean({ error: "Choose on or off." }).optional() }), input);
  if (pin !== undefined) await setPinByOwner(ctx, OWNER.id, { pin });
  if (pin_to_pick !== undefined) setTillSettings(ctx, { pin_to_pick });
}
