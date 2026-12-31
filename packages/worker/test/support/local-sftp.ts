// Local in-process SFTP server for tests only. Listens strictly on loopback (127.0.0.1) on an
// ephemeral port, stores everything in memory, and supports fault injection (host key rotation,
// legacy-only ciphers, half-reads, half-writes, rename drops, slow responses, and giant folders).
import crypto from "node:crypto";
import type net from "node:net";
import { type Algorithms, Server, utils, type Connection } from "ssh2";
import { sshHostKeyFingerprint } from "../../src/edi/sftp-client.ts";

const STATUS_OK = 0;
const STATUS_EOF = 1;
const STATUS_NO_SUCH_FILE = 2;
const STATUS_FAILURE = 4;

export interface LocalSftpAuthAttempt {
  method: string;
  username: string;
  password?: string;
}

export interface LocalSftpOptions {
  username?: string;
  password?: string;
  keyboardInteractiveOnly?: boolean;
  allowedPublicKeys?: string[];
  hostKeyType?: "ed25519" | "rsa";
  algorithms?: Algorithms;
  folders?: string[];
  initialFiles?: Record<string, Uint8Array | string>;
}

export interface LocalSftpFaults {
  /** Keep only this many bytes when a file is written (simulates truncated upload). */
  truncateWriteToBytes?: number | null;
  /** Return premature EOF after sending this many bytes on read (while fstat reports full size). */
  truncateReadAfterBytes?: number | null;
  /** Drop the TCP connection during RENAME ("before" = file not renamed; "after" = renamed then dropped). */
  dropOnRename?: "before" | "after" | null;
  /** Fail every RENAME out of the inbound folder (simulates settle failure after ingest). */
  failSettle?: boolean;
  /** Hang OPENDIR forever (simulates stalled server). */
  hangOnList?: boolean;
  /** Extra synthetic filenames reported in OPENDIR/READDIR (simulates a huge folder). */
  extraDirEntries?: number;
  /** Prepend a READDIR reply containing only "." and ".." before real entries. */
  dotBatchFirst?: boolean;
  /** Omit POSIX permissions (`mode = 0`) in READDIR attrs while keeping longname. */
  omitPermissions?: boolean;
  /** Fail FSTAT and omit size on STAT (simulates server refusing to report file size). */
  omitFileSize?: boolean;
  /** Answer STAT on a file successfully but without its size, which SFTP v3 allows. */
  omitStatSizeAttr?: boolean;
  /** Answer OPENDIR with an SSH disconnect and keep the TCP connection open. */
  disconnectOnList?: boolean;
  /** Echo this string in OPENDIR/OPEN error messages (simulates server echoing credentials). */
  echoOnOpenError?: string | null;
  /** Delay each READ reply by ms and return 1 byte per read (simulates slow trickle server). */
  trickleReadDelayMs?: number | null;
}

export interface LocalSftpServer {
  readonly port: number;
  readonly fingerprint: string;
  readonly hostKeyType: string;
  readonly files: Map<string, Buffer>;
  readonly folders: Set<string>;
  readonly authAttempts: LocalSftpAuthAttempt[];
  readonly writes: string[];
  readonly deletes: string[];
  readonly faults: LocalSftpFaults;
  /** Replace the server's host key (simulates a changed fingerprint / imposter). Returns new fingerprint. */
  rotateHostKey(type?: "ed25519" | "rsa"): Promise<string>;
  close(): Promise<void>;
}

function makeHostKey(type: "ed25519" | "rsa" = "ed25519"): { privatePem: string; fingerprint: string; keyType: string } {
  const pair = type === "rsa" ? utils.generateKeyPairSync("rsa", { bits: 2048 }) : utils.generateKeyPairSync("ed25519");
  const parsed = utils.parseKey(pair.private);
  if (parsed instanceof Error) throw parsed;
  const keyObj = Array.isArray(parsed) ? parsed[0]! : parsed;
  const pubBlob = keyObj.getPublicSSH();
  return {
    privatePem: pair.private,
    fingerprint: sshHostKeyFingerprint(pubBlob),
    keyType: keyObj.type,
  };
}

/** Generate an ephemeral client private/public key pair for tests (never committed to disk). */
export function makeTestKeyPair(type: "ed25519" | "rsa" = "ed25519", passphrase?: string): { privateKey: string; publicKey: string } {
  const pair = type === "rsa"
    ? passphrase
      ? utils.generateKeyPairSync("rsa", { bits: 2048, passphrase, cipher: "aes256-ctr", rounds: 16 })
      : utils.generateKeyPairSync("rsa", { bits: 2048 })
    : passphrase
      ? utils.generateKeyPairSync("ed25519", { passphrase, cipher: "aes256-ctr", rounds: 16 })
      : utils.generateKeyPairSync("ed25519");
  return { privateKey: pair.private, publicKey: pair.public };
}

function parseAllowedKeys(pems: string[]): Buffer[] {
  const out: Buffer[] = [];
  for (const pem of pems) {
    const parsed = utils.parseKey(pem);
    if (parsed instanceof Error) throw parsed;
    const keyObj = Array.isArray(parsed) ? parsed[0]! : parsed;
    out.push(keyObj.getPublicSSH());
  }
  return out;
}

export async function startLocalSftpServer(options: LocalSftpOptions = {}): Promise<LocalSftpServer> {
  const username = options.username ?? "northern";
  const password = options.password ?? "synthetic-sftp-pass";
  const allowedKeys = parseAllowedKeys(options.allowedPublicKeys ?? []);
  const files = new Map<string, Buffer>();
  for (const [k, v] of Object.entries(options.initialFiles ?? {})) {
    files.set(k, typeof v === "string" ? Buffer.from(v, "utf8") : Buffer.from(v));
  }
  const folders = new Set(options.folders ?? ["/outbox", "/inbox", "/archive", "/rejected"]);
  const authAttempts: LocalSftpAuthAttempt[] = [];
  const writes: string[] = [];
  const deletes: string[] = [];
  const faults: LocalSftpFaults = {};

  let currentHost = makeHostKey(options.hostKeyType ?? "ed25519");
  const activeSockets = new Set<net.Socket>();
  const activeClients = new Set<Connection>();

  const buildServer = (hostPem: string) => new Server(
    { hostKeys: [hostPem], ...(options.algorithms ? { algorithms: options.algorithms } : {}) },
    (client) => {
      activeClients.add(client);
      client.on("error", () => {});
      client.on("close", () => activeClients.delete(client));
      client.on("authentication", (ctx) => {
        if (ctx.method === "none") return ctx.reject(options.keyboardInteractiveOnly ? ["keyboard-interactive"] : ["password", "publickey", "keyboard-interactive"]);
        authAttempts.push({
          method: ctx.method,
          username: ctx.username,
          ...(ctx.method === "password" ? { password: ctx.password } : {}),
        });
        if (ctx.username !== username) return ctx.reject();
        if (ctx.method === "password" && !options.keyboardInteractiveOnly && ctx.password === password) {
          return ctx.accept();
        }
        if (ctx.method === "keyboard-interactive") {
          ctx.prompt([{ prompt: "Password: ", echo: false }], (answers) => {
            if (answers[0] === password) ctx.accept();
            else ctx.reject();
          });
          return;
        }
        if (ctx.method === "publickey") {
          const match = allowedKeys.find((allowed) => allowed.length === ctx.key.data.length && crypto.timingSafeEqual(allowed, ctx.key.data));
          if (!match) return ctx.reject();
          if (!ctx.signature || !ctx.blob) return ctx.accept();
          // ssh2 verifies signature format when we pass the public key blob via parseKey.
          const key = utils.parseKey(ctx.key.data);
          if (key instanceof Error || Array.isArray(key)) return ctx.reject();
          if (key.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) return ctx.accept();
          return ctx.reject();
        }
        ctx.reject();
      });

      client.on("ready", () => {
        client.on("session", (accept) => {
          const session = accept();
          session.on("sftp", (acceptSftp) => {
            const sftp = acceptSftp();
            const handles = new Map<string, { kind: "dir"; dir: string; index: number; sentDotBatch?: boolean; entries: Array<{ filename: string; longname: string; attrs: { mode: number; uid: number; gid: number; size: number; atime: number; mtime: number } }> } | { kind: "file"; path: string }>();
            let nextHandle = 1;

            const newHandle = () => Buffer.from(String(nextHandle++));

            sftp.on("OPENDIR", (reqid, dirPath) => {
              if (faults.hangOnList) return; // intentionally never reply
              if (faults.disconnectOnList) {
                for (const s of activeSockets) s.allowHalfOpen = true;
                (client as unknown as { _protocol: { disconnect(reason: number): void } })._protocol.disconnect(2);
                return;
              }
              if (faults.echoOnOpenError) return sftp.status(reqid, STATUS_FAILURE, faults.echoOnOpenError);
              const clean = dirPath.replace(/\/+$/, "") || "/";
              if (!folders.has(clean)) return sftp.status(reqid, STATUS_NO_SUCH_FILE);
              const prefix = clean === "/" ? "/" : `${clean}/`;
              const entries: Array<{ filename: string; longname: string; attrs: { mode: number; uid: number; gid: number; size: number; atime: number; mtime: number } }> = [];
              for (const [filePath, buf] of files) {
                if (filePath.startsWith(prefix) && !filePath.slice(prefix.length).includes("/")) {
                  const filename = filePath.slice(prefix.length);
                  entries.push({
                    filename,
                    longname: `-rw-r--r-- 1 ${username} ${username} ${buf.length} Dec 21 15:00 ${filename}`,
                    attrs: { mode: faults.omitPermissions ? 0 : 0o100644, uid: 1000, gid: 1000, size: buf.length, atime: 1797865200, mtime: 1797865200 },
                  });
                }
              }
              const extra = faults.extraDirEntries ?? 0;
              for (let i = 0; i < extra; i += 1) {
                const filename = `extra-${String(i).padStart(5, "0")}.edi`;
                entries.push({
                  filename,
                  longname: `-rw-r--r-- 1 ${username} ${username} 10 Dec 21 15:00 ${filename}`,
                  attrs: { mode: faults.omitPermissions ? 0 : 0o100644, uid: 1000, gid: 1000, size: 10, atime: 1797865200, mtime: 1797865200 },
                });
              }
              const id = newHandle();
              handles.set(id.toString(), { kind: "dir", dir: clean, index: 0, sentDotBatch: false, entries });
              sftp.handle(reqid, id);
            });

            sftp.on("READDIR", (reqid, handle) => {
              const h = handles.get(handle.toString());
              if (!h || h.kind !== "dir") return sftp.status(reqid, STATUS_EOF);
              if (faults.dotBatchFirst && !h.sentDotBatch) {
                h.sentDotBatch = true;
                return sftp.name(reqid, [
                  { filename: ".", longname: "drwxr-xr-x 2 a a 0 Dec 21 15:00 .", attrs: { mode: 0o040755, uid: 1000, gid: 1000, size: 0, atime: 1797865200, mtime: 1797865200 } },
                  { filename: "..", longname: "drwxr-xr-x 2 a a 0 Dec 21 15:00 ..", attrs: { mode: 0o040755, uid: 1000, gid: 1000, size: 0, atime: 1797865200, mtime: 1797865200 } },
                ]);
              }
              if (h.index >= h.entries.length) return sftp.status(reqid, STATUS_EOF);
              const slice = h.entries.slice(h.index, h.index + 50);
              h.index += slice.length;
              sftp.name(reqid, slice);
            });

            const statPath = (reqid: number, target: string) => {
              const clean = target.replace(/\/+$/, "") || "/";
              const buf = files.get(target) ?? files.get(clean);
              if (buf) {
                if (faults.omitFileSize) return sftp.status(reqid, STATUS_FAILURE);
                if (faults.omitStatSizeAttr) return sftp.attrs(reqid, { mode: 0o100644, uid: 1000, gid: 1000, atime: 1797865200, mtime: 1797865200 } as never);
                return sftp.attrs(reqid, { mode: 0o100644, uid: 1000, gid: 1000, size: buf.length, atime: 1797865200, mtime: 1797865200 });
              }
              if (folders.has(clean)) {
                return sftp.attrs(reqid, { mode: 0o040755, uid: 1000, gid: 1000, size: 0, atime: 1797865200, mtime: 1797865200 });
              }
              sftp.status(reqid, STATUS_NO_SUCH_FILE);
            };
            sftp.on("STAT", statPath);
            sftp.on("LSTAT", statPath);

            sftp.on("FSTAT", (reqid, handle) => {
              if (faults.omitFileSize) return sftp.status(reqid, STATUS_FAILURE);
              const h = handles.get(handle.toString());
              if (!h || h.kind !== "file") return sftp.status(reqid, STATUS_NO_SUCH_FILE);
              const buf = files.get(h.path);
              if (!buf) return sftp.status(reqid, STATUS_NO_SUCH_FILE);
              sftp.attrs(reqid, { mode: 0o100644, uid: 1000, gid: 1000, size: buf.length, atime: 1797865200, mtime: 1797865200 });
            });

            sftp.on("OPEN", (reqid, filePath, flags) => {
              if (faults.echoOnOpenError) return sftp.status(reqid, STATUS_FAILURE, faults.echoOnOpenError);
              const isWrite = (flags & 0x02) !== 0;
              const isExcl = (flags & 0x20) !== 0;
              if (isWrite) {
                if (isExcl && files.has(filePath)) return sftp.status(reqid, STATUS_FAILURE);
                const dir = filePath.slice(0, filePath.lastIndexOf("/")) || "/";
                if (!folders.has(dir)) return sftp.status(reqid, STATUS_NO_SUCH_FILE);
                writes.push(filePath);
                files.set(filePath, Buffer.alloc(0));
              } else if (!files.has(filePath)) {
                return sftp.status(reqid, STATUS_NO_SUCH_FILE);
              }
              const id = newHandle();
              handles.set(id.toString(), { kind: "file", path: filePath });
              sftp.handle(reqid, id);
            });

            sftp.on("READ", (reqid, handle, offset, len) => {
              const h = handles.get(handle.toString());
              const buf = h && h.kind === "file" ? files.get(h.path) : undefined;
              if (!buf) return sftp.status(reqid, STATUS_NO_SUCH_FILE);
              const limit = faults.truncateReadAfterBytes != null ? Math.min(buf.length, faults.truncateReadAfterBytes) : buf.length;
              if (offset >= limit) return sftp.status(reqid, STATUS_EOF);
              if (faults.trickleReadDelayMs) {
                setTimeout(() => {
                  try { sftp.data(reqid, buf.subarray(offset, offset + 1)); } catch { /* closed */ }
                }, faults.trickleReadDelayMs);
                return;
              }
              sftp.data(reqid, buf.subarray(offset, Math.min(limit, offset + len)));
            });

            sftp.on("WRITE", (reqid, handle, offset, data) => {
              const h = handles.get(handle.toString());
              if (!h || h.kind !== "file") return sftp.status(reqid, STATUS_FAILURE);
              const prev = files.get(h.path) ?? Buffer.alloc(0);
              const combined = Buffer.alloc(Math.max(prev.length, offset + data.length));
              prev.copy(combined);
              data.copy(combined, offset);
              const stored = faults.truncateWriteToBytes != null ? combined.subarray(0, faults.truncateWriteToBytes) : combined;
              files.set(h.path, Buffer.from(stored));
              sftp.status(reqid, STATUS_OK);
            });

            sftp.on("RENAME", (reqid, from, to) => {
              if (faults.failSettle && from.startsWith("/outbox/")) return sftp.status(reqid, STATUS_FAILURE);
              if (faults.dropOnRename === "before") {
                client.end();
                return;
              }
              if (!files.has(from) || files.has(to)) return sftp.status(reqid, STATUS_FAILURE);
              files.set(to, files.get(from)!);
              files.delete(from);
              if (faults.dropOnRename === "after") {
                client.end();
                return;
              }
              sftp.status(reqid, STATUS_OK);
            });

            sftp.on("REMOVE", (reqid, filePath) => {
              deletes.push(filePath);
              if (!files.delete(filePath)) return sftp.status(reqid, STATUS_NO_SUCH_FILE);
              sftp.status(reqid, STATUS_OK);
            });

            sftp.on("CLOSE", (reqid, handle) => {
              handles.delete(handle.toString());
              sftp.status(reqid, STATUS_OK);
            });
          });
        });
      });
    },
  );

  let sshServer = buildServer(currentHost.privatePem);
  sshServer.on("connection", (_client, _info) => {});
  const trackSockets = (srv: Server) => {
    const raw = srv as unknown as { _srv?: net.Server };
    raw._srv?.on("connection", (socket) => {
      socket.setNoDelay(true);
      activeSockets.add(socket);
      socket.on("close", () => activeSockets.delete(socket));
    });
  };
  trackSockets(sshServer);

  const port = await new Promise<number>((resolve, reject) => {
    sshServer.once("error", reject);
    sshServer.listen(0, "127.0.0.1", () => {
      const addr = sshServer.address();
      if (!addr || typeof addr === "string") return reject(new Error("Could not bind local SFTP port."));
      resolve(addr.port);
    });
  });

  const stopCurrent = async () => {
    for (const c of activeClients) { try { c.end(); } catch { /* ignore */ } }
    for (const s of activeSockets) { try { s.destroy(); } catch { /* ignore */ } }
    activeClients.clear();
    activeSockets.clear();
    await new Promise<void>((resolve) => sshServer.close(() => resolve()));
  };

  const api: LocalSftpServer = {
    port,
    get fingerprint() { return currentHost.fingerprint; },
    get hostKeyType() { return currentHost.keyType; },
    files,
    folders,
    authAttempts,
    writes,
    deletes,
    faults,
    async rotateHostKey(type = "ed25519") {
      await stopCurrent();
      currentHost = makeHostKey(type);
      sshServer = buildServer(currentHost.privatePem);
      trackSockets(sshServer);
      await new Promise<void>((resolve, reject) => {
        sshServer.once("error", reject);
        sshServer.listen(port, "127.0.0.1", () => resolve());
      });
      return currentHost.fingerprint;
    },
    close: stopCurrent,
  };
  return api;
}
