// Cloudflare R2 backup storage and retention. Each store's copies live strictly under `<tenant_id>/`
// so one store can never list, read or delete another store's backups.
import type { StoredBackup } from "@endpaper/admin";

const DAY_MS = 24 * 60 * 60_000;
export const DAILY_RETENTION_DAYS = 30;
export const MONTHLY_RETENTION_DAYS = 365;

const TENANT_ID = /^[A-Za-z0-9_.-]{1,80}$/;
const COPY_ID = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_([0-9a-f]{12})$/;
const MAX_LIST_PAGES = 10;
const DELETE_BATCH = 500;

export interface Snapshot {
  tenant_id: string;
  filename: string;
  sha256: string;
  created_at: string;
  byte_length: number;
  chunks: Uint8Array[];
}

export interface StoredBackupData {
  filename: string;
  sha256: string | null;
  byte_length: number;
  stream(): ReadableStream<Uint8Array>;
  chunks(): Promise<Uint8Array[]>;
}

export interface BackupArchive {
  readonly destination: string;
  put(snapshot: Snapshot): Promise<void>;
  list(tenantId: string): Promise<StoredBackup[]>;
  get(tenantId: string, id: string): Promise<StoredBackupData | null>;
  delete(tenantId: string, ids: string[]): Promise<void>;
  purge(tenantId: string): Promise<void>;
}

export function isValidCopyId(id: string): boolean {
  return COPY_ID.test(id);
}

export function snapshotCopyId(createdAt: string, sha256: string): string {
  const iso = new Date(Date.parse(createdAt)).toISOString();
  const safe = iso.replace(/[:.]/g, "-");
  return `${safe}_${sha256.slice(0, 12)}`;
}

function prefixFor(tenantId: string): string {
  if (!TENANT_ID.test(tenantId) || tenantId.includes("..")) {
    throw new Error("Invalid tenant id for backup storage.");
  }
  return `${tenantId}/`;
}

function parseCopyFromId(id: string): { created_at: string; filename: string } | null {
  const match = COPY_ID.exec(id);
  if (!match) return null;
  const [, date, hh, mm, ss, ms] = match;
  return { created_at: `${date}T${hh}:${mm}:${ss}.${ms}Z`, filename: `endpaper-backup-${date}.json` };
}

function joinChunks(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

/**
 * Retention rule: keep every copy from the last 30 days, then one copy per calendar month (UTC)
 * for up to a year. The newest good copy is never deleted.
 */
export function selectExpiredBackups(copies: readonly StoredBackup[], now: Date): StoredBackup[] {
  if (copies.length <= 1) return [];
  const sorted = [...copies].sort((a, b) => {
    const diff = Date.parse(b.created_at) - Date.parse(a.created_at);
    return diff !== 0 ? diff : b.id.localeCompare(a.id);
  });
  const nowMs = now.getTime();
  const dailyCutoff = nowMs - DAILY_RETENTION_DAYS * DAY_MS;
  const yearlyCutoff = nowMs - MONTHLY_RETENTION_DAYS * DAY_MS;

  const keptMonths = new Set<string>();
  const newest = sorted[0]!;
  keptMonths.add(newest.created_at.slice(0, 7));

  const expired: StoredBackup[] = [];
  for (let i = 1; i < sorted.length; i += 1) {
    const copy = sorted[i]!;
    const createdMs = Date.parse(copy.created_at);
    if (Number.isNaN(createdMs)) continue;
    const month = copy.created_at.slice(0, 7);
    if (createdMs >= dailyCutoff) {
      keptMonths.add(month);
    } else if (createdMs >= yearlyCutoff && !keptMonths.has(month)) {
      keptMonths.add(month);
    } else {
      expired.push(copy);
    }
  }
  return expired;
}

export function r2BackupArchive(bucket: R2Bucket): BackupArchive {
  return {
    destination: "Cloudflare R2",
    async put(snapshot) {
      const id = snapshotCopyId(snapshot.created_at, snapshot.sha256);
      const key = `${prefixFor(snapshot.tenant_id)}${id}.json`;
      const options = {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
        customMetadata: {
          created_at: snapshot.created_at,
          filename: snapshot.filename,
          sha256: snapshot.sha256,
        },
      };
      if (typeof FixedLengthStream === "function") {
        const fixed = new FixedLengthStream(snapshot.byte_length);
        const writer = fixed.writable.getWriter();
        const putting = bucket.put(key, fixed.readable, options);
        try {
          for (const chunk of snapshot.chunks) await writer.write(chunk);
          await writer.close();
        } catch (error) {
          await writer.abort(error).catch(() => undefined);
          await putting.catch(() => undefined);
          throw error;
        }
        await putting;
      } else {
        await bucket.put(key, joinChunks(snapshot.chunks), options);
      }
    },
    async list(tenantId) {
      const prefix = prefixFor(tenantId);
      const items: StoredBackup[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const listed = await bucket.list({ prefix, include: ["customMetadata"], ...(cursor ? { cursor } : {}) });
        for (const obj of listed.objects) {
          if (!obj.key.startsWith(prefix) || !obj.key.endsWith(".json")) continue;
          const id = obj.key.slice(prefix.length, -".json".length);
          const parsed = parseCopyFromId(id);
          if (!parsed) continue;
          const meta = obj.customMetadata ?? {};
          items.push({
            id,
            created_at: meta.created_at || parsed.created_at,
            filename: meta.filename || parsed.filename,
            byte_length: obj.size,
            sha256: meta.sha256 || null,
          });
        }
        if (!listed.truncated || !listed.cursor) break;
        cursor = listed.cursor;
      }
      return items.sort((a, b) => {
        const diff = Date.parse(b.created_at) - Date.parse(a.created_at);
        return diff !== 0 ? diff : b.id.localeCompare(a.id);
      });
    },
    async get(tenantId, id) {
      if (!isValidCopyId(id)) return null;
      const key = `${prefixFor(tenantId)}${id}.json`;
      const obj = await bucket.get(key);
      if (!obj) return null;
      const parsed = parseCopyFromId(id)!;
      const meta = obj.customMetadata ?? {};
      return {
        filename: meta.filename || parsed.filename,
        sha256: meta.sha256 || null,
        byte_length: obj.size,
        stream: () => obj.body,
        chunks: async () => [new Uint8Array(await obj.arrayBuffer())],
      };
    },
    async delete(tenantId, ids) {
      const prefix = prefixFor(tenantId);
      const keys = ids.filter(isValidCopyId).map((id) => `${prefix}${id}.json`);
      for (let i = 0; i < keys.length; i += DELETE_BATCH) {
        await bucket.delete(keys.slice(i, i + DELETE_BATCH));
      }
    },
    async purge(tenantId) {
      const prefix = prefixFor(tenantId);
      let cursor: string | undefined;
      for (;;) {
        const listed = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
        const keys = listed.objects.map((obj) => obj.key).filter((key) => key.startsWith(prefix));
        for (let i = 0; i < keys.length; i += DELETE_BATCH) {
          await bucket.delete(keys.slice(i, i + DELETE_BATCH));
        }
        if (!listed.truncated || !listed.cursor) break;
        cursor = listed.cursor;
      }
    },
  };
}
