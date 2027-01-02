import { describe, expect, it } from "vitest";
import { writeSetting } from "../src/db/store.ts";
import { failedFiles, mailboxDown, skippedFiles } from "../src/edi/inbound.ts";
import { nextWake } from "../src/edi/outbound.ts";
import {
  activatePartner, confirmSan, createPartner, getPartner, listPartners, pausePartner, updatePartner,
} from "../src/edi/partners.ts";
import { createVault, readCredential } from "../src/vault.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const STORE = {
  store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
  province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
};
const SFTP = {
  kind: "sftp", host: "sftp.example.com", username: "northern", known_host_fingerprint: `SHA256:${"A".repeat(43)}`,
  folders: { inbound: "/in", outbound: "/out", archive: "/archive" },
};
const MAPLE = { name: "Maple Book Distribution", san: "2000024", environment: "sandbox",
  transport: { kind: "virtual" }
};
const LIVE = { ...MAPLE, environment: "production", transport: { kind: "manual" } };

async function tenant(): Promise<TestTenant> {
  const ctx = testTenant({ vault: await createVault(btoa("k".repeat(32)), "tenant_test") });
  writeSetting(ctx, "setup.profile", STORE);
  return ctx;
}
const rejects = (promise: Promise<unknown>, expected: object) => expect(promise).rejects.toMatchObject(expected);
const throws = (run: () => unknown, expected: object) => expect(run).toThrow(expect.objectContaining(expected));

describe("trading partners", () => {
  it("use a mailbox once per environment and number at most 100", async () => {
    const ctx = await tenant();
    await createPartner(ctx, MAPLE);
    await createPartner(ctx, LIVE);
    await rejects(createPartner(ctx, MAPLE), { code: "mailbox_in_use" });
    expect(listPartners(ctx)).toHaveLength(2);
    for (let i = 2; i < 100; i += 1) await createPartner(ctx, { ...MAPLE, mailbox_id: `M${i}X` });
    await rejects(createPartner(ctx, { ...MAPLE, mailbox_id: "ONEMORE" }), { code: "too_many_partners" });
  });

  it("cannot be live while the practice partner answers for them", async () => {
    const ctx = await tenant();
    await rejects(createPartner(ctx, { ...LIVE, transport: { kind: "virtual" } }), { status: 422 });
    const { id } = await createPartner(ctx, MAPLE);
    await rejects(updatePartner(ctx, id, { environment: "production" }), { status: 422 });
  });

  it("need a store profile, a credential and, when live, a confirmed SAN before activating", async () => {
    const bare = testTenant();
    const early = await createPartner(bare, MAPLE);
    throws(() => activatePartner(bare, early.id), { code: "store_not_set_up" });
    const ctx = await tenant();
    const noKey = await createPartner(ctx, { ...MAPLE, transport: SFTP });
    throws(() => activatePartner(ctx, noKey.id), { code: "credential_missing" });
    const live = await createPartner(ctx, LIVE);
    throws(() => activatePartner(ctx, live.id), { code: "san_not_confirmed" });
    confirmSan(ctx, live.id);
    expect(activatePartner(ctx, live.id).status).toBe("active");
  });

  it("are paused while live with a SAN nobody has confirmed", async () => {
    const ctx = await tenant();
    const { id } = await createPartner(ctx, { ...MAPLE, transport: { kind: "manual" } });
    activatePartner(ctx, id);
    expect((await updatePartner(ctx, id, { environment: "production" })).status).toBe("paused");

    const live = await createPartner(ctx, { ...LIVE, mailbox_id: "LIVE2" });
    confirmSan(ctx, live.id);
    activatePartner(ctx, live.id);
    expect(await updatePartner(ctx, live.id, { san: "1697978" }))
      .toMatchObject({ san_confirmed_at: null, status: "paused" });
  });

  it("refuse server addresses that are not public names", async () => {
    const ctx = await tenant();
    for (const host of ["127.0.0.1", "10.0.0.5", "[::1]", "localhost", "0x7f.0.0.1", "db.localhost"])
      await rejects(createPartner(ctx, { ...MAPLE, transport: { ...SFTP, host } }), { status: 422 });
    expect(listPartners(ctx)).toHaveLength(0);
  });

  it("seal an SFTP password, never return it, and ask again before it could go elsewhere", async () => {
    const ctx = await tenant();
    const { id } = await createPartner(ctx, { ...MAPLE, transport: SFTP, credential: "first" });
    expect(JSON.stringify(listPartners(ctx))).not.toContain("first");
    const changes = [
      { host: "sftp.elsewhere.example.com" }, { port: 2222 },
        { username: "someone" }, { known_host_fingerprint: `SHA256:${"B".repeat(43)}` },
    ];
    for (const change of changes)
      await rejects(updatePartner(ctx, id, { transport: { ...SFTP, ...change } }),
        { fields: { credential: expect.any(String) } });
    expect(getPartner(ctx, id).transport).toMatchObject({ host: "sftp.example.com", port: 22, username: "northern" });
    await updatePartner(ctx, id, { transport: { ...SFTP, folders: { ...SFTP.folders, inbound: "/new" } } });
    expect(await readCredential(ctx, `partner:${id}`)).toBe("first");
    await updatePartner(ctx, id, { transport: { ...SFTP, username: "someone" }, credential: "second" });
    expect(await readCredential(ctx, `partner:${id}`)).toBe("second");
    await updatePartner(ctx, id, { transport: { kind: "manual" } });
    expect(await readCredential(ctx, `partner:${id}`)).toBeNull();
  });

  it("clear mailbox warnings when the connection changes or the partner becomes manual", async () => {
    const ctx = await tenant();
    const { id } = await createPartner(ctx, { ...MAPLE, transport: SFTP, credential: "secret", poll_minutes: 30 });
    activatePartner(ctx, id);
    const warn = () => {
      writeSetting(ctx, `edi.poll_down:${id}`, { checks: 3, since: "2026-12-21T13:00:00.000Z" });
      writeSetting(ctx, `edi.poll_skipped:${id}`, {
        count: 1, shown: ["café.edi: bad name"], more: 0, since: "2026-12-21T13:00:00.000Z",
      });
      writeSetting(ctx, `edi.poll_failed:${id}`, [{
        id: "in:far.edi", filename: "far.edi", byte_length: 10, received_at: "2026-12-21T14:00:00.000Z",
        tries: 0, failures: 3, error: "Connection reset.", since: "2026-12-21T13:30:00.000Z",
      }]);
    };
    const clean = () => {
      expect(mailboxDown(ctx, id)).toBeNull();
      expect(skippedFiles(ctx, id)).toBeNull();
      expect(failedFiles(ctx, id)).toEqual([]);
    };
    warn();
    await updatePartner(ctx, id, { poll_minutes: 45 });
    expect(mailboxDown(ctx, id)).not.toBeNull();
    await updatePartner(ctx, id, { transport: { ...SFTP, folders: { ...SFTP.folders, inbound: "/new" } } });
    clean();
    warn();
    await updatePartner(ctx, id, { transport: { kind: "manual" } });
    clean();
    warn();
    pausePartner(ctx, id);
    activatePartner(ctx, id);
    clean();
  });

  it("are not polled while their files are moved by hand or they are not active", async () => {
    const ctx = await tenant();
    const { id } = await createPartner(ctx, { ...MAPLE, poll_minutes: 30 });
    expect(nextWake(ctx)).toBeNull();
    activatePartner(ctx, id);
    expect(nextWake(ctx)).toBe("2026-12-21T15:00:00.000Z");
    pausePartner(ctx, id);
    expect(nextWake(ctx)).toBeNull();
    activatePartner(ctx, id);
    await updatePartner(ctx, id, { transport: { kind: "manual" } });
    expect(ctx.sql.get("SELECT next_poll_at FROM partners WHERE id = ?", id)).toEqual({ next_poll_at: null });
    pausePartner(ctx, id);
    activatePartner(ctx, id);
    expect(ctx.sql.get("SELECT next_poll_at FROM partners WHERE id = ?", id)).toEqual({ next_poll_at: null });
  });
});
