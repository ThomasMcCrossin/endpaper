import { describe, expect, it } from "vitest";
import { createVault, readCredential, sealCredential } from "../src/vault.ts";
import { testTenant } from "./support/tenant.ts";

const key = btoa("k".repeat(32));
const secret = "synthetic-sftp-password";

describe("credential vault", () => {
  it("reads a credential back without ever storing its text", async () => {
    const ctx = testTenant({ vault: await createVault(key, "tenant_test") });
    (await sealCredential(ctx, "partner:a", secret))();
    expect(await readCredential(ctx, "partner:a")).toBe(secret);
    const row = ctx.sql.get<{ ciphertext: Uint8Array }>("SELECT ciphertext FROM credentials WHERE name = 'partner:a'")!;
    expect(new TextDecoder().decode(row.ciphertext)).not.toContain(secret);
  });

  it("opens only under the same tenant, name and key", async () => {
    const sealed = await (await createVault(key, "t_a")).seal("one", secret);
    expect(await (await createVault(key, "t_a")).open("one", sealed)).toBe(secret);
    await expect((await createVault(key, "t_a")).open("two", sealed)).rejects.toThrow();
    await expect((await createVault(key, "t_b")).open("one", sealed)).rejects.toThrow();
    await expect((await createVault(btoa("z".repeat(32)), "t_a")).open("one", sealed)).rejects.toThrow();
  });

  it("stores nothing without a valid deployment key", async () => {
    await expect(createVault("", "t_a")).rejects.toThrow("credential key");
    await expect(createVault(btoa("short"), "t_a")).rejects.toThrow("credential key");
    await expect(sealCredential(testTenant(), "a", secret)).rejects.toMatchObject({ code: "credentials_unavailable" });
  });
});
