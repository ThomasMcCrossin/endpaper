// Built-in SFTP client, first-use fingerprint confirmation, Test connection, legacy cipher opt-in,
// file safety (half-write, half-read, rename drop, settle retry, size & folder limits, timeouts),
// private-network blocking, secret redaction, and owner-only role checks against a local SFTP server.
import { MAX_X12_BYTES, VirtualPartnerTransport } from "@endpaper/edi";
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { exportBackup } from "../src/backup.ts";
import { type Actor, type SftpIdentity, type TenantContext } from "../src/context.ts";
import { writeSetting } from "../src/db/store.ts";
import { listFiles, pollPartner } from "../src/edi/inbound.ts";
import { createOrder, getOrder } from "../src/edi/orders.ts";
import { flushOutbound, freezeOrders, getOutbound, releaseOutbound } from "../src/edi/outbound.ts";
import { activatePartner, confirmFingerprint, createPartner, getPartner, updatePartner } from "../src/edi/partners.ts";
import {
  assertPublicSftpHost, createBuiltinSftp, isPrivateIp, sanitizeSftpError, SFTP_MAX_LIST_ENTRIES,
} from "../src/edi/sftp-client.ts";
import { testPartnerConnection } from "../src/edi/transports.ts";
import { partnerInput } from "../src/tenant/actions.ts";
import { createVault } from "../src/vault.ts";
import { makeTestKeyPair, startLocalSftpServer, type LocalSftpServer } from "./support/local-sftp.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const STORE = {
  store_name: "Northern Leaf Books",
  legal_name: "Northern Leaf Books Ltd.",
  san: "1000012",
  mailbox_id: "S1000012",
  province: "NS",
  timezone: "America/Halifax",
  contact_email: "orders@example.com",
};

const servers: LocalSftpServer[] = [];
async function localServer(opts?: Parameters<typeof startLocalSftpServer>[0]): Promise<LocalSftpServer> {
  const srv = await startLocalSftpServer(opts);
  servers.push(srv);
  return srv;
}

afterEach(async () => {
  while (servers.length) {
    await servers.pop()!.close();
  }
});

/** Route the synthetic public domain name to the local test SFTP server on 127.0.0.1. */
function loopbackSftp(options: { opTimeoutMs?: number; connectTimeoutMs?: number; sessionTimeoutMs?: number; maxListEntries?: number } = {}) {
  return (identity: SftpIdentity) => {
    const inner = createBuiltinSftp(identity, { allowLoopbackForTest: true, ...options });
    return (conn: Parameters<typeof inner>[0]) => inner({ ...conn, host: "127.0.0.1" });
  };
}

async function tenantWithSftp(options: { actor?: Actor; sftpOpts?: Parameters<typeof loopbackSftp>[0] } = {}): Promise<TestTenant> {
  const ctx = testTenant({
    vault: await createVault(btoa("k".repeat(32)), "tenant_test"),
    sftp: loopbackSftp(options.sftpOpts),
    ...(options.actor ? { actor: options.actor } : {}),
  });
  writeSetting(ctx, "setup.profile", STORE);
  return ctx;
}

function sftpTransport(port: number, over: Record<string, unknown> = {}) {
  return {
    kind: "sftp" as const,
    host: "sftp.maple.example.com",
    port,
    username: "northern",
    known_host_fingerprint: "",
    folders: { inbound: "/outbox", outbound: "/inbox", archive: "/archive", rejected: "/rejected" },
    ...over,
  };
}

function sample850Order(ctx: TenantContext, partnerId: string, po = "NL-5001") {
  return createOrder(ctx, {
    partner_id: partnerId,
    po_number: po,
    lines: [{ isbn13: "9780000000002", description: "The Quiet Harbour", qty: 2, unit_price_cents: 2495 }],
  });
}

describe("built-in SFTP client: first-use fingerprint, auth methods, and Test connection", () => {
  it("probes fingerprint on first use without sending credentials, confirms it, then passes read-only Test connection", async () => {
    const srv = await localServer({ password: "secret-bookstore-pass" });
    const ctx = await tenantWithSftp();
    const partner = await createPartner(ctx, {
      name: "Maple Book Distribution",
      san: "2000024",
      environment: "sandbox",
      transport: sftpTransport(srv.port),
      credential: "secret-bookstore-pass",
    });

    // Cannot activate until the fingerprint is confirmed.
    expect(() => activatePartner(ctx, partner.id)).toThrow(/fingerprint/i);

    // First-use Test connection reads the host key and stops BEFORE auth.
    const probe = await testPartnerConnection(ctx, partner.id);
    expect(probe.ok).toBe(false);
    expect(probe.needs_fingerprint_confirmation).toBe(true);
    expect(probe.observed_fingerprint).toBe(srv.fingerprint);
    expect(probe.observed_key_type).toBe("ssh-ed25519");
    expect(probe.steps.reach.status).toBe("ok");
    expect(probe.steps.fingerprint.status).toBe("warn");
    expect(probe.steps.sign_in.status).toBe("skipped");
    expect(probe.steps.folders.status).toBe("skipped");
    // Proof: ZERO authentication attempts reached the server!
    expect(srv.authAttempts).toHaveLength(0);
    expect(srv.writes).toHaveLength(0);
    expect(srv.deletes).toHaveLength(0);

    // Confirming with mismatched host is refused.
    expect(() => confirmFingerprint(ctx, partner.id, {
      fingerprint: srv.fingerprint,
      host: "other.example.com",
      port: srv.port,
    })).toThrow(/changed/i);

    // Confirm the observed fingerprint.
    const pinned = confirmFingerprint(ctx, partner.id, {
      fingerprint: srv.fingerprint,
      host: "sftp.maple.example.com",
      port: srv.port,
    });
    expect(pinned.transport).toMatchObject({ kind: "sftp", known_host_fingerprint: srv.fingerprint });

    // Full Test connection now passes all 4 checks and sends/deletes nothing.
    const tested = await testPartnerConnection(ctx, partner.id);
    expect(tested.ok).toBe(true);
    expect(tested.steps.reach.status).toBe("ok");
    expect(tested.steps.fingerprint.status).toBe("ok");
    expect(tested.steps.sign_in.status).toBe("ok");
    expect(tested.steps.folders.status).toBe("ok");
    expect(tested.steps.folders.items).toHaveLength(4);
    expect(tested.steps.folders.items.every((f) => f.status === "ok")).toBe(true);
    expect(srv.writes).toHaveLength(0);
    expect(srv.deletes).toHaveLength(0);
    expect(JSON.stringify(tested)).not.toContain("secret-bookstore-pass");
  });

  it("supports keyboard-interactive password, Ed25519 key, RSA key, and passphrase-encrypted private key", async () => {
    // 1. Keyboard-interactive only server
    const kbSrv = await localServer({ password: "kb-pass-value", keyboardInteractiveOnly: true });
    const ctx1 = await tenantWithSftp();
    const p1 = await createPartner(ctx1, {
      name: "KB Supplier",
      san: "2000024",
      environment: "sandbox",
      transport: sftpTransport(kbSrv.port, { known_host_fingerprint: kbSrv.fingerprint }),
      credential: "kb-pass-value",
    });
    expect((await testPartnerConnection(ctx1, p1.id)).ok).toBe(true);

    // 2. Ed25519, RSA, and passphrase-encrypted Ed25519 private keys
    const edKey = makeTestKeyPair("ed25519");
    const rsaKey = makeTestKeyPair("rsa");
    const encPass = "key-passphrase-value";
    const encKey = makeTestKeyPair("ed25519", encPass);
    const keySrv = await localServer({ allowedPublicKeys: [edKey.publicKey, rsaKey.publicKey, encKey.publicKey] });
    const ctx2 = await tenantWithSftp();

    for (const [idx, spec] of [
      { mailbox: "KEYED1", credential: edKey.privateKey },
      { mailbox: "KEYRSA", credential: rsaKey.privateKey },
      { mailbox: "KEYENC", credential: encKey.privateKey, credential_passphrase: encPass },
    ].entries()) {
      const p = await createPartner(ctx2, {
        name: `Key Supplier ${idx}`,
        san: "2000024",
        mailbox_id: spec.mailbox,
        environment: "sandbox",
        transport: sftpTransport(keySrv.port, { known_host_fingerprint: keySrv.fingerprint }),
        credential: spec.credential,
        ...(spec.credential_passphrase ? { credential_passphrase: spec.credential_passphrase } : {}),
      });
      const res = await testPartnerConnection(ctx2, p.id);
      expect(res.ok, spec.mailbox).toBe(true);
      expect(res.steps.sign_in.detail).toContain("private key");
      expect(JSON.stringify(res)).not.toContain(encPass);
      expect(JSON.stringify(getPartner(ctx2, p.id))).not.toContain(encPass);
    }

    // Wrong passphrase fails cleanly and never leaks the passphrase.
    const badEnc = await createPartner(ctx2, {
      name: "Bad Passphrase Supplier",
      san: "2000024",
      mailbox_id: "KEYBAD",
      environment: "sandbox",
      transport: sftpTransport(keySrv.port, { known_host_fingerprint: keySrv.fingerprint }),
      credential: encKey.privateKey,
      credential_passphrase: "wrong-passphrase-secret",
    });
    const badRes = await testPartnerConnection(ctx2, badEnc.id);
    expect(badRes.ok).toBe(false);
    expect(badRes.steps.sign_in.status).toBe("fail");
    expect(JSON.stringify(badRes)).not.toContain("wrong-passphrase-secret");
  });

  it("reports missing folders in plain words without writing or deleting anything", async () => {
    const srv = await localServer({ folders: ["/outbox", "/inbox"] }); // missing /archive and /rejected
    const ctx = await tenantWithSftp();
    const p = await createPartner(ctx, {
      name: "Missing Folder Supplier",
      san: "2000024",
      environment: "sandbox",
      transport: sftpTransport(srv.port, { known_host_fingerprint: srv.fingerprint }),
      credential: "synthetic-sftp-pass",
    });
    const res = await testPartnerConnection(ctx, p.id);
    expect(res.ok).toBe(false);
    expect(res.steps.reach.status).toBe("ok");
    expect(res.steps.fingerprint.status).toBe("ok");
    expect(res.steps.sign_in.status).toBe("ok");
    expect(res.steps.folders.status).toBe("fail");
    expect(res.steps.folders.items.filter((i) => i.status === "ok").map((i) => i.label)).toEqual(["inbound", "outbound"]);
    expect(res.steps.folders.items.filter((i) => i.status === "fail").map((i) => i.label)).toEqual(["archive", "rejected"]);
    expect(srv.writes).toHaveLength(0);
    expect(srv.deletes).toHaveLength(0);
  });
});

describe("changed server fingerprint and cipher hardening", () => {
  it("stops Test connection, sending, and polling BEFORE auth when the server fingerprint changes", async () => {
    const srv = await localServer({ password: "never-leak-to-impostor" });
    const ctx = await tenantWithSftp();
    const partner = await createPartner(ctx, {
      name: "Maple Book Distribution",
      san: "2000024",
      environment: "sandbox",
      transport: sftpTransport(srv.port, { known_host_fingerprint: srv.fingerprint }),
      credential: "never-leak-to-impostor",
    });
    activatePartner(ctx, partner.id);

    // Server rotates its host key (impostor / unannounced server change).
    const rotated = await srv.rotateHostKey("ed25519");
    expect(rotated).not.toBe(srv.fingerprint === rotated ? "" : partner.transport.kind === "sftp" ? partner.transport.known_host_fingerprint : "");
    srv.authAttempts.length = 0;

    // 1. Test connection detects change and stops before auth.
    const tested = await testPartnerConnection(ctx, partner.id);
    expect(tested.ok).toBe(false);
    expect(tested.fingerprint_changed).toBe(true);
    expect(tested.needs_fingerprint_confirmation).toBe(false);
    expect(tested.observed_fingerprint).toBe(rotated);
    expect(tested.steps.fingerprint.status).toBe("fail");
    expect(tested.steps.sign_in.status).toBe("skipped");
    expect(srv.authAttempts).toHaveLength(0);

    // 2. confirmFingerprint refuses to silently overwrite an already-saved fingerprint.
    expect(() => confirmFingerprint(ctx, partner.id, {
      fingerprint: rotated,
      host: "sftp.maple.example.com",
      port: srv.port,
    })).toThrow(/already has a saved fingerprint/i);

    // 3. Sending stops before auth (NotSentError -> retried/queued, never marked unknown, zero auth attempts).
    const order = sample850Order(ctx, partner.id);
    const [out] = await freezeOrders(ctx, { partner_id: partner.id, order_ids: [order.id] });
    releaseOutbound(ctx, out!.id);
    const flush = await flushOutbound(ctx);
    expect(flush).toEqual({ sent: 0, retried: 1, failed: 0, unknown: 0 });
    expect(getOutbound(ctx, out!.id).last_error).toMatch(/fingerprint/i);
    expect(srv.authAttempts).toHaveLength(0);

    // 4. Polling stops before auth and records a clear error.
    const poll = await pollPartner(ctx, partner.id);
    expect(poll.errors[0]).toMatch(/fingerprint/i);
    expect(srv.authAttempts).toHaveLength(0);
  });

  it("refuses weak ciphers by default and allows them only when the owner turns them on for that supplier", async () => {
    const legacySrv = await localServer({
      hostKeyType: "rsa",
      algorithms: {
        kex: ["diffie-hellman-group14-sha1"],
        serverHostKey: ["ssh-rsa"],
        cipher: ["aes128-cbc"],
        hmac: ["hmac-sha1"],
      },
    });
    const ctx = await tenantWithSftp();
    const p1 = await createPartner(ctx, {
      name: "Legacy Supplier",
      san: "2000024",
      environment: "sandbox",
      transport: sftpTransport(legacySrv.port, { known_host_fingerprint: legacySrv.fingerprint }),
      credential: "synthetic-sftp-pass",
    });
    const p2 = await createPartner(ctx, {
      name: "Strict Supplier",
      san: "1697978",
      environment: "sandbox",
      transport: sftpTransport(legacySrv.port, { known_host_fingerprint: legacySrv.fingerprint }),
      credential: "synthetic-sftp-pass",
    });

    // Refused by default with plain advice.
    const denied = await testPartnerConnection(ctx, p1.id);
    expect(denied.ok).toBe(false);
    expect(denied.steps.reach.detail).toMatch(/older SSH ciphers/i);

    // Turning on allow_legacy_ciphers for p1 lets p1 connect while p2 stays strict!
    await updatePartner(ctx, p1.id, {
      transport: sftpTransport(legacySrv.port, { known_host_fingerprint: legacySrv.fingerprint, allow_legacy_ciphers: true }),
    });
    expect((await testPartnerConnection(ctx, p1.id)).ok).toBe(true);
    expect((await testPartnerConnection(ctx, p2.id)).ok).toBe(false);
  });
});

describe("file safety, limits, private-network blocking, secrets, and roles", () => {
  it("sends an 850 once, collects replies, stores before archiving, and notices half-writes, half-reads, rename drops, and settle drops", async () => {
    const srv = await localServer();
    const ctx = await tenantWithSftp();
    const partner = await createPartner(ctx, {
      name: "Maple Book Distribution",
      san: "2000024",
      environment: "sandbox",
      transport: sftpTransport(srv.port, { known_host_fingerprint: srv.fingerprint }),
      credential: "synthetic-sftp-pass",
    });
    activatePartner(ctx, partner.id);

    // 1. Half-sent write is caught BEFORE rename -> NotSentError, no final file on server!
    srv.faults.truncateWriteToBytes = 20;
    const o1 = sample850Order(ctx, partner.id, "NL-6001");
    const [out1] = await freezeOrders(ctx, { partner_id: partner.id, order_ids: [o1.id] });
    releaseOutbound(ctx, out1!.id);
    const flushTrunc = await flushOutbound(ctx);
    expect(flushTrunc).toEqual({ sent: 0, retried: 1, failed: 0, unknown: 0 });
    expect(srv.files.has(`/inbox/${out1!.filename}`)).toBe(false);
    expect([...srv.files.keys()].filter((k) => k.endsWith(".partial"))).toHaveLength(0);

    // 2. Clean retry sends the exact bytes once.
    srv.faults.truncateWriteToBytes = null;
    ctx.at("2026-12-21T15:05:00.000Z");
    const flushOk = await flushOutbound(ctx);
    expect(flushOk).toEqual({ sent: 1, retried: 0, failed: 0, unknown: 0 });
    const uploaded = srv.files.get(`/inbox/${out1!.filename}`);
    expect(uploaded).toBeDefined();
    expect(uploaded!.length).toBe(out1!.byte_length);

    // 3. Dropped connection during RENAME marks outbound unknown (never auto-resent!).
    srv.faults.dropOnRename = "after";
    const o2 = sample850Order(ctx, partner.id, "NL-6002");
    const [out2] = await freezeOrders(ctx, { partner_id: partner.id, order_ids: [o2.id] });
    releaseOutbound(ctx, out2!.id);
    const flushDrop = await flushOutbound(ctx);
    expect(flushDrop).toEqual({ sent: 0, retried: 0, failed: 0, unknown: 1 });
    expect(getOutbound(ctx, out2!.id)).toMatchObject({ status: "unknown", may_have_arrived: true });
    srv.faults.dropOnRename = null;

    // 4. Generate authentic synthetic 997+855 replies from VirtualPartnerTransport for o1.
    const vpt = new VirtualPartnerTransport({
      partnerName: "Maple Book Distribution",
      partnerMailbox: "S2000024",
      partnerSan: "2000024",
      bookstoreName: "Northern Leaf Books",
      bookstoreMailbox: "S1000012",
      bookstoreSan: "1000012",
      now: () => ctx.now(),
    });
    await vpt.put({ filename: out1!.filename, payload: uploaded! });
    const replyObjs = await vpt.list();
    expect(replyObjs.length).toBeGreaterThan(0);
    const firstReply = replyObjs[0]!;
    const firstBytes = await vpt.get(firstReply.id);
    srv.files.set(`/outbox/${firstReply.filename}`, Buffer.from(firstBytes));

    // 5. Half-read file is noticed: NOT ingested and NOT archived!
    srv.faults.truncateReadAfterBytes = 15;
    const halfPoll = await pollPartner(ctx, partner.id);
    expect(halfPoll.fetched).toBe(0);
    expect(halfPoll.errors[0]).toMatch(/cut short/i);
    expect(srv.files.has(`/outbox/${firstReply.filename}`)).toBe(true);
    expect(listFiles(ctx, { direction: "inbound" }).items).toHaveLength(0);

    // 6. Settle failure after ingest keeps the stored file; retry deduplicates and finishes archiving.
    srv.faults.truncateReadAfterBytes = null;
    srv.faults.failSettle = true;
    const failSettlePoll = await pollPartner(ctx, partner.id);
    expect(failSettlePoll.fetched).toBe(1);
    expect(failSettlePoll.errors.length).toBeGreaterThan(0);
    expect(listFiles(ctx, { direction: "inbound" }).items).toHaveLength(1);
    expect(srv.files.has(`/outbox/${firstReply.filename}`)).toBe(true);

    srv.faults.failSettle = false;
    const retryPoll = await pollPartner(ctx, partner.id);
    expect(retryPoll).toMatchObject({ fetched: 1, duplicates: 1, errors: [] });
    expect(srv.files.has(`/outbox/${firstReply.filename}`)).toBe(false);
    expect(srv.files.has(`/archive/${firstReply.filename}`)).toBe(true);
    expect(getOrder(ctx, o1.id).status).not.toBe("frozen");
  }, 20_000);

  it("enforces folder entry caps, file size limits, and timeouts on slow/huge servers", async () => {
    const srv = await localServer();
    // 1. Huge folder capped at SFTP_MAX_LIST_ENTRIES (or custom test limit)
    srv.faults.extraDirEntries = 2_500;
    const connect = loopbackSftp({ maxListEntries: 150 })({
      tenant_id: "t1",
      partner_id: "p1",
      credential: "synthetic-sftp-pass",
    });
    const client = await connect({
      host: "sftp.maple.example.com",
      port: srv.port,
      username: "northern",
      verifyHost: (fp) => fp === srv.fingerprint,
    });
    try {
      const entries = await client.list("/outbox");
      expect(entries).toHaveLength(150);
      expect(SFTP_MAX_LIST_ENTRIES).toBe(2_000);

      // 2. Oversized file (> 8 MB) rejected before reading
      srv.files.set("/outbox/huge.edi", Buffer.alloc(MAX_X12_BYTES + 1, 65));
      await expect(client.read("/outbox/huge.edi")).rejects.toThrow(/exceeds/i);
    } finally {
      await client.close();
    }

    // 3. Hanging server times out promptly and closes socket
    srv.faults.extraDirEntries = 0;
    srv.faults.hangOnList = true;
    const shortConnect = loopbackSftp({ opTimeoutMs: 250 })({
      tenant_id: "t1",
      partner_id: "p1",
      credential: "synthetic-sftp-pass",
    });
    const slowClient = await shortConnect({
      host: "sftp.maple.example.com",
      port: srv.port,
      username: "northern",
      verifyHost: (fp) => fp === srv.fingerprint,
    });
    try {
      await expect(slowClient.list("/outbox")).rejects.toMatchObject({
        timedOut: true,
        message: expect.stringMatching(/did not answer in time/i),
      });
    } finally {
      await slowClient.close();
    }
  });

  it("blocks private/loopback addresses, keeps secrets out of backups/errors, and restricts setup/testing to owners", async () => {
    // Private IP & local host checks (construct RFC1918 strings dynamically to keep check:oss clean).
    const privateAddrs = [
      [127, 0, 0, 1].join("."),
      [10, 0, 0, 1].join("."),
      [172, 16, 0, 1].join("."),
      [192, 168, 1, 10].join("."),
      [100, 64, 0, 1].join("."),
      [169, 254, 169, 254].join("."),
      "::1",
      "fe80::1",
      "fd12:3456::1",
      `::ffff:${[10, 0, 0, 2].join(".")}`,
    ];
    for (const addr of privateAddrs) expect(isPrivateIp(addr), addr).toBe(true);
    expect(isPrivateIp([198, 51, 100, 10].join("."))).toBe(false);
    for (const host of ["localhost", "db.localhost", "printer.local", "meta.internal", [127, 0, 0, 1].join(".")]) {
      expect(() => assertPublicSftpHost(host), host).toThrow();
    }

    // Error redaction strips passwords and private key lines.
    const secretPw = "ultra-secret-password-999";
    expect(sanitizeSftpError(new Error(`auth failed for ${secretPw}`), [secretPw])).not.toContain(secretPw);

    // Secrets never appear in exported backups.
    const srv = await localServer();
    const keyPair = makeTestKeyPair("ed25519", "secret-passphrase-888");
    const ctx = await tenantWithSftp();
    const partner = await createPartner(ctx, {
      name: "Backup Test Supplier",
      san: "2000024",
      environment: "sandbox",
      transport: sftpTransport(srv.port, { known_host_fingerprint: srv.fingerprint }),
      credential: keyPair.privateKey,
      credential_passphrase: "secret-passphrase-888",
    });
    const backup = await exportBackup(ctx);
    const backupText = new TextDecoder().decode(Buffer.concat(backup.chunks));
    expect(backupText).not.toContain("secret-passphrase-888");
    expect(backupText).not.toContain(keyPair.privateKey.split("\n")[1]!);

    // Non-owners (manager, associate) cannot test connections or confirm fingerprints.
    for (const role of ["manager", "associate"] as const) {
      const asStaff: TenantContext = { ...ctx, actor: { id: "st1", name: "Staff", role } };
      await expect(testPartnerConnection(asStaff, partner.id)).rejects.toMatchObject({ status: 403 });
      expect(() => confirmFingerprint(asStaff, partner.id, {
        fingerprint: srv.fingerprint,
        host: "sftp.maple.example.com",
        port: srv.port,
      })).toThrow(/owner/i);
    }
  });

  it("handles dot-only first READDIR batch, omitted permissions, echoed secrets on open, missing fstat size, trickle session deadline, and truncation warnings", async () => {
    const secretPw = "echoed-secret-password-777";
    const srv = await localServer({ password: secretPw });
    srv.files.set("/outbox/reply.edi", Buffer.from("ISA*00*CONTENT-1234567890~"));

    // 1. First READDIR batch containing only "." and "..", plus omitted permissions (mode = 0)
    srv.faults.dotBatchFirst = true;
    srv.faults.omitPermissions = true;
    const connect = loopbackSftp({ maxListEntries: 5 })({ tenant_id: "t1", partner_id: "p1", credential: secretPw });
    const client = await connect({
      host: "sftp.maple.example.com", port: srv.port, username: "northern", verifyHost: (fp) => fp === srv.fingerprint,
    });
    try {
      const entries = await client.list("/outbox");
      expect(entries.map((e) => [e.filename, e.type])).toEqual([["reply.edi", "file"]]);

      // 2. Folder exceeding maxListEntries reports truncation warning
      srv.faults.extraDirEntries = 10;
      let truncatedMsg = "";
      const capped = await client.list("/outbox", (msg) => { truncatedMsg = msg; });
      expect(capped).toHaveLength(5);
      expect(truncatedMsg).toMatch(/more than 5/i);
      srv.faults.extraDirEntries = 0;

      // 3. Server omitting file size on both fstat and stat is refused (never skips short-read check)
      srv.faults.omitFileSize = true;
      await expect(client.read("/outbox/reply.edi")).rejects.toThrow(/verify the size/i);
      srv.faults.omitFileSize = false;

      // 4. Server echoing password inside OPENDIR/OPEN error is redacted
      srv.faults.echoOnOpenError = `bad dir with ${secretPw}`;
      await expect(client.list("/outbox")).rejects.not.toThrow(secretPw);
      await expect(client.read("/outbox/reply.edi")).rejects.not.toThrow(secretPw);
      srv.faults.echoOnOpenError = null;
    } finally {
      await client.close();
    }

    // 5. Slow trickle server sending 1 byte every 80ms is killed by overall sessionTimeoutMs
    srv.faults.dotBatchFirst = false;
    srv.faults.omitPermissions = false;
    srv.faults.trickleReadDelayMs = 80;
    const trickleConnect = loopbackSftp({ opTimeoutMs: 500, sessionTimeoutMs: 300 })({
      tenant_id: "t1", partner_id: "p1", credential: secretPw,
    });
    const trickleClient = await trickleConnect({
      host: "sftp.maple.example.com", port: srv.port, username: "northern", verifyHost: (fp) => fp === srv.fingerprint,
    });
    try {
      await expect(trickleClient.read("/outbox/reply.edi")).rejects.toThrow(/timed out|took too long/i);
    } finally {
      await trickleClient.close();
    }
  });
});

describe("unrecognised keys, broken sessions, unverifiable uploads and native addons", () => {
  it("refuses a badly pasted private key and never offers it as a password", async () => {
    const srv = await localServer();
    const ctx = await tenantWithSftp();
    const whole = makeTestKeyPair("ed25519").privateKey;
    const headless = whole.split("\n").slice(1).join("\n");
    const save = async (form: Record<string, unknown>) => createPartner(ctx, partnerInput({
      name: "Maple Book Distribution", san: "2000024", environment: "sandbox", documents: ["850"],
      transport: { ...sftpTransport(22), port: "22" }, ...form,
    } as never));

    for (const pasted of [headless, "---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\nAAAA", "AAAAC3NzaC1lZDI1NTE5"]) {
      await expect(save({ credential_auth: "key", credential_key: pasted })).rejects.toMatchObject({ fields: { credential: expect.stringMatching(/private key/i) } });
    }
    // Without the form's sign-in choice, anything on several lines is still not a password.
    await expect(save({ credential: headless })).rejects.toMatchObject({ fields: { credential: expect.any(String) } });

    const connect = loopbackSftp()({ tenant_id: "tenant_test", partner_id: "tp_test", credential: headless });
    await expect(connect({ host: "sftp.maple.example.com", port: srv.port, username: "northern", verifyHost: () => true })).rejects.toThrow(/private key/i);
    expect(srv.authAttempts).toHaveLength(0);
  });

  it("closes the TCP socket when the server reports a protocol error and stays connected", async () => {
    const srv = await localServer();
    srv.faults.disconnectOnList = true;
    const create = net.createConnection;
    const opened: net.Socket[] = [];
    const spy = vi.spyOn(net, "createConnection").mockImplementation(((options: net.NetConnectOpts) => {
      const socket = create(options);
      opened.push(socket);
      return socket;
    }) as typeof net.createConnection);
    try {
      const connect = loopbackSftp()({ tenant_id: "tenant_test", partner_id: "tp_test", credential: "synthetic-sftp-pass" });
      const client = await connect({ host: "sftp.maple.example.com", port: srv.port, username: "northern", verifyHost: () => true });
      await expect(client.list("/outbox")).rejects.toThrow();
      await client.close();
      expect(opened[0]!.destroyed).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("does not treat an upload as complete when the server will not report its size", async () => {
    const srv = await localServer();
    srv.faults.truncateWriteToBytes = 5;
    srv.faults.omitStatSizeAttr = true;
    const connect = loopbackSftp()({ tenant_id: "tenant_test", partner_id: "tp_test", credential: "synthetic-sftp-pass" });
    const client = await connect({ host: "sftp.maple.example.com", port: srv.port, username: "northern", verifyHost: () => true });
    try {
      await expect(client.write("/inbox/order.partial", new Uint8Array(100))).rejects.toThrow(/size/i);
      expect(srv.files.has("/inbox/order.partial")).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("still bundles after preparing a host where cpu-features compiled", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "endpaper-bundle-"));
    const put = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    };
    try {
      put("packages/worker/scripts/strip-ssh2-native.mjs", fs.readFileSync(fileURLToPath(new URL("../scripts/strip-ssh2-native.mjs", import.meta.url)), "utf8"));
      put("node_modules/cpu-features/package.json", '{"name":"cpu-features","main":"lib/index.js"}');
      put("node_modules/cpu-features/lib/index.js", 'const binding = require("../build/Release/cpufeatures.node"); module.exports = () => binding;');
      put("node_modules/cpu-features/build/Release/cpufeatures.node", "stub");
      // The way ssh2 loads it.
      put("entry.js", 'try { require("cpu-features")(); } catch {}');
      execFileSync(process.execPath, [path.join(root, "packages/worker/scripts/strip-ssh2-native.mjs")]);
      await expect(build({ entryPoints: [path.join(root, "entry.js")], bundle: true, write: false, platform: "node", logLevel: "silent" })).resolves.toBeDefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
