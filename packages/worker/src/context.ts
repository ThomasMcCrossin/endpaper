// What every tenant service receives. Built once per request by the Durable Object, and by
// test/support/tenant.ts in tests.
import type { Role } from "@endpaper/admin";
import type { EmailProvider, EmailProviderConfig } from "@endpaper/contracts";
import type { SftpConnect } from "@endpaper/edi";
import type { SnapshotStore } from "./backup.ts";
import type { BackupArchive } from "./backup-storage.ts";
import type { Sql } from "./db/sql.ts";

export interface SftpIdentity {
  tenant_id: string;
  partner_id: string;
  /** The partner's stored credential (password or private key), already unsealed. */
  credential: string;
  /** Optional passphrase for an encrypted private key, already unsealed. */
  passphrase?: string;
  /** True when the owner enabled legacy SSH algorithms for this supplier. */
  allow_legacy_ciphers?: boolean;
}

/** Who is making a request. The owner key acts as `OWNER`; everyone else is a row in `staff`. */
export interface Actor {
  readonly id: string;
  readonly name: string;
  readonly role: Role;
  /** A trusted till with nobody picked: it may read and send sales, and nothing that needs a person. */
  readonly unpicked?: boolean;
  /** Picked on a till without a PIN, so not trusted to approve. */
  readonly unproven?: boolean;
}
export const OWNER: Actor = { id: "owner", name: "Owner", role: "owner" };

export interface TenantContext {
  readonly tenant_id: string;
  /** Null when nobody is signed in: the alarm, the public shop and the operator API. */
  readonly actor: Actor | null;
  /** Looks the actor up again: access may have been taken away while a request was still arriving. */
  readonly current?: () => Actor | null;
  /** Someone approving this request with their PIN on a trusted till, looked up when called. */
  readonly approver?: () => Actor;
  /** A sale rung under a name picked while the till could not check its PIN. */
  readonly withoutPin?: boolean;
  /** Set when the request came from a trusted till. */
  readonly device?: { readonly id: string; readonly name: string };
  readonly sql: Sql;
  now(): Date;
  /** A unique id that sorts by creation time, e.g. `po_0mbx...`. */
  id(prefix: string): string;
  /** Names of long jobs running in this object now. In memory only, so a restart clears it. */
  readonly running: Set<string>;
  /** Seals credentials. Null when the deployment has no key, and then none can be stored. */
  readonly vault: Vault | null;
  /** Opens SFTP sessions for one partner. Null when this deployment has no SFTP connector. */
  readonly sftp: ((identity: SftpIdentity) => SftpConnect) | null;
  /** Outgoing HTTP. Tests replace it, so no test uses the network. */
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Builds the sender for the store's email settings. Null when this deployment has none for that kind. */
  readonly email: (config: EmailProviderConfig) => EmailProvider | null;
  /** Takes the scheduled backups via a custom subclass hook. Null when none is overridden. */
  readonly snapshots: SnapshotStore | null;
  /** Configured backup storage (such as Cloudflare R2). Null when none is bound or when a custom hook is used. */
  readonly backups: BackupArchive | null;
}

export interface Vault {
  seal(name: string, plaintext: string): Promise<{ iv: Uint8Array; ciphertext: Uint8Array }>;
  open(name: string, sealed: { iv: Uint8Array; ciphertext: Uint8Array }): Promise<string>;
}

export const nowIso = (ctx: TenantContext): string => ctx.now().toISOString();

let last = 0;
/** Time-ordered ids: milliseconds, bumped so ids made in one millisecond still sort, then random. */
export function timeOrderedId(prefix: string, at: number): string {
  last = Math.max(at, last + 1);
  const random = crypto.getRandomValues(new Uint8Array(10));
  return `${prefix}_${last.toString(36).padStart(9, "0")}${[...random].map((b) => (b % 36).toString(36)).join("")}`;
}
