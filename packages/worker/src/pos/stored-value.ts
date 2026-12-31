// Unified stored-value ledger for gift cards and named customer store credit.
// Every balance change is an immutable appended row with who, when, why, and the sale or refund behind it.
// Balances are always verified from the ledger sum inside one SQLite transaction and can never go below zero.
import type { Page, StoreProfile } from "@endpaper/admin";
import { cashRound, fmtCad, type Province } from "@endpaper/domain";
import type { RefundDocument, RefundLine, RefundTender, RefundTenderInput } from "@endpaper/pos/refund";
import { MAX_UNIT_CENTS, type SaleDocument, storeDate } from "@endpaper/pos/sale";
import {
  codeLast4,
  generateCardCode,
  type GiftCardSlipData,
  MAX_STORED_VALUE_CENTS,
  MAX_STORED_VALUE_REASON,
  normalizeCardCode,
  smallBalanceCashOutLimitCents,
  type StoredValueAccount,
  type StoredValueAccountDetail,
  type StoredValueEntryType,
  type StoredValueKind,
  type StoredValueLedgerEntry,
  type StoredValueMissingAccount,
  type StoredValueRestoreWarning,
  type StoredValueRevivedAccount,
  type StoredValueStatus,
  type StoredValueSummary,
} from "@endpaper/pos/stored-value";
import { z } from "zod";
import { hasRole, requireRole } from "../auth.ts";
import { noteLateStoredValue } from "../books/late-sales.ts";
import { nowIso, type TenantContext } from "../context.ts";
import type { Sql } from "../db/sql.ts";
import { deleteSetting, pageLimit, type PageRequest, readSetting, takeNumbers, writeSetting } from "../db/store.ts";
import { AppError, conflict, notFound, RateLimitError } from "../errors.ts";
import { requireNamedCustomer } from "./customers.ts";

export const RESTORE_WARNING_KEY = "stored_value.restore_warning";
export const RESTORE_HISTORY_KEY = "backup.sv_history";
export const LOOKUP_FAILURES_KEY = "sv.lookup_failures";
export const LOOKUP_TOKENS_KEY = "sv.lookup_tokens";

const RATE_WINDOW_MS = 15 * 60_000;
const TOKEN_TTL_MS = 15 * 60_000;
const MAX_TOKENS = 500;
const MAX_FAILURES_PER_ACTOR = 5;
const MAX_FAILURES_STORE = 20;

const commandIdRe = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const registerIdRe = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
const reasonSchema = z.string().trim().min(1).max(MAX_STORED_VALUE_REASON).regex(/^[^\u0000-\u001f\u007f]*$/);
const positiveCents = z.int().min(1).max(MAX_STORED_VALUE_CENTS);
const signedDeltaCents = z.int().min(-MAX_STORED_VALUE_CENTS).max(MAX_STORED_VALUE_CENTS).refine((n) => n !== 0);

const lookupSchema = z.union([
  z.strictObject({ code: z.string().min(1).max(64) }),
  z.strictObject({ customer_id: z.string().trim().min(1).max(120) }),
]);

const manualIssueSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    command_id: commandIdRe,
    kind: z.literal("gift_card"),
    amount_cents: positiveCents,
    reason: reasonSchema,
  }),
  z.strictObject({
    command_id: commandIdRe,
    kind: z.literal("store_credit"),
    customer_id: z.string().trim().min(1).max(120),
    amount_cents: positiveCents,
    reason: reasonSchema,
  }),
]);

const adjustSchema = z.strictObject({
  command_id: commandIdRe,
  delta_cents: signedDeltaCents,
  reason: reasonSchema,
});

const replaceSchema = z.strictObject({
  command_id: commandIdRe,
  reason: reasonSchema,
});

const cashOutSchema = z.strictObject({
  command_id: commandIdRe,
  register_id: registerIdRe,
  code: z.string().min(1).max(64).optional(),
  code_token: z.string().regex(/^svt_[0-9a-f]{32}$/).optional(),
  reason: z.string().trim().max(MAX_STORED_VALUE_REASON).regex(/^[^\u0000-\u001f\u007f]*$/).optional(),
});

const resolveRestoreSchema = z.strictObject({
  command_id: commandIdRe,
  delta_cents: z.int().min(-MAX_STORED_VALUE_CENTS).max(MAX_STORED_VALUE_CENTS).optional(),
  reason: reasonSchema,
});

// --- Synchronous FIPS 180-4 SHA-256 (works inside synchronous SQLite transactions in Node & Workers) ---

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Synchronous SHA-256 hex digest for hashing normalized gift card codes inside SQLite transactions. */
export function sha256Sync(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x1_0000_0000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

export const hashCardCode = (normalizedCode: string): string => sha256Sync(`endpaper:gc:v1:${normalizedCode}`);

// --- Internal SQL helpers ----------------------------------------------------------------------

interface AccountRow {
  id: string;
  account_number: string;
  kind: StoredValueKind;
  status: StoredValueStatus;
  customer_id: string | null;
  code_hash: string | null;
  code_last4: string | null;
  balance_cents: number;
  replaced_by: string | null;
  replaces_id: string | null;
  restore_flagged: number;
  created_at: string;
  updated_at: string;
}

interface EntryRow {
  id: string;
  seq: number;
  command_id: string;
  account_id: string;
  kind: StoredValueKind;
  entry_type: StoredValueEntryType;
  delta_cents: number;
  balance_after_cents: number;
  business_date: string;
  created_at: string;
  actor_id: string | null;
  actor_name: string | null;
  reason: string;
  sale_id: string | null;
  refund_id: string | null;
  register_id: string | null;
  related_account_id: string | null;
  flagged: number;
  cash_paid_cents: number | null;
  cash_rounding_cents: number | null;
}

const actorNow = (ctx: TenantContext) => (ctx.current ? ctx.current() : ctx.actor);

function requireManagerTill(ctx: TenantContext, message = "Only a manager or the owner can do this."): void {
  // 409, not 403: the till treats 403 as being signed out.
  if (!hasRole(actorNow(ctx), "manager")) throw conflict("manager_required", message);
}

function storeToday(ctx: TenantContext): string {
  const tz = readSetting<StoreProfile>(ctx.sql, "setup.profile")?.timezone ?? "UTC";
  return storeDate(ctx.now(), tz);
}

function parseBody<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const path = parsed.error.issues[0]!.path.join(".") || "the request";
  throw new AppError(422, "bad_stored_value", `This request could not be read. Check "${path}".`);
}

function customerNameOf(sql: Sql, customerId: string | null): string | null {
  if (!customerId) return null;
  return sql.get<{ name: string | null }>("SELECT name FROM customers WHERE source_id = ?", customerId)?.name ?? null;
}

function toAccountView(sql: Sql, row: AccountRow): StoredValueAccount {
  return {
    id: row.id,
    account_number: row.account_number,
    kind: row.kind,
    status: row.status,
    customer_id: row.customer_id,
    customer_name: customerNameOf(sql, row.customer_id),
    code_last4: row.code_last4,
    balance_cents: row.balance_cents,
    replaced_by: row.replaced_by,
    replaces_id: row.replaces_id,
    restore_flagged: row.restore_flagged === 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toEntryView(sql: Sql, row: EntryRow, accountNumber?: string): StoredValueLedgerEntry {
  const number = accountNumber
    ?? sql.get<{ account_number: string }>("SELECT account_number FROM stored_value_accounts WHERE id = ?", row.account_id)?.account_number
    ?? "";
  return {
    id: row.id,
    seq: row.seq,
    command_id: row.command_id,
    account_id: row.account_id,
    account_number: number,
    kind: row.kind,
    entry_type: row.entry_type,
    delta_cents: row.delta_cents,
    balance_after_cents: row.balance_after_cents,
    business_date: row.business_date,
    created_at: row.created_at,
    actor_id: row.actor_id,
    actor_name: row.actor_name,
    reason: row.reason,
    sale_id: row.sale_id,
    refund_id: row.refund_id,
    register_id: row.register_id,
    related_account_id: row.related_account_id,
    flagged: row.flagged === 1,
    cash_paid_cents: row.cash_paid_cents,
    cash_rounding_cents: row.cash_rounding_cents,
  };
}

/** Authoritative balance of an account directly from its immutable ledger rows. */
export function ledgerBalance(sql: Sql, accountId: string): number {
  return sql.get<{ total: number }>(
    "SELECT COALESCE(SUM(delta_cents), 0) AS total FROM stored_value_entries WHERE account_id = ?",
    accountId,
  )!.total;
}

function getAccountRow(sql: Sql, idOrNumber: string): AccountRow | null {
  return sql.get<AccountRow>("SELECT * FROM stored_value_accounts WHERE id = ?", idOrNumber)
    ?? sql.get<AccountRow>("SELECT * FROM stored_value_accounts WHERE account_number = ?", idOrNumber);
}

function updateSummaryDelta(
  sql: Sql,
  kind: StoredValueKind,
  delta: { active?: number; open?: number; balance?: number; flagged?: number; restoreFlagged?: number },
): void {
  sql.run(
    `UPDATE stored_value_summary
     SET active_count = active_count + ?,
         open_count = open_count + ?,
         balance_cents = balance_cents + ?,
         flagged_count = flagged_count + ?,
         restore_flagged_count = restore_flagged_count + ?
     WHERE kind = ?`,
    delta.active ?? 0,
    delta.open ?? 0,
    delta.balance ?? 0,
    delta.flagged ?? 0,
    delta.restoreFlagged ?? 0,
    kind,
  );
}

/** Creates a brand-new gift card account with an unguessable 80-bit code. Returns the one-time plaintext code. */
function createGiftCardAccount(
  ctx: TenantContext,
  options?: { replaces_id?: string | null },
): { row: AccountRow; code: string } {
  const id = ctx.id("sv");
  const account_number = `GC-${takeNumbers(ctx.sql, "sv_gift_card")}`;
  const code = generateCardCode();
  const normalized = normalizeCardCode(code)!;
  const code_hash = hashCardCode(normalized);
  const last4 = codeLast4(normalized);
  const now = nowIso(ctx);
  ctx.sql.run(
    `INSERT INTO stored_value_accounts (
       id, account_number, kind, status, customer_id, code_hash, code_last4, balance_cents,
       replaced_by, replaces_id, restore_flagged, created_at, updated_at
     ) VALUES (?, ?, 'gift_card', 'active', NULL, ?, ?, 0, NULL, ?, 0, ?, ?)`,
    id, account_number, code_hash, last4, options?.replaces_id ?? null, now, now,
  );
  updateSummaryDelta(ctx.sql, "gift_card", { active: 1 });
  return { row: getAccountRow(ctx.sql, id)!, code };
}

/** Finds or creates the unique store-credit account for a named customer. */
function getOrCreateStoreCreditAccount(ctx: TenantContext, customerId: string): { row: AccountRow; customerName: string } {
  const customer = requireNamedCustomer(ctx, customerId);
  const existing = ctx.sql.get<AccountRow>(
    "SELECT * FROM stored_value_accounts WHERE kind = 'store_credit' AND customer_id = ?",
    customer.source_id,
  );
  if (existing) return { row: existing, customerName: customer.name };
  const id = ctx.id("sv");
  const account_number = `SC-${takeNumbers(ctx.sql, "sv_store_credit")}`;
  const now = nowIso(ctx);
  ctx.sql.run(
    `INSERT INTO stored_value_accounts (
       id, account_number, kind, status, customer_id, code_hash, code_last4, balance_cents,
       replaced_by, replaces_id, restore_flagged, created_at, updated_at
     ) VALUES (?, ?, 'store_credit', 'active', ?, NULL, NULL, 0, NULL, NULL, 0, ?, ?)`,
    id, account_number, customer.source_id, now, now,
  );
  updateSummaryDelta(ctx.sql, "store_credit", { active: 1 });
  return { row: getAccountRow(ctx.sql, id)!, customerName: customer.name };
}

interface AppendEntryInput {
  account: AccountRow;
  command_id: string;
  entry_index: number;
  entry_type: StoredValueEntryType;
  delta_cents: number;
  business_date: string;
  reason: string;
  sale_id?: string | null;
  line_id?: string | null;
  refund_id?: string | null;
  register_id?: string | null;
  drawer_id?: string | null;
  related_account_id?: string | null;
  flagged?: boolean;
  cash_paid_cents?: number | null;
  cash_rounding_cents?: number | null;
}

/**
 * Appends one immutable ledger row inside the current SQLite transaction, computing the authoritative
 * balance from `SUM(delta_cents)` first so no concurrent till can ever drive a balance below zero.
 */
function appendEntry(ctx: TenantContext, input: AppendEntryInput): { entry: EntryRow; balance_after: number } {
  const before = ledgerBalance(ctx.sql, input.account.id);
  const after = before + input.delta_cents;
  if (!Number.isSafeInteger(after) || after < 0) {
    throw conflict(
      "insufficient_balance",
      `Insufficient balance on ${input.account.account_number}: ${fmtCad(before)} available.`,
    );
  }
  const seq = takeNumbers(ctx.sql, "sv_entry");
  const entryId = ctx.id("sve");
  const now = nowIso(ctx);
  const actor = actorNow(ctx);
  const flagged = input.flagged ? 1 : 0;

  ctx.sql.run(
    `INSERT INTO stored_value_entries (
       id, seq, command_id, entry_index, account_id, kind, entry_type, delta_cents, balance_after_cents,
       business_date, created_at, actor_id, actor_name, reason, sale_id, line_id, refund_id, register_id,
       drawer_id, related_account_id, flagged, cash_paid_cents, cash_rounding_cents
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    entryId, seq, input.command_id, input.entry_index, input.account.id, input.account.kind,
    input.entry_type, input.delta_cents, after, input.business_date, now,
    actor?.id ?? null, actor?.name ?? null, input.reason,
    input.sale_id ?? null, input.line_id ?? null, input.refund_id ?? null,
    input.register_id ?? null, input.drawer_id ?? null, input.related_account_id ?? null,
    flagged, input.cash_paid_cents ?? null, input.cash_rounding_cents ?? null,
  );

  ctx.sql.run(
    "UPDATE stored_value_accounts SET balance_cents = ?, updated_at = ? WHERE id = ?",
    after, now, input.account.id,
  );

  const openDelta = (after > 0 ? 1 : 0) - (before > 0 ? 1 : 0);
  updateSummaryDelta(ctx.sql, input.account.kind, {
    open: openDelta,
    balance: input.delta_cents,
    flagged,
  });

  const entry = ctx.sql.get<EntryRow>("SELECT * FROM stored_value_entries WHERE id = ?", entryId)!;
  return { entry, balance_after: after };
}

function replayCommand<T>(ctx: TenantContext, commandId: string, kind: string, normalizedRequest: string): T | null {
  const row = ctx.sql.get<{ kind: string; request: string; response: string }>(
    "SELECT kind, request, response FROM stored_value_commands WHERE command_id = ?",
    commandId,
  );
  if (!row) return null;
  if (row.kind !== kind || row.request !== normalizedRequest) {
    throw conflict("idempotency_conflict", "Something else is already recorded under this command ID.");
  }
  return JSON.parse(row.response) as T;
}

function saveCommand(ctx: TenantContext, commandId: string, kind: string, normalizedRequest: string, response: unknown): void {
  ctx.sql.run(
    "INSERT INTO stored_value_commands (command_id, kind, request, response, created_at) VALUES (?, ?, ?, ?, ?)",
    commandId, kind, normalizedRequest, JSON.stringify(response), nowIso(ctx),
  );
}

/** Follows any lost-card replacement chain to the current active card. */
function followReplacement(sql: Sql, accountId: string): AccountRow | null {
  let row = getAccountRow(sql, accountId);
  const visited = new Set<string>();
  while (row && row.status === "replaced" && row.replaced_by && !visited.has(row.id)) {
    visited.add(row.id);
    row = getAccountRow(sql, row.replaced_by);
  }
  return row;
}

// --- Short-lived single-use gift card verification tokens --------------------------------------

interface StoredToken {
  hash: string;
  account_id: string;
  actor_id: string | null;
  expires_at: number;
}

function activeTokens(ctx: TenantContext): StoredToken[] {
  const nowMs = ctx.now().getTime();
  return (readSetting<StoredToken[]>(ctx.sql, LOOKUP_TOKENS_KEY) ?? []).filter((t) => t.expires_at > nowMs);
}

/** Mints a single-use, actor-bound 15-minute token proving the gift card code was verified via lookup. */
function mintCodeToken(ctx: TenantContext, accountId: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const token = `svt_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  const tokens = activeTokens(ctx);
  tokens.push({
    hash: sha256Sync(token),
    account_id: accountId,
    actor_id: actorNow(ctx)?.id ?? null,
    expires_at: ctx.now().getTime() + TOKEN_TTL_MS,
  });
  writeSetting(ctx, LOOKUP_TOKENS_KEY, tokens.slice(-MAX_TOKENS));
  return token;
}

/** Verifies and consumes a gift-card lookup token bound to `accountId` and the current actor. */
function consumeCodeToken(ctx: TenantContext, accountId: string, token: string | undefined): void {
  if (!token) {
    throw conflict("card_code_required", "Look up this gift card with its card code before spending or cashing it out.");
  }
  const tokens = activeTokens(ctx);
  const targetHash = sha256Sync(token);
  const currentActorId = actorNow(ctx)?.id ?? null;
  const idx = tokens.findIndex(
    (t) => t.hash === targetHash && t.account_id === accountId && t.actor_id === currentActorId,
  );
  if (idx < 0) {
    throw conflict("card_code_required", "The gift card verification has expired or does not match. Look up the card with its code again.");
  }
  tokens.splice(idx, 1);
  if (tokens.length > 0) writeSetting(ctx, LOOKUP_TOKENS_KEY, tokens);
  else deleteSetting(ctx.sql, LOOKUP_TOKENS_KEY);
}

// --- Rate-limited card code lookup -------------------------------------------------------------

interface FailureWindow {
  by_actor: Record<string, number[]>;
  store: number[];
}

function checkLookupRateLimit(ctx: TenantContext, actorKey: string, nowMs: number): FailureWindow {
  const cutoff = nowMs - RATE_WINDOW_MS;
  const raw = readSetting<FailureWindow>(ctx.sql, LOOKUP_FAILURES_KEY) ?? { by_actor: {}, store: [] };
  const store = raw.store.filter((t) => t > cutoff);
  const by_actor: Record<string, number[]> = {};
  for (const [k, times] of Object.entries(raw.by_actor)) {
    const kept = times.filter((t) => t > cutoff);
    if (kept.length > 0) by_actor[k] = kept;
  }
  const actorList = by_actor[actorKey] ?? [];
  if (actorList.length >= MAX_FAILURES_PER_ACTOR) {
    const waitSeconds = Math.max(1, Math.ceil((actorList[0]! + RATE_WINDOW_MS - nowMs) / 1000));
    throw new RateLimitError("too_many_attempts", "Too many wrong card codes. Wait a few minutes and try again.", waitSeconds);
  }
  if (store.length >= MAX_FAILURES_STORE) {
    const waitSeconds = Math.max(1, Math.ceil((store[0]! + RATE_WINDOW_MS - nowMs) / 1000));
    throw new RateLimitError("too_many_attempts", "Too many wrong card codes. Wait a few minutes and try again.", waitSeconds);
  }
  return { by_actor, store };
}

function recordLookupFailure(ctx: TenantContext, window: FailureWindow, actorKey: string, nowMs: number): void {
  window.store.push(nowMs);
  window.by_actor[actorKey] = [...(window.by_actor[actorKey] ?? []), nowMs];
  writeSetting(ctx, LOOKUP_FAILURES_KEY, window);
}

/**
 * Look up a gift card by its secret code (rate-limited; never echoes the code in errors/logs; mints a
 * short-lived single-use `code_token` required to spend or cash out the card) or look up a named
 * customer's store credit balance. Available to any signed-in staff member.
 */
export function lookupStoredValue(ctx: TenantContext, input: unknown): { account: StoredValueAccount; code_token?: string } {
  const data = parseBody(lookupSchema, input);
  if ("customer_id" in data) {
    const customer = requireNamedCustomer(ctx, data.customer_id);
    const existing = ctx.sql.get<AccountRow>(
      "SELECT * FROM stored_value_accounts WHERE kind = 'store_credit' AND customer_id = ?",
      customer.source_id,
    );
    if (!existing) throw notFound("Store credit for that customer");
    return { account: toAccountView(ctx.sql, existing) };
  }

  const actorKey = actorNow(ctx)?.id ?? "owner";
  const nowMs = ctx.now().getTime();
  const window = checkLookupRateLimit(ctx, actorKey, nowMs);
  const normalized = normalizeCardCode(data.code);
  if (!normalized) {
    recordLookupFailure(ctx, window, actorKey, nowMs);
    throw notFound("That gift card");
  }
  const row = ctx.sql.get<AccountRow>(
    "SELECT * FROM stored_value_accounts WHERE code_hash = ?",
    hashCardCode(normalized),
  );
  if (!row) {
    recordLookupFailure(ctx, window, actorKey, nowMs);
    throw notFound("That gift card");
  }
  if (row.status === "replaced") {
    throw conflict("card_replaced", "This gift card was replaced and can no longer be used.");
  }
  const code_token = mintCodeToken(ctx, row.id);
  return { account: toAccountView(ctx.sql, row), code_token };
}

// --- Read endpoints ----------------------------------------------------------------------------

export function getAccount(ctx: TenantContext, idOrNumber: string): StoredValueAccountDetail {
  const row = getAccountRow(ctx.sql, idOrNumber);
  if (!row) throw notFound("That stored-value account");
  // Associates cannot enumerate or inspect gift cards by sequential GC-N / ID; they must present the card code.
  if (row.kind === "gift_card" && !hasRole(actorNow(ctx), "manager")) {
    throw new AppError(403, "forbidden", "Look up a gift card with its card code.");
  }
  const entries = ctx.sql.all<EntryRow>(
    "SELECT * FROM stored_value_entries WHERE account_id = ? ORDER BY seq DESC LIMIT 200",
    row.id,
  ).map((e) => toEntryView(ctx.sql, e, row.account_number));
  return { ...toAccountView(ctx.sql, row), entries };
}

export function listAccounts(
  ctx: TenantContext,
  page: PageRequest & { kind?: StoredValueKind; open_only?: boolean; restore_flagged?: boolean } = {},
): Page<StoredValueAccount> {
  requireRole(ctx, "manager");
  const limit = pageLimit(page);
  if (page.cursor && !/^[A-Za-z0-9_]{1,80}$/.test(page.cursor)) {
    throw new AppError(400, "bad_cursor", "This page of accounts could not be found. Start again from the first page.");
  }
  const before = page.cursor ?? "~";
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (page.kind) {
    clauses.push("kind = ?");
    params.push(page.kind);
  }
  if (page.open_only) clauses.push("balance_cents > 0");
  if (page.restore_flagged) clauses.push("restore_flagged = 1");
  clauses.push("id < ?");
  params.push(before, limit + 1);
  const rows = ctx.sql.all<AccountRow>(
    `SELECT * FROM stored_value_accounts WHERE ${clauses.join(" AND ")} ORDER BY id DESC LIMIT ?`,
    ...params,
  );
  const items = rows.slice(0, limit);
  return {
    items: items.map((row) => toAccountView(ctx.sql, row)),
    next_cursor: rows.length > limit ? items[items.length - 1]!.id : null,
  };
}

export function storedValueSummary(ctx: TenantContext): StoredValueSummary {
  requireRole(ctx, "manager");
  const readKind = (kind: StoredValueKind) =>
    ctx.sql.get<{
      active_count: number;
      open_count: number;
      balance_cents: number;
      flagged_count: number;
      restore_flagged_count: number;
    }>("SELECT active_count, open_count, balance_cents, flagged_count, restore_flagged_count FROM stored_value_summary WHERE kind = ?", kind)
    ?? { active_count: 0, open_count: 0, balance_cents: 0, flagged_count: 0, restore_flagged_count: 0 };
  const gc = readKind("gift_card");
  const sc = readKind("store_credit");
  return {
    gift_cards: { active_count: gc.active_count, open_count: gc.open_count, balance_cents: gc.balance_cents },
    store_credit: { active_count: sc.active_count, open_count: sc.open_count, balance_cents: sc.balance_cents },
    total_owed_cents: gc.balance_cents + sc.balance_cents,
    flagged_count: gc.flagged_count + sc.flagged_count,
    restore_flagged_count: gc.restore_flagged_count + sc.restore_flagged_count,
    restore_warning: readSetting<StoredValueRestoreWarning>(ctx.sql, RESTORE_WARNING_KEY),
  };
}

export function listFlaggedEntries(ctx: TenantContext, page: PageRequest = {}): Page<StoredValueLedgerEntry> {
  requireRole(ctx, "manager");
  const limit = pageLimit(page);
  if (page.cursor && !/^\d{1,15}$/.test(page.cursor)) {
    throw new AppError(400, "bad_cursor", "This page of flagged entries could not be found. Start again from the first page.");
  }
  const before = page.cursor ? Number(page.cursor) : Number.MAX_SAFE_INTEGER;
  const rows = ctx.sql.all<EntryRow>(
    "SELECT * FROM stored_value_entries WHERE flagged = 1 AND seq < ? ORDER BY seq DESC LIMIT ?",
    before, limit + 1,
  );
  const items = rows.slice(0, limit);
  return {
    items: items.map((row) => toEntryView(ctx.sql, row)),
    next_cursor: rows.length > limit ? String(items[items.length - 1]!.seq) : null,
  };
}

// --- Manager/owner manual issuance, adjustment, replacement & restore resolution ---------------

export interface ManualIssueResult {
  status: 200 | 201;
  body: {
    status: "accepted" | "already_accepted";
    account: StoredValueAccount;
    entry: StoredValueLedgerEntry;
    slip?: GiftCardSlipData;
  };
}

/** Adding value with no sale or refund behind it: manager or owner only, requires a reason, and is flagged. */
export function issueManualStoredValue(ctx: TenantContext, input: unknown): ManualIssueResult {
  requireManagerTill(ctx, "Only a manager or the owner can add stored value without a sale or refund.");
  const data = parseBody(manualIssueSchema, input);
  const reqStr = JSON.stringify(["manual_issue", data]);

  return ctx.sql.tx(() => {
    const cached = replayCommand<{ account_id: string; entry_id: string }>(ctx, data.command_id, "manual_issue", reqStr);
    if (cached) {
      const account = getAccountRow(ctx.sql, cached.account_id)!;
      const entry = ctx.sql.get<EntryRow>("SELECT * FROM stored_value_entries WHERE id = ?", cached.entry_id)!;
      return {
        status: 200 as const,
        body: {
          status: "already_accepted" as const,
          account: toAccountView(ctx.sql, account),
          entry: toEntryView(ctx.sql, entry, account.account_number),
          ...(account.kind === "gift_card" && account.code_last4
            ? {
                slip: {
                  account_id: account.id,
                  account_number: account.account_number,
                  code_last4: account.code_last4,
                  balance_cents: account.balance_cents,
                },
              }
            : {}),
        },
      };
    }

    const business_date = storeToday(ctx);
    let accountRow: AccountRow;
    let oneTimeCode: string | undefined;
    if (data.kind === "gift_card") {
      const created = createGiftCardAccount(ctx);
      accountRow = created.row;
      oneTimeCode = created.code;
    } else {
      accountRow = getOrCreateStoreCreditAccount(ctx, data.customer_id).row;
    }

    const { entry } = appendEntry(ctx, {
      account: accountRow,
      command_id: data.command_id,
      entry_index: 0,
      entry_type: "adjustment",
      delta_cents: data.amount_cents,
      business_date,
      reason: data.reason,
      flagged: true,
    });
    noteLateStoredValue(ctx, business_date);
    saveCommand(ctx, data.command_id, "manual_issue", reqStr, { account_id: accountRow.id, entry_id: entry.id });
    const updated = getAccountRow(ctx.sql, accountRow.id)!;
    return {
      status: 201 as const,
      body: {
        status: "accepted" as const,
        account: toAccountView(ctx.sql, updated),
        entry: toEntryView(ctx.sql, entry, updated.account_number),
        ...(oneTimeCode
          ? {
              slip: {
                account_id: updated.id,
                account_number: updated.account_number,
                code: oneTimeCode,
                code_last4: updated.code_last4!,
                balance_cents: updated.balance_cents,
              },
            }
          : {}),
      },
    };
  });
}

export interface AdjustResult {
  status: 200 | 201;
  body: { status: "accepted" | "already_accepted"; account: StoredValueAccount; entry: StoredValueLedgerEntry };
}

/** Correcting a balance (up or down, never below zero): manager or owner only, requires a reason, and is flagged. */
export function adjustStoredValue(ctx: TenantContext, idOrNumber: string, input: unknown): AdjustResult {
  requireManagerTill(ctx, "Only a manager or the owner can correct a stored-value balance.");
  const data = parseBody(adjustSchema, input);
  const reqStr = JSON.stringify(["adjust", idOrNumber, data]);

  return ctx.sql.tx(() => {
    const cached = replayCommand<{ account_id: string; entry_id: string }>(ctx, data.command_id, "adjust", reqStr);
    if (cached) {
      const account = getAccountRow(ctx.sql, cached.account_id)!;
      const entry = ctx.sql.get<EntryRow>("SELECT * FROM stored_value_entries WHERE id = ?", cached.entry_id)!;
      return {
        status: 200 as const,
        body: {
          status: "already_accepted" as const,
          account: toAccountView(ctx.sql, account),
          entry: toEntryView(ctx.sql, entry, account.account_number),
        },
      };
    }

    const row = getAccountRow(ctx.sql, idOrNumber);
    if (!row) throw notFound("That stored-value account");
    if (row.status === "replaced") {
      throw conflict("card_replaced", "This gift card was replaced and cannot be adjusted.");
    }
    const business_date = storeToday(ctx);
    const { entry } = appendEntry(ctx, {
      account: row,
      command_id: data.command_id,
      entry_index: 0,
      entry_type: "adjustment",
      delta_cents: data.delta_cents,
      business_date,
      reason: data.reason,
      flagged: true,
    });
    noteLateStoredValue(ctx, business_date);
    saveCommand(ctx, data.command_id, "adjust", reqStr, { account_id: row.id, entry_id: entry.id });
    const updated = getAccountRow(ctx.sql, row.id)!;
    return {
      status: 201 as const,
      body: {
        status: "accepted" as const,
        account: toAccountView(ctx.sql, updated),
        entry: toEntryView(ctx.sql, entry, updated.account_number),
      },
    };
  });
}

export interface ReplaceResult {
  status: 200 | 201;
  body: {
    status: "accepted" | "already_accepted";
    old_account: StoredValueAccount;
    new_account: StoredValueAccount;
    slip: GiftCardSlipData;
  };
}

/** Replaces a lost gift card: moves its full balance to a fresh unguessable code and disables the old code. */
export function replaceGiftCard(ctx: TenantContext, idOrNumber: string, input: unknown): ReplaceResult {
  requireManagerTill(ctx, "Only a manager or the owner can replace a lost gift card.");
  const data = parseBody(replaceSchema, input);
  const reqStr = JSON.stringify(["replace", idOrNumber, data]);

  return ctx.sql.tx(() => {
    const cached = replayCommand<{ old_id: string; new_id: string }>(ctx, data.command_id, "replace", reqStr);
    if (cached) {
      const oldRow = getAccountRow(ctx.sql, cached.old_id)!;
      const newRow = getAccountRow(ctx.sql, cached.new_id)!;
      return {
        status: 200 as const,
        body: {
          status: "already_accepted" as const,
          old_account: toAccountView(ctx.sql, oldRow),
          new_account: toAccountView(ctx.sql, newRow),
          slip: {
            account_id: newRow.id,
            account_number: newRow.account_number,
            code_last4: newRow.code_last4!,
            balance_cents: newRow.balance_cents,
          },
        },
      };
    }

    const oldRow = getAccountRow(ctx.sql, idOrNumber);
    if (!oldRow) throw notFound("That gift card");
    if (oldRow.kind !== "gift_card") {
      throw new AppError(422, "not_a_gift_card", "Only gift cards can be replaced.");
    }
    if (oldRow.status === "replaced") {
      throw conflict("card_replaced", "This gift card has already been replaced.");
    }
    if (oldRow.restore_flagged === 1) {
      throw conflict("restore_review_required", "This balance was flagged after a backup restore. Resolve the restore review first.");
    }

    const balance = ledgerBalance(ctx.sql, oldRow.id);
    const { row: newRow, code } = createGiftCardAccount(ctx, { replaces_id: oldRow.id });
    const business_date = storeToday(ctx);
    const now = nowIso(ctx);

    if (balance > 0) {
      appendEntry(ctx, {
        account: oldRow,
        command_id: data.command_id,
        entry_index: 0,
        entry_type: "replacement_out",
        delta_cents: -balance,
        business_date,
        reason: data.reason,
        related_account_id: newRow.id,
      });
      appendEntry(ctx, {
        account: newRow,
        command_id: data.command_id,
        entry_index: 1,
        entry_type: "replacement_in",
        delta_cents: balance,
        business_date,
        reason: data.reason,
        related_account_id: oldRow.id,
      });
    }

    ctx.sql.run(
      "UPDATE stored_value_accounts SET status = 'replaced', replaced_by = ?, updated_at = ? WHERE id = ?",
      newRow.id, now, oldRow.id,
    );
    updateSummaryDelta(ctx.sql, "gift_card", { active: -1 });
    saveCommand(ctx, data.command_id, "replace", reqStr, { old_id: oldRow.id, new_id: newRow.id });

    const finalOld = getAccountRow(ctx.sql, oldRow.id)!;
    const finalNew = getAccountRow(ctx.sql, newRow.id)!;
    return {
      status: 201 as const,
      body: {
        status: "accepted" as const,
        old_account: toAccountView(ctx.sql, finalOld),
        new_account: toAccountView(ctx.sql, finalNew),
        slip: {
          account_id: finalNew.id,
          account_number: finalNew.account_number,
          code,
          code_last4: finalNew.code_last4!,
          balance_cents: finalNew.balance_cents,
        },
      },
    };
  });
}

// --- Provincial small-balance cash-out (Quebec <= $5.00) ---------------------------------------

export interface CashOutResult {
  status: 200 | 201;
  body: {
    status: "accepted" | "already_accepted";
    account: StoredValueAccount;
    entry: StoredValueLedgerEntry;
    exact_cents: number;
    cash_paid_cents: number;
    cash_rounding_cents: number;
  };
}

/**
 * True if every amount ever put on `accountId` was a gift card sale or top-up paid purely in cash, whether
 * or not it has been spent from since. Card money, refund credits, corrections and replacement transfers
 * never count as cash, and neither does a card with nothing loaded on it.
 */
function fundedOnlyByCash(sql: Sql, accountId: string): boolean {
  const loads = sql.all<{ entry_type: string; sale_id: string | null }>(
    "SELECT entry_type, sale_id FROM stored_value_entries WHERE account_id = ? AND delta_cents > 0",
    accountId,
  );
  if (loads.length === 0) return false;
  for (const load of loads) {
    if ((load.entry_type !== "issue" && load.entry_type !== "top_up") || !load.sale_id) return false;
    const saleRow = sql.get<{ body: string }>("SELECT body FROM sales WHERE command_id = ?", load.sale_id);
    if (!saleRow) return false;
    const doc = JSON.parse(saleRow.body) as SaleDocument;
    if (doc.tenders.some((t) => t.kind !== "cash")) return false;
  }
  return true;
}

/**
 * Pays out a small remaining gift-card balance in cash where provincial law requires it
 * (Quebec: $5.00 or less under CQLR c P-40.1, s. 187.5 / r. 3, s. 79.5).
 * Requires proof of the card code (`code` or a lookup `code_token`). A manager is required unless
 * `fundedOnlyByCash`, so an associate can never turn card money into cash.
 */
export function cashOutSmallBalance(ctx: TenantContext, idOrNumber: string, input: unknown): CashOutResult {
  const data = parseBody(cashOutSchema, input);
  // Never store plaintext card codes in `stored_value_commands`.
  const normalizedCode = data.code ? normalizeCardCode(data.code) : null;
  const reqStr = JSON.stringify([
    "cash_out",
    idOrNumber,
    {
      command_id: data.command_id,
      register_id: data.register_id,
      reason: data.reason,
      code_hash: data.code ? (normalizedCode ? hashCardCode(normalizedCode) : "invalid") : undefined,
      code_token: data.code_token ? sha256Sync(data.code_token) : undefined,
    },
  ]);

  const actorKey = actorNow(ctx)?.id ?? "owner";
  const nowMs = ctx.now().getTime();
  // `null` means a wrong card code. It is counted after the transaction, because a refusal thrown inside would roll the count back.
  const result = ctx.sql.tx((): CashOutResult | null => {
    const cached = replayCommand<{ account_id: string; entry_id: string }>(ctx, data.command_id, "cash_out", reqStr);
    if (cached) {
      const account = getAccountRow(ctx.sql, cached.account_id)!;
      const entry = ctx.sql.get<EntryRow>("SELECT * FROM stored_value_entries WHERE id = ?", cached.entry_id)!;
      return {
        status: 200 as const,
        body: {
          status: "already_accepted" as const,
          account: toAccountView(ctx.sql, account),
          entry: toEntryView(ctx.sql, entry, account.account_number),
          exact_cents: -entry.delta_cents,
          cash_paid_cents: entry.cash_paid_cents ?? 0,
          cash_rounding_cents: entry.cash_rounding_cents ?? 0,
        },
      };
    }

    const profile = readSetting<StoreProfile>(ctx.sql, "setup.profile");
    const province = (profile?.province ?? "ON") as Province;
    const limit = smallBalanceCashOutLimitCents(province);
    if (limit <= 0) {
      throw conflict("cash_out_not_allowed", "Small-balance gift card cash payouts are not enabled in this province.");
    }

    const row = getAccountRow(ctx.sql, idOrNumber);
    if (!row) throw notFound("That gift card");
    if (row.kind !== "gift_card") {
      throw new AppError(422, "not_a_gift_card", "Small-balance cash payout applies only to gift cards.");
    }
    if (row.status === "replaced") {
      throw conflict("card_replaced", "This gift card was replaced and can no longer be cashed out.");
    }
    if (row.restore_flagged === 1) {
      throw conflict("restore_review_required", "This balance was flagged after a backup restore. A manager must check it first.");
    }

    // Require proof of the gift card code (either directly via rate-limited code or via single-use lookup token).
    if (data.code !== undefined) {
      checkLookupRateLimit(ctx, actorKey, nowMs);
      if (!normalizedCode || hashCardCode(normalizedCode) !== row.code_hash) return null;
    } else {
      consumeCodeToken(ctx, row.id, data.code_token);
    }

    const balance = ledgerBalance(ctx.sql, row.id);
    if (balance <= 0) {
      throw conflict("zero_balance", "This gift card has a $0.00 balance.");
    }
    if (balance > limit) {
      throw conflict(
        "balance_above_limit",
        `Only gift cards with a balance of ${fmtCad(limit)} or less can be cashed out in ${province}.`,
      );
    }

    if (!hasRole(actorNow(ctx), "manager") && !fundedOnlyByCash(ctx.sql, row.id)) {
      throw conflict(
        "cash_needs_manager",
        "Not all the money put on this gift card was paid in cash. Ask a manager to pay out cash.",
      );
    }

    const cash_paid_cents = cashRound(balance);
    const cash_rounding_cents = cash_paid_cents - balance;
    const business_date = storeToday(ctx);
    const openDrawer = ctx.sql.get<{ id: string }>(
      "SELECT id FROM drawers WHERE register_id = ? AND ends_at IS NULL",
      data.register_id,
    );

    const { entry } = appendEntry(ctx, {
      account: row,
      command_id: data.command_id,
      entry_index: 0,
      entry_type: "cash_out",
      delta_cents: -balance,
      business_date,
      reason: data.reason || `Small-balance cash payout (${province})`,
      register_id: data.register_id,
      drawer_id: openDrawer?.id ?? null,
      cash_paid_cents,
      cash_rounding_cents,
    });
    noteLateStoredValue(ctx, business_date);
    saveCommand(ctx, data.command_id, "cash_out", reqStr, { account_id: row.id, entry_id: entry.id });
    const updated = getAccountRow(ctx.sql, row.id)!;
    return {
      status: 201 as const,
      body: {
        status: "accepted" as const,
        account: toAccountView(ctx.sql, updated),
        entry: toEntryView(ctx.sql, entry, updated.account_number),
        exact_cents: balance,
        cash_paid_cents,
        cash_rounding_cents,
      },
    };
  });
  if (result) return result;
  recordLookupFailure(ctx, checkLookupRateLimit(ctx, actorKey, nowMs), actorKey, nowMs);
  throw conflict("card_code_required", "That gift card code does not match.");
}

/** Clears the post-restore review hold on an account (optionally applying a balance correction at the same time). */
export function resolveRestoreFlag(
  ctx: TenantContext,
  idOrNumber: string,
  input: unknown,
): { status: 200 | 201; body: { status: "accepted" | "already_accepted"; account: StoredValueAccount } } {
  requireManagerTill(ctx, "Only a manager or the owner can clear a post-restore review flag.");
  const data = parseBody(resolveRestoreSchema, input);
  const reqStr = JSON.stringify(["resolve_restore", idOrNumber, data]);

  return ctx.sql.tx(() => {
    const cached = replayCommand<{ account_id: string }>(ctx, data.command_id, "resolve_restore", reqStr);
    if (cached) {
      return {
        status: 200 as const,
        body: { status: "already_accepted" as const, account: toAccountView(ctx.sql, getAccountRow(ctx.sql, cached.account_id)!) },
      };
    }

    const row = getAccountRow(ctx.sql, idOrNumber);
    if (!row) throw notFound("That stored-value account");
    if (row.status === "replaced") {
      throw conflict("card_replaced", "This gift card was replaced and cannot be modified.");
    }
    if (row.restore_flagged !== 1) {
      throw conflict("not_restore_flagged", "This account is not flagged for post-restore review.");
    }
    if (data.delta_cents && data.delta_cents !== 0) {
      const business_date = storeToday(ctx);
      appendEntry(ctx, {
        account: row,
        command_id: data.command_id,
        entry_index: 0,
        entry_type: "adjustment",
        delta_cents: data.delta_cents,
        business_date,
        reason: data.reason,
        flagged: true,
      });
      noteLateStoredValue(ctx, business_date);
    }
    ctx.sql.run("UPDATE stored_value_accounts SET restore_flagged = 0, updated_at = ? WHERE id = ?", nowIso(ctx), row.id);
    updateSummaryDelta(ctx.sql, row.kind, { restoreFlagged: -1 });
    const resolved = getAccountRow(ctx.sql, row.id)!;
    // Update the persistent restore-history floor now that a manager has verified this account's true balance.
    const history = readSetting<Record<string, SeenAccountFloor>>(ctx.sql, RESTORE_HISTORY_KEY);
    const key = restoreKey(resolved);
    if (history && history[key]) {
      history[key] = {
        ...history[key]!,
        min_balance_cents: resolved.balance_cents,
        last_balance_cents: resolved.balance_cents,
        unresolved_flag: false,
      };
      writeSetting(ctx, RESTORE_HISTORY_KEY, history);
    }
    saveCommand(ctx, data.command_id, "resolve_restore", reqStr, { account_id: row.id });
    return {
      status: 201 as const,
      body: { status: "accepted" as const, account: toAccountView(ctx.sql, resolved) },
    };
  });
}

/** Owner acknowledges the store-level restore warning once no accounts remain flagged for restore review. */
export function acknowledgeRestoreWarning(ctx: TenantContext): { ok: true } {
  requireRole(ctx, "owner");
  const remaining = ctx.sql.get<{ id: string }>(
    "SELECT id FROM stored_value_accounts WHERE restore_flagged = 1 LIMIT 1",
  );
  if (remaining) {
    throw conflict(
      "restore_accounts_flagged",
      "Some gift card or store credit balances are still flagged for review after the restore. Check and resolve each one first.",
    );
  }
  deleteSetting(ctx.sql, RESTORE_WARNING_KEY);
  return { ok: true };
}

// --- Hooks called inside sales.ts & refunds.ts SQLite transactions -----------------------------

/**
 * Applies all stored-value tenders (redemptions) and gift card lines (issuance / top-ups) for one sale.
 * Must be called inside `recordSale`'s SQLite transaction so stock, sale and balances commit or roll back together.
 */
export function applySaleStoredValue(ctx: TenantContext, sale: SaleDocument): GiftCardSlipData[] {
  const commandId = `sale:${sale.sale_id}`;
  let entryIndex = 0;

  if (sale.lines.some((l) => l.stored_value) && sale.tenders.some((t) => t.kind === "stored_value")) {
    throw conflict("stored_value_cannot_buy_gift_card", "Gift cards cannot be purchased or topped up using a gift card or store credit.");
  }

  // 1. Redeem stored-value tenders first, checking active status, card-code verification, restore hold, and exact ledger balance.
  for (const tender of sale.tenders) {
    if (tender.kind !== "stored_value") continue;
    const row = getAccountRow(ctx.sql, tender.account_id);
    if (!row) throw notFound("That stored-value account");
    if (row.status === "replaced") {
      throw conflict("card_replaced", `Gift card ${row.account_number} was replaced and cannot be spent.`);
    }
    if (row.restore_flagged === 1) {
      throw conflict(
        "restore_review_required",
        `${row.account_number} was flagged after a backup restore and cannot be spent until a manager checks it.`,
      );
    }
    if (
      row.kind !== tender.stored_value_kind ||
      row.account_number !== tender.account_number ||
      row.code_last4 !== tender.code_last4
    ) {
      throw new AppError(422, "bad_sale", "The stored-value account details on this sale do not match the account.");
    }
    if (row.kind === "gift_card") {
      consumeCodeToken(ctx, row.id, tender.code_token);
    }
    appendEntry(ctx, {
      account: row,
      command_id: commandId,
      entry_index: entryIndex++,
      entry_type: "redeem",
      delta_cents: -tender.amount_cents,
      business_date: sale.business_date,
      reason: `Payment on receipt ${sale.receipt_number}`,
      sale_id: sale.sale_id,
      register_id: sale.register_id,
    });
  }

  // 2. Issue or top up gift card lines.
  const issued: GiftCardSlipData[] = [];
  for (const line of sale.lines) {
    if (!line.stored_value) continue;
    if (line.stored_value.action === "issue") {
      const { row, code } = createGiftCardAccount(ctx);
      const { balance_after } = appendEntry(ctx, {
        account: row,
        command_id: commandId,
        entry_index: entryIndex++,
        entry_type: "issue",
        delta_cents: line.net_cents,
        business_date: sale.business_date,
        reason: `Gift card sold on receipt ${sale.receipt_number}`,
        sale_id: sale.sale_id,
        line_id: line.line_id,
        register_id: sale.register_id,
      });
      issued.push({
        line_id: line.line_id,
        account_id: row.id,
        account_number: row.account_number,
        code,
        code_last4: row.code_last4!,
        balance_cents: balance_after,
      });
    } else {
      const targetId = line.stored_value.account_id;
      if (!targetId) throw new AppError(422, "bad_sale", "Gift card top-up must name the card account.");
      const row = getAccountRow(ctx.sql, targetId);
      if (!row) throw notFound("That gift card");
      if (row.kind !== "gift_card") {
        throw new AppError(422, "bad_sale", "Only gift cards can be topped up on a sale.");
      }
      if (row.status === "replaced") {
        throw conflict("card_replaced", `Gift card ${row.account_number} was replaced and cannot be topped up.`);
      }
      if (row.restore_flagged === 1) {
        throw conflict("restore_review_required", `${row.account_number} was flagged after a backup restore and needs review first.`);
      }
      const { balance_after } = appendEntry(ctx, {
        account: row,
        command_id: commandId,
        entry_index: entryIndex++,
        entry_type: "top_up",
        delta_cents: line.net_cents,
        business_date: sale.business_date,
        reason: `Gift card topped up on receipt ${sale.receipt_number}`,
        sale_id: sale.sale_id,
        line_id: line.line_id,
        register_id: sale.register_id,
      });
      issued.push({
        line_id: line.line_id,
        account_id: row.id,
        account_number: row.account_number,
        code_last4: row.code_last4!,
        balance_cents: balance_after,
      });
    }
  }
  return issued;
}

/** Masked summary of gift cards issued/topped up by a sale, for idempotent replay responses (never includes full codes). */
export function issuedCardsForSale(sql: Sql, saleId: string): GiftCardSlipData[] {
  const entries = sql.all<{ account_id: string; line_id: string | null; balance_after_cents: number }>(
    "SELECT account_id, line_id, balance_after_cents FROM stored_value_entries WHERE sale_id = ? AND entry_type IN ('issue', 'top_up') ORDER BY seq ASC",
    saleId,
  );
  return entries.map((entry) => {
    const account = getAccountRow(sql, entry.account_id)!;
    return {
      ...(entry.line_id ? { line_id: entry.line_id } : {}),
      account_id: account.id,
      account_number: account.account_number,
      code_last4: account.code_last4!,
      balance_cents: account.balance_cents,
    };
  });
}

/**
 * Resolves `stored_value` refund tender inputs to concrete active accounts inside `recordRefund`'s transaction:
 * - `original_tender_index`: returns to that original stored-value tender (following lost-card replacements).
 * - `customer_id`: gets or creates the named customer's store-credit account.
 * - `account_id`: validates the target active account.
 */
export function resolveRefundStoredValueTenders(
  ctx: TenantContext,
  sale: SaleDocument,
  tenders: readonly RefundTenderInput[],
): RefundTenderInput[] {
  const originalSvByIndex = new Map<number, Extract<SaleDocument["tenders"][number], { kind: "stored_value" }>>();
  sale.tenders.forEach((t, idx) => {
    if (t.kind === "stored_value") originalSvByIndex.set(idx, t);
  });

  return tenders.map((tender) => {
    if (tender.kind !== "stored_value") return tender;
    if (tender.original_tender_index !== undefined) {
      const orig = originalSvByIndex.get(tender.original_tender_index);
      if (!orig) {
        throw new AppError(422, "bad_refund", "That stored-value payment was not found on the original sale.");
      }
      const target = followReplacement(ctx.sql, orig.account_id);
      if (!target || target.status !== "active") {
        throw conflict("account_unavailable", "The original stored-value account is no longer active.");
      }
      if (target.restore_flagged === 1) {
        throw conflict("restore_review_required", `${target.account_number} was flagged after a backup restore and needs review first.`);
      }
      return {
        ...tender,
        account_id: target.id,
        account_number: target.account_number,
        stored_value_kind: target.kind,
        code_last4: target.code_last4,
        customer_name: customerNameOf(ctx.sql, target.customer_id),
      };
    }

    if (tender.customer_id) {
      const { row, customerName } = getOrCreateStoreCreditAccount(ctx, tender.customer_id);
      if (row.restore_flagged === 1) {
        throw conflict("restore_review_required", `${row.account_number} was flagged after a backup restore and needs review first.`);
      }
      return {
        ...tender,
        account_id: row.id,
        account_number: row.account_number,
        stored_value_kind: "store_credit" as const,
        code_last4: null,
        customer_name: customerName,
      };
    }

    if (tender.account_id) {
      const target = getAccountRow(ctx.sql, tender.account_id);
      if (!target) throw notFound("That stored-value account");
      if (target.status === "replaced") {
        throw conflict("card_replaced", `Gift card ${target.account_number} was replaced.`);
      }
      if (target.restore_flagged === 1) {
        throw conflict("restore_review_required", `${target.account_number} was flagged after a backup restore and needs review first.`);
      }
      return {
        ...tender,
        account_id: target.id,
        account_number: target.account_number,
        stored_value_kind: target.kind,
        code_last4: target.code_last4,
        customer_name: customerNameOf(ctx.sql, target.customer_id),
      };
    }

    throw new AppError(422, "bad_refund", "Choose a gift card or named customer for the stored-value refund.");
  });
}

/**
 * Validates every gift card line being returned on a refund (Rule 5):
 * an unused gift card may be returned, never for more than is left on it.
 */
export function validateAndPrepareGiftCardReturns(
  ctx: TenantContext,
  sale: SaleDocument,
  refundLines: readonly RefundLine[],
): { line: RefundLine; account: AccountRow }[] {
  const clawbacks: { line: RefundLine; account: AccountRow }[] = [];
  const plannedByAccount = new Map<string, number>();

  for (const line of refundLines) {
    if (!line.stored_value) continue;
    const origEntry = ctx.sql.get<{ account_id: string; seq: number; delta_cents: number }>(
      "SELECT account_id, seq, delta_cents FROM stored_value_entries WHERE sale_id = ? AND line_id = ? AND entry_type IN ('issue', 'top_up') LIMIT 1",
      sale.sale_id,
      line.line_id,
    );
    if (!origEntry) {
      throw conflict("gift_card_not_found", "The gift card issued by this sale could not be found.");
    }
    const account = getAccountRow(ctx.sql, origEntry.account_id);
    if (!account) throw conflict("gift_card_not_found", "The gift card issued by this sale could not be found.");
    if (account.status === "replaced") {
      throw conflict("gift_card_used", `Gift card ${account.account_number} was replaced and cannot be returned.`);
    }
    if (account.restore_flagged === 1) {
      throw conflict("restore_review_required", `${account.account_number} was flagged after a backup restore and needs review first.`);
    }
    // Any redemption or cash-out after this load means the card is no longer unused.
    const spentSince = ctx.sql.get<{ id: string }>(
      "SELECT id FROM stored_value_entries WHERE account_id = ? AND seq > ? AND entry_type IN ('redeem', 'cash_out') LIMIT 1",
      account.id,
      origEntry.seq,
    );
    if (spentSince) {
      throw conflict("gift_card_used", `Gift card ${account.account_number} has already been used and cannot be returned.`);
    }
    const available = ledgerBalance(ctx.sql, account.id);
    const totalClawback = (plannedByAccount.get(account.id) ?? 0) + line.net_cents;
    if (totalClawback > available) {
      throw conflict(
        "gift_card_used",
        `Only ${fmtCad(available)} is left on gift card ${account.account_number}, so ${fmtCad(totalClawback)} cannot be returned.`,
      );
    }
    plannedByAccount.set(account.id, totalClawback);
    clawbacks.push({ line, account });
  }
  return clawbacks;
}

/**
 * Commits all gift-card clawbacks and stored-value refund tenders inside `recordRefund`'s SQLite transaction.
 */
export function applyRefundStoredValue(
  ctx: TenantContext,
  doc: RefundDocument,
  clawbacks: readonly { line: RefundLine; account: AccountRow }[],
): void {
  const commandId = `refund:${doc.refund_id}`;
  let entryIndex = 0;

  // 1. Claw back returned unused gift card lines first.
  for (const { line, account } of clawbacks) {
    appendEntry(ctx, {
      account,
      command_id: commandId,
      entry_index: entryIndex++,
      entry_type: "refund_clawback",
      delta_cents: -line.net_cents,
      business_date: doc.business_date,
      reason: `Unused gift card returned on ${doc.refund_number}: ${doc.reason}`,
      sale_id: doc.sale_id,
      line_id: line.line_id,
      refund_id: doc.refund_id,
      register_id: doc.register_id ?? null,
    });
  }

  // 2. Credit stored-value refund tenders (returns to original card/credit, or customer-chosen store credit).
  for (const tender of doc.tenders) {
    if (tender.kind !== "stored_value") continue;
    const sv = tender as Extract<RefundTender, { kind: "stored_value" }>;
    const account = getAccountRow(ctx.sql, sv.account_id);
    if (!account) throw notFound("That stored-value account");
    appendEntry(ctx, {
      account,
      command_id: commandId,
      entry_index: entryIndex++,
      entry_type: "refund_credit",
      delta_cents: sv.amount_cents,
      business_date: doc.business_date,
      reason: `Refund ${doc.refund_number} on receipt ${doc.receipt_number}: ${doc.reason}`,
      sale_id: doc.sale_id,
      refund_id: doc.refund_id,
      register_id: doc.register_id ?? null,
    });
  }
}

// --- Books, Drawers, Import & Backup hooks -----------------------------------------------------

export interface StoredValueJournalDay {
  /** Net manual adjustments (positive increases owed liability, negative decreases it). */
  net_adjustment_cents: number;
  /** Exact stored value zeroed out by provincial small-balance cash-outs (positive). */
  cash_out_exact_cents: number;
  /** Actual 5-cent-rounded cash paid out for small-balance cash-outs (positive). */
  cash_out_cash_cents: number;
  /** Cumulative rounding delta (`cash_out_cash_cents - cash_out_exact_cents`). */
  cash_out_rounding_cents: number;
}

/** Standalone stored-value entries on `date` that do not already come from `sales` or `refunds`. */
export function storedValueDay(ctx: TenantContext, date: string): StoredValueJournalDay {
  const rows = ctx.sql.all<{
    entry_type: string;
    delta_cents: number;
    cash_paid_cents: number | null;
    cash_rounding_cents: number | null;
  }>(
    "SELECT entry_type, delta_cents, cash_paid_cents, cash_rounding_cents FROM stored_value_entries WHERE business_date = ? AND entry_type IN ('adjustment', 'cash_out')",
    date,
  );
  let net_adjustment_cents = 0;
  let cash_out_exact_cents = 0;
  let cash_out_cash_cents = 0;
  let cash_out_rounding_cents = 0;
  for (const r of rows) {
    if (r.entry_type === "adjustment") net_adjustment_cents += r.delta_cents;
    else if (r.entry_type === "cash_out") {
      cash_out_exact_cents += -r.delta_cents;
      cash_out_cash_cents += r.cash_paid_cents ?? 0;
      cash_out_rounding_cents += r.cash_rounding_cents ?? 0;
    }
  }
  return { net_adjustment_cents, cash_out_exact_cents, cash_out_cash_cents, cash_out_rounding_cents };
}

/** Cash paid out from `drawerId` for small-balance gift card cash-outs. */
export function drawerCashOutCents(sql: Sql, drawerId: string): number {
  return sql.get<{ total: number }>(
    "SELECT COALESCE(SUM(cash_paid_cents), 0) AS total FROM stored_value_entries WHERE drawer_id = ? AND entry_type = 'cash_out'",
    drawerId,
  )!.total;
}

/** Small-balance cash-outs on `date` that occurred with no open drawer. */
export function uncountedCashOuts(
  sql: Sql,
  date: string,
): { id: string; account_number: string; register_id: string | null; created_at: string; cash_paid_cents: number }[] {
  return sql.all<{ id: string; account_id: string; register_id: string | null; created_at: string; cash_paid_cents: number }>(
    "SELECT id, account_id, register_id, created_at, cash_paid_cents FROM stored_value_entries WHERE business_date = ? AND entry_type = 'cash_out' AND drawer_id IS NULL AND cash_paid_cents > 0",
    date,
  ).map((r) => ({
    id: r.id,
    account_number: getAccountRow(sql, r.account_id)?.account_number ?? r.account_id,
    register_id: r.register_id,
    created_at: r.created_at,
    cash_paid_cents: r.cash_paid_cents,
  }));
}

/**
 * Applies an imported opening store-credit balance from `@endpaper/migration` into the unified ledger
 * inside the importer's transaction. Does not post to daily journals (opening balance sheet).
 */
export function importStoreCreditBalance(
  ctx: TenantContext,
  customerId: string,
  targetBalanceCents: number,
  planId: string,
): void {
  if (!Number.isSafeInteger(targetBalanceCents) || targetBalanceCents < 0 || targetBalanceCents > MAX_UNIT_CENTS) {
    throw new AppError(422, "bad_stored_value", "Imported store credit balance is out of range.");
  }
  let row = ctx.sql.get<AccountRow>(
    "SELECT * FROM stored_value_accounts WHERE kind = 'store_credit' AND customer_id = ?",
    customerId,
  );
  const now = nowIso(ctx);
  if (!row) {
    const id = ctx.id("sv");
    const account_number = `SC-${takeNumbers(ctx.sql, "sv_store_credit")}`;
    ctx.sql.run(
      `INSERT INTO stored_value_accounts (
         id, account_number, kind, status, customer_id, code_hash, code_last4, balance_cents,
         replaced_by, replaces_id, restore_flagged, created_at, updated_at
       ) VALUES (?, ?, 'store_credit', 'active', ?, NULL, NULL, 0, NULL, NULL, 0, ?, ?)`,
      id, account_number, customerId, now, now,
    );
    updateSummaryDelta(ctx.sql, "store_credit", { active: 1 });
    row = getAccountRow(ctx.sql, id)!;
  }
  const current = ledgerBalance(ctx.sql, row.id);
  const delta = targetBalanceCents - current;
  if (delta !== 0) {
    const hasHistory = ctx.sql.get<{ id: string }>(
      "SELECT id FROM stored_value_entries WHERE account_id = ? LIMIT 1",
      row.id,
    ) !== null;
    appendEntry(ctx, {
      account: row,
      command_id: `import:${planId}:${customerId}:${takeNumbers(ctx.sql, "sv_entry")}`,
      entry_index: 0,
      entry_type: "import",
      delta_cents: delta,
      business_date: now.slice(0, 10),
      reason: hasHistory ? "Imported store credit balance (overwrote existing account)" : "Imported store credit balance",
      flagged: hasHistory,
    });
  }
}

// --- Backup/Restore snapshot & reconciliation (Rule 9) -----------------------------------------

export interface SeenAccountFloor {
  account_id: string;
  account_number: string;
  kind: StoredValueKind;
  min_balance_cents: number;
  last_balance_cents: number;
  ever_replaced: boolean;
  unresolved_flag: boolean;
}

/**
 * What makes an account the same account on both sides of a restore. Store credit is its customer: the
 * account ID and `SC-N` number given by an upgrade depend on which other customers had credit then.
 */
const restoreKey = (row: { id: string; kind: StoredValueKind; customer_id: string | null }): string =>
  row.kind === "store_credit" ? `customer:${row.customer_id}` : row.id;

export interface PreRestoreSnapshot {
  /** Keyed by `restoreKey`. */
  accounts: Map<string, { id: string; account_number: string; kind: StoredValueKind; status: StoredValueStatus; balance_cents: number; restore_flagged: boolean }>;
  history: Record<string, SeenAccountFloor>;
}

export function snapshotStoredValueForRestore(sql: Sql): PreRestoreSnapshot {
  const accounts: PreRestoreSnapshot["accounts"] = new Map();
  const history = readSetting<Record<string, SeenAccountFloor>>(sql, RESTORE_HISTORY_KEY) ?? {};
  const exists = sql.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'stored_value_accounts' /* every row */");
  if (!exists) return { accounts, history };
  for (const row of sql.all<AccountRow>("SELECT * FROM stored_value_accounts /* every row */")) {
    accounts.set(restoreKey(row), {
      id: row.id,
      account_number: row.account_number,
      kind: row.kind,
      status: row.status,
      balance_cents: row.balance_cents,
      restore_flagged: row.restore_flagged === 1,
    });
  }
  return { accounts, history };
}

/** Rebuilds `stored_value_summary` from the tables after a restore. */
export function recomputeStoredValueSummary(sql: Sql): void {
  for (const kind of ["gift_card", "store_credit"] as const) {
    const active = sql.get<{ n: number }>(
      "SELECT count(*) AS n FROM stored_value_accounts /* every row */ WHERE kind = ? AND status = 'active'",
      kind,
    )!.n;
    const open = sql.get<{ n: number }>(
      "SELECT count(*) AS n FROM stored_value_accounts /* every row */ WHERE kind = ? AND balance_cents > 0",
      kind,
    )!.n;
    const balance = sql.get<{ s: number }>(
      "SELECT COALESCE(sum(balance_cents), 0) AS s FROM stored_value_accounts /* every row */ WHERE kind = ?",
      kind,
    )!.s;
    const flagged = sql.get<{ n: number }>(
      "SELECT count(*) AS n FROM stored_value_entries /* every row */ WHERE kind = ? AND flagged = 1",
      kind,
    )!.n;
    const restoreFlagged = sql.get<{ n: number }>(
      "SELECT count(*) AS n FROM stored_value_accounts /* every row */ WHERE kind = ? AND restore_flagged = 1",
      kind,
    )!.n;
    sql.run(
      `INSERT INTO stored_value_summary (kind, active_count, open_count, balance_cents, flagged_count, restore_flagged_count)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (kind) DO UPDATE SET
         active_count = excluded.active_count,
         open_count = excluded.open_count,
         balance_cents = excluded.balance_cents,
         flagged_count = excluded.flagged_count,
         restore_flagged_count = excluded.restore_flagged_count`,
      kind, active, open, balance, flagged, restoreFlagged,
    );
  }
}

/**
 * Runs inside `restoreBackup`'s transaction right after `load()` and `migrate()`.
 * Never silently brings spent value back:
 * - On this store's own backup: detects every account whose balance went up or whose replaced card became
 *   active again, flags those accounts (`restore_flagged = 1`, blocking spend until a manager reviews them),
 *   and lists any accounts that disappeared because they were created after the backup.
 * - On another store's backup (or empty store) containing open balances: records a plain warning explaining
 *   that any stored value spent after the backup was taken is not in the backup and must be checked.
 */
export function reconcileStoredValueAfterRestore(
  ctx: TenantContext,
  before: PreRestoreSnapshot,
  own: boolean,
  backupSha256: string,
): StoredValueRestoreWarning | null {
  const { sql } = ctx;
  deleteSetting(sql, LOOKUP_FAILURES_KEY);
  deleteSetting(sql, LOOKUP_TOKENS_KEY);

  const afterRows = sql.all<AccountRow>("SELECT * FROM stored_value_accounts /* every row */");
  const afterByKey = new Map(afterRows.map((row) => [restoreKey(row), row]));
  const revived: StoredValueRevivedAccount[] = [];
  const missing: StoredValueMissingAccount[] = [];

  // Build cumulative floor history across restores (stored under `backup.sv_history`, preserved across restores)
  // so restoring B0 then B1, or B1 then B0, can NEVER silently unflag or revive spent stored value.
  const mergedHistory: Record<string, SeenAccountFloor> = own ? { ...before.history } : {};
  if (own) {
    for (const [key, prev] of before.accounts) {
      const prior = mergedHistory[key];
      mergedHistory[key] = {
        account_id: prev.id,
        account_number: prev.account_number,
        kind: prev.kind,
        min_balance_cents: prior ? Math.min(prior.min_balance_cents, prev.balance_cents) : prev.balance_cents,
        last_balance_cents: prev.balance_cents,
        ever_replaced: (prior?.ever_replaced ?? false) || prev.status === "replaced",
        unresolved_flag: (prior?.unresolved_flag ?? false) || prev.restore_flagged,
      };
    }

    const hadHistory = Object.keys(mergedHistory).length > 0;
    if (hadHistory) {
      for (const [key, seen] of Object.entries(mergedHistory)) {
        const curr = afterByKey.get(key);
        if (!curr) {
          // Only report accounts that were actually present right before this restore (or held value before).
          if (before.accounts.has(key) || seen.last_balance_cents > 0) {
            missing.push({
              account_id: seen.account_id,
              account_number: seen.account_number,
              kind: seen.kind,
              balance_before_restore_cents: before.accounts.get(key)?.balance_cents ?? seen.last_balance_cents,
            });
          }
          continue;
        }
        const revivedCents = Math.max(curr.balance_cents - seen.min_balance_cents, 0);
        const revivedReplaced = seen.ever_replaced && curr.status === "active";
        const stillFlagged = seen.unresolved_flag;
        if (revivedCents > 0 || revivedReplaced || stillFlagged) {
          sql.run("UPDATE stored_value_accounts SET restore_flagged = 1 WHERE id = ?", curr.id);
          mergedHistory[key] = { ...seen, unresolved_flag: true };
          revived.push({
            account_id: curr.id,
            account_number: curr.account_number,
            kind: curr.kind,
            balance_before_restore_cents: seen.min_balance_cents,
            balance_after_restore_cents: curr.balance_cents,
            revived_cents: revivedCents,
            replaced_before_restore: revivedReplaced,
          });
        }
      }
      writeSetting(ctx, RESTORE_HISTORY_KEY, mergedHistory);
    }
  } else {
    deleteSetting(sql, RESTORE_HISTORY_KEY);
  }

  recomputeStoredValueSummary(sql);

  const totalRevived = revived.reduce((s, r) => s + r.revived_cents, 0);
  const totalMissing = missing.reduce((s, m) => s + m.balance_before_restore_cents, 0);
  const openAfter = afterRows.filter((r) => r.balance_cents > 0);

  let warning: StoredValueRestoreWarning | null = null;
  if (revived.length > 0 || missing.length > 0) {
    const parts: string[] = [];
    if (revived.length > 0) {
      parts.push(
        `This restore rolled back ${revived.length} stored-value ${revived.length === 1 ? "account" : "accounts"} (${fmtCad(totalRevived)} of previously spent or moved value came back). Those accounts are flagged and blocked from spending until a manager checks and resolves them.`,
      );
    }
    if (missing.length > 0) {
      parts.push(
        `${missing.length} stored-value ${missing.length === 1 ? "account" : "accounts"} created after this backup (${fmtCad(totalMissing)} total) are missing from the restored data.`,
      );
    }
    warning = {
      restored_at: nowIso(ctx),
      backup_sha256: backupSha256,
      message: parts.join(" "),
      revived_accounts: revived,
      missing_accounts: missing,
      total_revived_cents: totalRevived,
      total_missing_cents: totalMissing,
    };
  } else if ((!own || Object.keys(mergedHistory).length === 0) && openAfter.length > 0) {
    const totalOpen = openAfter.reduce((s, r) => s + r.balance_cents, 0);
    warning = {
      restored_at: nowIso(ctx),
      backup_sha256: backupSha256,
      message: `This backup restored ${openAfter.length} open stored-value ${openAfter.length === 1 ? "balance" : "balances"} (${fmtCad(totalOpen)} total). Any gift cards or store credit spent after this backup was taken are not recorded here and would show their older balance again; check recent sales before taking them.`,
      revived_accounts: [],
      missing_accounts: [],
      total_revived_cents: 0,
      total_missing_cents: 0,
    };
  }

  if (warning) writeSetting(ctx, RESTORE_WARNING_KEY, warning);
  else deleteSetting(sql, RESTORE_WARNING_KEY);

  return warning;
}
