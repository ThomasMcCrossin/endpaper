// Shared storage helpers: settings documents, counters, chunked bytes and paging.
import type { Page } from "@endpaper/admin";
import { type TenantContext, nowIso } from "../context.ts";
import { AppError } from "../errors.ts";
import type { Sql } from "./sql.ts";

export function readSetting<T>(sql: Sql, key: string): T | null {
  const row = sql.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key);
  return row ? JSON.parse(row.value) as T : null;
}
export function writeSetting(ctx: TenantContext, key: string, value: unknown): void {
  ctx.sql.run(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    key, JSON.stringify(value), nowIso(ctx),
  );
}
export function deleteSetting(sql: Sql, key: string): void {
  sql.run("DELETE FROM settings WHERE key = ?", key);
}

/** Take the next `count` numbers from a counter and return the first. Call inside a transaction. */
export function takeNumbers(sql: Sql, name: string, count = 1): number {
  const row = sql.get<{ value: number }>(
    "INSERT INTO counters (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = value + excluded.value RETURNING value",
    name, count,
  );
  return row!.value - count + 1;
}
/** Move a counter forward so the next number is above `floor`. Never moves it back. */
export function raiseCounter(sql: Sql, name: string, floor: number): void {
  sql.run("INSERT INTO counters (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = max(value, excluded.value)", name, floor);
}
/** Counter names. Each partner has its own ISA13 and GS06 sequences. */
export const isaCounter = (partnerId: string): string => `isa13:${partnerId}`;
export const groupCounter = (partnerId: string): string => `gs06:${partnerId}`;
export const sandboxCounter = (partnerId: string): string => `sandbox:${partnerId}`;

// A SQLite value in a Durable Object holds at most 2 MB; an interchange may hold 8 MB.
const CHUNK = 1_000_000;
export function putBytes(sql: Sql, ownerId: string, bytes: Uint8Array): void {
  for (let seq = 0; seq * CHUNK < bytes.length; seq += 1)
    sql.run("INSERT INTO blob_chunks (owner_id, seq, bytes) VALUES (?, ?, ?)", ownerId, seq, bytes.slice(seq * CHUNK, (seq + 1) * CHUNK));
}
export function readBytes(sql: Sql, ownerId: string): Uint8Array {
  const chunks = sql.all<{ bytes: ArrayBuffer | Uint8Array }>("SELECT bytes FROM blob_chunks WHERE owner_id = ? ORDER BY seq", ownerId)
    .map((row) => new Uint8Array(row.bytes));
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
  return out;
}

export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface PageRequest { cursor?: string | null; limit?: number }
export const MAX_PAGE = 100;
export function pageLimit(request: PageRequest): number {
  const limit = request.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) throw new AppError(400, "bad_limit", `limit must be 1 to ${MAX_PAGE}.`);
  return limit;
}
/**
 * Newest first, keyed by id. Query `id < ? ORDER BY id DESC LIMIT ?` with `cursorId(request)` and
 * `pageLimit(request) + 1`, then pass the rows here.
 */
export function cursorId(request: PageRequest): string {
  if (!request.cursor) return "~"; // "~" sorts after every id
  if (!/^[a-z0-9]+_[a-z0-9]+$/.test(request.cursor)) throw new AppError(400, "bad_cursor", "That page of the list could not be found. Start again from the first page.");
  return request.cursor;
}
export function toPage<R extends { id: string }, T>(rows: R[], limit: number, map: (row: R) => T): Page<T> {
  const items = rows.slice(0, limit);
  return { items: items.map(map), next_cursor: rows.length > limit ? items[items.length - 1]!.id : null };
}
