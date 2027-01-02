// The Day-1 setup wizard: each step is one settings document, and publishing needs the required ones.
import {
  SETUP_STEPS,
  type AccountingSettings, type BrandSettings, type CatalogueSettings, type ProviderChoice, type ProviderSettings,
  type SetupState, type SetupStep, type StoreProfile, type TaxSettings,
} from "@endpaper/admin";
import { Identifier, IsoDate, isIanaTimezone, postingBatchId } from "@endpaper/contracts";
import { PROVINCES, isProvince, type Province, type TaxKind } from "@endpaper/domain";
import { isValidSan } from "@endpaper/edi";
import { notCollected as notCollectedBy } from "@endpaper/pos/sale";
import { z } from "zod";
import { type TenantContext, nowIso } from "../context.ts";
import { deleteSetting, readSetting, writeSetting } from "../db/store.ts";
import { activatePartner, directory, findPartnerByMailbox, getPartner, invalid, listPartners, parseInput, type PreparedPartner, preparePartner } from "../edi/partners.ts";
import { AppError, conflict, notFound } from "../errors.ts";
import { deleteCredential, hasCredential, readCredential, sealCredential } from "../vault.ts";
import {
  NUMBER_FIELDS, PROVIDER_AREAS, PROVIDER_OPTIONS, PROVIDER_SCHEMAS, providerOption, type ProviderArea,
} from "./providers.ts";
import { localDate, taxPreview } from "./tax-preview.ts";
import { pinState, savePinStep } from "../till.ts";

const STEPS: Record<SetupStep, { title: string; required: boolean }> = {
  profile: { title: "Store profile", required: true },
  tax: { title: "Sales tax", required: true },
  brand: { title: "Brand", required: true },
  catalogue: { title: "Catalogue", required: false },
  providers: { title: "Payments, email and shipping", required: false },
  suppliers: { title: "Suppliers", required: true },
  accounting: { title: "Accounting", required: false },
  pins: { title: "Till PINs", required: false },
  publish: { title: "Publish", required: true },
};

type StoredProviders = Record<ProviderArea, Omit<ProviderChoice, "has_credential">>;
const credentialName = (area: ProviderArea): string => `provider:${area}`;

/** Whether the store charges GST/HST, or null while the owner has not said. Older saves have only the number. */
export const gstRegistered = (tax: TaxSettings | null): boolean | null =>
  tax?.gst_hst_registered ?? (tax?.gst_hst_number ? true : null);

/** What the store does not charge, once it has said whether it is registered for GST/HST. */
export const notCollected = (province: string, tax: TaxSettings | null): TaxKind[] => notCollectedBy({
  gst_hst_number: gstRegistered(tax) ? "registered" : null, province: province as Province,
  ...(province === "QC" && tax?.provincial_tax_number ? { qst_number: tax.provincial_tax_number } : {}),
});

export function getSetup(ctx: TenantContext): SetupState {
  const read = <T>(key: string) => readSetting<T>(ctx.sql, `setup.${key}`);
  const profile = read<StoreProfile>("profile");
  const tax = read<TaxSettings>("tax");
  const brand = read<BrandSettings>("brand");
  const catalogue = read<CatalogueSettings>("catalogue");
  const stored = read<StoredProviders>("providers");
  const accounting = read<AccountingSettings>("accounting");
  const published_at = read<string>("published_at");
  const partners = listPartners(ctx);
  const pins = pinState(ctx);

  const done: Record<SetupStep, boolean> = {
    profile: !!profile, tax: gstRegistered(tax) !== null, brand: !!brand, catalogue: !!catalogue, providers: !!stored,
    suppliers: partners.length > 0, accounting: !!accounting, pins: pins.owner_has_pin, publish: !!published_at,
  };
  const choice = (area: ProviderArea): ProviderChoice => ({ ...stored![area], has_credential: hasCredential(ctx, credentialName(area)) });

  return {
    steps: SETUP_STEPS.map((step) => ({ step, ...STEPS[step], complete: done[step] })),
    current: SETUP_STEPS.find((step) => STEPS[step].required && !done[step]) ?? "publish",
    published_at,
    profile,
    tax,
    tax_preview: profile && isProvince(profile.province) ? taxPreview(profile.province, localDate(ctx.now(), profile.timezone)) : null,
    brand,
    catalogue,
    providers: stored ? { payments: choice("payments"), email: choice("email"), shipping: choice("shipping") } satisfies ProviderSettings : null,
    accounting,
    pins,
    directory: directory(ctx),
    partners,
    provider_options: PROVIDER_OPTIONS,
    credentials_available: ctx.vault !== null,
  };
}

export async function saveStep(ctx: TenantContext, step: SetupStep, input: unknown): Promise<SetupState> {
  switch (step) {
    case "profile": saveProfile(ctx, input); break;
    case "tax": saveTax(ctx, input); break;
    case "brand": writeSetting(ctx, "setup.brand", parseInput(brandSchema, input)); break;
    case "catalogue": writeSetting(ctx, "setup.catalogue", parseInput(catalogueSchema, input)); break;
    case "providers": await saveProviders(ctx, input); break;
    case "suppliers": await saveSuppliers(ctx, input); break;
    case "accounting": await saveAccounting(ctx, input); break;
    case "pins": await savePinStep(ctx, input); break;
    // Publishing has its own action, so it cannot happen by saving a form.
    default: throw notFound("The setup step");
  }
  return getSetup(ctx);
}

export function publish(ctx: TenantContext): SetupState {
  ctx.sql.tx(() => {
    const state = getSetup(ctx);
    const missing = state.steps.filter((s) => s.required && s.step !== "publish" && !s.complete).map((s) => s.title);
    if (missing.length) throw conflict("setup_incomplete", `Finish these steps before publishing: ${missing.join(", ")}.`);
    if (!state.published_at) writeSetting(ctx, "setup.published_at", nowIso(ctx));
  });
  return getSetup(ctx);
}

export function unpublish(ctx: TenantContext): SetupState {
  deleteSetting(ctx.sql, "setup.published_at");
  return getSetup(ctx);
}

// --- Profile and tax ---------------------------------------------------------------------------

/** One line of text, trimmed. */
const line = (label: string, max: number) => z.string({ error: `Enter ${label}.` }).trim()
  .min(1, `Enter ${label}.`).max(max, `Use ${max} characters or fewer.`).regex(/^[^\u0000-\u001f\u007f]*$/, "Use one line of plain text.");

/** A field the owner may leave out: missing, null or blank is null. */
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (typeof v === "string" ? v.trim() || null : v ?? null), schema.nullable());

const profileSchema = z.object({
  store_name: line("the store's name", 120),
  legal_name: line("the legal business name", 160),
  // Printed SANs often carry a hyphen or spaces.
  san: z.string({ error: "Enter the store's SAN." }).transform((v) => v.replace(/[\s-]/g, "").toUpperCase())
    .refine(isValidSan, "This is not a valid SAN. A SAN is seven characters, such as 1000012."),
  mailbox_id: z.string().trim().toUpperCase().regex(/^([A-Z0-9]{2,15})?$/, "A mailbox is 2 to 15 letters or digits.").optional(),
  province: z.enum(PROVINCES as [string, ...string[]], { error: "Choose the province or territory." }),
  timezone: z.string({ error: "Choose the store's timezone." }).refine(isIanaTimezone, "Choose the store's timezone."),
  contact_email: z.string({ error: "Enter a contact email address." }).trim().pipe(z.email("Enter a contact email address.")),
  street: optional(line("the street address", 120)),
  city: optional(line("the city or town", 80)),
  // Canada Post never uses D, F, I, O, Q or U, nor W or Z first.
  postal_code: optional(z.string({ error: "Enter a postal code such as A1A 1A1." }).toUpperCase()
    .regex(/^[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z] ?\d[ABCEGHJ-NPRSTV-Z]\d$/, "Enter a postal code such as A1A 1A1.")
    .transform((v) => `${v.slice(0, 3)} ${v.slice(-3)}`)),
  phone: optional(z.string({ error: "Enter a phone number." })
    .regex(/^[\d+()\-. ]{7,40}$/, "Enter a phone number using digits, spaces and + ( ) - .")
    .refine((v) => /^(\D*\d){7,15}\D*$/.test(v), "A phone number has 7 to 15 digits.")),
});

function saveProfile(ctx: TenantContext, input: unknown): void {
  const data = parseInput(profileSchema, input);
  ctx.sql.tx(() => {
    const before = readSetting<StoreProfile>(ctx.sql, "setup.profile");
    // The form sends the old default back, so a mailbox that was only the default follows a corrected SAN.
    const kept = before && data.mailbox_id === `S${before.san}` ? "" : data.mailbox_id;
    const profile: StoreProfile = { ...data, mailbox_id: kept || `S${data.san}` };
    if (before && (before.san !== profile.san || before.mailbox_id !== profile.mailbox_id)
      && ctx.sql.get("SELECT id FROM files WHERE direction = 'outbound' LIMIT 1")) {
      throw conflict("identity_fixed", `Suppliers know this store by SAN ${before.san} and mailbox ${before.mailbox_id}, and files have already been prepared with them, so they cannot change here.`);
    }
    if (before && before.province !== profile.province) deleteSetting(ctx.sql, "setup.tax");
    writeSetting(ctx, "setup.profile", profile);
  });
}

/** The Luhn check the CRA uses on the nine-digit business number. */
function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const n = Number(digits[digits.length - 1 - i]) * (i % 2 ? 2 : 1);
    sum += n > 9 ? n - 9 : n;
  }
  return sum % 10 === 0;
}

const taxSchema = z.object({
  gst_hst_registered: z.boolean({ error: "Choose whether the store is registered for GST/HST." }).nullish(),
  gst_hst_number: z.string().transform((v) => v.replace(/\s/g, "").toUpperCase())
    .refine((v) => v === "" || (/^\d{9}RT\d{4}$/.test(v) && luhn(v.slice(0, 9))), "Check the GST/HST number. It looks like 123456782RT0001.")
    .nullish(),
  provincial_tax_number: z.string().trim().max(30, "Use 30 characters or fewer.")
    .regex(/^[^\u0000-\u001f\u007f]*$/, "Use one line of plain text.").nullish(),
  confirmed: z.literal(true, { error: "Check the sample tax amounts, then confirm they are right." }),
});

function saveTax(ctx: TenantContext, input: unknown): void {
  const data = parseInput(taxSchema, input);
  if (!readSetting(ctx.sql, "setup.profile")) throw conflict("store_not_set_up", "Save the store profile first, so the tax for your province can be shown.");
  const number = data.gst_hst_number || null;
  // A number with no choice still means registered. Saying both "not registered" and a number is never guessed at.
  const registered = data.gst_hst_registered ?? (number ? true : null);
  if (registered === null || (registered && !number)) throw invalid("gst_hst_number", "Enter your GST/HST number, or choose Not registered.");
  if (!registered && number) throw invalid("gst_hst_number", "Clear this number, or choose Registered for GST/HST.");
  writeSetting(ctx, "setup.tax", {
    gst_hst_registered: registered,
    gst_hst_number: number,
    provincial_tax_number: data.provincial_tax_number || null,
    confirmed_at: nowIso(ctx),
  } satisfies TaxSettings);
}

// --- Brand and catalogue -----------------------------------------------------------------------

/** WCAG contrast of a `#rrggbb` colour against white. */
function contrastOnWhite(colour: string): number {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const c = parseInt(colour.slice(at, at + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 1.05 / (0.2126 * r! + 0.7152 * g! + 0.0722 * b! + 0.05);
}

const brandSchema = z.object({
  display_name: line("the name shoppers see", 80),
  tagline: z.string({ error: "Enter a tagline or leave it blank." }).trim().max(120, "Use 120 characters or fewer.")
    .regex(/^[^\u0000-\u001f\u007f]*$/, "Use one line of plain text.").default(""),
  accent: z.string({ error: "Choose an accent colour." }).trim().toLowerCase()
    .regex(/^#[0-9a-f]{6}$/, { error: "Enter a colour such as #1f4e5f.", abort: true })
    .refine((v) => contrastOnWhite(v) >= 4.5, "This colour is too light to read on white. Choose a darker one."),
});

const catalogueSchema = z.object({
  source: z.enum(["empty", "csv", "bookmanager", "onix"], { error: "Choose where the catalogue comes from." }),
});

// --- Providers ---------------------------------------------------------------------------------

interface Prepared {
  area: ProviderArea;
  stored: StoredProviders[ProviderArea];
  /** The whole configuration to seal; null when the kind has nothing secret. */
  seal: string | null;
}

async function prepareProvider(ctx: TenantContext, area: ProviderArea, input: unknown): Promise<Prepared> {
  const raw = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  const option = providerOption(area, raw.kind);
  if (!option) throw new AppError(422, "invalid", "Choose a provider.", { [`${area}.kind`]: "Choose a provider." });

  const config: Record<string, unknown> = { kind: option.kind };
  const typed = new Set<string>();
  for (const { name } of option.fields) {
    const value = typeof raw[name] === "string" ? (raw[name] as string).trim() : raw[name];
    if (value === undefined || value === null || value === "") continue;
    typed.add(name);
    config[name] = NUMBER_FIELDS.has(name) && typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  }

  const secrets = option.fields.filter((f) => f.secret);
  if (secrets.length && !ctx.vault)
    throw new AppError(503, "credentials_unavailable", "This installation cannot store credentials yet, so only practice providers can be saved. Ask the operator to set the credential key.");

  // Blank secret boxes keep what is stored, but only for the same kind of provider.
  if (secrets.some((f) => !typed.has(f.name))) {
    const saved = await readCredential(ctx, credentialName(area));
    const previous = saved ? JSON.parse(saved) as Record<string, unknown> : null;
    if (previous?.kind === option.kind) {
      for (const { name } of secrets) {
        if (typed.has(name) || previous[name] === undefined) continue;
        // Clearing the username turns authentication off, and new keys make an old session token wrong.
        if (name === "password" && option.kind === "smtp" && !typed.has("username")) continue;
        if (name === "session_token" && typed.has("secret_access_key")) continue;
        config[name] = previous[name];
      }
    }
  }

  const result = PROVIDER_SCHEMAS[area].safeParse(config);
  if (!result.success) {
    // Messages are written here so a typed value can never be echoed back.
    const fields: Record<string, string> = {};
    for (const issue of result.error.issues) {
      const field = option.fields.find((f) => f.name === issue.path[0]);
      if (field) fields[`${area}.${field.name}`] = config[field.name] === undefined ? `Enter the ${field.label.toLowerCase()}.` : `Check the ${field.label.toLowerCase()}.`;
      else fields[area] = "Check these details.";
    }
    throw new AppError(422, "invalid", "Some provider details need to be corrected.", fields);
  }
  const settings: Record<string, string> = {};
  for (const field of option.fields) if (!field.secret && config[field.name] !== undefined) settings[field.name] = String(config[field.name]);
  return { area, stored: { kind: option.kind, settings }, seal: secrets.length ? JSON.stringify(result.data) : null };
}

async function saveProviders(ctx: TenantContext, input: unknown): Promise<void> {
  const data = parseInput(z.record(z.string(), z.unknown()), input);
  // Check all three before storing any of them.
  const prepared: Prepared[] = [];
  for (const area of PROVIDER_AREAS) prepared.push(await prepareProvider(ctx, area, data[area]));
  const store = await Promise.all(prepared.map(({ area, seal }) =>
    seal === null ? () => deleteCredential(ctx, credentialName(area)) : sealCredential(ctx, credentialName(area), seal)));
  ctx.sql.tx(() => {
    for (const write of store) write();
    writeSetting(ctx, "setup.providers", Object.fromEntries(prepared.map((p) => [p.area, p.stored])));
  });
}

// --- Suppliers ---------------------------------------------------------------------------------

const suppliersSchema = z.object({
  partners: z.array(z.record(z.string(), z.unknown()), { error: "Add at least one supplier." })
    .max(50, "Add at most 50 suppliers at a time."),
});

async function saveSuppliers(ctx: TenantContext, input: unknown): Promise<void> {
  const { partners } = parseInput(suppliersSchema, input);
  // Continuing past this step with nothing new ticked is fine once there is a supplier.
  if (!partners.length && !listPartners(ctx).length)
    throw new AppError(422, "invalid", "Add at least one supplier.", { partners: "Add at least one supplier." });
  const at = <T>(index: number, run: () => T): T => { try { return run(); } catch (error) { throw supplierError(index, error); } };
  const listing = directory(ctx);
  const prepared: PreparedPartner[] = [];
  for (const [index, entry] of partners.entries()) {
    const listed = listing.find((d) => d.id === entry.distributor_id);
    const environment = entry.environment || "sandbox";
    prepared.push(await preparePartner(ctx, {
      ...entry,
      distributor_id: entry.distributor_id || null,
      name: entry.name || listed?.name,
      san: (typeof entry.san === "string" && entry.san.trim()) || listed?.san || "",
      mailbox_id: entry.mailbox_id || undefined,
      environment,
      // Practice replies are for practice only. A live supplier starts by hand until its connection is set up.
      transport: entry.transport || { kind: environment === "sandbox" ? "virtual" : "manual" },
    }).catch((error: unknown) => { throw supplierError(index, error); }));
  }
  // All or none, so a corrected form still lines up with what the page lists.
  ctx.sql.tx(() => prepared.forEach((partner, index) => {
    const existing = findPartnerByMailbox(ctx, partner.mailbox_id, partner.environment);
    // Sending the same form twice adds nothing.
    if (existing && existing.san === partner.san && existing.distributor_id === partner.distributor_id
      && (partner.distributor_id !== null || existing.name === partner.name)) return;
    const id = at(index, () => partner.insert());
    if (partner.environment === "sandbox" && readSetting(ctx.sql, "setup.profile")
      && getPartner(ctx, id).transport.kind === "virtual") {
      activatePartner(ctx, id);
    }
  }));
}

function supplierError(index: number, error: unknown): unknown {
  if (!(error instanceof AppError)) return error;
  const name = `partners.${index}`;
  const fields = Object.entries(error.fields).map(([field, message]) => [`${name}.${field}`, message] as const);
  // A clash with another supplier is about the SAN, which is where the form can show it.
  return new AppError(error.status, error.code, `Supplier ${index + 1}: ${error.message}`, fields.length ? Object.fromEntries(fields) : { [`${name}.san`]: error.message });
}

// --- Accounting --------------------------------------------------------------------------------

/** The posting batch id joins its parts with colons, so these two may not contain one. */
const reference = (label: string) => z.string({ error: `Enter the ${label}.` }).trim().min(1, `Enter the ${label}.`)
  .refine((v) => Identifier.safeParse(v).success && !v.includes(":"), `Use 255 characters or fewer for the ${label}, with no colon.`);
const accountingSchema = z.discriminatedUnion("export", [
  z.object({ export: z.literal("none") }),
  z.object({
    export: z.literal("borealbooks"),
    source_tenant: reference("source tenant"),
    legal_entity_ref: reference("legal entity reference"),
    start_date: z.string({ error: "Enter the start date." }).refine((v) => IsoDate.safeParse(v).success, "Enter the start date as YYYY-MM-DD."),
  }),
], { error: "Choose whether to export to accounting." });

async function saveAccounting(ctx: TenantContext, input: unknown): Promise<void> {
  const data = parseInput(accountingSchema, input);
  if (data.export === "borealbooks") {
    // Building an id now means the first day's export cannot fail on these values.
    await postingBatchId({
      system: "endpaper", kind: "daily_journal", tenant: data.source_tenant,
      legal_entity_ref: data.legal_entity_ref, business_date: data.start_date,
    });
  }
  writeSetting(ctx, "setup.accounting", {
    source_tenant: null, legal_entity_ref: null, start_date: null, ...data,
  } satisfies AccountingSettings);
}
