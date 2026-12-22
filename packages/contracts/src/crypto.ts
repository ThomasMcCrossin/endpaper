// Canonical JSON, hashing, deterministic ids, and webhook signatures, on Web Crypto only.

const encoder = new TextEncoder();

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * Sorted keys (UTF-16 code unit order), no whitespace, undefined members dropped.
 * Values JSON cannot represent exactly are rejected instead of silently becoming null.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("canonicalJson: non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${Array.from(value, canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new TypeError("canonicalJson: only plain objects are supported");
    const record = value as Record<string, unknown>;
    const members = Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${members.join(",")}}`;
  }
  throw new TypeError(`canonicalJson: unsupported ${typeof value}`);
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === "string" ? encoder.encode(input) : new Uint8Array(input);
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** RFC 9562 version 5 (SHA-1, name-based) UUID. */
export async function uuidV5(name: string, namespace: string): Promise<string> {
  if (!UUID.test(namespace)) throw new TypeError("uuidV5: namespace must be a UUID");
  const prefix = Uint8Array.from(namespace.replaceAll("-", "").match(/../g)!, (h) => Number.parseInt(h, 16));
  const nameBytes = encoder.encode(name);
  const input = new Uint8Array(prefix.length + nameBytes.length);
  input.set(prefix);
  input.set(nameBytes, prefix.length);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", input)).slice(0, 16);
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const s = toHex(hash);
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

export const WEBHOOK_SIGNATURE_HEADER = "x-endpaper-signature";
export const WEBHOOK_TOLERANCE_SECONDS = 300;

const hmacKey = (secret: string, usage: "sign" | "verify") => {
  if (secret.length === 0) throw new TypeError("webhook secret must not be empty");
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
};

/** Header value `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`. */
export async function signWebhook(rawBody: string, secret: string, timestampSeconds: number): Promise<string> {
  if (!Number.isSafeInteger(timestampSeconds) || timestampSeconds < 0) throw new TypeError("invalid webhook timestamp");
  const key = await hmacKey(secret, "sign");
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestampSeconds}.${rawBody}`));
  return `t=${timestampSeconds},v1=${toHex(new Uint8Array(mac))}`;
}

/**
 * Verify over the exact bytes received, before parsing. Several `v1` values are accepted so a
 * sender can sign with the old and new secret during rotation.
 */
export async function verifyWebhook(
  rawBody: string,
  signatureHeader: string,
  secret: string,
  nowSeconds: number,
  toleranceSeconds: number = WEBHOOK_TOLERANCE_SECONDS,
): Promise<boolean> {
  const parts = signatureHeader.split(",").map((p) => p.trim());
  const timestamps = parts.filter((p) => p.startsWith("t="));
  if (timestamps.length !== 1 || !/^t=\d{1,12}$/.test(timestamps[0]!)) return false;
  const timestamp = Number(timestamps[0]!.slice(2));
  // Written so a NaN clock or tolerance fails closed.
  if (!(Math.abs(nowSeconds - timestamp) <= toleranceSeconds)) return false;
  const key = await hmacKey(secret, "verify");
  const message = encoder.encode(`${timestamp}.${rawBody}`);
  for (const part of parts) {
    const match = /^v1=([0-9a-f]{64})$/.exec(part);
    if (!match) continue;
    const mac = Uint8Array.from(match[1]!.match(/../g)!, (h) => Number.parseInt(h, 16));
    if (await crypto.subtle.verify("HMAC", key, mac, message)) return true;
  }
  return false;
}
