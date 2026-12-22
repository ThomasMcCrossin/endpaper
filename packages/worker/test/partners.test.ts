import { describe, expect, it } from "vitest";
import { writeSetting } from "../src/db/store.ts";
import {
  activatePartner, confirmSan, createPartner, directory, findPartnerByMailbox, getPartner, listPartners, pausePartner,
  storeIdentity, updatePartner,
} from "../src/edi/partners.ts";
import { createVault, readCredential } from "../src/vault.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const STORE = {
  store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
  province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
};
const SFTP = {
  kind: "sftp", host: "sftp.example.com", username: "northern",
  known_host_fingerprint: `SHA256:${"A".repeat(43)}`,
  folders: { inbound: "/in", outbound: "/out", archive: "/archive" },
};
const MAPLE = { name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: "virtual" } };

async function tenant(withVault = true): Promise<TestTenant> {
  const ctx = testTenant({ vault: withVault ? await createVault(btoa("k".repeat(32)), "tenant_test") : null });
  writeSetting(ctx, "setup.profile", STORE);
  return ctx;
}
const rejects = (promise: Promise<unknown>, expected: object) => expect(promise).rejects.toMatchObject(expected);

describe("trading partners", () => {
  it("fills in the defaults and finds a partner by mailbox and environment", async () => {
    const ctx = await tenant();
    const partner = await createPartner(ctx, MAPLE);
    expect(partner).toMatchObject({
      mailbox_id: "S2000024", qualifier: "ZZ", status: "setup", max_po_length: 22, auto_997: true, poll_minutes: null,
      supports_multi_st: true, documents: ["850", "855", "856", "810", "997"], has_credential: false, distributor_id: null,
    });
    expect(findPartnerByMailbox(ctx, "S2000024", "sandbox")?.id).toBe(partner.id);
    expect(findPartnerByMailbox(ctx, "S2000024", "production")).toBeNull();
  });

  it("keeps the stored password when an update is refused", async () => {
    const ctx = await tenant();
    await createPartner(ctx, { ...MAPLE, san: "1000012" });
    const { id } = await createPartner(ctx, { ...MAPLE, transport: SFTP, credential: "first" });
    const updating = updatePartner(ctx, id, { credential: "second" });
    ctx.sql.run("UPDATE partners SET transport = ? WHERE id = ?", JSON.stringify({ kind: "manual" }), id); // someone else edits it meanwhile
    await rejects(updating, { status: 422 });
    expect(await readCredential(ctx, `partner:${id}`)).toBe("first");
  });

  it("pauses an active practice partner that is switched to live before its SAN is confirmed", async () => {
    const ctx = await tenant();
    const { id } = await createPartner(ctx, { ...MAPLE, transport: { kind: "manual" } });
    activatePartner(ctx, id);
    expect((await updatePartner(ctx, id, { environment: "production" })).status).toBe("paused");
  });

  it("allows the same mailbox once per environment", async () => {
    const ctx = await tenant();
    await createPartner(ctx, MAPLE);
    await createPartner(ctx, { ...MAPLE, environment: "production", transport: { kind: "manual" } });
    await rejects(createPartner(ctx, MAPLE), { status: 409, code: "mailbox_in_use" });
    expect(listPartners(ctx)).toHaveLength(2);
  });

  it("names the field that is wrong", async () => {
    const ctx = await tenant();
    await rejects(createPartner(ctx, { ...MAPLE, san: "2000025" }), { status: 422, fields: { san: expect.any(String) } });
    await rejects(createPartner(ctx, { ...MAPLE, mailbox_id: "s-1" }), { status: 422, fields: { mailbox_id: expect.any(String) } });
    await rejects(createPartner(ctx, { ...MAPLE, poll_minutes: 5 }), { status: 422, fields: { poll_minutes: expect.any(String) } });
    await rejects(createPartner(ctx, { ...MAPLE, environment: "production" }), { status: 422, fields: { transport: expect.any(String) } });
    await rejects(createPartner(ctx, { ...MAPLE, credential: "secret" }), { status: 422, fields: { credential: expect.any(String) } });
  });

  it("refuses server addresses that are not public names", async () => {
    const ctx = await tenant();
    for (const host of ["127.0.0.1", "10.0.0.5", "::1", "[::1]", "localhost", "mailbox", "0x7f.0.0.1", "127.1", "db.localhost", "example.com."]) {
      await rejects(createPartner(ctx, { ...MAPLE, transport: { ...SFTP, host } }), { status: 422 });
    }
    await rejects(createPartner(ctx, { ...MAPLE, transport: { ...SFTP, folders: { inbound: "/a", outbound: "/a", archive: "/c" } } }), { status: 422 });
    expect(listPartners(ctx)).toHaveLength(0);
  });

  it("seals an SFTP credential and never returns it", async () => {
    const ctx = await tenant();
    const partner = await createPartner(ctx, { ...MAPLE, transport: { ...SFTP, folders: { ...SFTP.folders, rejected: "" } }, credential: "hunter2" });
    expect(partner.has_credential).toBe(true);
    expect(JSON.stringify(partner)).not.toContain("hunter2");
    expect(await readCredential(ctx, `partner:${partner.id}`)).toBe("hunter2");
    const changed = await updatePartner(ctx, partner.id, { transport: { kind: "manual" } });
    expect(changed.has_credential).toBe(false);
  });

  it("stores nothing when a credential cannot be sealed", async () => {
    const ctx = await tenant(false);
    await rejects(createPartner(ctx, { ...MAPLE, transport: SFTP, credential: "hunter2" }), { status: 503, code: "credentials_unavailable" });
    expect(listPartners(ctx)).toHaveLength(0);
  });

  it("stops at 100 partners", async () => {
    const ctx = await tenant();
    for (let i = 0; i < 100; i += 1) await createPartner(ctx, { ...MAPLE, mailbox_id: `M${i}X`, transport: { kind: "manual" } });
    await rejects(createPartner(ctx, MAPLE), { status: 409, code: "too_many_partners" });
  });

  it("needs a store profile, a credential and a confirmed SAN before activating", async () => {
    const bare = testTenant();
    expect(() => storeIdentity(bare)).toThrow(expect.objectContaining({ status: 409, code: "store_not_set_up" }));
    const ctx = await tenant();
    const noKey = await createPartner(ctx, { ...MAPLE, transport: SFTP });
    expect(() => activatePartner(ctx, noKey.id)).toThrow(expect.objectContaining({ code: "credential_missing" }));
    const live = await createPartner(ctx, { ...MAPLE, environment: "production", transport: { kind: "manual" } });
    expect(() => activatePartner(ctx, live.id)).toThrow(expect.objectContaining({ code: "san_not_confirmed" }));
    confirmSan(ctx, live.id);
    expect(activatePartner(ctx, live.id).status).toBe("active");
  });

  it("forgets a SAN confirmation when the SAN changes and pauses a live partner", async () => {
    const ctx = await tenant();
    const live = await createPartner(ctx, { ...MAPLE, environment: "production", transport: { kind: "manual" } });
    confirmSan(ctx, live.id);
    activatePartner(ctx, live.id);
    const changed = await updatePartner(ctx, live.id, { san: "1697978" });
    expect(changed).toMatchObject({ san: "1697978", mailbox_id: "S1697978", san_confirmed_at: null, status: "paused" });
  });

  it("cannot pause a partner that was never activated", async () => {
    const ctx = await tenant();
    const partner = await createPartner(ctx, MAPLE);
    expect(() => pausePartner(ctx, partner.id)).toThrow(expect.objectContaining({ status: 409 }));
    expect(getPartner(ctx, partner.id).status).toBe("setup");
    expect(() => getPartner(ctx, "tp_missing")).toThrow(expect.objectContaining({ status: 404 }));
  });

  it("links a directory entry to the partner made from it", async () => {
    const ctx = await tenant();
    const partner = await createPartner(ctx, { ...MAPLE, distributor_id: "nimbus" });
    const entries = directory(ctx);
    expect(entries.find((entry) => entry.id === "nimbus")?.partner_id).toBe(partner.id);
    expect(entries.find((entry) => entry.id === "litdistco")?.partner_id).toBeNull();
  });
});
