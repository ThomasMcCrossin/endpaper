// Trading partners: who a store exchanges EDI with, and how the files travel.
import type { DirectoryEntry, DocumentType, Environment, Partner, PartnerStatus, StoreProfile, TransportSettings } from "@endpaper/admin";
import { CANADIAN_DISTRIBUTORS, EDI_DOCUMENT_TYPES, isValidSan, SftpEdiTransport } from "@endpaper/edi";
import { z } from "zod";
import { requireRole } from "../auth.ts";
import { type TenantContext, nowIso } from "../context.ts";
import { deleteSetting, readSetting } from "../db/store.ts";
import { isPrivateKeyCredential } from "./sftp-client.ts";
import { AppError, conflict, notFound } from "../errors.ts";
import { deleteCredential, hasCredential, sealCredential } from "../vault.ts";

const MAX_PARTNERS = 100;
const FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/]{43}=?$/;
const PLACEHOLDER_FINGERPRINT = `SHA256:${"A".repeat(43)}`;
/** Counts the failed checks of one connection in a row, so a new or restarted one begins again. */
export const downKey = (partner_id: string): string => `edi.poll_down:${partner_id}`;
export const failedKey = (partner_id: string): string => `edi.poll_failed:${partner_id}`;
export const skippedKey = (partner_id: string): string => `edi.poll_skipped:${partner_id}`;

/** Clear mailbox warnings from an old connection, so a changed or manual one starts clean. */
function clearPollWarnings(ctx: TenantContext, partner_id: string): void {
  deleteSetting(ctx.sql, downKey(partner_id));
  deleteSetting(ctx.sql, failedKey(partner_id));
  deleteSetting(ctx.sql, skippedKey(partner_id));
}

export const credentialName = (partnerId: string): string => `partner:${partnerId}`;
export const passphraseCredentialName = (partnerId: string): string => `partner:${partnerId}:passphrase`;

/** Validate external input, turning failures into a 422 with one plain message per field. */
export function parseInput<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const fields: Record<string, string> = {};
  for (const issue of result.error.issues) fields[issue.path.join(".") || "input"] ??= issue.message;
  throw new AppError(422, "invalid", "Some details need to be corrected.", fields);
}

export const invalid = (field: string, message: string): AppError => new AppError(422, "invalid", message, { [field]: message });

export function storeIdentity(ctx: TenantContext): StoreProfile {
  const profile = readSetting<StoreProfile>(ctx.sql, "setup.profile");
  if (!profile) throw conflict("store_not_set_up", "Enter your store profile, including its SAN, before using EDI.");
  return profile;
}

const folder = z.string({ error: "Enter a folder path." }).min(1, "Enter a folder path.").max(200, "This folder path is too long.");
const transportSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("virtual") }),
  z.object({ kind: z.literal("manual") }),
  z.object({
    kind: z.literal("sftp"),
    host: z.string({ error: "Enter the server name." }).trim().toLowerCase().min(1, "Enter the server name.").max(253, "This server name is too long."),
    port: z.number({ error: "Enter a port number." }).int("Enter a port number.").min(1, "Enter a port number.").max(65535, "Enter a port number.").default(22),
    username: z.string({ error: "Enter the user name." }).min(1, "Enter the user name.").max(128, "This user name is too long."),
    known_host_fingerprint: z.string({ error: "Enter the server's SHA256 fingerprint, or leave it blank to check it with Test connection." })
      .trim().max(60, "Enter the server's SHA256 fingerprint.").default(""),
    allow_legacy_ciphers: z.boolean({ error: "Choose yes or no." }).optional().transform((v) => (v ? true : undefined)),
    folders: z.object(
      // A form posts an empty box for the optional folder.
      { inbound: folder, outbound: folder, archive: folder, rejected: z.preprocess((value) => value || undefined, folder.optional()) },
      { error: "Enter the server folders." },
    // A blank box leaves the key out, as the transport's type has it.
    ).transform(({ rejected, ...folders }) => ({ ...folders, ...(rejected === undefined ? {} : { rejected }) })),
  }).transform(({ allow_legacy_ciphers, ...rest }) => ({ ...rest, ...(allow_legacy_ciphers ? { allow_legacy_ciphers: true } : {}) })),
], { error: "Choose how files are exchanged." });

const partnerSchema = z.object({
  name: z.string({ error: "Enter the partner's name." }).trim().min(1, "Enter the partner's name.").max(100, "Use 100 characters or fewer."),
  distributor_id: z.string().refine((id) => CANADIAN_DISTRIBUTORS.some((d) => d.id === id), "This distributor is not in the directory.").nullable().default(null),
  san: z.string({ error: "Enter the partner's SAN." }).trim().refine(isValidSan, "This is not a valid SAN. Check it with the distributor."),
  mailbox_id: z.string().trim().regex(/^[A-Z0-9]{2,15}$/, "A mailbox is 2 to 15 capital letters or digits.").optional(),
  qualifier: z.string().regex(/^[A-Z0-9]{2}$/, "A qualifier is two characters, usually ZZ.").default("ZZ"),
  environment: z.enum(["sandbox", "production"], { error: "Choose sandbox or production." }),
  transport: transportSchema,
  supports_multi_st: z.boolean({ error: "Choose yes or no." }).default(true),
  documents: z.array(z.enum(["850", "855", "856", "810", "997"]), { error: "Choose the documents exchanged." })
    .min(1, "Choose at least one document.").default([...EDI_DOCUMENT_TYPES]).transform((list) => [...new Set(list)]),
  max_po_length: z.number({ error: "Enter a length from 1 to 22." }).int("Enter a length from 1 to 22.").min(1, "Enter a length from 1 to 22.").max(22, "Enter a length from 1 to 22.").default(22),
  auto_997: z.boolean({ error: "Choose yes or no." }).default(true),
  poll_minutes: z.number({ error: "Enter 15 to 1440 minutes." }).int("Enter 15 to 1440 minutes.").min(15, "Enter 15 to 1440 minutes.").max(1440, "Enter 15 to 1440 minutes.").nullable().default(null),
  min_order_cents: z.number({ error: "Enter a minimum order amount, such as 150.00." }).int("Enter a minimum order amount, such as 150.00.").min(1, "Enter a minimum order above zero, or leave blank.").max(100_000_000, "Enter a smaller minimum order.").nullable().default(null),
  credential: z.string().min(1, "Enter the password or private key.").max(20_000, "This is too long to be a password or key.").optional(),
  /** What the owner said `credential` is. Checked, never stored. */
  credential_auth: z.enum(["password", "key"], { error: "Choose password or private key." }).optional(),
  credential_passphrase: z.string().min(1, "Enter the key passphrase.").max(1_000, "This passphrase is too long.").optional(),
});
type PartnerInput = z.output<typeof partnerSchema>;

interface PartnerRow {
  id: string; name: string; distributor_id: string | null; san: string; mailbox_id: string; qualifier: string;
  environment: Environment; transport: string; supports_multi_st: number; documents: string; max_po_length: number;
  auto_997: number; poll_minutes: number | null; min_order_cents: number | null; status: PartnerStatus; san_confirmed_at: string | null;
  last_polled_at: string | null; next_poll_at: string | null; last_error: string | null; created_at: string; updated_at: string;
}

function mapPartner(ctx: TenantContext, row: PartnerRow): Partner {
  return {
    id: row.id, name: row.name, distributor_id: row.distributor_id, san: row.san, mailbox_id: row.mailbox_id,
    qualifier: row.qualifier, environment: row.environment,
    transport: JSON.parse(row.transport) as TransportSettings,
    has_credential: hasCredential(ctx, credentialName(row.id)),
    supports_multi_st: row.supports_multi_st === 1,
    documents: JSON.parse(row.documents) as DocumentType[],
    max_po_length: row.max_po_length, auto_997: row.auto_997 === 1, poll_minutes: row.poll_minutes, min_order_cents: row.min_order_cents ?? null, status: row.status,
    san_confirmed_at: row.san_confirmed_at, last_polled_at: row.last_polled_at, last_error: row.last_error,
    created_at: row.created_at, updated_at: row.updated_at,
  };
}

const readRow = (ctx: TenantContext, id: string): PartnerRow => {
  const row = ctx.sql.get<PartnerRow>("SELECT * FROM partners WHERE id = ?", id);
  if (!row) throw notFound("The trading partner");
  return row;
};

export function listPartners(ctx: TenantContext): Partner[] {
  return ctx.sql.all<PartnerRow>("SELECT * FROM partners ORDER BY id").map((row) => mapPartner(ctx, row));
}

export function getPartner(ctx: TenantContext, id: string): Partner {
  return mapPartner(ctx, readRow(ctx, id));
}

export function findPartnerByMailbox(ctx: TenantContext, mailbox_id: string, environment: Environment): Partner | null {
  const row = ctx.sql.get<PartnerRow>("SELECT * FROM partners WHERE mailbox_id = ? AND environment = ?", mailbox_id, environment);
  return row ? mapPartner(ctx, row) : null;
}

export function directory(ctx: TenantContext): DirectoryEntry[] {
  const partners = ctx.sql.all<{ id: string; distributor_id: string | null }>("SELECT id, distributor_id FROM partners ORDER BY id");
  return CANADIAN_DISTRIBUTORS.map((entry) => ({
    id: entry.id,
    name: entry.name,
    san: entry.san,
    documents: entry.documents ? [...entry.documents] : null,
    san_source: entry.sources.san ?? null,
    partner_id: partners.find((partner) => partner.distributor_id === entry.id)?.id ?? null,
  }));
}

/** Rules that need more than one field. The SFTP rules are the transport's own. */
function checkTransport(input: PartnerInput): void {
  const { transport } = input;
  if (transport.kind === "virtual" && input.environment !== "sandbox") throw invalid("transport", "The practice partner is for sandbox only.");
  if (transport.kind !== "sftp") {
    if (input.credential !== undefined) throw invalid("credential", "Only an SFTP connection stores a password or key.");
    if (input.credential_passphrase !== undefined) throw invalid("credential_passphrase", "Only an SFTP connection stores a key passphrase.");
    return;
  }
  const { credential } = input;
  if (credential !== undefined && (input.credential_auth === "key" || /[\r\n]/.test(credential.trim())) && !isPrivateKeyCredential(credential))
    throw invalid("credential", "This is not a private key that can be read. Paste the whole private key in OpenSSH or PEM form, including its BEGIN and END lines.");
  // A public server name ends in a letter label, which rules out every spelling of an IP address.
  if (!/^([a-z0-9_-]+\.)+[a-z][a-z0-9-]*$/.test(transport.host) || transport.host.endsWith(".localhost"))
    throw invalid("transport.host", "Enter the server's full name, such as sftp.example.com, not an address number.");
  if (transport.known_host_fingerprint && !FINGERPRINT_RE.test(transport.known_host_fingerprint))
    throw invalid("transport.known_host_fingerprint", "Enter an OpenSSH SHA256 fingerprint (starting with SHA256:), or leave it blank to confirm it with Test connection.");
  try {
    new SftpEdiTransport(
      {
        host: transport.host, port: transport.port, username: transport.username, folders: transport.folders,
        knownHostFingerprint: transport.known_host_fingerprint || PLACEHOLDER_FINGERPRINT,
        capabilities: { supportsMultiSt: input.supports_multi_st, supportedDocuments: input.documents, environment: input.environment },
      },
      () => Promise.reject(new Error("not connected")),
    );
  } catch (error) {
    throw invalid("transport", (error as Error).message);
  }
}

function assertMailboxFree(ctx: TenantContext, mailbox: string, environment: Environment, own: string | null): void {
  const other = findPartnerByMailbox(ctx, mailbox, environment);
  if (other && other.id !== own) throw conflict("mailbox_in_use", `${other.name} already uses mailbox ${mailbox} in ${environment}. Edit that partner instead.`);
}

const columns = (input: PartnerInput, mailbox: string) => [
  input.name, input.distributor_id, input.san, mailbox, input.qualifier, input.environment, JSON.stringify(input.transport),
  input.supports_multi_st ? 1 : 0, JSON.stringify(input.documents), input.max_po_length, input.auto_997 ? 1 : 0, input.poll_minutes, input.min_order_cents,
] as const;

export interface PreparedPartner { name: string; san: string; distributor_id: string | null; mailbox_id: string; environment: Environment; insert(): string }

/** Check a new partner and seal its credential. `insert` belongs inside a transaction and returns the id. */
export async function preparePartner(ctx: TenantContext, input: unknown): Promise<PreparedPartner> {
  const data = parseInput(partnerSchema, input);
  checkTransport(data);
  if (data.credential_passphrase !== undefined && data.credential === undefined)
    throw invalid("credential", "Enter the private key along with its passphrase.");
  const mailbox = data.mailbox_id ?? `S${data.san}`;
  const id = ctx.id("tp");
  const storeCredential = data.credential === undefined ? null : await sealCredential(ctx, credentialName(id), data.credential);
  const storePassphrase = data.credential_passphrase === undefined ? null : await sealCredential(ctx, passphraseCredentialName(id), data.credential_passphrase);
  return {
    name: data.name, san: data.san, distributor_id: data.distributor_id, mailbox_id: mailbox, environment: data.environment,
    insert() {
      if (ctx.sql.all("SELECT id FROM partners").length >= MAX_PARTNERS)
        throw conflict("too_many_partners", `A store can have at most ${MAX_PARTNERS} trading partners.`);
      assertMailboxFree(ctx, mailbox, data.environment, null);
      storeCredential?.();
      storePassphrase?.();
      ctx.sql.run(
        `INSERT INTO partners (name, distributor_id, san, mailbox_id, qualifier, environment, transport, supports_multi_st, documents,
          max_po_length, auto_997, poll_minutes, min_order_cents, id, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'setup', ?, ?)`,
        ...columns(data, mailbox), id, nowIso(ctx), nowIso(ctx),
      );
      return id;
    },
  };
}

export async function createPartner(ctx: TenantContext, input: unknown): Promise<Partner> {
  const partner = await preparePartner(ctx, input);
  return getPartner(ctx, ctx.sql.tx(() => partner.insert()));
}

/** Who a stored password or key may be offered to. Folders, and a fingerprint's "=" padding, do not count. */
const server = (t: TransportSettings): string =>
  t.kind === "sftp" ? JSON.stringify([t.host, t.port, t.username, t.known_host_fingerprint.replace(/=+$/, "")]) : t.kind;

/** Merge the changes over what is stored and check the result as a whole. */
function planUpdate(ctx: TenantContext, id: string, input: unknown) {
  const row = readRow(ctx, id);
  const current = mapPartner(ctx, row);
  const changes = parseInput(z.record(z.string(), z.unknown()), input);
  const data = parseInput(partnerSchema, {
    name: current.name, distributor_id: current.distributor_id, san: current.san, mailbox_id: current.mailbox_id,
    qualifier: current.qualifier, environment: current.environment, transport: current.transport,
    supports_multi_st: current.supports_multi_st, documents: current.documents, max_po_length: current.max_po_length,
    auto_997: current.auto_997, poll_minutes: current.poll_minutes, min_order_cents: current.min_order_cents ?? null, ...changes,
  });
  checkTransport(data);
  const used = ctx.sql.get("SELECT 1 FROM outbound WHERE partner_id = ? LIMIT 1", id) !== null;
  let mailbox = data.mailbox_id ?? current.mailbox_id;
  // A mailbox that was only ever the default follows a corrected SAN.
  if (!used && changes.mailbox_id === undefined && current.mailbox_id === `S${current.san}`) mailbox = `S${data.san}`;
  if (used && (mailbox !== current.mailbox_id || data.environment !== current.environment || data.qualifier !== current.qualifier))
    throw conflict("partner_fixed", "Files have already been prepared for this partner, so its mailbox, qualifier and environment cannot change. Add a new partner instead.");
  assertMailboxFree(ctx, mailbox, data.environment, id);
  const sanChanged = data.san !== current.san;
  if (data.transport.kind === "sftp" && data.credential === undefined && current.has_credential && server(data.transport) !== server(current.transport))
    throw invalid("credential", "The server, port, user name or fingerprint changed. Enter the password or private key again.");
  if (current.status !== "setup" && data.transport.kind === "sftp" && !data.transport.known_host_fingerprint)
    throw invalid("transport.known_host_fingerprint", "An active or paused supplier must keep a confirmed server fingerprint.");
  if (current.status !== "setup" && data.transport.kind === "sftp" && data.credential === undefined && !current.has_credential)
    throw invalid("credential", "Enter the password or private key for this connection.");
  if (data.credential_passphrase !== undefined && data.credential === undefined && !current.has_credential)
    throw invalid("credential", "Enter the private key along with its passphrase.");
  return { row, data, mailbox, sanChanged };
}

export async function updatePartner(ctx: TenantContext, id: string, input: unknown): Promise<Partner> {
  const { data } = planUpdate(ctx, id, input);
  const storeCredential = data.credential === undefined ? null : await sealCredential(ctx, credentialName(id), data.credential);
  const storePassphrase = data.credential_passphrase === undefined ? null : await sealCredential(ctx, passphraseCredentialName(id), data.credential_passphrase);
  ctx.sql.tx(() => {
    const { row, data: next, mailbox, sanChanged } = planUpdate(ctx, id, input);
    if (storeCredential || storePassphrase || JSON.stringify(next.transport) !== row.transport || next.transport.kind === "manual") clearPollWarnings(ctx, id);
    if (storeCredential) {
      storeCredential();
      if (storePassphrase) storePassphrase();
      else deleteCredential(ctx, passphraseCredentialName(id));
    } else if (storePassphrase) {
      storePassphrase();
    } else if (next.transport.kind !== "sftp") {
      deleteCredential(ctx, credentialName(id));
      deleteCredential(ctx, passphraseCredentialName(id));
    }
    const at = nowIso(ctx);
    ctx.sql.run(
      `UPDATE partners SET name = ?, distributor_id = ?, san = ?, mailbox_id = ?, qualifier = ?, environment = ?, transport = ?,
        supports_multi_st = ?, documents = ?, max_po_length = ?, auto_997 = ?, poll_minutes = ?, min_order_cents = ?, updated_at = ? WHERE id = ?`,
      ...columns(next, mailbox), at, id,
    );
    if (sanChanged) ctx.sql.run("UPDATE partners SET san_confirmed_at = NULL WHERE id = ?", id);
    // Nothing waits on a send for a partner whose files a person now moves.
    const manual = next.transport.kind === "manual";
    if (manual) {
      ctx.sql.run("UPDATE outbound SET status = 'manual', next_attempt_at = NULL WHERE status = 'queued' AND partner_id = ?", id);
      // Nor is there a mailbox to check.
      ctx.sql.run("UPDATE partners SET next_poll_at = NULL WHERE id = ?", id);
    }
    if (row.status !== "active") return;
    // A live partner may not go on sending to a SAN nobody has confirmed.
    if (next.environment === "production" && (sanChanged || !row.san_confirmed_at)) pausePartner(ctx, id);
    else if (next.poll_minutes === null || manual) ctx.sql.run("UPDATE partners SET next_poll_at = NULL WHERE id = ?", id);
    else if (next.poll_minutes !== row.poll_minutes || row.next_poll_at === null) ctx.sql.run("UPDATE partners SET next_poll_at = ? WHERE id = ?", at, id);
  });
  return getPartner(ctx, id);
}

export function confirmSan(ctx: TenantContext, id: string): Partner {
  readRow(ctx, id);
  ctx.sql.run("UPDATE partners SET san_confirmed_at = ?, updated_at = ? WHERE id = ?", nowIso(ctx), nowIso(ctx), id);
  return getPartner(ctx, id);
}

export function activatePartner(ctx: TenantContext, id: string): Partner {
  ctx.sql.tx(() => {
    const partner = getPartner(ctx, id);
    storeIdentity(ctx);
    if (partner.transport.kind === "sftp" && !partner.transport.known_host_fingerprint)
      throw conflict("fingerprint_not_confirmed", "Test the connection and confirm the server's fingerprint before switching this supplier on.");
    if (partner.transport.kind === "sftp" && !partner.has_credential)
      throw conflict("credential_missing", "Enter the password or private key for this connection, then activate.");
    if (partner.environment === "production" && !partner.san_confirmed_at)
      throw conflict("san_not_confirmed", `Confirm the SAN ${partner.san} with ${partner.name}, then activate.`);
    const at = nowIso(ctx);
    ctx.sql.run(
      "UPDATE partners SET status = 'active', next_poll_at = ?, updated_at = ? WHERE id = ?",
      partner.transport.kind === "manual" || partner.poll_minutes === null ? null : at, at, id,
    );
    clearPollWarnings(ctx, id);
    ctx.sql.run("UPDATE outbound SET next_attempt_at = ? WHERE status = 'queued' AND partner_id = ?", at, id);
  });
  return getPartner(ctx, id);
}

const confirmFingerprintSchema = z.object({
  fingerprint: z.string({ error: "Provide the server's SHA256 fingerprint." }).trim()
    .refine((v) => FINGERPRINT_RE.test(v), "This is not a valid OpenSSH SHA256 fingerprint."),
  host: z.string({ error: "Provide the server address." }).trim().toLowerCase().min(1),
  port: z.number({ error: "Provide the server port." }).int().min(1).max(65535),
});

/**
 * Confirm and pin a supplier's server fingerprint on first use. Refuses to overwrite an existing
 * different fingerprint: a changed fingerprint must be verified with the supplier and updated along
 * with the credential in supplier settings.
 */
export function confirmFingerprint(ctx: TenantContext, id: string, input: unknown): Partner {
  requireRole(ctx, "owner");
  const { fingerprint, host, port } = parseInput(confirmFingerprintSchema, input);
  const normalized = fingerprint.replace(/=+$/, "");
  ctx.sql.tx(() => {
    const partner = getPartner(ctx, id);
    if (partner.transport.kind !== "sftp") throw conflict("not_sftp", "Only an SFTP supplier has a server fingerprint.");
    if (partner.transport.host !== host || partner.transport.port !== port)
      throw conflict("host_changed", "This supplier's server address or port changed. Run Test connection again before confirming a fingerprint.");
    const existing = partner.transport.known_host_fingerprint.replace(/=+$/, "");
    if (existing && existing === normalized) return;
    if (existing)
      throw conflict("fingerprint_already_set", "This supplier already has a saved fingerprint. Confirm the change with the supplier, then update both the fingerprint and password or private key in the supplier settings.");
    const next = { ...partner.transport, known_host_fingerprint: normalized };
    ctx.sql.run("UPDATE partners SET transport = ?, last_error = NULL, updated_at = ? WHERE id = ?", JSON.stringify(next), nowIso(ctx), id);
    clearPollWarnings(ctx, id);
  });
  return getPartner(ctx, id);
}

export function pausePartner(ctx: TenantContext, id: string): Partner {
  ctx.sql.tx(() => {
    if (readRow(ctx, id).status === "setup") throw conflict("partner_not_active", "This partner has not been activated yet, so there is nothing to pause.");
    ctx.sql.run("UPDATE partners SET status = 'paused', next_poll_at = NULL, updated_at = ? WHERE id = ?", nowIso(ctx), id);
    ctx.sql.run("UPDATE outbound SET next_attempt_at = NULL WHERE status = 'queued' AND partner_id = ?", id);
  });
  return getPartner(ctx, id);
}
