// One transport per partner. A send that certainly never left raises NotSentError; anything else
// may have arrived and must not be repeated without a person.
import type { Partner } from "@endpaper/admin";
import {
  assertOutbound, type EdiPutInput, type EdiTransport, type EdiTransportCapabilities, type EdiTransportObject, NotSentError, parseX12,
  payloadBytes, SEND_STOPPED, SftpEdiTransport, type SftpConnect, VirtualPartnerTransport,
} from "@endpaper/edi";
import { type TenantContext, nowIso } from "../context.ts";
import { putBytes, raiseCounter, readBytes, sandboxCounter } from "../db/store.ts";
import { AppError, conflict } from "../errors.ts";
import { readCredential } from "../vault.ts";
import { credentialName, storeIdentity } from "./partners.ts";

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
      client = await connect({ ...connection, verifyHost: (fingerprint) => (verified = connection.verifyHost(fingerprint)) });
    } catch (error) {
      throw new NotSentError(verified === false
        ? "The server's fingerprint does not match the one saved for this partner. Check it with them before trying again."
        : `Could not connect to the partner's server: ${message(error)}`);
    }
    if (verified !== true) {
      await client.close().catch(() => undefined);
      throw new NotSentError(verified === false
        ? "The server's fingerprint does not match the one saved for this partner. Check it with them before trying again."
        : "The connection did not check the server's fingerprint, so nothing was sent.");
    }
    return client;
  };
}

async function openSftp(ctx: TenantContext, partner: Partner): Promise<EdiTransport> {
  const settings = partner.transport;
  if (settings.kind !== "sftp") throw new Error("Not an SFTP partner.");
  if (!ctx.sftp) throw new AppError(503, "sftp_unavailable", "This service cannot make SFTP connections yet. Exchange the files by hand for now.");
  const credential = await readCredential(ctx, credentialName(partner.id));
  if (credential === null) throw conflict("credential_missing", "Enter the password or private key for this partner.");
  const capabilities = capabilitiesOf(partner);
  const transport = new SftpEdiTransport(
    {
      host: settings.host, port: settings.port, username: settings.username, folders: settings.folders,
      knownHostFingerprint: settings.known_host_fingerprint, capabilities, now: () => ctx.now(),
    },
    beforeSession(ctx.sftp({ tenant_id: ctx.tenant_id, partner_id: partner.id, credential })),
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
