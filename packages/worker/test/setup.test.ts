import { describe, expect, it } from "vitest";
import { EmailProviderConfig, PaymentProviderConfig, ShippingProviderConfig } from "@endpaper/contracts";
import { PROVINCES, type Province } from "@endpaper/domain";
import { readSetting, writeSetting } from "../src/db/store.ts";
import { AppError } from "../src/errors.ts";
import { PROVIDER_OPTIONS } from "../src/setup/providers.ts";
import { getSetup, publish, saveStep, unpublish } from "../src/setup/steps.ts";
import { taxPreview } from "../src/setup/tax-preview.ts";
import { createVault, readCredential } from "../src/vault.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const PROFILE = {
  store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books Ltd.", san: "1000012",
  province: "ON", timezone: "America/Toronto", contact_email: "owner@example.com",
};
const BRAND = { display_name: "Northern Leaf", tagline: "Books by the water", accent: "#1F4E5F" };
const SUPPLIER = { name: "Maple Book Distribution", san: "2000024" };
const MOCKS = { payments: { kind: "mock" }, email: { kind: "mock" }, shipping: { kind: "mock" } };

const withVault = async () => testTenant({ vault: await createVault(btoa("k".repeat(32)), "tenant_test") });
const failure = async (promise: Promise<unknown>): Promise<AppError> => {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(AppError);
  return error as AppError;
};
const complete = (ctx: TestTenant, step: string) => getSetup(ctx).steps.find((s) => s.step === step)!.complete;

describe("a new tenant", () => {
  it("has a complete, empty setup state", () => {
    const state = getSetup(testTenant());
    expect(state).toMatchObject({
      current: "profile", published_at: null, profile: null, tax: null, tax_preview: null, brand: null,
      catalogue: null, providers: null, accounting: null, partners: [], credentials_available: false,
    });
    expect(state.steps.map((s) => [s.step, s.required, s.complete])).toEqual([
      ["profile", true, false], ["tax", true, false], ["brand", true, false], ["catalogue", false, false],
      ["providers", false, false], ["suppliers", true, false], ["accounting", false, false], ["publish", true, false],
    ]);
    expect(state.directory.length).toBeGreaterThan(0);
    expect(state.directory.every((d) => d.partner_id === null)).toBe(true);
  });
});

describe("profile and tax", () => {
  it("derives the mailbox, accepts a hyphenated SAN and previews the tax", async () => {
    const ctx = testTenant({ now: "2026-12-21T03:00:00.000Z" });
    const state = await saveStep(ctx, "profile", { ...PROFILE, san: "100-0012" });
    expect(state.profile).toMatchObject({ san: "1000012", mailbox_id: "S1000012" });
    expect(state.tax_preview!.date).toBe("2026-12-20");
    expect(state.current).toBe("tax");
  });

  it("moves a default mailbox with a corrected SAN", async () => {
    const ctx = testTenant();
    await saveStep(ctx, "profile", PROFILE);
    const state = await saveStep(ctx, "profile", { ...PROFILE, san: "2000024", mailbox_id: "S1000012" });
    expect(state.profile!.mailbox_id).toBe("S2000024");
  });

  it("keeps an optional address and phone, tidied, and stores null for what is left out", async () => {
    const ctx = testTenant();
    const none = { street: null, city: null, postal_code: null, phone: null };
    expect((await saveStep(ctx, "profile", PROFILE)).profile).toMatchObject(none);
    const full = { street: " 12 Example Lane ", city: "Sampleton", postal_code: "a1a1a1", phone: "+1 (555) 010-0142" };
    expect((await saveStep(ctx, "profile", { ...PROFILE, ...full })).profile).toMatchObject({
      street: "12 Example Lane", city: "Sampleton", postal_code: "A1A 1A1", phone: "+1 (555) 010-0142",
    });
    expect((await saveStep(ctx, "profile", { ...PROFILE, street: "  ", city: null, postal_code: "", phone: "" })).profile).toMatchObject(none);
  });

  it("refuses a malformed address or phone", async () => {
    const bad = [
      { street: "x".repeat(121), city: "x".repeat(81), postal_code: "12345", phone: "555-010" },
      { street: "two\nlines", city: "a\tb", postal_code: "D1A 1A1", phone: "1".repeat(16) },
      { street: 5, city: 5, postal_code: "A1A  1A1", phone: "call 555-0142" },
    ];
    for (const change of bad) {
      const error = await failure(saveStep(testTenant(), "profile", { ...PROFILE, ...change }));
      expect(Object.keys(error.fields).sort()).toEqual(["city", "phone", "postal_code", "street"]);
    }
  });

  it("names every bad field", async () => {
    const error = await failure(saveStep(testTenant(), "profile", { san: "1000013", province: "XX", timezone: "+05:00", contact_email: "nope" }));
    expect(error.status).toBe(422);
    expect(Object.keys(error.fields).sort()).toEqual(["contact_email", "legal_name", "province", "san", "store_name", "timezone"]);
  });

  it("requires confirmation and a GST number that passes its check digit", async () => {
    const ctx = testTenant();
    expect((await failure(saveStep(ctx, "tax", { confirmed: true }))).status).toBe(409);
    await saveStep(ctx, "profile", PROFILE);
    const bad = await failure(saveStep(ctx, "tax", { gst_hst_number: "123456789RT0001", provincial_tax_number: "x".repeat(31) }));
    expect(Object.keys(bad.fields).sort()).toEqual(["confirmed", "gst_hst_number", "provincial_tax_number"]);
    const state = await saveStep(ctx, "tax", { gst_hst_number: "123456782 rt 0001", provincial_tax_number: "", confirmed: true });
    expect(state.tax).toEqual({ gst_hst_registered: true, gst_hst_number: "123456782RT0001", provincial_tax_number: null, confirmed_at: "2026-12-21T15:00:00.000Z" });
  });

  it("clears the tax confirmation when the province changes, and not otherwise", async () => {
    const ctx = testTenant();
    await saveStep(ctx, "profile", PROFILE);
    await saveStep(ctx, "tax", { gst_hst_registered: false, confirmed: true });
    expect((await saveStep(ctx, "profile", { ...PROFILE, store_name: "Northern Leaf" })).tax).not.toBeNull();
    expect((await saveStep(ctx, "profile", { ...PROFILE, province: "QC" })).tax).toBeNull();
  });

  it("asks whether the store is registered, and never guesses between an answer and a number", async () => {
    const ctx = testTenant();
    await saveStep(ctx, "profile", PROFILE);
    const number = "123456782RT0001";
    for (const input of [{}, { gst_hst_number: "  " }, { gst_hst_registered: null }, { gst_hst_registered: true }, { gst_hst_registered: false, gst_hst_number: number }]) {
      const error = await failure(saveStep(ctx, "tax", { ...input, confirmed: true }));
      expect([error.status, Object.keys(error.fields)], JSON.stringify(input)).toEqual([422, ["gst_hst_number"]]);
    }
    for (const gst_hst_registered of ["false", 0, {}]) {
      expect((await failure(saveStep(ctx, "tax", { gst_hst_registered, confirmed: true }))).fields).toHaveProperty("gst_hst_registered");
    }
    expect(getSetup(ctx).tax).toBeNull();
    expect((await saveStep(ctx, "tax", { gst_hst_registered: false, gst_hst_number: "", confirmed: true })).tax).toMatchObject({ gst_hst_registered: false, gst_hst_number: null });
    expect(complete(ctx, "tax")).toBe(true);
    expect((await saveStep(ctx, "tax", { gst_hst_number: number, confirmed: true })).tax).toMatchObject({ gst_hst_registered: true, gst_hst_number: number });
  });

  it("does not count an older save without a number as answered", async () => {
    const ctx = testTenant();
    await saveStep(ctx, "profile", PROFILE);
    await saveStep(ctx, "brand", BRAND);
    await saveStep(ctx, "suppliers", { partners: [SUPPLIER] });
    const older = (gst_hst_number: string | null) => writeSetting(ctx, "setup.tax", { gst_hst_number, provincial_tax_number: null, confirmed_at: "2026-12-01T00:00:00.000Z" });
    older(null);
    expect(complete(ctx, "tax")).toBe(false);
    expect(() => publish(ctx)).toThrowError("Finish these steps before publishing: Sales tax.");
    older("123456782RT0001");
    expect(publish(ctx).published_at).not.toBeNull();
  });

  it("fixes the SAN and mailbox once a file has been prepared", async () => {
    const ctx = testTenant();
    await saveStep(ctx, "profile", PROFILE);
    await saveStep(ctx, "profile", { ...PROFILE, mailbox_id: "NLBOOKS" });
    ctx.sql.run(
      `INSERT INTO files (id, direction, filename, byte_length, sha256, source, status, sender_id, receiver_id, isa13, findings, received_at)
       VALUES ('f1', 'outbound', 'a.x12', 1, 'x', 'generated', 'outbound', 'NLBOOKS', 'S2000024', '1', '[]', 'now')`,
    );
    for (const change of [{ san: "2000024", mailbox_id: "NLBOOKS" }, { mailbox_id: "OTHER" }]) {
      const error = await failure(saveStep(ctx, "profile", { ...PROFILE, ...change }));
      expect(error.status).toBe(409);
      expect(error.message).toContain("Suppliers know this store");
    }
    await saveStep(ctx, "profile", { ...PROFILE, mailbox_id: "NLBOOKS", store_name: "Renamed" });
  });
});

describe("tax previews", () => {
  // [book tax, book rebate, merchandise tax] on $20.00 each.
  const expected: Record<Province, [number, number, number]> = {
    AB: [100, 0, 100], BC: [100, 0, 240], MB: [100, 0, 240], NB: [100, 200, 300], NL: [100, 200, 300],
    NS: [100, 180, 280], NT: [100, 0, 100], NU: [100, 0, 100], ON: [100, 160, 260], PE: [100, 200, 300],
    QC: [100, 0, 300], SK: [100, 0, 220], YT: [100, 0, 100],
  };
  it.each(PROVINCES)("%s", (province) => {
    const preview = taxPreview(province, "2026-12-21");
    expect([preview.book.tax_cents, preview.book.rebate_cents, preview.merchandise.tax_cents]).toEqual(expected[province]);
  });

  it("splits Quebec into GST and QST and follows the rate of the date", () => {
    expect(taxPreview("QC", "2026-12-21").merchandise.components).toEqual([
      { kind: "GST", jurisdiction: "CA", rate_percent: "5", collected_cents: 100 },
      { kind: "QST", jurisdiction: "QC", rate_percent: "9.975", collected_cents: 200 },
    ]);
    expect(taxPreview("NS", "2025-03-31").merchandise.tax_cents).toBe(300);
  });
});

describe("brand and catalogue", () => {
  it("accepts a dark accent and refuses a pale or malformed one", async () => {
    const ctx = testTenant();
    expect((await saveStep(ctx, "brand", BRAND)).brand).toEqual({ ...BRAND, accent: "#1f4e5f" });
    // #767676 is the lightest grey that reaches 4.5:1 on white.
    await saveStep(ctx, "brand", { ...BRAND, accent: "#767676" });
    for (const accent of ["#777777", "#ffff00", "blue", "#fff"])
      expect((await failure(saveStep(ctx, "brand", { ...BRAND, accent }))).fields).toHaveProperty("accent");
    expect((await failure(saveStep(ctx, "brand", { ...BRAND, tagline: "x".repeat(121) }))).fields).toHaveProperty("tagline");
  });

  it("records the catalogue source only", async () => {
    const ctx = testTenant();
    expect((await saveStep(ctx, "catalogue", { source: "onix" })).catalogue).toEqual({ source: "onix" });
    expect((await failure(saveStep(ctx, "catalogue", { source: "excel" }))).status).toBe(422);
  });

  it("does not publish by saving a step", async () => {
    expect((await failure(saveStep(testTenant(), "publish", {}))).status).toBe(404);
  });
});

describe("providers", () => {
  it("lists every kind and key the contracts accept", () => {
    const areas = [[PROVIDER_OPTIONS.payments, PaymentProviderConfig], [PROVIDER_OPTIONS.email, EmailProviderConfig], [PROVIDER_OPTIONS.shipping, ShippingProviderConfig]] as const;
    for (const [options, schema] of areas) {
      const shapes = schema.options.map((o) => o.shape as Record<string, { safeParse(v: unknown): { success: boolean }; value?: string; options?: string[] }>);
      expect(options.map((o) => o.kind).sort()).toEqual(shapes.map((s) => s.kind!.value).sort());
      for (const shape of shapes) {
        const option = options.find((o) => o.kind === shape.kind!.value)!;
        expect(option.fields.map((f) => f.name).sort()).toEqual(Object.keys(shape).filter((k) => k !== "kind").sort());
        for (const field of option.fields) {
          expect([field.name, field.required]).toEqual([field.name, !shape[field.name]!.safeParse(undefined).success]);
          expect(field.options).toEqual(shape[field.name]!.options);
        }
      }
    }
  });

  it("saves practice providers without a credential key", async () => {
    const state = await saveStep(testTenant(), "providers", MOCKS);
    expect(state.providers!.payments).toEqual({ kind: "mock", settings: {}, has_credential: false });
  });

  it("refuses real providers without a credential key", async () => {
    const error = await failure(saveStep(testTenant(), "providers", { ...MOCKS, email: { kind: "resend", api_key: "re_x" } }));
    expect(error.status).toBe(503);
  });

  it("seals the configuration, keeps blank secrets for the same kind, and never shows them", async () => {
    const ctx = await withVault();
    const smtp = { kind: "smtp", host: "mail.example.com", port: "587", security: "starttls", username: "shop", password: "hunter2-secret" };
    const state = await saveStep(ctx, "providers", { ...MOCKS, email: smtp });
    expect(state.providers!.email).toEqual({
      kind: "smtp", has_credential: true,
      settings: { host: "mail.example.com", port: "587", security: "starttls", username: "shop" },
    });
    await saveStep(ctx, "providers", { ...MOCKS, email: { ...smtp, port: "465", password: "" } });
    expect(JSON.parse((await readCredential(ctx, "provider:email"))!)).toMatchObject({ port: 465, password: "hunter2-secret" });
    expect(JSON.stringify([getSetup(ctx), readSetting(ctx.sql, "setup.providers")])).not.toContain("hunter2");

    // Clearing the username turns authentication off.
    await saveStep(ctx, "providers", { ...MOCKS, email: { ...smtp, username: "", password: "" } });
    expect(JSON.parse((await readCredential(ctx, "provider:email"))!)).not.toHaveProperty("password");
  });

  it("does not carry secrets to another kind and drops the credential for a practice one", async () => {
    const ctx = await withVault();
    await saveStep(ctx, "providers", { ...MOCKS, shipping: { kind: "freightcom", api_key: "fc-secret", environment: "sandbox" } });
    const error = await failure(saveStep(ctx, "providers", { ...MOCKS, shipping: { kind: "clickship", api_key: "", environment: "sandbox" } }));
    expect(error.fields).toEqual({ "shipping.api_key": "Enter the api key." });
    const state = await saveStep(ctx, "providers", MOCKS);
    expect(state.providers!.shipping.has_credential).toBe(false);
  });

  it("stores nothing when one of the three is wrong, and does not echo values", async () => {
    const ctx = await withVault();
    const error = await failure(saveStep(ctx, "providers", {
      payments: { kind: "stripe", secret_key: "sk_secret", webhook_secret: "whsec_secret" },
      email: { kind: "smtp", host: "mail.example.com", port: "lots", security: "tls" },
      shipping: { kind: "pigeon" },
    }));
    expect(error.status).toBe(422);
    const wrongPort = await failure(saveStep(ctx, "providers", {
      ...MOCKS, payments: { kind: "stripe", secret_key: "sk_secret", webhook_secret: "whsec_secret" },
      email: { kind: "smtp", host: "mail.example.com", port: "lots-secret", security: "tls" },
    }));
    expect(wrongPort.fields).toEqual({ "email.port": "Check the port." });
    expect(JSON.stringify([wrongPort.message, wrongPort.fields])).not.toContain("lots-secret");
    expect(await readCredential(ctx, "provider:payments")).toBeNull();
    expect(complete(ctx, "providers")).toBe(false);
  });
});

describe("suppliers", () => {
  it("creates practice sandbox partners and skips them when sent again", async () => {
    const ctx = testTenant();
    const first = await saveStep(ctx, "suppliers", { partners: [SUPPLIER, { distributor_id: "raincoast" }] });
    expect(first.partners.map((p) => [p.name, p.san, p.environment, p.transport.kind])).toEqual([
      ["Maple Book Distribution", "2000024", "sandbox", "virtual"],
      ["Raincoast Books", "1150871", "sandbox", "virtual"],
    ]);
    const again = await saveStep(ctx, "suppliers", { partners: [SUPPLIER, { distributor_id: "raincoast" }] });
    expect(again.partners).toHaveLength(2);
    expect(complete(ctx, "suppliers")).toBe(true);
    expect((await saveStep(ctx, "suppliers", { partners: [] })).partners).toHaveLength(2);
  });

  it("reports the first failing entry by index and saves none of them", async () => {
    const ctx = testTenant();
    const error = await failure(saveStep(ctx, "suppliers", { partners: [SUPPLIER, { distributor_id: "nimbus" }, {}] }));
    expect(error.message).toMatch(/^Supplier 2:/);
    expect(Object.keys(error.fields)).toEqual(["partners.1.san"]);
    expect(getSetup(ctx).partners).toHaveLength(0);
  });

  it("adds a live supplier, moved by hand until it has a connection", async () => {
    const { partners } = await saveStep(testTenant(), "suppliers", { partners: [{ ...SUPPLIER, environment: "production" }] });
    expect(partners).toMatchObject([{ environment: "production", transport: { kind: "manual" }, status: "setup" }]);
  });

  it("says so when two chosen distributors share a SAN, and ignores spaces round a mailbox", async () => {
    const ctx = testTenant();
    const error = await failure(saveStep(ctx, "suppliers", { partners: [{ distributor_id: "raincoast" }, { ...SUPPLIER, san: "1150871" }] }));
    expect(error.fields["partners.1.san"]).toContain("Raincoast");
    expect(getSetup(ctx).partners).toHaveLength(0);
    for (let n = 0; n < 2; n += 1) await saveStep(ctx, "suppliers", { partners: [{ ...SUPPLIER, mailbox_id: " S2000024 " }] });
    expect(getSetup(ctx).partners).toHaveLength(1);
  });

  it("needs at least one supplier", async () => {
    expect((await failure(saveStep(testTenant(), "suppliers", { partners: [] }))).fields).toHaveProperty("partners");
  });
});

describe("accounting", () => {
  it("stores no identifiers when nothing is exported", async () => {
    const state = await saveStep(testTenant(), "accounting", { export: "none", source_tenant: "ignored" });
    expect(state.accounting).toEqual({ export: "none", source_tenant: null, legal_entity_ref: null, start_date: null });
  });

  it("checks the values a posting batch id needs", async () => {
    const ctx = testTenant();
    const error = await failure(saveStep(ctx, "accounting", { export: "borealbooks", source_tenant: "a:b", legal_entity_ref: "", start_date: "2026-02-30" }));
    expect(Object.keys(error.fields).sort()).toEqual(["legal_entity_ref", "source_tenant", "start_date"]);
    const good = { export: "borealbooks", source_tenant: "northern-leaf", legal_entity_ref: "nlb-1", start_date: "2027-01-01" };
    expect((await saveStep(ctx, "accounting", good)).accounting).toEqual(good);
  });
});

describe("publishing", () => {
  it("lists what is missing, then publishes once and can be undone", async () => {
    const ctx = testTenant();
    await saveStep(ctx, "profile", PROFILE);
    expect(() => publish(ctx)).toThrowError("Finish these steps before publishing: Sales tax, Brand, Suppliers.");
    await saveStep(ctx, "tax", { gst_hst_registered: false, confirmed: true });
    await saveStep(ctx, "brand", BRAND);
    await saveStep(ctx, "suppliers", { partners: [SUPPLIER] });
    expect(getSetup(ctx).current).toBe("publish");
    const at = publish(ctx).published_at;
    expect(at).toBe("2026-12-21T15:00:00.000Z");
    ctx.at("2026-12-22T15:00:00.000Z");
    expect(publish(ctx).published_at).toBe(at);
    expect(complete(ctx, "publish")).toBe(true);
    expect(unpublish(ctx).published_at).toBeNull();
  });
});
