import { DurableObject } from "cloudflare:workers";
import type { EmailProvider, EmailProviderConfig } from "@endpaper/contracts";
import type { SftpConnect } from "@endpaper/edi";
import { setOwnerKeyHash } from "../auth.ts";
import { nextBackup, noteChange, runScheduledBackup, type SnapshotStore } from "../backup.ts";
import { type SftpIdentity, type TenantContext, timeOrderedId, type Vault } from "../context.ts";
import { durableDriver } from "../db/durable-driver.ts";
import { migrate } from "../db/migrations.ts";
import { Sql } from "../db/sql.ts";
import { readSetting, writeSetting } from "../db/store.ts";
import { duePolls, pollPartner } from "../edi/inbound.ts";
import { flushOutbound, nextWake } from "../edi/outbound.ts";
import { type Env, TENANT_HEADER } from "../env.ts";
import { secure } from "../http.ts";
import { nextDigestAt, sendDigest } from "../notifications/digest.ts";
import { createEmailProvider } from "../notifications/email.ts";
import { createVault } from "../vault.ts";
import { handleTenant } from "./router.ts";

const outgoing: TenantContext["fetch"] = (url, init) => fetch(url, init);

type TenantStatus = "active" | "suspended" | "closed";
interface TenantRecord { tenant_id: string; name: string; status: TenantStatus }

/** One bookstore. Its SQLite database is reachable only through this object. */
export class BusinessDO extends DurableObject<Env> {
  private readonly driver;
  private vault: Promise<Vault> | null = null;
  private readonly running = new Set<string>();

  /**
   * Opens SFTP sessions for this deployment. The Worker bundles no SSH client: subclass this object
   * and assign a connector to exchange files over SFTP. It receives the tenant and partner it acts
   * for and must not let one store's settings reach a private network.
   */
  protected sftp: ((identity: SftpIdentity) => SftpConnect) | null = null;

  /**
   * Builds the sender for a store's email settings. Resend, Postmark and practice email are built in:
   * subclass this object and replace this to send through another service. Return null for a kind it
   * cannot send with.
   */
  protected email: (config: EmailProviderConfig) => EmailProvider | null = (config) => createEmailProvider(config, outgoing);

  /**
   * Keeps this deployment's scheduled backups, about one a day while a store is in use. Assign it in
   * a subclass, as above. It receives each file whole and must keep one store's away from another's.
   */
  protected snapshots: SnapshotStore | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.driver = durableDriver(ctx.storage);
    migrate(new Sql(this.driver));
  }

  /** A fresh row count per request, over the one database. */
  private async context(tenantId: string): Promise<TenantContext> {
    this.vault ??= this.env.CREDENTIAL_KEY ? createVault(this.env.CREDENTIAL_KEY, tenantId) : null;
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
    };
  }

  private record(): TenantRecord | null {
    return readSetting<TenantRecord>(new Sql(this.driver), "tenant");
  }

  override async fetch(request: Request): Promise<Response> {
    const tenant = this.record();
    // The Worker names the tenant it resolved. Disagreement means a routing fault, so serve nothing.
    if (!tenant || tenant.tenant_id !== request.headers.get(TENANT_HEADER) || tenant.status === "closed")
      return secure(new Response("Not found", { status: 404 }));
    if (tenant.status === "suspended") return secure(new Response("This store is suspended. Contact whoever hosts it.", { status: 403 }));
    const context = await this.context(tenant.tenant_id);
    const response = secure(await handleTenant(context, request));
    if (request.method === "POST") {
      // An import that stops part way answers 409 and keeps what it had written.
      if (this.snapshots && (response.status < 400 || response.status === 409)) noteChange(context);
      await this.schedule(context);
    }
    response.headers.set("x-endpaper-rows-read", String(context.sql.rowsRead));
    return response;
  }

  /** Set the alarm for the next due send, mailbox check or daily email. An idle store has no alarm. */
  private async schedule(context: TenantContext): Promise<void> {
    // It may have been suspended or closed while the request ran.
    if (this.record()?.status !== "active") return;
    const wake = [nextWake(context), nextDigestAt(context), this.snapshots && nextBackup(context)].filter((at) => at !== null).sort()[0] ?? null;
    const current = await this.ctx.storage.getAlarm();
    if (wake === null) { if (current !== null) await this.ctx.storage.deleteAlarm(); return; }
    const at = Math.max(Date.parse(wake), Date.now() + 1_000);
    if (current === null || Math.abs(current - at) > 1_000) await this.ctx.storage.setAlarm(at);
  }

  override async alarm(): Promise<void> {
    const tenant = this.record();
    if (tenant?.status !== "active") return;
    const context = await this.context(tenant.tenant_id);
    for (const partner of duePolls(context)) {
      if (this.record()?.status !== "active") return;
      // A partner that cannot be reached records its own error and next check; the rest still run.
      try { if ((await pollPartner(context, partner)).fetched && this.snapshots) noteChange(context); } catch (error) { console.error("mailbox check failed", partner, error); }
    }
    const sent = await flushOutbound(context);
    if (this.snapshots && Object.values(sent).some(Boolean)) noteChange(context);
    try { await sendDigest(context); } catch (error) { console.error("daily email failed", error); }
    if (this.snapshots && this.record()?.status === "active") await runScheduledBackup(context, this.snapshots);
    await this.schedule(context);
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
    // Checked here too: the store may have been resumed since the platform API looked.
    const status = this.record()?.status ?? "closed";
    if (status !== "closed") throw new Error(`This store is ${status}, so it was not erased.`);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    // The object may keep running, so leave it an empty database rather than none.
    migrate(new Sql(this.driver));
  }
}
