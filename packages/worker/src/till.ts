// Trusted tills and PINs. A till's device token lets it do till work and nothing else. A PIN says who is at
// a till, counts only when it arrives with that token, and belongs to one active person.
import type { Role, TillSettings, TillsView } from "@endpaper/admin";
import type { TillPerson, TillState } from "@endpaper/pos/till-state";
import { z } from "zod";
import { permissionsOf } from "./approvals.ts";
import { hashKey, person, randomText, requireRole, sameHash } from "./auth.ts";
import { type Actor, OWNER, type TenantContext, nowIso } from "./context.ts";
import { readSetting, writeSetting } from "./db/store.ts";
import { parseInput } from "./edi/partners.ts";
import { AppError, conflict, notFound } from "./errors.ts";

const MAX_TILLS = 50;
/** Wrong PINs in a row on one till before the pad waits. A right PIN starts the count again. */
const IN_A_ROW = 5;
const FIRST_WAIT_MS = 30_000;
const WAIT_MS = 60_000;
/** Wrong PINs on one till in an hour, which a right PIN does not clear, before each further one waits. */
const IN_AN_HOUR = 20;
const HOUR_MS = 60 * 60_000;
/** The most the Workers runtime allows. A short PIN is protected by the waits and the trusted till, not by this. */
const ITERATIONS = 100_000;

// --- Settings --------------------------------------------------------------------------------------

export function tillSettings(ctx: TenantContext): TillSettings {
  return {
    // A new store has no record of either, so PINs are on. The upgrade turns them off where a store already was.
    pins: readSetting<boolean>(ctx.sql, "till.pins") !== false,
    pin_length: readSetting<number>(ctx.sql, "till.pin_length") === 4 ? 4 : 6,
    lock_minutes: readSetting<number>(ctx.sql, "till.lock_minutes") ?? 30,
  };
}

const onOff = z.boolean({ error: "Choose on or off." });
const settingsSchema = z.strictObject({
  pins: onOff.optional(),
  pin_length: z.union([z.literal(4), z.literal(6)], { error: "Choose 6 or 4 digits." }).optional(),
  lock_minutes: z.number({ error: "Use 1 to 60 minutes." }).int("Use 1 to 60 minutes.").min(1, "Use 1 to 60 minutes.").max(60, "Use 1 to 60 minutes.").optional(),
  /** Says the owner has been told that a new length means a new PIN for everyone. */
  confirm_new_pins: z.boolean().optional(),
});

const anyPin = (ctx: TenantContext): boolean => ctx.sql.get("SELECT 1 AS x FROM staff_pins LIMIT 1") !== null;

export function setTillSettings(ctx: TenantContext, input: unknown): TillSettings {
  requireRole(ctx, "owner");
  const parsed = parseInput(settingsSchema, input);
  return ctx.sql.tx(() => {
    requireRole(ctx, "owner");
    return applyTillSettings(ctx, parsed);
  });
}

/** Call inside the transaction that writes. */
function applyTillSettings(ctx: TenantContext, { confirm_new_pins, ...changes }: z.infer<typeof settingsSchema>): TillSettings {
  const before = tillSettings(ctx);
  const changed = (["pins", "pin_length", "lock_minutes"] as const).some((key) => changes[key] !== undefined && changes[key] !== before[key]);
  const lengthChanged = changes.pin_length !== undefined && changes.pin_length !== before.pin_length;
  const clearAll = (lengthChanged && anyPin(ctx)) || (changes.pins !== undefined && changes.pins !== before.pins);
  if (lengthChanged && anyPin(ctx)) {
    if (!confirm_new_pins) {
      const message = "Changing the PIN length removes every PIN, so everyone needs a new one. Tick the box to go ahead.";
      throw new AppError(409, "new_pins_needed", message, { confirm_new_pins: message });
    }
    ctx.sql.run("DELETE FROM staff_pins /* every row */");
  }
  for (const [key, value] of Object.entries(changes)) if (value !== undefined) writeSetting(ctx, `till.${key}`, value);
  if (clearAll) ctx.sql.run("UPDATE till_devices SET staff_id = NULL, seq = seq + 1 /* every row */");
  else if (changed) bumpAllTills(ctx);
  return tillSettings(ctx);
}

/** Advances every till's change number so tills refresh after a store-wide change. */
export function bumpAllTills(ctx: TenantContext): void {
  ctx.sql.run("UPDATE till_devices SET seq = seq + 1 /* every row */");
}

/** Signs one person out of every till and advances every till's change number. */
export function clearStaffAndBumpTills(ctx: TenantContext, staffId: string): void {
  ctx.sql.run("UPDATE till_devices SET staff_id = CASE WHEN staff_id = ? THEN NULL ELSE staff_id END, seq = seq + 1 /* every row */", staffId);
}

// --- People and their PINs -------------------------------------------------------------------------

const everyone = (ctx: TenantContext): Actor[] =>
  [OWNER, ...ctx.sql.all<{ id: string; name: string; role: Role }>("SELECT id, name, role FROM staff WHERE active = 1 ORDER BY name, id")];

const mayApprove = (ctx: TenantContext, who: Actor): boolean => permissionsOf(ctx, who).may_approve;
const asPerson = (ctx: TenantContext, who: Actor): TillPerson => ({ id: who.id, name: who.name, may_approve: mayApprove(ctx, who) });

interface PinRow { staff_id: string; salt: string; hash: string; lookup: string }
const pinRows = (ctx: TenantContext): PinRow[] => ctx.sql.all<PinRow>("SELECT staff_id, salt, hash, lookup FROM staff_pins /* every row */");
const hasPin = (ctx: TenantContext, id: string): boolean => ctx.sql.get("SELECT 1 AS x FROM staff_pins WHERE staff_id = ?", id) !== null;

/** People who may approve and have no PIN yet. */
export const approversWithoutPin = (ctx: TenantContext): string[] =>
  everyone(ctx).filter((who) => mayApprove(ctx, who) && !hasPin(ctx, who.id)).map((who) => who.name);
export const anyApproverHasPin = (ctx: TenantContext): boolean =>
  everyone(ctx).some((who) => mayApprove(ctx, who) && hasPin(ctx, who.id));

const hex = (bytes: ArrayBuffer | Uint8Array): string => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const utf8 = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

async function derive(pin: string, salt: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", utf8(pin), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: utf8(salt), iterations: ITERATIONS }, key, 256));
}

/** Finds a PIN's owner without trying every one. Its key is the store's own and is in no backup. */
async function lookupOf(ctx: TenantContext, pin: string): Promise<string> {
  ctx.sql.run("INSERT INTO pin_key (id, key) VALUES (1, ?) ON CONFLICT (id) DO NOTHING", randomText());
  const { key } = ctx.sql.get<{ key: string }>("SELECT key FROM pin_key WHERE id = 1")!;
  const hmac = await crypto.subtle.importKey("raw", utf8(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", hmac, utf8(pin)));
}

/** The active person this PIN belongs to. PINs are unique among them. */
function holder(ctx: TenantContext, lookup: string): { who: Actor; row: PinRow } | null {
  for (const row of ctx.sql.all<PinRow>("SELECT staff_id, salt, hash, lookup FROM staff_pins WHERE lookup = ?", lookup)) {
    const who = person(ctx, row.staff_id);
    if (who) return { who, row };
  }
  return null;
}

const taken = (): AppError => new AppError(409, "pin_taken", "Someone else already uses that PIN. Choose another.", { pin: "Someone else already uses that PIN. Choose another." });

/** Call before someone is reactivated: a PIN taken while they were away is no longer theirs. */
export function dropTakenPin(ctx: TenantContext, staffId: string): void {
  const own = ctx.sql.get<{ lookup: string }>("SELECT lookup FROM staff_pins WHERE staff_id = ?", staffId);
  const other = own && holder(ctx, own.lookup);
  if (other && other.who.id !== staffId) ctx.sql.run("DELETE FROM staff_pins WHERE staff_id = ?", staffId);
}

function checkLength(ctx: TenantContext, pin: string): void {
  const { pin_length } = tillSettings(ctx);
  const message = `Use ${pin_length} digits.`;
  if (pin.length !== pin_length || !/^\d+$/.test(pin)) throw new AppError(422, "invalid", message, { pin: message });
}

/** Call inside the transaction that writes. */
function writePin(ctx: TenantContext, staffId: string, made: { salt: string; hash: string; lookup: string }): void {
  const other = holder(ctx, made.lookup);
  if (other && other.who.id !== staffId) throw taken();
  ctx.sql.run(
    "INSERT INTO staff_pins (staff_id, salt, hash, lookup, set_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (staff_id) DO UPDATE SET salt = excluded.salt, hash = excluded.hash, lookup = excluded.lookup, set_at = excluded.set_at",
    staffId, made.salt, made.hash, made.lookup, nowIso(ctx),
  );
}

async function preparePin(ctx: TenantContext, pin: string): Promise<{ salt: string; hash: string; lookup: string }> {
  const salt = randomText();
  return { salt, hash: await derive(pin, salt), lookup: await lookupOf(ctx, pin) };
}

function named(ctx: TenantContext, id: string): Actor {
  const who = person(ctx, id);
  if (!who) throw notFound("That person");
  return who;
}

/** Saves a PIN the owner chose. Whoever was signed in with the old one has to enter the new one. */
export async function setPinByOwner(ctx: TenantContext, staffId: string, input: unknown): Promise<{ ok: true }> {
  requireRole(ctx, "owner");
  const { pin } = parseInput(z.strictObject({ pin: z.string({ error: "Enter a PIN." }).max(20) }), input);
  checkLength(ctx, pin);
  named(ctx, staffId);
  const made = await preparePin(ctx, pin);
  return ctx.sql.tx(() => {
    requireRole(ctx, "owner");
    named(ctx, staffId);
    checkLength(ctx, pin);
    writePin(ctx, staffId, made);
    clearStaffAndBumpTills(ctx, staffId);
    return { ok: true as const };
  });
}

function randomDigits(length: number): string {
  let out = "";
  // Bytes of 250 and up are thrown away, so every digit is as likely as the next.
  while (out.length < length) for (const byte of crypto.getRandomValues(new Uint8Array(16))) if (byte < 250 && out.length < length) out += byte % 10;
  return out;
}

/** Makes a PIN nobody else has. It is returned once, to be shown once, and stored only as hashes. */
export async function makePin(ctx: TenantContext, staffId: string): Promise<{ pin: string; name: string }> {
  requireRole(ctx, "owner");
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const pin = randomDigits(tillSettings(ctx).pin_length);
    if (holder(ctx, await lookupOf(ctx, pin))) continue;
    await setPinByOwner(ctx, staffId, { pin });
    return { pin, name: named(ctx, staffId).name };
  }
  throw conflict("no_free_pin", "No free PIN was found. Use 6 digits.");
}

export function resetPin(ctx: TenantContext, staffId: string): { ok: true } {
  return ctx.sql.tx(() => {
    requireRole(ctx, "owner");
    named(ctx, staffId);
    ctx.sql.run("DELETE FROM staff_pins WHERE staff_id = ?", staffId);
    clearStaffAndBumpTills(ctx, staffId);
    return { ok: true as const };
  });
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
    ctx.sql.run("UPDATE till_devices SET removed_at = ?, staff_id = NULL, seq = seq + 1 WHERE id = ?", nowIso(ctx), id);
    return { ok: true as const };
  });
}

/** What the office pages show about tills and PINs. */
export function tillsView(ctx: TenantContext): TillsView {
  requireRole(ctx, "owner");
  const has_pin = pinRows(ctx).flatMap((row) => (person(ctx, row.staff_id) ? [row.staff_id] : []));
  return { ...tillSettings(ctx), any_pin: anyPin(ctx), tills: listTills(ctx).items, has_pin };
}

interface DeviceRow { id: string; name: string; staff_id: string | null }
const device = (ctx: TenantContext, hash: string): DeviceRow | null =>
  ctx.sql.get<DeviceRow>("SELECT id, name, staff_id FROM till_devices WHERE token_hash = ? AND removed_at IS NULL", hash);

/**
 * Who a trusted till is acting as: the person signed in, or the till itself while it is locked or PINs are
 * off. A request keeps the person it arrived with: once the till locks, someone else signs in or that person
 * is removed, `current` gives nobody and the request is refused.
 */
export function tillSession(ctx: TenantContext, hash: string): { device: { id: string; name: string }; actor: Actor; current: () => Actor | null } | null {
  const found = device(ctx, hash);
  if (!found) return null;
  const { pins } = tillSettings(ctx);
  const signedIn = pins && found.staff_id !== null && person(ctx, found.staff_id) ? found.staff_id : null;
  const current = (): Actor | null => {
    const now = device(ctx, hash);
    if (!now) return null;
    if (signedIn === null) return { id: found.id, name: found.name, role: "associate", ...(tillSettings(ctx).pins ? { locked: true } : {}) };
    return tillSettings(ctx).pins && now.staff_id === signedIn ? person(ctx, signedIn) : null;
  };
  return { device: { id: found.id, name: found.name }, actor: current()!, current };
}

/** The person a queued sale was rung under, even if they have left since: the sale happened. */
export function rungUnder(ctx: TenantContext, id: string): Actor | null {
  if (id === OWNER.id) return OWNER;
  return ctx.sql.get<{ id: string; name: string; role: Role }>("SELECT id, name, role FROM staff WHERE id = ?", id);
}

/** Whether this computer is still a till. For work that is not tied to who is signed in now. */
export const stillTill = (ctx: TenantContext): boolean =>
  !!ctx.device && ctx.sql.get("SELECT 1 AS x FROM till_devices WHERE id = ? AND removed_at IS NULL", ctx.device.id) !== null;

function assertStillTill(ctx: TenantContext): void {
  if (!stillTill(ctx)) throw new AppError(401, "unauthorized", "This computer is no longer a till.");
}

function onTill(ctx: TenantContext): { id: string; name: string } {
  if (!ctx.device) throw new AppError(403, "not_a_till", "This computer is not set up as a till.");
  return ctx.device;
}

export interface ServerTillState extends TillState {
  readonly till_id: string;
  readonly seq: number;
}

export function tillSeq(ctx: TenantContext, id: string): number | null {
  return ctx.sql.get<{ seq: number }>("SELECT seq FROM till_devices WHERE id = ?", id)?.seq ?? null;
}

export function tillState(ctx: TenantContext): ServerTillState {
  const till = onTill(ctx);
  const settings = tillSettings(ctx);
  const row = ctx.sql.get<{ staff_id: string | null; seq: number }>("SELECT staff_id, seq FROM till_devices WHERE id = ?", till.id)!;
  const who = settings.pins && row.staff_id !== null ? person(ctx, row.staff_id) : null;
  const offline = !settings.pins ? [] : pinRows(ctx).flatMap((pinRow) => {
    const holds = person(ctx, pinRow.staff_id);
    return holds ? [{ staff_id: holds.id, name: holds.name, may_approve: mayApprove(ctx, holds), salt: pinRow.salt, hash: pinRow.hash }] : [];
  });
  return { till_id: till.id, till: till.name, seq: row.seq, ...settings, signed_in: who ? asPerson(ctx, who) : null, offline, iterations: ITERATIONS };
}

// --- The number pad --------------------------------------------------------------------------------

interface Tries { fails: number; wait_until: string | null; recent: string; seq: number }

/**
 * Counts a try before anything is awaited, so guesses sent together cannot get past the wait. The returned
 * function takes the try back once the PIN proves right.
 */
function countTry(ctx: TenantContext): () => void {
  const till = onTill(ctx);
  const at = nowIso(ctx);
  const seq = ctx.sql.tx(() => {
    const now = ctx.now().getTime();
    const row = ctx.sql.get<Tries>("SELECT fails, wait_until, recent, seq FROM pin_tries WHERE device_id = ?", till.id);
    if (row?.wait_until && row.wait_until > at) {
      const seconds = Math.ceil((Date.parse(row.wait_until) - now) / 1000);
      throw new AppError(429, "pin_wait", `Too many wrong PINs. Wait ${seconds} seconds.`, { seconds: String(seconds) });
    }
    const fails = (row?.fails ?? 0) + 1;
    const recent = [...(JSON.parse(row?.recent ?? "[]") as string[]).filter((then) => Date.parse(then) > now - HOUR_MS), at];
    const wait = fails > IN_A_ROW || recent.length > IN_AN_HOUR ? WAIT_MS : fails === IN_A_ROW ? FIRST_WAIT_MS : 0;
    ctx.sql.run(
      "INSERT INTO pin_tries (device_id, fails, wait_until, recent, seq) VALUES (?, ?, ?, ?, ?) ON CONFLICT (device_id) DO UPDATE SET fails = excluded.fails, wait_until = excluded.wait_until, recent = excluded.recent, seq = excluded.seq",
      till.id, fails, wait ? new Date(now + wait).toISOString() : null, JSON.stringify(recent), (row?.seq ?? 0) + 1,
    );
    return (row?.seq ?? 0) + 1;
  });
  return () => {
    const row = ctx.sql.get<Tries>("SELECT fails, wait_until, recent, seq FROM pin_tries WHERE device_id = ?", till.id);
    if (!row) return;
    const recent = JSON.parse(row.recent) as string[];
    const mine = recent.lastIndexOf(at);
    if (mine >= 0) recent.splice(mine, 1);
    ctx.sql.run("UPDATE pin_tries SET recent = ? WHERE device_id = ?", JSON.stringify(recent), till.id);
    // Only if nothing was tried since: a later try's count and wait stand.
    ctx.sql.run("UPDATE pin_tries SET fails = 0, wait_until = NULL WHERE device_id = ? AND seq = ?", till.id, seq);
  };
}

/** How long the pad now waits, so a till can say so with the answer that caused it. */
function waiting(ctx: TenantContext): { seconds?: string } {
  const row = ctx.sql.get<{ wait_until: string | null }>("SELECT wait_until FROM pin_tries WHERE device_id = ?", onTill(ctx).id);
  const left = row?.wait_until ? Math.ceil((Date.parse(row.wait_until) - ctx.now().getTime()) / 1000) : 0;
  return left > 0 ? { seconds: String(left) } : {};
}

/** Every wrong PIN gets this, whatever was wrong with it. */
const wrong = (ctx: TenantContext): AppError => new AppError(409, "pin_wrong", "That PIN is not right.", waiting(ctx));
const typed = z.string({ error: "Enter your PIN." }).max(20);

/** Whose PIN this is, once the slow hash agrees. The caller has counted the try. */
async function whose(ctx: TenantContext, pin: string): Promise<{ who: Actor; row: PinRow }> {
  const found = holder(ctx, await lookupOf(ctx, pin));
  if (!found || !sameHash(await derive(pin, found.row.salt), found.row.hash)) throw wrong(ctx);
  return found;
}

/** The same person, still holding the same PIN. Call after anything was awaited. */
function unchanged(ctx: TenantContext, found: { row: PinRow }): Actor {
  const now = holder(ctx, found.row.lookup);
  if (!now || now.row.hash !== found.row.hash) throw wrong(ctx);
  return now.who;
}

export async function unlock(ctx: TenantContext, input: unknown): Promise<ServerTillState> {
  const till = onTill(ctx);
  const { pin } = parseInput(z.strictObject({ pin: typed }), input);
  if (!tillSettings(ctx).pins) throw conflict("pins_off", "This store does not use PINs.");
  const right = countTry(ctx);
  const found = await whose(ctx, pin);
  return ctx.sql.tx(() => {
    // The till, the person or the settings may have changed while the PIN was being checked.
    assertStillTill(ctx);
    if (!tillSettings(ctx).pins) throw conflict("pins_off", "This store does not use PINs.");
    ctx.sql.run("UPDATE till_devices SET staff_id = ?, seq = seq + 1, unlock_seq = seq + 1 WHERE id = ?", unchanged(ctx, found).id, till.id);
    right();
    return tillState(ctx);
  });
}

export function lock(ctx: TenantContext, input?: unknown): ServerTillState {
  const till = onTill(ctx);
  const raw = typeof input === "object" && input !== null && !Array.isArray(input) ? (input as { seq?: unknown }).seq : undefined;
  // A missing or non-integer seq locks (the safe side).
  const seen = typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  return ctx.sql.tx(() => {
    const row = ctx.sql.get<{ unlock_seq: number }>("SELECT unlock_seq FROM till_devices WHERE id = ?", till.id)!;
    if (seen !== null && row.unlock_seq > seen) return tillState(ctx);
    ctx.sql.run("UPDATE till_devices SET staff_id = NULL, seq = seq + 1 WHERE id = ?", till.id);
    return tillState(ctx);
  });
}

/**
 * At a till: a person changes their own PIN by giving the one they have now. Every change counts as a try,
 * refused or not: each one tells whether someone else has the new PIN.
 */
export async function changePin(ctx: TenantContext, input: unknown): Promise<{ ok: true }> {
  onTill(ctx);
  const { old_pin, pin } = parseInput(z.strictObject({ old_pin: typed, pin: typed }), input);
  checkLength(ctx, pin);
  if (!tillSettings(ctx).pins) throw conflict("pins_off", "This store does not use PINs.");
  countTry(ctx);
  const found = await whose(ctx, old_pin);
  const made = await preparePin(ctx, pin);
  try {
    return ctx.sql.tx(() => {
      assertStillTill(ctx);
      if (!tillSettings(ctx).pins) throw conflict("pins_off", "This store does not use PINs.");
      checkLength(ctx, pin);
      writePin(ctx, unchanged(ctx, found).id, made);
      bumpAllTills(ctx);
      return { ok: true as const };
    });
  } catch (error) {
    // A taken PIN is a wrong guess at someone else's, so it may start a wait too.
    if (!(error instanceof AppError) || error.code !== "pin_taken") throw error;
    throw new AppError(409, "pin_taken", error.message, { ...error.fields, ...waiting(ctx) });
  }
}

/** The approver whose PIN came with a request. Only a trusted till gets this far. */
export async function approverFrom(ctx: TenantContext, pin: string): Promise<() => Actor> {
  const right = countTry(ctx);
  if (!typed.safeParse(pin).success) throw wrong(ctx);
  const found = await whose(ctx, pin);
  if (!mayApprove(ctx, unchanged(ctx, found))) throw wrong(ctx);
  right();
  return () => unchanged(ctx, found);
}

export const pinState = (ctx: TenantContext): TillSettings & { owner_has_pin: boolean; any_pin: boolean } =>
  ({ ...tillSettings(ctx), owner_has_pin: hasPin(ctx, OWNER.id), any_pin: anyPin(ctx) });

/** The setup step: how the till asks, and the owner's own PIN. A blank PIN leaves the one there is. */
export async function savePinStep(ctx: TenantContext, input: unknown): Promise<void> {
  requireRole(ctx, "owner");
  const { pin, ...settings } = parseInput(settingsSchema.extend({ pin: z.string().max(20).optional() }), input);
  // Hashed before anything is written, so the settings and the PIN are saved together or not at all.
  const made = pin ? await preparePin(ctx, pin) : null;
  ctx.sql.tx(() => {
    requireRole(ctx, "owner");
    applyTillSettings(ctx, settings);
    if (!made) return;
    checkLength(ctx, pin!);
    writePin(ctx, OWNER.id, made);
    clearStaffAndBumpTills(ctx, OWNER.id);
  });
}
