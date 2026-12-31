// One transport per partner. A send that certainly never left raises NotSentError; anything else
// may have arrived and must not be repeated without a person.
import type { Partner, SftpFolderCheck, SftpTestResult } from "@endpaper/admin";
import {
  assertOutbound, type EdiPutInput, type EdiTransport, type EdiTransportCapabilities, type EdiTransportObject, NotSentError, parseX12,
  payloadBytes, SEND_STOPPED, type SftpClient, SftpEdiTransport, type SftpConnect, VirtualPartnerTransport,
} from "@endpaper/edi";
import { requireRole } from "../auth.ts";
import { type TenantContext, nowIso } from "../context.ts";
import { putBytes, raiseCounter, readBytes, sandboxCounter } from "../db/store.ts";
import { AppError, conflict } from "../errors.ts";
import { readCredential } from "../vault.ts";
import { credentialName, getPartner, passphraseCredentialName, storeIdentity } from "./partners.ts";
import { isPrivateKeyCredential, sanitizeSftpError } from "./sftp-client.ts";

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** How long to wait for a partner's server to answer one call. */
export const CALL_MS = 30_000;
export class TimedOut extends Error {}

/** No transport call may hang the store. A result that comes after its deadline is never looked at. */
export async function within<T>(ms: number, call: () => Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new TimedOut(message)), Math.max(0, ms)); });
  try {
    return await Promise.race([call(), late]);
  } finally {
    clearTimeout(timer);
  }
}

function capabilitiesOf(partner: Partner): EdiTransportCapabilities {
  return { supportsMultiSt: partner.supports_multi_st, supportedDocuments: partner.documents, environment: partner.environment };
}

/** Run the checks every transport makes, early enough to know nothing was sent. */
function checkPayload(input: EdiPutInput, capabilities: EdiTransportCapabilities): void {
  try {
    assertOutbound(payloadBytes(input.payload), capabilities);
  } catch (error) {
    throw new NotSentError(message(error));
  }
}

/** Failing to open a verified session means no file operation ran. */
function beforeSession(connect: SftpConnect): SftpConnect {
  return async (connection) => {
    let verified: boolean | null = null;
    let client;
    try {
      client = await connect({ ...connection, verifyHost: (fingerprint, keyType) => (verified = connection.verifyHost(fingerprint, keyType)) });
    } catch (error) {
      const wrapped = new NotSentError(verified === false
        ? "The server's fingerprint changed and does not match the one saved for this partner. Exchange stopped before signing in. Check it with them before trying again."
        : `Could not connect to the partner's server: ${message(error)}`);
      if ((error as { timedOut?: boolean } | null)?.timedOut) {
        (wrapped as NotSentError & { timedOut?: boolean }).timedOut = true;
      }
      throw wrapped;
    }
    if (verified !== true) {
      await client.close().catch(() => undefined);
      throw new NotSentError(verified === false
        ? "The server's fingerprint changed and does not match the one saved for this partner. Exchange stopped before signing in. Check it with them before trying again."
        : "The connection did not check the server's fingerprint, so nothing was sent.");
    }
    return client;
  };
}

async function openSftp(ctx: TenantContext, partner: Partner): Promise<EdiTransport> {
  const settings = partner.transport;
  if (settings.kind !== "sftp") throw new Error("Not an SFTP partner.");
  if (!settings.known_host_fingerprint) {
    throw new NotSentError("Confirm the server's fingerprint (using Test connection) before exchanging files with this supplier.");
  }
  if (!ctx.sftp) throw new AppError(503, "sftp_unavailable", "This service cannot make SFTP connections yet. Exchange the files by hand for now.");
  const credential = await readCredential(ctx, credentialName(partner.id));
  if (credential === null) throw conflict("credential_missing", "Enter the password or private key for this partner.");
  const passphrase = await readCredential(ctx, passphraseCredentialName(partner.id));
  const capabilities = capabilitiesOf(partner);
  const transport = new SftpEdiTransport(
    {
      host: settings.host, port: settings.port, username: settings.username, folders: settings.folders,
      knownHostFingerprint: settings.known_host_fingerprint, capabilities, now: () => ctx.now(),
    },
    beforeSession(ctx.sftp({
      tenant_id: ctx.tenant_id,
      partner_id: partner.id,
      credential,
      ...(passphrase ? { passphrase } : {}),
      ...(settings.allow_legacy_ciphers ? { allow_legacy_ciphers: true } : {}),
    })),
  );
  return {
    name: transport.name,
    capabilities,
    list: (skipped) => transport.list(skipped),
    get: (id) => transport.get(id),
    settle: (id, input) => transport.settle(id, input),
    put: async (input) => {
      checkPayload(input, capabilities);
      return transport.put(input);
    },
  };
}

// The practice partner renders names into its replies, which carry plain ASCII only.
const plain = (name: string): string | undefined =>
  name.normalize("NFKD").replace(/[^\x20-\x7e]/g, "").replace(/[*>~^|]/g, " ").trim().slice(0, 60) || undefined;

/** A name the practice partner can write, or none, so it uses its own. */
function named<K extends "partnerName" | "bookstoreName">(key: K, name: string): Partial<Record<K, string>> {
  const value = plain(name);
  return value === undefined ? {} : { [key]: value } as Record<K, string>;
}

function openVirtual(ctx: TenantContext, partner: Partner): EdiTransport {
  const store = storeIdentity(ctx);
  const capabilities = capabilitiesOf(partner);
  const counter = sandboxCounter(partner.id);
  const lastSequence = () => ctx.sql.get<{ value: number }>("SELECT value FROM counters WHERE name = ?", counter)?.value ?? 0;

  /** Let a fresh practice partner answer the file, numbering on from where the last one stopped. */
  async function answer(input: EdiPutInput, last: number) {
    const practice = new VirtualPartnerTransport({
      ...named("partnerName", partner.name), partnerMailbox: partner.mailbox_id, partnerSan: partner.san,
      ...named("bookstoreName", store.store_name), bookstoreMailbox: store.mailbox_id, bookstoreSan: store.san,
      lastSequence: last, now: () => ctx.now(),
    });
    const sent = await practice.put(input);
    const replies: { object: EdiTransportObject; bytes: Uint8Array }[] = [];
    for (const object of await practice.list()) replies.push({ object, bytes: await practice.get(object.id) });
    return { sent, replies };
  }

  return {
    name: "virtual-partner",
    capabilities,
    put: async (input) => {
      checkPayload(input, capabilities);
      const orders = parseX12(payloadBytes(input.payload)).interchanges[0]!.groups[0]!.transactions.length;
      try {
        for (;;) {
          const last = lastSequence();
          const { sent, replies } = await answer(input, last);
          // Outside the transaction, which would undo what mayGo records, but with no wait before it.
          if (input.mayGo?.() === false) throw new NotSentError(SEND_STOPPED);
          const stored = ctx.sql.tx(() => {
            // Another send ran while this one was being answered; number again after it.
            if (lastSequence() !== last) return false;
            let highest = last;
            for (const { object, bytes } of replies) {
              const id = ctx.id("sbx");
              ctx.sql.run(
                "INSERT INTO sandbox_inbox (id, partner_id, filename, document_type, byte_length, received_at) VALUES (?, ?, ?, ?, ?, ?)",
                id, partner.id, object.filename, object.document_type ?? null, bytes.length, nowIso(ctx),
              );
              putBytes(ctx.sql, id, bytes);
              highest = Math.max(highest, ...parseX12(bytes).interchanges.map((interchange) => Number(interchange.isa13)));
            }
            // Carton numbers count one per order from the same start, so clear those too.
            if (replies.length) raiseCounter(ctx.sql, counter, Math.max(highest, last + orders));
            return true;
          });
          if (stored) return sent;
        }
      } catch (error) {
        // Everything happens in this database, so a failure means nothing was delivered.
        throw new NotSentError(message(error));
      }
    },
    list: async () => ctx.sql.all<{ id: string; filename: string; document_type: string | null; byte_length: number; received_at: string }>(
      "SELECT id, filename, document_type, byte_length, received_at FROM sandbox_inbox WHERE partner_id = ? AND settled_at IS NULL ORDER BY id LIMIT 100",
      partner.id,
    ).map(({ document_type, ...row }) => ({ ...row, ...(document_type === null ? {} : { document_type }), direction: "inbound" as const })),
    get: async (id) => {
      if (!ctx.sql.get("SELECT 1 FROM sandbox_inbox WHERE id = ? AND partner_id = ?", id, partner.id)) throw new Error(`Unknown practice file '${id}'.`);
      return readBytes(ctx.sql, id);
    },
    settle: async (id) => {
      const settled = ctx.sql.get(
        "UPDATE sandbox_inbox SET settled_at = ? WHERE id = ? AND partner_id = ? AND settled_at IS NULL RETURNING id",
        nowIso(ctx), id, partner.id,
      );
      if (!settled) throw new Error(`Practice file '${id}' is already settled or unknown.`);
    },
  };
}

export async function openTransport(ctx: TenantContext, partner: Partner): Promise<EdiTransport> {
  if (partner.transport.kind === "manual")
    throw conflict("manual_transport", "Files for this partner are moved by hand. Upload what you receive, and mark what you send as delivered.");
  return partner.transport.kind === "virtual" ? openVirtual(ctx, partner) : openSftp(ctx, partner);
}

const stripPad = (fp: string): string => fp.replace(/=+$/, "");

async function checkConfiguredFolder(
  client: SftpClient,
  label: SftpFolderCheck["label"],
  path: string,
  mode: "read" | "stat",
  secrets: readonly (string | undefined)[],
): Promise<SftpFolderCheck> {
  try {
    if (client.checkFolder) {
      await within(CALL_MS, () => client.checkFolder!(path, mode), `Checking folder '${path}' timed out.`);
    } else if (mode === "read") {
      await within(CALL_MS, () => client.list(path), `Checking folder '${path}' timed out.`);
    } else {
      const ok = await within(CALL_MS, () => client.exists(path), `Checking folder '${path}' timed out.`);
      if (!ok) throw new Error(`Folder '${path}' does not exist on the server.`);
    }
    return { label, path, status: "ok", detail: mode === "read" ? "Can open and list this folder." : "Folder exists on the server." };
  } catch (error) {
    return { label, path, status: "fail", detail: sanitizeSftpError(error, secrets) };
  }
}

/**
 * Read-only SFTP connection test for the store owner. Reports what worked and what did not across
 * reachability, server fingerprint, sign-in, and configured folders. Sends and deletes nothing.
 * Never sends credentials until the server's fingerprint matches the confirmed saved value.
 */
export async function testPartnerConnection(ctx: TenantContext, partnerId: string): Promise<SftpTestResult> {
  requireRole(ctx, "owner");
  const partner = getPartner(ctx, partnerId);
  if (partner.transport.kind !== "sftp") {
    throw conflict("not_sftp", "Only an SFTP supplier connection can be tested.");
  }
  if (!ctx.sftp) {
    throw new AppError(503, "sftp_unavailable", "This service cannot make SFTP connections yet. Exchange the files by hand for now.");
  }
  const settings = partner.transport;
  const checked_at = nowIso(ctx);
  const savedFp = stripPad(settings.known_host_fingerprint);
  const hasSavedFp = savedFp.length > 0;

  // Never unseal or pass any credential when no fingerprint is confirmed yet.
  const credential = hasSavedFp ? await readCredential(ctx, credentialName(partner.id)) : null;
  const passphrase = hasSavedFp ? await readCredential(ctx, passphraseCredentialName(partner.id)) : null;
  const secrets = [credential ?? undefined, passphrase ?? undefined];

  let observedFp: string | null = null;
  let observedKeyType: string | null = null;
  let fingerprintMatched: boolean | null = null;
  let client: SftpClient | null = null;
  let connectError: unknown = null;

  const connect = ctx.sftp({
    tenant_id: ctx.tenant_id,
    partner_id: partner.id,
    credential: credential ?? "",
    ...(passphrase ? { passphrase } : {}),
    ...(settings.allow_legacy_ciphers ? { allow_legacy_ciphers: true } : {}),
  });

  try {
    client = await within(
      CALL_MS,
      () => connect({
        host: settings.host,
        port: settings.port,
        username: settings.username,
        verifyHost: (fingerprint, keyType) => {
          observedFp = stripPad(fingerprint);
          observedKeyType = keyType ?? null;
          if (!hasSavedFp) {
            fingerprintMatched = null;
            return false; // First-use probe: abort before authentication.
          }
          fingerprintMatched = observedFp === savedFp;
          // Also abort before authentication when no credential is stored yet.
          return fingerprintMatched && credential !== null;
        },
      }),
      "The server did not answer in time.",
    );
  } catch (error) {
    connectError = error;
  }

  // Defense in depth: if a custom connector returned a client without calling verifyHost or after mismatch, close immediately.
  if (client && (!observedFp || fingerprintMatched !== true)) {
    await client.close().catch(() => undefined);
    client = null;
  }

  const base = {
    checked_at,
    host: settings.host,
    port: settings.port,
    observed_fingerprint: observedFp,
    observed_key_type: observedKeyType,
    needs_fingerprint_confirmation: false,
    fingerprint_changed: false,
  };

  // 1. If local key/passphrase parsing failed before the SSH handshake ran, still report it under sign-in.
  const sanitizedConnectError = connectError ? sanitizeSftpError(connectError, secrets) : "";
  if (observedFp === null && /private key|passphrase/i.test(sanitizedConnectError)) {
    return {
      ...base,
      ok: false,
      steps: {
        reach: { status: "skipped", detail: "Stopped before signing in because the stored private key or passphrase could not be read." },
        fingerprint: { status: "skipped", detail: "Not checked because the stored private key or passphrase could not be read." },
        sign_in: { status: "fail", detail: sanitizedConnectError },
        folders: { status: "skipped", detail: "Not checked because sign-in could not start.", items: [] },
      },
    };
  }

  // 1b. Could not reach server or complete SSH key exchange.
  if (observedFp === null) {
    return {
      ...base,
      ok: false,
      steps: {
        reach: { status: "fail", detail: `Could not reach ${settings.host} on port ${settings.port}: ${sanitizedConnectError || "Connection failed."}` },
        fingerprint: { status: "skipped", detail: "Not checked because the server could not be reached." },
        sign_in: { status: "skipped", detail: "Not checked because the server could not be reached." },
        folders: { status: "skipped", detail: "Not checked because the server could not be reached.", items: [] },
      },
    };
  }

  const reachOk = { status: "ok" as const, detail: `Reached ${settings.host} on port ${settings.port}.` };

  // 2a. First connection: show fingerprint for a person to confirm; no credential was sent.
  if (!hasSavedFp) {
    const keyLabel = observedKeyType ? ` (${observedKeyType})` : "";
    return {
      ...base,
      ok: false,
      needs_fingerprint_confirmation: true,
      steps: {
        reach: reachOk,
        fingerprint: { status: "warn", detail: `First connection. The server showed ${observedFp}${keyLabel}. Check this with ${partner.name}, then confirm it below before signing in.` },
        sign_in: { status: "skipped", detail: "Stopped before signing in so your password or private key is never sent to an unconfirmed server." },
        folders: { status: "skipped", detail: "Not checked until the server's fingerprint is confirmed.", items: [] },
      },
    };
  }

  // 2b. Saved fingerprint did NOT match: stop immediately with a clear warning.
  if (fingerprintMatched !== true) {
    return {
      ...base,
      ok: false,
      fingerprint_changed: true,
      steps: {
        reach: reachOk,
        fingerprint: { status: "fail", detail: `Server fingerprint changed. Expected ${savedFp}, but the server showed ${observedFp}. Exchange stopped before signing in. Check with ${partner.name} before updating the saved fingerprint.` },
        sign_in: { status: "skipped", detail: "Stopped before signing in because the server's fingerprint does not match." },
        folders: { status: "skipped", detail: "Not checked because the server's fingerprint does not match.", items: [] },
      },
    };
  }

  const fingerprintOk = {
    status: "ok" as const,
    detail: `Matched the saved fingerprint (${observedFp}${observedKeyType ? `, ${observedKeyType}` : ""}).`,
  };

  // 3a. Fingerprint matched, but no credential is saved yet.
  if (credential === null) {
    return {
      ...base,
      ok: false,
      steps: {
        reach: reachOk,
        fingerprint: fingerprintOk,
        sign_in: { status: "fail", detail: "No password or private key is stored for this supplier yet. Enter one below and save." },
        folders: { status: "skipped", detail: "Not checked because sign-in could not run.", items: [] },
      },
    };
  }

  // 3b. Fingerprint matched, but authentication failed.
  if (!client) {
    return {
      ...base,
      ok: false,
      steps: {
        reach: reachOk,
        fingerprint: fingerprintOk,
        sign_in: { status: "fail", detail: `Could not sign in as ${settings.username}: ${sanitizeSftpError(connectError ?? new Error("Authentication failed."), secrets)}` },
        folders: { status: "skipped", detail: "Not checked because sign-in failed.", items: [] },
      },
    };
  }

  const authKind = isPrivateKeyCredential(credential) ? "private key" : "password";
  const signInOk = { status: "ok" as const, detail: `Signed in as ${settings.username} using ${authKind}.` };

  // 4. Signed in: check every configured folder read-only, then close cleanly.
  const folderSpecs: Array<{ label: SftpFolderCheck["label"]; path: string; mode: "read" | "stat" }> = [
    { label: "inbound", path: settings.folders.inbound, mode: "read" },
    { label: "outbound", path: settings.folders.outbound, mode: "stat" },
    { label: "archive", path: settings.folders.archive, mode: "stat" },
    ...(settings.folders.rejected ? [{ label: "rejected" as const, path: settings.folders.rejected, mode: "stat" as const }] : []),
  ];

  const items: SftpFolderCheck[] = [];
  try {
    for (const spec of folderSpecs) {
      items.push(await checkConfiguredFolder(client, spec.label, spec.path, spec.mode, secrets));
    }
  } finally {
    await client.close().catch(() => undefined);
  }

  const bad = items.filter((item) => item.status === "fail");
  const foldersStep = bad.length === 0
    ? { status: "ok" as const, detail: `Can see all ${items.length} configured folders. Nothing was sent or deleted.`, items }
    : { status: "fail" as const, detail: `Could not open ${bad.length} of ${items.length} folders (${bad.map((b) => b.path).join(", ")}). Nothing was sent or deleted.`, items };

  return {
    ...base,
    ok: bad.length === 0,
    steps: {
      reach: reachOk,
      fingerprint: fingerprintOk,
      sign_in: signInOk,
      folders: foldersStep,
    },
  };
}
