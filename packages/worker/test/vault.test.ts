import { describe, expect, it } from "vitest";
import { createVault, deleteCredential, hasCredential, readCredential, sealCredential } from "../src/vault.ts";
import { testTenant } from "./support/tenant.ts";

const key = btoa("k".repeat(32));
const secret = "synthetic-sftp-password";

describe("credential vault", () => {
  it("saves, replaces, reads and deletes a credential without storing the text", async () => {
    const ctx = testTenant({ vault: await createVault(key, "tenant_test") });
    (await sealCredential(ctx, "partner:a", "old"))();
    (await sealCredential(ctx, "partner:a", secret))();
    expect(await readCredential(ctx, "partner:a")).toBe(secret);
    const row = ctx.sql.get<{ ciphertext: Uint8Array }>("SELECT ciphertext FROM credentials WHERE name = ?", "partner:a")!;
    expect(new TextDecoder().decode(row.ciphertext)).not.toContain(secret);
    expect(hasCredential(ctx, "partner:a")).toBe(true);
    deleteCredential(ctx, "partner:a");
    expect(hasCredential(ctx, "partner:a")).toBe(false);
    expect(await readCredential(ctx, "partner:a")).toBeNull();
  });
  it("uses a fresh IV and opens only under the same tenant, name and key", async () => {
    const vault = await createVault(key, "t_a");
    const sealed = await vault.seal("one", secret);
    expect((await vault.seal("one", secret)).iv).not.toEqual(sealed.iv);
    expect(await (await createVault(key, "t_a")).open("one", sealed)).toBe(secret);
    await expect(vault.open("two", sealed)).rejects.toThrow();
    await expect((await createVault(key, "t_b")).open("one", sealed)).rejects.toThrow();
    await expect((await createVault(btoa("z".repeat(32)), "t_a")).open("one", sealed)).rejects.toThrow();
  });
  it("tells staff to re-enter a credential that will not open", async () => {
    const ctx = testTenant({ vault: await createVault(key, "tenant_test") });
    (await sealCredential(ctx, "a", secret))();
    ctx.sql.run("UPDATE credentials SET name = ? WHERE name = ?", "b", "a");
    await expect(readCredential(ctx, "b")).rejects.toMatchObject({ status: 503, code: "credentials_unreadable" });
  });
  it("cannot store or read without a deployment key", async () => {
    const ctx = testTenant();
    await expect(sealCredential(ctx, "a", secret)).rejects.toMatchObject({ status: 503, code: "credentials_unavailable" });
    expect(hasCredential(ctx, "a")).toBe(false);
    expect(await readCredential(ctx, "a")).toBeNull();
  });
  it.each(["", "not base64!", btoa("short")])("rejects the deployment key %j", async (bad) => {
    await expect(createVault(bad, "t_a")).rejects.toThrow("credential key");
  });
});
