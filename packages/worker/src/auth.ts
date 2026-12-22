// Owner sign-in. Keys and sessions live in the store's own database, so neither means anything to
// another store. Only hashes are stored.
import { type TenantContext, nowIso } from "./context.ts";
import { readSetting, sha256, writeSetting } from "./db/store.ts";
import { AppError } from "./errors.ts";

const COOKIE = "__Host-endpaper";
const SESSION_MS = 12 * 60 * 60 * 1000;
const KEY = /^epk_[A-Za-z0-9_-]{43}$/;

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

export async function signIn(ctx: TenantContext, key: string): Promise<{ token: string; expires_at: string }> {
  const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const [keyHash, tokenHash] = await Promise.all([hashKey(key), hashKey(token)]);
  // Read the stored hash after the awaits, so a key rotated meanwhile cannot open a session.
  return ctx.sql.tx(() => {
    if (!KEY.test(key) || !isOwnerHash(ctx, keyHash))
      throw new AppError(401, "bad_key", "That owner key is not right. Check it and try again.", { key: "Not recognised." });
    const now = nowIso(ctx);
    const expires_at = new Date(ctx.now().getTime() + SESSION_MS).toISOString();
    ctx.sql.run("DELETE FROM sessions WHERE expires_at <= ?", now);
    ctx.sql.run("INSERT INTO sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)", tokenHash, now, expires_at);
    return { token, expires_at };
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

export async function authenticate(ctx: TenantContext, request: Request): Promise<"session" | "key" | null> {
  const bearer = /^Bearer (epk_\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (bearer) {
    const hash = await hashKey(bearer);
    return isOwnerHash(ctx, hash) ? "key" : null;
  }
  const token = sessionToken(request);
  if (!token) return null;
  const hash = await hashKey(token);
  const row = ctx.sql.get<{ expires_at: string }>("SELECT expires_at FROM sessions WHERE token_hash = ?", hash);
  return row && row.expires_at > nowIso(ctx) ? "session" : null;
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
