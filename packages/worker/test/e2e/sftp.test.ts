// End-to-end proof in the real Cloudflare Workers runtime (Miniflare + workerd):
// BusinessDO connects out over `cloudflare:sockets` / `node:net` using `ssh2` to a local SFTP
// server: probes and pins the host fingerprint on first use, runs read-only Test connection,
// uploads an 850 purchase order, collects and archives the supplier's 997 + 855 replies,
// stops before auth when the server's host key rotates, and blocks non-owners.
import { gunzipSync } from "node:zlib";
import { VirtualPartnerTransport } from "@endpaper/edi";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deploy, ok, PROFILE, type Deployment, type Store } from "../support/deployment.ts";
import { makeTestKeyPair, startLocalSftpServer, type LocalSftpServer } from "../support/local-sftp.ts";

describe("SFTP inside a Cloudflare Durable Object (Miniflare)", () => {
  let app: Deployment;
  let store: Store;
  let srv: LocalSftpServer;
  const keyPair = makeTestKeyPair("ed25519", "e2e-key-passphrase");

  beforeAll(async () => {
    srv = await startLocalSftpServer({
      username: "northern",
      password: "e2e-synthetic-password",
      allowedPublicKeys: [keyPair.publicKey],
    });
    app = await deploy({ allowLoopbackSftp: true });
    store = await app.store("Northern Leaf Books", "sftp-e2e.test");
    ok(await store.post("/setup/profile", PROFILE));
  }, 60_000);

  afterAll(async () => {
    await app?.dispose();
    await srv?.close();
  });

  it("completes first-use fingerprint confirmation, Test connection, 850 upload, reply collection, and rotated-key stop inside BusinessDO", async () => {
    // 1. Owner creates an SFTP supplier with no fingerprint yet.
    const partner = ok(await store.post("/edi/partners/new", {
      name: "Maple Book Distribution",
      san: "2000024",
      environment: "sandbox",
      credential: "e2e-synthetic-password",
      transport: {
        kind: "sftp",
        host: "sftp.localtest.invalid",
        port: srv.port,
        username: "northern",
        known_host_fingerprint: "",
        folders: { inbound: "/outbox", outbound: "/inbox", archive: "/archive", rejected: "/rejected" },
      },
    }));
    expect(partner.has_credential).toBe(true);
    expect(JSON.stringify(partner)).not.toContain("e2e-synthetic-password");

    // 2. Activation is refused until the fingerprint is confirmed.
    expect((await store.post(`/edi/partners/${partner.id}/activate`)).status).toBe(409);

    // 3. First-use Test connection probes the server over Workers TCP socket without sending credentials.
    const probe = ok(await store.post(`/edi/partners/${partner.id}/test`));
    expect(probe.ok).toBe(false);
    expect(probe.needs_fingerprint_confirmation).toBe(true);
    expect(probe.observed_fingerprint).toBe(srv.fingerprint);
    expect(probe.observed_key_type).toBe("ssh-ed25519");
    expect(probe.steps.reach.status).toBe("ok");
    expect(probe.steps.sign_in.status).toBe("skipped");
    expect(srv.authAttempts).toHaveLength(0);

    // 4. Owner confirms the fingerprint, then Test connection verifies sign-in and all 4 folders.
    ok(await store.post(`/edi/partners/${partner.id}/confirm-fingerprint`, {
      fingerprint: srv.fingerprint,
      host: "sftp.localtest.invalid",
      port: srv.port,
    }));
    const tested = ok(await store.post(`/edi/partners/${partner.id}/test`));
    expect(tested.ok).toBe(true);
    expect(tested.steps.reach.status).toBe("ok");
    expect(tested.steps.fingerprint.status).toBe("ok");
    expect(tested.steps.sign_in.status).toBe("ok");
    expect(tested.steps.folders.status).toBe("ok");
    expect(srv.writes).toHaveLength(0);
    expect(srv.deletes).toHaveLength(0);

    // 5. Activate, create & freeze an 850, and release it -> DO uploads it to /inbox.
    ok(await store.post(`/edi/partners/${partner.id}/activate`));
    const order = ok(await store.post("/edi/orders/new", {
      partner_id: partner.id,
      po_number: "NL-9001",
      lines: [{ isbn13: "9780000000002", description: "The Quiet Harbour", qty: 3, unit_price_cents: 2495 }],
    }));
    const frozen = ok(await store.post("/edi/orders/freeze", { partner_id: partner.id, order_ids: [order.id] }));
    const outbound = frozen.items[0]!;
    ok(await store.post(`/edi/outbound/${outbound.id}/release`));

    const sent = ok(await store.get(`/edi/outbound/${outbound.id}`));
    expect(sent.status).toBe("sent");
    const uploaded = srv.files.get(`/inbox/${outbound.filename}`);
    expect(uploaded).toBeDefined();
    expect(uploaded!.toString("utf8")).toContain("NL-9001");

    // 6. Supplier places synthetic 997 + 855 replies in /outbox -> DO collects, stores, and archives them.
    const vpt = new VirtualPartnerTransport({
      partnerName: "Maple Book Distribution",
      partnerMailbox: "S2000024",
      partnerSan: "2000024",
      bookstoreName: "Northern Leaf Books",
      bookstoreMailbox: "S1000012",
      bookstoreSan: "1000012",
    });
    await vpt.put({ filename: outbound.filename, payload: uploaded! });
    const replies = await vpt.list();
    for (const r of replies) {
      srv.files.set(`/outbox/${r.filename}`, Buffer.from(await vpt.get(r.id)));
    }
    const polled = ok(await store.post(`/edi/partners/${partner.id}/poll`));
    expect(polled.fetched).toBe(replies.length);
    expect(polled.errors).toEqual([]);
    for (const r of replies) {
      expect(srv.files.has(`/outbox/${r.filename}`)).toBe(false);
      expect(srv.files.has(`/archive/${r.filename}`)).toBe(true);
    }
    const updatedOrder = ok(await store.get(`/edi/orders/${order.id}`));
    expect(["acknowledged", "shipping", "invoiced"]).toContain(updatedOrder.status);

    // 7. Encrypted Ed25519 private key also authenticates cleanly inside workerd.
    const keyPartner = ok(await store.post("/edi/partners/new", {
      name: "Key Auth Distributor",
      san: "1697978",
      environment: "sandbox",
      credential: keyPair.privateKey,
      credential_passphrase: "e2e-key-passphrase",
      transport: {
        kind: "sftp",
        host: "sftp.localtest.invalid",
        port: srv.port,
        username: "northern",
        known_host_fingerprint: srv.fingerprint,
        folders: { inbound: "/outbox", outbound: "/inbox", archive: "/archive" },
      },
    }));
    const keyTest = ok(await store.post(`/edi/partners/${keyPartner.id}/test`));
    expect(keyTest.ok).toBe(true);
    expect(keyTest.steps.sign_in.detail).toContain("private key");

    // 8. Exported backup contains no passwords, keys, or passphrases.
    const backupReply = await store.get("/admin/backup/export");
    expect(backupReply.status).toBe(200);
    const backupText = gunzipSync(backupReply.bytes).toString("utf8");
    expect(backupText).toContain("endpaper-backup/1");
    expect(backupText).not.toContain("e2e-synthetic-password");
    expect(backupText).not.toContain("e2e-key-passphrase");

    // 9. Manager/associate cannot test connections or confirm fingerprints (403).
    const manager = ok(await store.post("/staff", { name: "Robin Manager", email: "robin@northern-leaf.test", role: "manager" }));
    const mgrHeaders = { authorization: `Bearer ${manager.sign_in_key}`, "content-type": "application/json" };
    expect((await app.fetch(`${store.origin}/api/edi/partners/${partner.id}/test`, { method: "POST", headers: mgrHeaders, body: "{}" })).status).toBe(403);
    expect((await app.fetch(`${store.origin}/api/edi/partners/${partner.id}/confirm-fingerprint`, {
      method: "POST", headers: mgrHeaders,
      body: JSON.stringify({ fingerprint: srv.fingerprint, host: "sftp.localtest.invalid", port: srv.port }),
    })).status).toBe(403);

    // 10. Server rotates its host key -> next Test connection & poll stop BEFORE auth (0 auth attempts!).
    const newFp = await srv.rotateHostKey("ed25519");
    srv.authAttempts.length = 0;
    const changed = ok(await store.post(`/edi/partners/${partner.id}/test`));
    expect(changed.ok).toBe(false);
    expect(changed.fingerprint_changed).toBe(true);
    expect(changed.observed_fingerprint).toBe(newFp);
    expect(srv.authAttempts).toHaveLength(0);

    const badPoll = ok(await store.post(`/edi/partners/${partner.id}/poll`));
    expect(badPoll.errors[0]).toMatch(/fingerprint/i);
    expect(srv.authAttempts).toHaveLength(0);

    // 11. Admin HTML form error never echoes password, private key, or passphrase back into the page.
    const signIn = await app.fetch(`${store.origin}/api/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: store.owner_key }),
    });
    const cookie = signIn.headers.get("set-cookie")!.split(";")[0]!;
    const badForm = await app.fetch(`${store.origin}/admin/edi/partners/new`, {
      method: "POST",
      headers: {
        cookie,
        origin: store.origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        name: "Bad Host Supplier",
        san: "2000024",
        environment: "sandbox",
        "transport.kind": "sftp",
        "transport.host": "localhost",
        "transport.port": "22",
        "transport.username": "northern",
        credential_auth: "key",
        credential: "never-echo-pw-123",
        credential_key: "never-echo-key-456\nline-two",
        credential_passphrase: "never-echo-pass-789",
        "transport.folders.inbound": "/outbox",
        "transport.folders.outbound": "/inbox",
        "transport.folders.archive": "/archive",
      }).toString(),
    });
    expect(badForm.status).toBe(422);
    expect(badForm.text).not.toContain("never-echo-pw-123");
    expect(badForm.text).not.toContain("never-echo-key-456");
    expect(badForm.text).not.toContain("never-echo-pass-789");
  }, 60_000);
});
