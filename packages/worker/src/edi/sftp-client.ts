// Built-in SFTP connector over Cloudflare Workers outbound TCP (`node:net` -> `cloudflare:sockets`)
// and `node:crypto` via `ssh2`. Enforces host fingerprint verification before authentication,
// strong modern SSH algorithms by default (with per-supplier legacy opt-in), private-network
// blocking, strict time/size bounds, and half-read/half-write detection.
import crypto from "node:crypto";
import net from "node:net";
import { type Algorithms, Client, type ConnectConfig, type Prompt, type SFTPWrapper } from "ssh2";
import { MAX_X12_BYTES, type SftpClient, type SftpConnect, type SftpConnection, type SftpEntry } from "@endpaper/edi";
import type { SftpIdentity } from "../context.ts";

export const SFTP_CONNECT_TIMEOUT_MS = 15_000;
export const SFTP_OP_TIMEOUT_MS = 25_000;
export const SFTP_SESSION_TIMEOUT_MS = 90_000;
export const SFTP_MAX_LIST_ENTRIES = 2_000;
export const SFTP_MAX_LIST_BATCHES = 500;
export const SFTP_MAX_FILE_BYTES = MAX_X12_BYTES;
const CHUNK_BYTES = 32 * 1024;
const CLOSE_GRACE_MS = 200;
const STATUS_EOF = 1;
const STATUS_NO_SUCH_FILE = 2;
const STATUS_PERMISSION_DENIED = 3;

export class SftpTimeoutError extends Error {
  readonly timedOut = true;
  constructor(message: string) {
    super(message);
    this.name = "SftpTimeoutError";
  }
}

const OPENSSH = "openssh.com";
const LIBSSH = "libssh.org";
const openssh = (name: string): string => `${name}@${OPENSSH}`;
const libssh = (name: string): string => `${name}@${LIBSSH}`;

// Modern SSH algorithms only: AEAD or CTR ciphers, SHA-2 MACs, curve25519/ECDH/DH-SHA256 KEX,
// and Ed25519/ECDSA/RSA-SHA2 host keys. chacha20-poly1305 is omitted because workerd's OpenSSL
// build does not advertise chacha20.
export const STRONG_ALGORITHMS = {
  kex: [
    "curve25519-sha256",
    libssh("curve25519-sha256"),
    "ecdh-sha2-nistp256",
    "ecdh-sha2-nistp384",
    "ecdh-sha2-nistp521",
    "diffie-hellman-group14-sha256",
    "diffie-hellman-group-exchange-sha256",
  ],
  serverHostKey: [
    "ssh-ed25519",
    "ecdsa-sha2-nistp256",
    "ecdsa-sha2-nistp384",
    "ecdsa-sha2-nistp521",
    "rsa-sha2-512",
    "rsa-sha2-256",
  ],
  cipher: [
    openssh("aes256-gcm"),
    openssh("aes128-gcm"),
    "aes256-ctr",
    "aes192-ctr",
    "aes128-ctr",
  ],
  hmac: [
    openssh("hmac-sha2-256-etm"),
    openssh("hmac-sha2-512-etm"),
    "hmac-sha2-256",
    "hmac-sha2-512",
  ],
  compress: ["none"],
} as const;

// Opt-in compatibility set for older supplier servers. Strong algorithms remain first so modern
// servers still negotiate strong crypto even if this toggle is enabled.
export const LEGACY_ALGORITHMS = {
  kex: [
    ...STRONG_ALGORITHMS.kex,
    "diffie-hellman-group14-sha1",
    "diffie-hellman-group-exchange-sha1",
  ],
  serverHostKey: [
    ...STRONG_ALGORITHMS.serverHostKey,
    "ssh-rsa",
  ],
  cipher: [
    ...STRONG_ALGORITHMS.cipher,
    "aes256-cbc",
    "aes192-cbc",
    "aes128-cbc",
  ],
  hmac: [
    ...STRONG_ALGORITHMS.hmac,
    openssh("hmac-sha1-etm"),
    "hmac-sha1",
  ],
  compress: ["none"],
} as const;

const PEM_KEY_HEADER = /^-{5}BEGIN [A-Z0-9 ]*PRIVATE KEY-{5}/m;
const PUTTY_KEY_HEADER = /^PuTTY-User-Key-File-\d+:/m;

export function isPrivateKeyCredential(credential: string): boolean {
  return PEM_KEY_HEADER.test(credential) || PUTTY_KEY_HEADER.test(credential);
}

/** OpenSSH SHA256 fingerprint from the raw SSH host-key wire blob, matching `ssh-keygen -lf`. */
export function sshHostKeyFingerprint(key: Uint8Array): string {
  const hash = crypto.createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
  return `SHA256:${hash}`;
}

/** Extract the key type name (e.g. `ssh-ed25519`, `ssh-rsa`) from an SSH public key wire blob. */
export function sshHostKeyType(key: Uint8Array): string | null {
  if (key.length < 4) return null;
  const len = ((key[0]! << 24) | (key[1]! << 16) | (key[2]! << 8) | key[3]!) >>> 0;
  if (len === 0 || len > 64 || 4 + len > key.length) return null;
  const text = new TextDecoder().decode(key.subarray(4, 4 + len));
  return /^[a-z0-9@._-]+$/i.test(text) ? text : null;
}

/** Refuse private, loopback, link-local, multicast and reserved IP addresses (IPv4 and IPv6). */
export function isPrivateIp(raw: string): boolean {
  const addr = raw.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%.+$/, "");
  if (!addr) return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(addr)?.[1];
  const v4 = mapped ?? (net.isIPv4(addr) ? addr : null);
  if (v4) {
    const parts = v4.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts as [number, number, number, number];
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // RFC 1918
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 127) return true; // loopback
    if (a === 169 && b === 254) return true; // link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
    if (a === 192 && b === 168) return true; // RFC 1918
    if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true; // IETF protocol / TEST-NET-1
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
    if (a >= 224) return true; // multicast & reserved
    return false;
  }
  if (net.isIPv6(addr)) {
    // Unspecified, loopback, IPv4-compatible and mapped; NAT64 and 6to4 can carry a private IPv4 address.
    if (addr.startsWith("::") || addr.startsWith("64:ff9b:") || addr.startsWith("2002:")) return true;
    const firstHex = addr.split(":")[0] || "0";
    const first = parseInt(firstHex, 16);
    if (Number.isNaN(first)) return true;
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((first & 0xff80) === 0xfe80) return true; // fe80::/10 link-local, fec0::/10 site-local
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return false;
}

/** Reject IP literals and local-only hostnames before opening any socket. */
export function assertPublicSftpHost(host: string, allowLoopbackForTest = false): void {
  const clean = host.trim().toLowerCase();
  if (!clean) throw new Error("Enter a server address.");
  if (allowLoopbackForTest) return;
  if (net.isIP(clean.replace(/^\[|\]$/g, "")) !== 0) {
    throw new Error("Enter the server's public domain name, not an IP address.");
  }
  if (clean === "localhost" || clean.endsWith(".localhost") || clean.endsWith(".local") || clean.endsWith(".internal")) {
    throw new Error("Connections to local or private network addresses are not allowed.");
  }
  if (!/^([a-z0-9_-]+\.)+[a-z][a-z0-9-]*$/.test(clean)) {
    throw new Error("Enter the server's full public domain name.");
  }
}

/** Remove any secret values from an error string and turn low-level SSH errors into plain words. */
export function sanitizeSftpError(error: unknown, secrets: readonly (string | undefined)[] = []): string {
  let raw = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  const level = (error as { level?: unknown } | null)?.level;

  for (const secret of secrets) {
    if (!secret) continue;
    if (secret.length >= 3) raw = raw.split(secret).join("[redacted]");
    for (const line of secret.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length >= 12) raw = raw.split(trimmed).join("[redacted]");
    }
  }
  // Never leak any PEM block fragment even if partially echoed.
  raw = raw.replace(/-{5}BEGIN [^-]+-{5}[\s\S]*/g, "[redacted]");

  if (code === "ECONNREFUSED" || /ECONNREFUSED/i.test(raw)) return "The server refused the connection. Check the server address and port.";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || /ENOTFOUND|getaddrinfo/i.test(raw)) return "The server address could not be found. Check the spelling.";
  if (code === "ETIMEDOUT" || /Timed out|timed out/i.test(raw)) return "The server did not answer in time.";
  if (code === "ECONNRESET" || code === "EPIPE" || /ECONNRESET|socket closed|Unexpected end/i.test(raw)) return "The connection to the server dropped unexpectedly.";
  if (/proxy request failed, cannot connect/i.test(raw)) return "The server address is not reachable from this host (private or blocked address).";
  if (/Host denied|fingerprint/i.test(raw)) return "The server's fingerprint does not match the one saved for this supplier.";
  if (/no matching (?:client->server|server->client|kex|host key|cipher|hmac)/i.test(raw) || /Handshake failed/i.test(raw)) {
    return "Could not agree on SSH encryption with the server. If this supplier runs an older server, turn on older SSH ciphers in their settings and try again.";
  }
  if (/Encrypted private key detected/i.test(raw)) return "This private key is encrypted. Enter its passphrase and try again.";
  if (/bad decrypt|incorrect passphrase|Unsupported key format|Cannot parse privateKey/i.test(raw)) {
    return "The private key or its passphrase could not be read. Check that the whole key was pasted cleanly.";
  }
  if (level === "client-authentication" || /All configured authentication methods failed/i.test(raw)) {
    return "The server rejected the username, password, or private key.";
  }
  return raw.slice(0, 300) || "The SFTP connection failed.";
}

export interface BuiltinSftpOptions {
  connectTimeoutMs?: number;
  opTimeoutMs?: number;
  sessionTimeoutMs?: number;
  maxListEntries?: number;
  maxListBatches?: number;
  maxFileBytes?: number;
  /** Test-only escape hatch for connecting to a local loopback SFTP server in tests. Never set in production. */
  allowLoopbackForTest?: boolean;
  /** Optional observer for the server's presented host key during handshake. */
  onHostKey?: (info: { fingerprint: string; keyType: string | null }) => void;
  /** Optional observer fired once TCP connects (before SSH handshake). */
  onTcpConnect?: () => void;
}

function opTimeout<T>(ms: number, run: (done: (err?: Error | null, val?: T) => void) => void, onExpire: () => void, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error | null, val?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val as T);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      onExpire();
      finish(new SftpTimeoutError(`${label} timed out after ${Math.round(ms / 1000)}s.`));
    }, Math.max(100, ms));
    try {
      run(finish);
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function sanitizeError(err: unknown, secrets: readonly (string | undefined)[]): Error {
  const msg = sanitizeSftpError(err, secrets);
  if (err instanceof SftpTimeoutError || (err as { timedOut?: boolean } | null)?.timedOut) {
    return new SftpTimeoutError(msg);
  }
  return new Error(msg);
}

function sftpStatusMessage(err: Error & { code?: number }, path: string): string {
  if (err.code === STATUS_NO_SUCH_FILE) return `Folder or file '${path}' does not exist on the server.`;
  if (err.code === STATUS_PERMISSION_DENIED) return `Permission denied for '${path}'.`;
  return err.message;
}

/** Build a real `SftpConnect` backed by `ssh2` over `node:net` (`cloudflare:sockets` in Workers). */
export function createBuiltinSftp(identity: SftpIdentity, options: BuiltinSftpOptions = {}): SftpConnect {
  const connectTimeoutMs = options.connectTimeoutMs ?? SFTP_CONNECT_TIMEOUT_MS;
  const opTimeoutMs = options.opTimeoutMs ?? SFTP_OP_TIMEOUT_MS;
  const sessionTimeoutMs = options.sessionTimeoutMs ?? SFTP_SESSION_TIMEOUT_MS;
  const maxListEntries = options.maxListEntries ?? SFTP_MAX_LIST_ENTRIES;
  const maxListBatches = options.maxListBatches ?? SFTP_MAX_LIST_BATCHES;
  const maxFileBytes = options.maxFileBytes ?? SFTP_MAX_FILE_BYTES;
  const secrets = [identity.credential, identity.passphrase];

  return async (connection: SftpConnection): Promise<SftpClient> => {
    assertPublicSftpHost(connection.host, options.allowLoopbackForTest);
    // A password is one line. Anything longer is a key that was pasted badly, and must never be sent as a password.
    if (/[\r\n]/.test(identity.credential.trim()) && !isPrivateKeyCredential(identity.credential)) {
      throw new Error("The stored private key could not be read. Paste the whole private key again.");
    }

    const sock = net.createConnection({ host: connection.host, port: connection.port });
    sock.setNoDelay?.(true);
    const conn = new Client();
    let closed = false;
    let sessionTimer: ReturnType<typeof setTimeout> | undefined;
    let closeListeners: Array<(err: Error) => void> = [];

    const forceDestroy = () => {
      if (closed) return;
      closed = true;
      clearTimeout(sessionTimer);
      try { conn.destroy(); } catch { /* ignore */ }
      try { sock.destroy(); } catch { /* ignore */ }
    };

    const notifyDisconnect = (err: Error) => {
      const pending = closeListeners;
      closeListeners = [];
      for (const fn of pending) fn(err);
    };

    const withAbort = <T>(label: string, fn: (done: (err?: Error | null, val?: T) => void) => void): Promise<T> => {
      if (closed) return Promise.reject(new Error("The SFTP connection is closed."));
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const onDrop = (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        };
        const finish = (err?: Error | null, val?: T) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          closeListeners = closeListeners.filter((l) => l !== onDrop);
          if (err) reject(err);
          else resolve(val as T);
        };
        closeListeners.push(onDrop);
        const timer = setTimeout(() => {
          forceDestroy();
          finish(new SftpTimeoutError(`${label} timed out.`));
        }, opTimeoutMs);
        try {
          fn(finish);
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      });
    };

    // Step 1: establish TCP. On Node.js runtimes sock.remoteAddress is the resolved IP so we block
    // private IPs before SSH; on Cloudflare Workers, workerd reports the hostname here and
    // cloudflare:sockets enforces private-IP/localhost/Cloudflare-range blocking at egress.
    await opTimeout<void>(connectTimeoutMs, (done) => {
      const onConnect = () => {
        cleanup();
        const remote = sock.remoteAddress;
        if (remote && !options.allowLoopbackForTest && isPrivateIp(remote)) {
          forceDestroy();
          done(new Error("Connections to private or local network addresses are not allowed."));
          return;
        }
        options.onTcpConnect?.();
        done();
      };
      const onError = (err: Error) => { cleanup(); forceDestroy(); done(err); };
      const onClose = () => { cleanup(); done(new Error("The server closed the connection before responding.")); };
      const cleanup = () => {
        sock.off("connect", onConnect);
        sock.off("error", onError);
        sock.off("close", onClose);
      };
      sock.once("connect", onConnect);
      sock.once("error", onError);
      sock.once("close", onClose);
    }, forceDestroy, "Connecting to the SFTP server").catch((err) => {
      forceDestroy();
      throw sanitizeError(err, secrets);
    });

    // Step 2: SSH handshake, mandatory host-key verification before auth, authentication, SFTP subsystem.
    const sftp = await opTimeout<SFTPWrapper>(connectTimeoutMs, (done) => {
      let keyboardAnswered = false;
      const cleanup = () => {
        conn.off("ready", onReady);
        conn.off("error", onError);
        conn.off("close", onClose);
        conn.off("keyboard-interactive", onKeyboard);
      };
      const onError = (err: Error) => { cleanup(); forceDestroy(); done(err); };
      const onClose = () => { cleanup(); done(new Error("The server closed the connection during sign-in.")); };
      const onKeyboard = (
        _name: string, _instructions: string, _lang: string,
        prompts: Prompt[],
        finish: (responses: string[]) => void,
      ) => {
        if (!keyboardAnswered && !isPrivateKeyCredential(identity.credential) && identity.credential && prompts.length === 1) {
          keyboardAnswered = true;
          finish([identity.credential]);
        } else {
          finish([]);
        }
      };
      const onReady = () => {
        conn.sftp((err, wrapper) => {
          cleanup();
          if (err || !wrapper) {
            forceDestroy();
            done(err ?? new Error("Could not start SFTP subsystem."));
            return;
          }
          done(null, wrapper);
        });
      };

      conn.once("ready", onReady);
      conn.once("error", onError);
      conn.once("close", onClose);
      conn.on("keyboard-interactive", onKeyboard);

      const isKey = isPrivateKeyCredential(identity.credential);
      const algorithms = identity.allow_legacy_ciphers ? LEGACY_ALGORITHMS : STRONG_ALGORITHMS;
      const config: ConnectConfig = {
        sock,
        username: connection.username,
        readyTimeout: connectTimeoutMs,
        algorithms: {
          kex: [...algorithms.kex],
          serverHostKey: [...algorithms.serverHostKey],
          cipher: [...algorithms.cipher],
          hmac: [...algorithms.hmac],
          compress: [...algorithms.compress],
        } as Algorithms,
        hostVerifier: (key: Buffer) => {
          const fingerprint = sshHostKeyFingerprint(key);
          const keyType = sshHostKeyType(key);
          options.onHostKey?.({ fingerprint, keyType });
          try {
            return connection.verifyHost(fingerprint, keyType);
          } catch {
            return false;
          }
        },
        ...(isKey
          ? { privateKey: identity.credential, ...(identity.passphrase ? { passphrase: identity.passphrase } : {}) }
          : identity.credential
            ? { password: identity.credential, tryKeyboard: true }
            : {}),
      };
      conn.connect(config);
    }, forceDestroy, "Signing in to the SFTP server").catch((err) => {
      forceDestroy();
      throw sanitizeError(err, secrets);
    });

    // Overall deadline for the entire session so a trickle server can never pin the Durable Object
    // or block a backup restore indefinitely.
    sessionTimer = setTimeout(() => {
      const timeoutErr = new SftpTimeoutError("The SFTP session took too long and was closed.");
      forceDestroy();
      notifyDisconnect(timeoutErr);
    }, Math.max(100, sessionTimeoutMs));

    // Keep track of unexpected drops after the session is open.
    conn.on("error", (err) => {
      forceDestroy();
      notifyDisconnect(sanitizeError(err, secrets));
    });
    conn.on("close", () => {
      forceDestroy();
      notifyDisconnect(new Error("The connection to the server dropped unexpectedly."));
    });
    sftp.on("close", () => {
      notifyDisconnect(new Error("The SFTP channel closed unexpectedly."));
    });

    const closeHandle = async (handle: Buffer) => {
      if (closed) return;
      await withAbort<void>("Closing remote handle", (done) => sftp.close(handle, (err) => done(err))).catch(() => undefined);
    };

    const classifyEntry = async (
      directory: string,
      item: { filename: string; longname?: string; attrs?: { size?: number; mode?: number; mtime?: number } },
    ): Promise<SftpEntry["type"]> => {
      const mode = item.attrs?.mode ?? 0;
      const fileType = mode & 0o170000;
      if (fileType === 0o100000) return "file";
      if (fileType === 0o040000) return "directory";
      if (fileType !== 0) return "other";
      const lead = item.longname?.[0];
      if (lead === "-") return "file";
      if (lead === "d") return "directory";
      if (lead && lead !== "?") return "other";
      // SFTP v3 permissions are optional: fall back to lstat when neither mode nor longname tells us.
      const fullPath = `${directory.replace(/\/+$/, "")}/${item.filename}`;
      const st = await withAbort<{ mode?: number }>("Checking entry type", (done) =>
        sftp.lstat(fullPath, (err, attrs) => done(err, attrs)),
      ).catch(() => null);
      const stType = (st?.mode ?? 0) & 0o170000;
      if (stType === 0o100000) return "file";
      if (stType === 0o040000) return "directory";
      return "other";
    };

    const client: SftpClient = {
      async list(directory: string, onTruncated?: (reason: string) => void): Promise<SftpEntry[]> {
        let handle: Buffer | null = null;
        try {
          handle = await withAbort<Buffer>("Opening folder", (done) =>
            sftp.opendir(directory, (err, h) => done(err ? new Error(sftpStatusMessage(err as Error & { code?: number }, directory)) : null, h)),
          );
          const entries: SftpEntry[] = [];
          const maxScanEntries = maxListEntries * 5;
          let regularCount = 0;
          let scannedCount = 0;
          let batches = 0;
          let hitEof = false;

          while (regularCount < maxListEntries && scannedCount < maxScanEntries && batches < maxListBatches) {
            batches += 1;
            const batch = await withAbort<Array<{ filename: string; longname?: string; attrs?: { size?: number; mode?: number; mtime?: number } }> | false>(
              "Listing folder",
              (done) => sftp.readdir(handle!, (err, list) => {
                if (err && (err as Error & { code?: number }).code === STATUS_EOF) return done(null, false);
                done(err, list);
              }),
            );
            // ssh2 strips `.` and `..` from each READDIR reply, so an empty array is NOT EOF;
            // only explicit `false` (STATUS_EOF) ends the directory listing.
            if (batch === false) {
              hitEof = true;
              break;
            }
            for (const item of batch) {
              if (item.filename === "." || item.filename === "..") continue;
              scannedCount += 1;
              const type = await classifyEntry(directory, item);
              const mtime = typeof item.attrs?.mtime === "number" && Number.isFinite(item.attrs.mtime) ? item.attrs.mtime : 0;
              entries.push({
                filename: item.filename,
                byte_length: typeof item.attrs?.size === "number" && Number.isFinite(item.attrs.size) ? item.attrs.size : 0,
                modified_at: new Date(mtime * 1000).toISOString(),
                type,
              });
              if (type === "file" && !item.filename.startsWith(".") && !item.filename.endsWith(".partial")) {
                regularCount += 1;
              }
              if (regularCount >= maxListEntries || scannedCount >= maxScanEntries) break;
            }
          }
          if (!hitEof) {
            onTruncated?.(`The folder has more than ${maxListEntries} files (or too many entries) to check in one pass. Remaining files will be checked on later polls.`);
          }
          return entries;
        } catch (err) {
          throw sanitizeError(err, secrets);
        } finally {
          if (handle) await closeHandle(handle);
        }
      },

      async read(filePath: string): Promise<Uint8Array> {
        let handle: Buffer | null = null;
        try {
          handle = await withAbort<Buffer>("Opening file to read", (done) =>
            sftp.open(filePath, "r", (err, h) => done(err ? new Error(sftpStatusMessage(err as Error & { code?: number }, filePath)) : null, h)),
          );
          const fstatAttrs = await withAbort<{ size?: number }>("Checking file size", (done) =>
            sftp.fstat(handle!, (err, st) => done(err, st)),
          ).catch(() => null);
          let expectedSize = typeof fstatAttrs?.size === "number" && Number.isInteger(fstatAttrs.size) && fstatAttrs.size >= 0
            ? fstatAttrs.size
            : undefined;
          if (expectedSize === undefined) {
            const statAttrs = await withAbort<{ size?: number }>("Checking file size", (done) =>
              sftp.stat(filePath, (err, st) => done(err, st)),
            ).catch(() => null);
            if (typeof statAttrs?.size === "number" && Number.isInteger(statAttrs.size) && statAttrs.size >= 0) {
              expectedSize = statAttrs.size;
            }
          }
          if (expectedSize === undefined) {
            throw new Error(`Could not verify the size of '${filePath}' on the server, so it was not collected.`);
          }
          if (expectedSize > maxFileBytes) {
            throw new Error(`File '${filePath}' exceeds the ${maxFileBytes} byte limit.`);
          }
          const chunks: Uint8Array[] = [];
          let total = 0;
          for (;;) {
            const buf = Buffer.allocUnsafe(CHUNK_BYTES);
            const bytesRead = await withAbort<number>("Reading file", (done) =>
              sftp.read(handle!, buf, 0, CHUNK_BYTES, total, (err, n) => {
                if (err && (err as Error & { code?: number }).code === STATUS_EOF) return done(null, 0);
                done(err, n);
              }),
            );
            if (bytesRead === 0) break;
            total += bytesRead;
            if (total > maxFileBytes) {
              throw new Error(`File '${filePath}' exceeds the ${maxFileBytes} byte limit.`);
            }
            chunks.push(new Uint8Array(buf.subarray(0, bytesRead)));
          }
          if (total !== expectedSize) {
            throw new Error(`The file '${filePath}' was cut short or changed while reading (expected ${expectedSize} bytes, received ${total}).`);
          }
          const out = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            out.set(chunk, offset);
            offset += chunk.length;
          }
          return out;
        } catch (err) {
          throw sanitizeError(err, secrets);
        } finally {
          if (handle) await closeHandle(handle);
        }
      },

      async write(filePath: string, bytes: Uint8Array): Promise<void> {
        let handle: Buffer | null = null;
        let handleClosed = false;
        try {
          if (bytes.length > maxFileBytes) {
            throw new Error(`File '${filePath}' exceeds the ${maxFileBytes} byte limit.`);
          }
          handle = await withAbort<Buffer>("Creating remote file", (done) =>
            sftp.open(filePath, "wx", (err, h) => done(err ? new Error(sftpStatusMessage(err as Error & { code?: number }, filePath)) : null, h)),
          );
          const payload = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          let offset = 0;
          while (offset < payload.length) {
            const len = Math.min(CHUNK_BYTES, payload.length - offset);
            await withAbort<void>("Writing file", (done) =>
              sftp.write(handle!, payload, offset, len, offset, (err) => done(err)),
            );
            offset += len;
          }
          // Close before verifying size so servers that flush on CLOSE report the final size.
          await withAbort<void>("Finishing remote file", (done) => sftp.close(handle!, (err) => done(err)));
          handleClosed = true;
          const st = await withAbort<{ size?: number }>("Verifying uploaded file size", (done) =>
            sftp.stat(filePath, (err, attrs) => done(err, attrs)),
          );
          if (st.size !== bytes.length) {
            await withAbort<void>("Removing partial upload", (done) => sftp.unlink(filePath, (err) => done(err))).catch(() => undefined);
            throw new Error(typeof st.size === "number"
              ? `The upload was cut short on the server (sent ${bytes.length} bytes, server stored ${st.size}).`
              : `Could not verify the size of '${filePath}' on the server, so it was not sent.`);
          }
        } catch (err) {
          if (handle && !handleClosed) await closeHandle(handle);
          throw sanitizeError(err, secrets);
        }
      },

      async exists(filePath: string): Promise<boolean> {
        try {
          return await withAbort<boolean>("Checking remote path", (done) =>
            sftp.stat(filePath, (err) => {
              if (!err) return done(null, true);
              if ((err as Error & { code?: number }).code === STATUS_NO_SUCH_FILE) return done(null, false);
              done(err);
            }),
          );
        } catch (err) {
          throw sanitizeError(err, secrets);
        }
      },

      async rename(from: string, to: string): Promise<void> {
        try {
          await withAbort<void>("Renaming remote file", (done) =>
            sftp.rename(from, to, (err) => done(err)),
          );
        } catch (err) {
          throw sanitizeError(err, secrets);
        }
      },

      async checkFolder(directory: string, mode: "read" | "stat"): Promise<void> {
        try {
          if (mode === "read") {
            const handle = await withAbort<Buffer>("Opening folder", (done) =>
              sftp.opendir(directory, (err, h) => done(err ? new Error(sftpStatusMessage(err as Error & { code?: number }, directory)) : null, h)),
            );
            await closeHandle(handle);
            return;
          }
          const attrs = await withAbort<{ isDirectory(): boolean }>("Checking folder", (done) =>
            sftp.stat(directory, (err, st) => done(err ? new Error(sftpStatusMessage(err as Error & { code?: number }, directory)) : null, st)),
          );
          if (!attrs.isDirectory()) throw new Error(`'${directory}' is a file, not a folder.`);
        } catch (err) {
          throw sanitizeError(err, secrets);
        }
      },

      async close(): Promise<void> {
        if (closed) return;
        closed = true;
        clearTimeout(sessionTimer);
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            conn.off("close", finish);
            sock.off("close", finish);
            resolve();
          };
          const timer = setTimeout(() => {
            try { conn.destroy(); } catch { /* ignore */ }
            try { sock.destroy(); } catch { /* ignore */ }
            finish();
          }, CLOSE_GRACE_MS);
          conn.once("close", finish);
          sock.once("close", finish);
          try {
            sftp.end();
            conn.end();
            sock.end();
          } catch {
            try { sock.destroy(); } catch { /* ignore */ }
            finish();
          }
        });
      },
    };

    return client;
  };
}
