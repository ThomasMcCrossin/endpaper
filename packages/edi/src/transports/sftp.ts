// SFTP mailbox transport. The connector owns credentials and the network; this file owns the rules.
//
// `SftpConnect` opens one authenticated session. During the SSH handshake it must call
// `connection.verifyHost` with the server's OpenSSH `SHA256:<base64>` host key fingerprint BEFORE
// authenticating. A session is refused, and closed, when `verifyHost` was never called or returned
// false, so no file operation runs against an unverified host.

import { MAX_X12_BYTES } from "../x12.ts";
import { assertOutbound, payloadBytes } from "./outbound.ts";
import {
  type EdiPutInput, type EdiPutResult, type EdiSettleInput, type EdiTransport, type EdiTransportCapabilities, type EdiTransportObject,
  NotSentError,
} from "./types.ts";

export interface SftpEntry {
  filename: string;
  byte_length: number;
  modified_at: string;
  type: "file" | "directory" | "other";
}

/** One open SFTP session. The connector authenticates; it holds no credentials in this module. */
export interface SftpClient {
  list(directory: string, onTruncated?: (reason: string) => void): Promise<SftpEntry[]>;
  read(path: string): Promise<Uint8Array>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  exists(path: string): Promise<boolean>;
  /** Must fail when `to` exists, as SFTP v3 rename does. Do not use the overwriting POSIX extension. */
  rename(from: string, to: string): Promise<void>;
  /** Read-only check that a configured folder exists and is accessible. Sends and deletes nothing. */
  checkFolder?(directory: string, mode: "read" | "stat"): Promise<void>;
  close(): Promise<void>;
}

export interface SftpConnection {
  host: string;
  port: number;
  username: string;
  /** Compare the server's `SHA256:<base64>` fingerprint to `knownHostFingerprint`; call before auth. */
  verifyHost(fingerprint: string, keyType?: string | null): boolean;
}

export type SftpConnect = (connection: SftpConnection) => Promise<SftpClient>;

export interface SftpFolders {
  inbound: string;
  outbound: string;
  archive: string;
  rejected?: string;
}

export interface SftpEdiTransportConfig {
  host: string;
  port?: number; // 22
  username: string;
  folders: SftpFolders;
  filenamePrefix?: string;
  knownHostFingerprint: string;
  capabilities: EdiTransportCapabilities;
  name?: string; // "sftp"
  now?: () => Date;
}

export const SEND_STOPPED = "The send was stopped before the partner could see the file.";

const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}=?$/;

function stripPadding(fingerprint: string): string {
  return fingerprint.replace(/=+$/, "");
}

function safeFilename(name: string): boolean {
  return /^[\x20-\x7e]{1,200}$/.test(name) && !name.startsWith(".") && !name.includes("/") && !name.includes("\\");
}

function deliverableName(name: string): boolean {
  return safeFilename(name) && !name.endsWith(".partial");
}

/** Why a regular file is left in the inbox, or null for one that is collected or is unfinished or hidden. */
function skipReason(name: string): string | null {
  if (deliverableName(name) || name.startsWith(".") || name.endsWith(".partial")) return null;
  const problem = name.length > 200 ? "is longer than 200 characters" : "has characters that cannot be collected, such as accents or a backslash";
  return `Its name ${problem}. Ask the partner to send it again under a shorter, plain name using letters, digits, '-', '_' and '.'.`;
}

function joinPath(directory: string, name: string): string {
  return `${directory.replace(/\/+$/, "")}/${name}`;
}

function validateFolder(folder: string, label: string): void {
  if (typeof folder !== "string" || folder.length === 0) throw new Error(`SFTP ${label} folder must be non-empty.`);
  if (/[\x00-\x1f\x7f]/.test(folder)) throw new Error(`SFTP ${label} folder contains a control character.`);
  // One spelling per folder, so the check that folders differ cannot be passed by an alias.
  if (folder.includes("\\") || folder.includes("//") || folder.split("/").some((part) => part === "." || part === "..")) {
    throw new Error(`SFTP ${label} folder must not contain '\\', '//', or a '.' or '..' segment.`);
  }
}

async function closeQuietly(client: SftpClient): Promise<void> {
  try { await client.close(); } catch { /* a close failure must not mask the result or error */ }
}

export class SftpEdiTransport implements EdiTransport {
  readonly name: string;
  readonly capabilities: EdiTransportCapabilities;

  private readonly connect: SftpConnect;
  private readonly host: string;
  private readonly port: number;
  private readonly username: string;
  private readonly folders: SftpFolders;
  private readonly prefix: string;
  private readonly knownHostFingerprint: string;
  private readonly clock: () => Date;

  constructor(config: SftpEdiTransportConfig, connect: SftpConnect) {
    if (typeof config.host !== "string" || config.host.trim() === "") throw new Error("SFTP host must be non-empty.");
    if (typeof config.username !== "string" || config.username.trim() === "") throw new Error("SFTP username must be non-empty.");
    const port = config.port ?? 22;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("SFTP port must be an integer from 1 to 65535.");
    if (!FINGERPRINT.test(config.knownHostFingerprint)) {
      throw new Error("SFTP knownHostFingerprint must be an OpenSSH SHA256 fingerprint.");
    }
    const { inbound, outbound, archive, rejected } = config.folders;
    const named: Array<[string, string]> = [["inbound", inbound], ["outbound", outbound], ["archive", archive]];
    if (rejected !== undefined) named.push(["rejected", rejected]);
    const seen = new Set<string>();
    for (const [label, folder] of named) {
      validateFolder(folder, label);
      const key = folder.replace(/\/+$/, "");
      if (seen.has(key)) throw new Error(`SFTP ${label} folder must differ from the other folders.`);
      seen.add(key);
    }
    const prefix = config.filenamePrefix ?? "";
    if (!/^[A-Za-z0-9._-]*$/.test(prefix)) {
      throw new Error("SFTP filenamePrefix may contain only letters, digits, '.', '_' and '-'.");
    }
    if (prefix.startsWith(".")) throw new Error("SFTP filenamePrefix must not start with '.'.");

    this.connect = connect;
    this.host = config.host;
    this.port = port;
    this.username = config.username;
    this.folders = { inbound, outbound, archive, ...(rejected === undefined ? {} : { rejected }) };
    this.prefix = prefix;
    this.knownHostFingerprint = stripPadding(config.knownHostFingerprint);
    this.capabilities = config.capabilities;
    this.name = config.name ?? "sftp";
    this.clock = config.now ?? (() => new Date());
  }

  async list(skipped?: (filename: string, reason: string) => void): Promise<EdiTransportObject[]> {
    const entries = await this.session((client) => client.list(
      this.folders.inbound,
      (reason) => skipped?.(this.folders.inbound, reason),
    ));
    for (const entry of entries) {
      if (entry.type === "file") {
        const reason = skipReason(entry.filename);
        if (reason) skipped?.(entry.filename, reason);
      } else if (entry.type === "other" && !entry.filename.startsWith(".") && !entry.filename.endsWith(".partial")) {
        skipped?.(entry.filename, "This entry is not a regular file (or its type could not be determined), so it was skipped.");
      }
    }
    return entries
      .filter((entry) => entry.type === "file" && deliverableName(entry.filename))
      .sort((a, b) => {
        if (a.modified_at !== b.modified_at) return a.modified_at < b.modified_at ? -1 : 1;
        if (a.filename !== b.filename) return a.filename < b.filename ? -1 : 1;
        return 0;
      })
      .map((entry) => ({
        id: `in:${entry.filename}`,
        filename: entry.filename,
        byte_length: entry.byte_length,
        received_at: entry.modified_at,
        direction: "inbound" as const,
      }));
  }

  async put(input: EdiPutInput): Promise<EdiPutResult> {
    // Only the rename shows the partner the file, so a failure before it means nothing was sent.
    let renaming = false;
    try {
      const bytes = payloadBytes(input.payload);
      assertOutbound(bytes, this.capabilities);
      const finalName = this.prefix && !input.filename.startsWith(this.prefix) ? this.prefix + input.filename : input.filename;
      if (!deliverableName(input.filename) || !deliverableName(finalName)) throw new Error(`Unsafe SFTP filename '${finalName}'.`);
      // Read the clock first: nothing may throw once the partner can see the file.
      const acceptedAt = this.now().toISOString();
      const dir = this.folders.outbound;
      const finalPath = joinPath(dir, finalName);
      // Unique per attempt, so two sends never share a half-written file. A failed send may leave its
      // .partial behind; the partner and list() both ignore it.
      const partialPath = `${finalPath}.${crypto.randomUUID()}.partial`;
      const stopIfTold = () => {
        if (input.mayGo?.() === false) throw new NotSentError(SEND_STOPPED);
      };
      await this.session(async (client) => {
        stopIfTold();
        if (await client.exists(finalPath)) throw new Error(`Outbound file '${finalName}' already exists.`);
        await client.write(partialPath, bytes);
        stopIfTold();
        renaming = true;
        await client.rename(partialPath, finalPath);
      });
      return {
        id: `out:${finalName}`,
        filename: finalName,
        byte_length: bytes.length,
        accepted_at: acceptedAt,
      };
    } catch (error) {
      if (renaming || error instanceof NotSentError) throw error;
      const wrapped = new NotSentError(error instanceof Error ? error.message : String(error));
      if ((error as { timedOut?: boolean } | null)?.timedOut) {
        (wrapped as NotSentError & { timedOut?: boolean }).timedOut = true;
      }
      throw wrapped;
    }
  }

  async get(id: string): Promise<Uint8Array> {
    const filename = inboundFilename(id);
    const tooLarge = `Inbound file '${filename}' exceeds ${MAX_X12_BYTES} bytes.`;
    const bytes = await this.session(async (client) => {
      // Ask the size first, so an oversized file is never read into memory.
      const listed = (await client.list(this.folders.inbound)).find((entry) => entry.filename === filename);
      if (listed && listed.byte_length > MAX_X12_BYTES) throw new Error(tooLarge);
      return client.read(joinPath(this.folders.inbound, filename));
    });
    // A server can understate the size, and a file can grow.
    if (bytes.length > MAX_X12_BYTES) throw new Error(tooLarge);
    return new Uint8Array(bytes);
  }

  async settle(id: string, input: EdiSettleInput): Promise<void> {
    const filename = inboundFilename(id);
    const destination = input.outcome === "rejected"
      ? (this.folders.rejected ?? this.folders.archive)
      : this.folders.archive;
    await this.session(async (client) => {
      const source = joinPath(this.folders.inbound, filename);
      if (!(await client.exists(source))) throw new Error(`Inbound file '${filename}' is already settled or unknown.`);
      let target = joinPath(destination, filename);
      if (await client.exists(target)) {
        target = "";
        for (let index = 1; index <= 99; index += 1) {
          const candidate = joinPath(destination, `${filename}.${index}`);
          if (!(await client.exists(candidate))) { target = candidate; break; }
        }
        if (!target) throw new Error(`No free archive name for '${filename}' up to .99.`);
      }
      // If another process takes the target first, the rename fails and the file stays in the inbox.
      // SFTP stores no settlement note; input.note is accepted and dropped.
      await client.rename(source, target);
    });
  }

  private now(): Date {
    const value = this.clock();
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
      throw new Error("Configured now() must return a valid Date.");
    }
    return value;
  }

  private async session<T>(operation: (client: SftpClient) => Promise<T>): Promise<T> {
    const verification = { called: false, ok: true };
    const connection: SftpConnection = {
      host: this.host,
      port: this.port,
      username: this.username,
      verifyHost: (fingerprint: string) => {
        verification.called = true;
        const matches = stripPadding(fingerprint) === this.knownHostFingerprint;
        if (!matches) verification.ok = false;
        return matches;
      },
    };
    const client = await this.connect(connection);
    if (!verification.called) {
      await closeQuietly(client);
      throw new Error("SFTP connector did not verify the host fingerprint before authenticating.");
    }
    if (!verification.ok) {
      await closeQuietly(client);
      throw new Error("SFTP host fingerprint does not match knownHostFingerprint.");
    }
    try {
      return await operation(client);
    } finally {
      await closeQuietly(client);
    }
  }
}

function inboundFilename(id: string): string {
  if (!id.startsWith("in:")) throw new Error(`Not an inbound SFTP id: '${id}'.`);
  const filename = id.slice(3);
  if (!deliverableName(filename)) throw new Error(`Unsafe SFTP filename '${filename}'.`);
  return filename;
}
