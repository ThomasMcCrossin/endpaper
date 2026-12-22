// Sign-in for the owner and staff. Keys and sessions live in the store's own database, so neither means
// anything to another store. Only hashes are stored.
import { ROLES, type Role } from "@endpaper/admin";
import { type Actor, OWNER, type TenantContext, nowIso } from "./context.ts";
import { readSetting, sha256, writeSetting } from "./db/store.ts";
import { AppError } from "./errors.ts";

const COOKIE = "__Host-endpaper";
const SESSION_MS = 12 * 60 * 60 * 1000;
const KEY = /^ep[ks]_[A-Za-z0-9_-]{43}$/;

const randomText = (): string => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
  .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
export const newStaffKey = (): string => `eps_${randomText()}`;

export const hashKey = (key: string): Promise<string> => sha256(new TextEncoder().encode(key));

function sameHash(a: string, b: string): boolean {
  let difference = a.length ^ b.length;
  for (let i = 0; i < a.length; i += 1) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

/** Also signs everyone out, so a rotated key leaves nothing behind. */
export function setOwnerKeyHash(ctx: TenantContext, hash: string): void {
  ctx.sql.tx(() => {
    writeSetting(ctx, "owner_key_hash", hash);
    ctx.sql.run("DELETE FROM sessions");
  });
}

function isOwnerHash(ctx: TenantContext, hash: string): boolean {
  const stored = readSetting<string>(ctx.sql, "owner_key_hash");
  return stored !== null && sameHash(hash, stored);
}

/** The active person with this id or key hash. Read every time, so a change to them counts at once. */
function activeStaff(ctx: TenantContext, column: "id" | "key_hash", value: string): Actor | null {
  return ctx.sql.get<{ id: string; name: string; role: Role }>(`SELECT id, name, role FROM staff WHERE ${column} = ? AND active = 1`, value);
}

/** Who a key belongs to. The prefix says where to look. */
function keyActor(ctx: TenantContext, key: string, hash: string): Actor | null {
  if (key.startsWith("eps_")) return activeStaff(ctx, "key_hash", hash);
  return isOwnerHash(ctx, hash) ? OWNER : null;
}

export async function signIn(ctx: TenantContext, key: string): Promise<{ token: string; expires_at: string; actor: Actor }> {
  const token = randomText();
  const [keyHash, tokenHash] = await Promise.all([hashKey(key), hashKey(token)]);
  // Read the stored hash after the awaits, so a key rotated meanwhile cannot open a session.
  return ctx.sql.tx(() => {
    const actor = KEY.test(key) ? keyActor(ctx, key, keyHash) : null;
    if (!actor) throw new AppError(401, "bad_key", "That sign-in key is not right. Check it and try again.", { key: "Not recognised." });
    const now = nowIso(ctx);
    const expires_at = new Date(ctx.now().getTime() + SESSION_MS).toISOString();
    const staffId = actor === OWNER ? null : actor.id;
    ctx.sql.run("DELETE FROM sessions WHERE expires_at <= ?", now);
    ctx.sql.run("INSERT INTO sessions (token_hash, created_at, expires_at, staff_id) VALUES (?, ?, ?, ?)", tokenHash, now, expires_at, staffId);
    if (staffId) ctx.sql.run("UPDATE staff SET last_sign_in_at = ? WHERE id = ?", now, staffId);
    return { token, expires_at, actor };
  });
}

export async function signOut(ctx: TenantContext, token: string): Promise<void> {
  ctx.sql.run("DELETE FROM sessions WHERE token_hash = ?", await hashKey(token));
}

export function sessionToken(request: Request): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === COOKIE) return value.join("=") || null;
  }
  return null;
}

export async function authenticate(ctx: TenantContext, request: Request): Promise<{ via: "session" | "key"; actor: Actor; current: () => Actor | null } | null> {
  const bearer = /^Bearer (ep[ks]_\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (bearer) {
    const hash = await hashKey(bearer);
    const current = () => keyActor(ctx, bearer, hash);
    const actor = current();
    return actor && { via: "key", actor, current };
  }
  const token = sessionToken(request);
  if (!token) return null;
  const hash = await hashKey(token);
  const current = () => {
    const row = ctx.sql.get<{ expires_at: string; staff_id: string | null }>("SELECT expires_at, staff_id FROM sessions WHERE token_hash = ?", hash);
    if (!row || row.expires_at <= nowIso(ctx)) return null;
    return row.staff_id === null ? OWNER : activeStaff(ctx, "id", row.staff_id);
  };
  const actor = current();
  return actor && { via: "session", actor, current };
}

export const hasRole = (actor: Actor | null, role: Role): boolean => actor !== null && ROLES.indexOf(actor.role) <= ROLES.indexOf(role);

/** Reads who it is now, so call it again after anything that waits: a slow body, or before a transaction writes. */
export function requireRole(ctx: TenantContext, role: Role): Actor {
  const actor = ctx.current ? ctx.current() : ctx.actor;
  if (!actor && ctx.actor) throw new AppError(401, "unauthorized", "You have been signed out. Sign in again.");
  if (!hasRole(actor, role))
    throw new AppError(403, "forbidden", role === "owner" ? "Only the owner can do this." : "Only a manager or the owner can do this.");
  return actor!;
}

const cookie = (value: string, lifetime: string): string => `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; ${lifetime}`;
export const sessionCookie = (token: string, expires: string): string => cookie(token, `Expires=${new Date(expires).toUTCString()}`);
export const clearedCookie = (): string => cookie("", "Max-Age=0");

/** A browser sends the cookie on its own, so a change made with it must come from this origin. */
export function assertSameOrigin(request: Request): void {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method) || !sessionToken(request)) return;
  const origin = request.headers.get("origin");
  const same = origin === null
    ? request.headers.get("sec-fetch-site") === "same-origin"
    : origin === new URL(request.url).origin;
  if (!same) throw new AppError(403, "cross_origin", "This request came from another site. Reload the page and try again.");
}
