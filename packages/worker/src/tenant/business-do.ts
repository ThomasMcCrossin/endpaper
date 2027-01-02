import { DurableObject } from "cloudflare:workers";
import type { EmailProvider, EmailProviderConfig } from "@endpaper/contracts";
import type { SftpConnect } from "@endpaper/edi";
import { setOwnerKeyHash } from "../auth.ts";
import { nextBackup, noteChange, runScheduledBackup, type SnapshotStore } from "../backup.ts";
import { type BackupArchive, r2BackupArchive } from "../backup-storage.ts";
import { dropBackupWork } from "../backup-work.ts";
import { type SftpIdentity, type TenantContext, timeOrderedId, type Vault } from "../context.ts";
import { durableDriver } from "../db/durable-driver.ts";
import { migrate } from "../db/migrations.ts";
import { Sql } from "../db/sql.ts";
import { readSetting, writeSetting } from "../db/store.ts";
import { duePolls, pollPartner } from "../edi/inbound.ts";
import { flushOutbound, nextWake } from "../edi/outbound.ts";
import { createBuiltinSftp } from "../edi/sftp-client.ts";
import { type Env, TENANT_HEADER } from "../env.ts";
import { errorResponse, secure, unexpected } from "../http.ts";
import { nextDigestAt, sendDigest } from "../notifications/digest.ts";
import { createEmailProvider } from "../notifications/email.ts";
import { flushOrderEmails, nextOrderEmailAt } from "../notifications/order-emails.ts";
import { createVault } from "../vault.ts";
import { handleTenant } from "./router.ts";

const outgoing: TenantContext["fetch"] = (url, init) => fetch(url, init);
/** How soon the alarm comes back after a step fails unexpectedly. Whatever was due still is, so without this it would spin. */
const RETRY_MS = 5 * 60 * 1000;

type TenantStatus = "active" | "suspended" | "closed";
interface TenantRecord { tenant_id: string; name: string; status: TenantStatus }

/** One bookstore. Its SQLite database is reachable only through this object. */
export class BusinessDO extends DurableObject<Env> {
  private readonly driver;
  private vault: Promise<Vault | null> | null = null;
  private readonly running = new Set<string>();
  /** The scheduled backup now being stored, which an erase has to wait for. */
  private backingUp: Promise<void> | null = null;

  /**
   * Opens SFTP sessions for this deployment. Defaults to the built-in SSH2 client over Workers
   * outbound TCP sockets (`cloudflare:sockets` / `node:net`). Subclass this object and override
   * `sftp` to use your own connector (or set it to `null` to disable SFTP).
   */
  protected sftp: ((identity: SftpIdentity) => SftpConnect) | null = (identity) => createBuiltinSftp(identity);

  /**
   * Builds the sender for a store's email settings. Resend, Postmark and practice email are built in:
   * subclass this object and replace this to send through another service. Return null for a kind it
   * cannot send with.
   */
  protected email: (config: EmailProviderConfig) => EmailProvider | null = (config) => createEmailProvider(config, outgoing);

  /**
   * Keeps this deployment's scheduled backups, about one a day while a store is in use. Assign it in
   * a subclass, as above. It reads each gzipped file as a stream and must keep one store's away from another's.
   */
  protected snapshots: SnapshotStore | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.driver = durableDriver(ctx.storage);
    const sql = new Sql(this.driver);
    migrate(sql);
    dropBackupWork(sql);
  }

  /** Active backup target: a subclass `snapshots` hook wins over the configured R2 bucket. */
  private backupTarget(): SnapshotStore | BackupArchive | null {
    if (this.snapshots) return this.snapshots;
    return this.env.BACKUPS ? r2BackupArchive(this.env.BACKUPS) : null;
  }

  /** A fresh row count per request, over the one database. */
  private async context(tenantId: string): Promise<TenantContext> {
    // A bad key must not take the store down: without a vault, only what needs a credential says so.
    this.vault ??= this.env.CREDENTIAL_KEY ? createVault(this.env.CREDENTIAL_KEY, tenantId).catch((error: unknown) => {
      console.error("CREDENTIAL_KEY cannot be used, so no credential can be stored or read.", error instanceof Error ? error.message : "");
      return null;
    }) : null;
    return {
      tenant_id: tenantId,
      actor: null,
      sql: new Sql(this.driver),
      now: () => new Date(),
      id: (prefix) => timeOrderedId(prefix, Date.now()),
      running: this.running,
      vault: await this.vault,
      sftp: this.sftp,
      fetch: outgoing,
      email: this.email,
      snapshots: this.snapshots,
      backups: this.snapshots ? null : (this.env.BACKUPS ? r2BackupArchive(this.env.BACKUPS) : null),
    };
  }

  private record(): TenantRecord | null {
    return readSetting<TenantRecord>(new Sql(this.driver), "tenant");
  }

  override async fetch(request: Request): Promise<Response> {
    let context: TenantContext | null = null;
    let response: Response;
    try {
      const tenant = this.record();
      // The Worker names the tenant it resolved. Disagreement means a routing fault, so serve nothing.
      if (!tenant || tenant.tenant_id !== request.headers.get(TENANT_HEADER) || tenant.status === "closed")
        return secure(new Response("Not found", { status: 404 }));
      if (tenant.status === "suspended") return secure(new Response("This store is suspended. Contact whoever hosts it.", { status: 403 }));
      context = await this.context(tenant.tenant_id);
      response = await handleTenant(context, request);
    } catch (error) {
      console.error("request failed", error);
      response = errorResponse(new URL(request.url).pathname, unexpected(), this.storeName());
    }
    secure(response);
    if (!context) return response;
    // Also after a failure, which may have come after something was saved. Neither step may replace the answer.
    if (request.method === "POST") {
      try {
        // An import that stops part way answers 409 and keeps what it had written.
        if (this.backupTarget() && (response.status < 400 || response.status === 409 || response.status === 500)) noteChange(context);
      } catch (error) { console.error("noting a change failed", error); }
      try { await this.schedule(context); } catch (error) { console.error("setting the alarm failed", error); }
    }
    response.headers.set("x-endpaper-rows-read", String(context.sql.rowsRead));
    return response;
  }

  /** For an error page, which must still be shown when the database is what failed. */
  private storeName(): string {
    try {
      return readSetting<{ store_name: string }>(new Sql(this.driver), "setup.profile")?.store_name ?? this.record()?.name ?? "Endpaper";
    } catch { return "Endpaper"; }
  }

  /** Set the alarm for the next due send, mailbox check or daily email. An idle store has no alarm. */
  private async schedule(context: TenantContext, failed = false): Promise<void> {
    // It may have been suspended or closed while the request ran.
    if (this.record()?.status !== "active") return;
    const wake = [nextWake(context), nextDigestAt(context), nextOrderEmailAt(context), this.backupTarget() && nextBackup(context)].filter((at) => at !== null).sort()[0] ?? null;
    const current = await this.ctx.storage.getAlarm();
    if (wake === null && !failed) { if (current !== null) await this.ctx.storage.deleteAlarm(); return; }
    const soonest = Date.now() + (failed ? RETRY_MS : 1_000);
    const at = wake === null ? soonest : Math.max(Date.parse(wake), soonest);
    if (current === null || Math.abs(current - at) > 1_000) await this.ctx.storage.setAlarm(at);
  }

  override async alarm(): Promise<void> {
    const tenant = this.record();
    if (tenant?.status !== "active") return;
    const context = await this.context(tenant.tenant_id);
    let failed = false;
    // One failing step must not stop the others, or the next alarm.
    const step = async (name: string, run: () => Promise<void>): Promise<void> => {
      try { await run(); } catch (error) { failed = true; console.error(`${name} failed`, error); }
    };
    await step("sending", async () => {
      let changed = true; // a send that throws may have saved something first
      try { changed = Object.values(await flushOutbound(context)).some(Boolean); } finally { if (changed && this.backupTarget()) noteChange(context); }
    });
    if (this.record()?.status !== "active") return;
    await step("mailbox checks", async () => {
      for (const partner of duePolls(context)) {
        if (this.record()?.status !== "active") return;
        // A partner that cannot be reached records its own error and next check; the rest still run.
        await step(`mailbox check for ${partner}`, async () => {
          const { fetched, held } = await pollPartner(context, partner);
          // A file set aside unread is held, not fetched, and its record is all that is left of it.
          if ((fetched || held) && this.backupTarget()) noteChange(context);
        });
      }
    });
    // Suspending the store during a mailbox check also stops the steps after it.
    if (this.record()?.status !== "active") return;
    await step("daily email", async () => { await sendDigest(context); });
    await step("order emails", async () => { await flushOrderEmails(context); });
    await step("backup", async () => {
      const target = this.backupTarget();
      if (!target || this.record()?.status !== "active") return;
      this.backingUp = runScheduledBackup(context, target);
      await this.backingUp;
    });
    try {
      await this.schedule(context, failed);
    } catch (error) {
      console.error("setting the alarm failed", error);
      if (this.record()?.status === "active") await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
    }
  }

  // --- Called by the platform API only ---------------------------------------------------------

  async provision(input: { tenant_id: string; name: string; owner_key_hash: string }): Promise<void> {
    const existing = this.record();
    if (existing) throw new Error(`Tenant ${existing.tenant_id} is already provisioned.`);
    const context = await this.context(input.tenant_id);
    context.sql.tx(() => {
      writeSetting(context, "tenant", { tenant_id: input.tenant_id, name: input.name, status: "active" } satisfies TenantRecord);
      setOwnerKeyHash(context, input.owner_key_hash);
    });
  }

  async setStatus(status: TenantStatus): Promise<void> {
    const tenant = this.record();
    // An erased store is as closed as it can be: a delete repeated after the erase has to get past here.
    if (!tenant && status === "closed") return;
    if (!tenant) throw new Error("This tenant is not provisioned.");
    const context = await this.context(tenant.tenant_id);
    writeSetting(context, "tenant", { ...tenant, status } satisfies TenantRecord);
    if (status === "active") await this.schedule(context);
    else await this.ctx.storage.deleteAlarm();
  }

  async setOwnerKey(hash: string): Promise<void> {
    const tenant = this.record();
    if (!tenant) throw new Error("This tenant is not provisioned.");
    setOwnerKeyHash(await this.context(tenant.tenant_id), hash);
  }

  /** Erase everything. The platform API allows it only for a closed tenant. */
  async purge(): Promise<void> {
    // A copy still uploading would land after the copies are deleted, so let it finish first.
    await this.backingUp?.catch(() => undefined);
    // Checked here too: the store may have been resumed since the platform API looked.
    const tenant = this.record();
    const status = tenant?.status ?? "closed";
    if (status !== "closed") throw new Error(`This store is ${status}, so it was not erased.`);
    await this.ctx.storage.deleteAlarm();
    // Delete R2 copies before erasing the tenant record, so a partial failure can be retried.
    if (this.env.BACKUPS && tenant?.tenant_id) await r2BackupArchive(this.env.BACKUPS).purge(tenant.tenant_id);
    await this.ctx.storage.deleteAll();
    // The object may keep running, so leave it an empty database rather than none.
    migrate(new Sql(this.driver));
  }
}
