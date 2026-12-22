// Stored credentials. Each tenant gets its own key from the deployment key, and each value is bound
// to its tenant and name, so a row copied elsewhere will not open.
import { requireRole } from "./auth.ts";
import { type TenantContext, nowIso, type Vault } from "./context.ts";
import { AppError } from "./errors.ts";

const encoder = new TextEncoder();

export async function createVault(keyBase64: string, tenantId: string): Promise<Vault> {
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = Uint8Array.from(atob(keyBase64), (c) => c.charCodeAt(0));
  } catch {
    throw new Error("The credential key is not valid base64.");
  }
  if (raw.length !== 32) throw new Error("The credential key must be 32 bytes, base64 encoded.");
  const master = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode(tenantId) },
    master, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  );
  const bound = (name: string, iv: Uint8Array) => ({
    name: "AES-GCM", iv: new Uint8Array(iv), additionalData: encoder.encode(`${tenantId}/${name}`),
  });
  return {
    async seal(name, plaintext) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(bound(name, iv), key, encoder.encode(plaintext));
      return { iv, ciphertext: new Uint8Array(ciphertext) };
    },
    async open(name, sealed) {
      const plaintext = await crypto.subtle.decrypt(bound(name, sealed.iv), key, new Uint8Array(sealed.ciphertext));
      return new TextDecoder().decode(plaintext);
    },
  };
}

const unavailable = (): AppError =>
  new AppError(503, "credentials_unavailable", "This installation cannot store credentials yet. Ask the operator to set the credential key.");

/** Seal now, store later: call the result inside the transaction that saves what the credential belongs to. */
export async function sealCredential(ctx: TenantContext, name: string, plaintext: string): Promise<() => void> {
  if (!ctx.vault) throw unavailable();
  const { iv, ciphertext } = await ctx.vault.seal(name, plaintext);
  return () => {
    // Sealing waits, and the owner's access may have been taken away meanwhile.
    requireRole(ctx, "owner");
    ctx.sql.run(
      "INSERT INTO credentials (name, iv, ciphertext, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (name) DO UPDATE SET iv = excluded.iv, ciphertext = excluded.ciphertext, updated_at = excluded.updated_at",
      name, iv, ciphertext, nowIso(ctx),
    );
  };
}

export async function readCredential(ctx: TenantContext, name: string): Promise<string | null> {
  const row = ctx.sql.get<{ iv: ArrayBuffer | Uint8Array; ciphertext: ArrayBuffer | Uint8Array }>(
    "SELECT iv, ciphertext FROM credentials WHERE name = ?", name,
  );
  if (!row) return null;
  if (!ctx.vault) throw unavailable();
  try {
    return await ctx.vault.open(name, { iv: new Uint8Array(row.iv), ciphertext: new Uint8Array(row.ciphertext) });
  } catch {
    throw new AppError(503, "credentials_unreadable", "A saved credential could not be opened. Enter it again.");
  }
}

export function hasCredential(ctx: TenantContext, name: string): boolean {
  return ctx.sql.get("SELECT 1 AS found FROM credentials WHERE name = ?", name) !== null;
}

export function deleteCredential(ctx: TenantContext, name: string): void {
  ctx.sql.run("DELETE FROM credentials WHERE name = ?", name);
}
