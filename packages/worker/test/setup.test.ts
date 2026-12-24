import { describe, expect, it } from "vitest";
import { readSetting } from "../src/db/store.ts";
import { AppError } from "../src/errors.ts";
import { getSetup, publish, saveStep, unpublish } from "../src/setup/steps.ts";
import { createVault, readCredential } from "../src/vault.ts";
import { testTenant } from "./support/tenant.ts";

const PROFILE = {
  store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books Ltd.", san: "1000012",
  province: "ON", timezone: "America/Toronto", contact_email: "owner@example.com",
};
const BRAND = { display_name: "Northern Leaf", tagline: "Books by the water", accent: "#1F4E5F" };
const SUPPLIER = { name: "Maple Book Distribution", san: "2000024" };
const MOCKS = { payments: { kind: "mock" }, email: { kind: "mock" }, shipping: { kind: "mock" } };
const NUMBER = "123456782RT0001";

const withVault = async () => testTenant({ vault: await createVault(btoa("k".repeat(32)), "tenant_test") });
const failure = async (promise: Promise<unknown>): Promise<AppError> => {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(AppError);
  return error as AppError;
};

describe("setup wizard", () => {
  it("accepts a GST number only with a right check digit and confirmed tax amounts", async () => {
    const ctx = testTenant();
    await saveStep(ctx, "profile", PROFILE);
    const bad = await failure(saveStep(ctx, "tax", { gst_hst_number: "123456789RT0001" }));
    expect(Object.keys(bad.fields).sort()).toEqual(["confirmed", "gst_hst_number"]);
    const state = await saveStep(ctx, "tax", { gst_hst_number: "123456782 rt 0001", confirmed: true });
    expect(state.tax).toMatchObject({ gst_hst_registered: true, gst_hst_number: NUMBER });
  });

  it("never guesses whether the store is registered for GST/HST", async () => {
    const ctx = testTenant();
    await saveStep(ctx, "profile", PROFILE);
    for (const input of [{}, { gst_hst_registered: true }, { gst_hst_registered: false, gst_hst_number: NUMBER }])
      expect((await failure(saveStep(ctx, "tax", { ...input, confirmed: true }))).fields).toHaveProperty("gst_hst_number");
    expect(getSetup(ctx).tax).toBeNull();
    expect((await saveStep(ctx, "tax", { gst_hst_registered: false, confirmed: true })).tax).toMatchObject({ gst_hst_registered: false });
  });

  it("asks for tax to be confirmed again when the province changes", async () => {
    const ctx = testTenant();
    await saveStep(ctx, "profile", PROFILE);
    await saveStep(ctx, "tax", { gst_hst_registered: false, confirmed: true });
    expect((await saveStep(ctx, "profile", { ...PROFILE, store_name: "Northern Leaf" })).tax).not.toBeNull();
    expect((await saveStep(ctx, "profile", { ...PROFILE, province: "QC" })).tax).toBeNull();
  });

  it("fixes the SAN and mailbox once a file has been prepared", async () => {
    const ctx = testTenant();
    await saveStep(ctx, "profile", PROFILE);
    await saveStep(ctx, "profile", { ...PROFILE, mailbox_id: "NLBOOKS" });
    ctx.sql.run(
      `INSERT INTO files (id, direction, filename, byte_length, sha256, source, status, sender_id, receiver_id, isa13, findings, received_at)
       VALUES ('f1', 'outbound', 'a.x12', 1, 'x', 'generated', 'outbound', 'NLBOOKS', 'S2000024', '1', '[]', 'now')`,
    );
    for (const change of [{ san: "2000024", mailbox_id: "NLBOOKS" }, { mailbox_id: "OTHER" }])
      expect(await failure(saveStep(ctx, "profile", { ...PROFILE, ...change }))).toMatchObject({ status: 409, code: "identity_fixed" });
    expect(getSetup(ctx).profile).toMatchObject({ san: "1000012", mailbox_id: "NLBOOKS" });
  });

  it("seals provider secrets, keeps blank ones only for the same kind and never shows them", async () => {
    const ctx = await withVault();
    const smtp = { kind: "smtp", host: "mail.example.com", port: "587", security: "starttls", username: "shop", password: "hunter2-secret" };
    const state = await saveStep(ctx, "providers", { ...MOCKS, email: smtp });
    expect(state.providers!.email).toMatchObject({ kind: "smtp", has_credential: true });
    await saveStep(ctx, "providers", { ...MOCKS, email: { ...smtp, port: "465", password: "" } });
    expect(JSON.parse((await readCredential(ctx, "provider:email"))!)).toMatchObject({ port: 465, password: "hunter2-secret" });
    expect(JSON.stringify([getSetup(ctx), readSetting(ctx.sql, "setup.providers")])).not.toContain("hunter2");

    await saveStep(ctx, "providers", { ...MOCKS, shipping: { kind: "freightcom", api_key: "fc-secret", environment: "sandbox" } });
    const error = await failure(saveStep(ctx, "providers", { ...MOCKS, shipping: { kind: "clickship", api_key: "", environment: "sandbox" } }));
    expect(error.fields).toHaveProperty(["shipping.api_key"]);
  });

  it("refuses real providers without a credential key", async () => {
    const error = await failure(saveStep(testTenant(), "providers", { ...MOCKS, email: { kind: "resend", api_key: "re_x" } }));
    expect(error).toMatchObject({ status: 503, code: "credentials_unavailable" });
  });

  it("creates practice suppliers once", async () => {
    const ctx = testTenant();
    const entries = { partners: [SUPPLIER, { distributor_id: "raincoast" }] };
    const first = await saveStep(ctx, "suppliers", entries);
    expect(first.partners.map((p) => [p.name, p.san, p.environment, p.transport.kind])).toEqual([
      ["Maple Book Distribution", "2000024", "sandbox", "virtual"],
      ["Raincoast Books", "1150871", "sandbox", "virtual"],
    ]);
    expect((await saveStep(ctx, "suppliers", entries)).partners).toHaveLength(2);
  });

  it("publishes only once nothing is missing, and can be undone", async () => {
    const ctx = testTenant();
    await saveStep(ctx, "profile", PROFILE);
    expect(() => publish(ctx)).toThrow("Finish these steps before publishing: Sales tax, Brand, Suppliers.");
    await saveStep(ctx, "tax", { gst_hst_registered: false, confirmed: true });
    await saveStep(ctx, "brand", BRAND);
    await saveStep(ctx, "suppliers", { partners: [SUPPLIER] });
    expect(publish(ctx).published_at).toBe("2026-12-21T15:00:00.000Z");
    expect(unpublish(ctx).published_at).toBeNull();
  });

  it("refuses a pale or malformed accent colour", async () => {
    const ctx = testTenant();
    // #767676 is the lightest grey that reaches 4.5:1 on white.
    expect((await saveStep(ctx, "brand", { ...BRAND, accent: "#767676" })).brand?.accent).toBe("#767676");
    for (const accent of ["#777777", "blue"])
      expect((await failure(saveStep(ctx, "brand", { ...BRAND, accent }))).fields).toHaveProperty("accent");
  });
});
