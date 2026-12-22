// The registry database: which tenant answers each hostname, and the tenant list. It holds no
// store data, so it stays apart from the tenant schema.
import type { Page } from "@endpaper/admin";
import { cursorId, type PageRequest, pageLimit, toPage } from "../db/store.ts";
import type { Sql } from "../db/sql.ts";
import { AppError, conflict, notFound } from "../errors.ts";

export type TenantStatus = "active" | "suspended" | "closed";
export type HostnameStatus = "active" | "pending";

export interface TenantRecord {
  id: string;
  name: string;
  status: TenantStatus;
  created_at: string;
  updated_at: string;
}
export interface HostnameRecord {
  hostname: string;
  status: HostnameStatus;
  /** The Cloudflare custom hostname id, when one was made. */
  external_id: string | null;
  created_at: string;
}
export interface TenantWithHostnames extends TenantRecord {
  hostnames: HostnameRecord[];
  /** Present once a delete has begun. Repeating it finishes it. */
  deleting?: true;
}
export interface ResolvedHost {
  tenant_id: string;
  status: TenantStatus;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('active', 'suspended', 'closed')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS hostnames (hostname TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('active', 'pending')), external_id TEXT, created_at TEXT NOT NULL) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS hostnames_tenant ON hostnames (tenant_id)`,
  // A delete makes slow calls elsewhere. While its row is here, the store cannot be reopened under it.
  `CREATE TABLE IF NOT EXISTS deletions (tenant_id TEXT PRIMARY KEY, started_at TEXT NOT NULL) WITHOUT ROWID`,
];

export function migrateRegistry(sql: Sql): void {
  sql.tx(() => {
    for (const statement of SCHEMA) sql.run(statement);
  });
}

export function resolveHost(sql: Sql, hostname: string): ResolvedHost | null {
  const host = sql.get<{ tenant_id: string }>("SELECT tenant_id FROM hostnames WHERE hostname = ?", hostname);
  if (!host) return null;
  const tenant = sql.get<{ status: TenantStatus }>("SELECT status FROM tenants WHERE id = ?", host.tenant_id);
  return tenant ? { tenant_id: host.tenant_id, status: tenant.status } : null;
}

const findTenant = (sql: Sql, id: string): TenantRecord => {
  const row = sql.get<TenantRecord>("SELECT id, name, status, created_at, updated_at FROM tenants WHERE id = ?", id);
  if (!row) throw notFound("The tenant");
  return { ...row };
};

const hostnamesOf = (sql: Sql, tenantId: string): HostnameRecord[] =>
  sql.all<HostnameRecord>("SELECT hostname, status, external_id, created_at FROM hostnames WHERE tenant_id = ? ORDER BY hostname", tenantId);

const isDeleting = (sql: Sql, id: string): boolean => sql.get("SELECT 1 AS found FROM deletions WHERE tenant_id = ?", id) !== null;
function refuseWhileDeleting(sql: Sql, id: string): void {
  if (isDeleting(sql, id)) throw conflict("tenant_deleting", "This store is being deleted. Repeat the delete request to finish it.");
}

export function getTenant(sql: Sql, id: string): TenantWithHostnames | null {
  const row = sql.get<TenantRecord>("SELECT id, name, status, created_at, updated_at FROM tenants WHERE id = ?", id);
  return row ? { ...row, hostnames: hostnamesOf(sql, id), ...(isDeleting(sql, id) ? { deleting: true as const } : {}) } : null;
}

export function listTenants(sql: Sql, request: PageRequest): Page<TenantRecord> {
  const limit = pageLimit(request);
  const rows = sql.all<TenantRecord>(
    "SELECT id, name, status, created_at, updated_at FROM tenants WHERE id < ? ORDER BY id DESC LIMIT ?",
    cursorId(request), limit + 1,
  );
  return toPage(rows, limit, (row) => ({ ...row }));
}

export function createTenant(sql: Sql, input: { id: string; name: string; now: string }): void {
  const row = sql.get(
    "INSERT INTO tenants (id, name, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?) ON CONFLICT (id) DO NOTHING RETURNING id",
    input.id, input.name, input.now, input.now,
  );
  if (!row) throw conflict("tenant_exists", "That tenant already exists. Try again.");
}

export const hostnameTaken = (): AppError =>
  new AppError(409, "hostname_taken", "That hostname is already in use. Choose another, or remove it from the store that has it.", {
    hostname: "Already in use.",
  });

export function addHostname(
  sql: Sql,
  input: { tenant_id: string; hostname: string; status: HostnameStatus; external_id: string | null; now: string },
): void {
  sql.tx(() => {
    findTenant(sql, input.tenant_id);
    refuseWhileDeleting(sql, input.tenant_id);
    // A hostname never moves: an existing row wins, whoever owns it.
    const row = sql.get(
      "INSERT INTO hostnames (hostname, tenant_id, status, external_id, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (hostname) DO NOTHING RETURNING hostname",
      input.hostname, input.tenant_id, input.status, input.external_id, input.now,
    );
    if (!row) throw hostnameTaken();
  });
}

export function removeHostname(sql: Sql, tenantId: string, hostname: string): void {
  const row = sql.get("DELETE FROM hostnames WHERE hostname = ? AND tenant_id = ? RETURNING hostname", hostname, tenantId);
  if (!row) throw notFound("The hostname");
}

export function setHostnameStatus(sql: Sql, tenantId: string, hostname: string, status: HostnameStatus): void {
  const row = sql.get("UPDATE hostnames SET status = ? WHERE hostname = ? AND tenant_id = ? RETURNING hostname", status, hostname, tenantId);
  if (!row) throw notFound("The hostname");
}

export function setTenantStatus(sql: Sql, id: string, status: TenantStatus, now: string): void {
  sql.tx(() => {
    if (status !== "closed") refuseWhileDeleting(sql, id);
    const row = sql.get("UPDATE tenants SET status = ?, updated_at = ? WHERE id = ? RETURNING id", status, now, id);
    if (!row) throw notFound("The tenant");
  });
}

const requireClosed = (sql: Sql, id: string): void => {
  if (findTenant(sql, id).status !== "closed") throw conflict("tenant_not_closed", "Close the store before deleting it.");
};

/** Repeating it is how a delete that failed part way is continued. */
export function beginDeletion(sql: Sql, id: string, now: string): void {
  sql.tx(() => {
    requireClosed(sql, id);
    sql.run("INSERT INTO deletions (tenant_id, started_at) VALUES (?, ?) ON CONFLICT (tenant_id) DO NOTHING", id, now);
  });
}

export function deleteTenant(sql: Sql, id: string): void {
  sql.tx(() => {
    requireClosed(sql, id);
    sql.run("DELETE FROM deletions WHERE tenant_id = ?", id);
    sql.run("DELETE FROM hostnames WHERE tenant_id = ?", id);
    sql.run("DELETE FROM tenants WHERE id = ?", id);
  });
}
