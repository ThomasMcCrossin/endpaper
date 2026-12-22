// Accounting export contracts: posting batches, tax lines, and journal-filed webhooks.
import { z } from "zod";
import {
  CANADIAN_JURISDICTIONS,
  Cents,
  IanaTimezone,
  Identifier,
  IsoDate,
  Sha256Hex,
} from "./common.ts";
import {
  canonicalJson,
  sha256Hex,
  uuidV5,
  verifyWebhook,
} from "./crypto.ts";

export const POSTING_BATCH_SCHEMA = "books.posting_batch/1" as const;
// Never change: this namespace fixes every batch and line key already written.
export const POSTING_NAMESPACE = "3b0e6f8a-7c51-4d2e-9a6b-1f4c8d2e5a73" as const;
export const POSTING_PLAN_VERSION = 6 as const;

export const POSTING_ROLES = [
  "till_cash", // cash tendered at the counter, net of cash refunds
  "cash_buyback", // cash paid to buy used stock from a customer
  "processor_clearing", // card and payment-processor settlement clearing
  "etransfer_bank", // interac e-transfer bank clearing
  "stored_value_redeem", // redemption of a stored-value balance
  "stored_value_issue", // issuance of a stored-value balance
  "stored_value_adjustment", // manual adjustment to stored-value balances
  "promo_bonus", // promotional credit or customer bonus
  "deposit", // customer deposit held
  "unapplied_payments", // payment received but not yet applied
  "revenue", // sales revenue
  "tax_component", // sales tax charged or refunded
  "pos_rebate", // point-of-sale tax rebate
  "rounding", // cash or total rounding adjustment
  "used_inventory", // used-book inventory
  "trade_in_credit", // credit granted for traded-in goods
  "cash_over_short", // till cash over or short
  "cash_paid_out", // cash paid out of the till
  "cash_drop", // cash dropped to the safe or bank
  "due_to_cafe", // amounts collected on behalf of an in-store cafe
  "cafe_paid", // amounts paid to an in-store cafe
  "accounts_payable", // owed to a supplier for a bill
  "inventory", // new stock held for sale
  "cost_of_goods_sold", // cost of the stock sold
] as const;
export const PostingRole = z.enum(POSTING_ROLES);
export type PostingRole = z.infer<typeof PostingRole>;

export const POSTING_SIDES = ["debit", "credit"] as const;
export const PostingSide = z.enum(POSTING_SIDES);
export type PostingSide = z.infer<typeof PostingSide>;

export const BATCH_KINDS = ["daily_journal", "inventory_cogs", "supplier_bill_edi810"] as const;
export const BatchKind = z.enum(BATCH_KINDS);
export type BatchKind = z.infer<typeof BatchKind>;

export const SOURCE_SYSTEMS = ["endpaper"] as const;
export const SourceSystem = z.enum(SOURCE_SYSTEMS);
export type SourceSystem = z.infer<typeof SourceSystem>;

export const DecimalAmount = z
  .string()
  .regex(/^(0|[1-9]\d*)\.\d{2}$/, "expected a non-negative decimal amount such as 12.34");

export const SignedDecimalAmount = z
  .string()
  .regex(/^-?(0|[1-9]\d*)\.\d{2}$/, "expected a signed decimal amount such as -12.34")
  .refine((value) => value !== "-0.00", "negative zero is not a valid decimal amount");

export const PositiveDecimalAmount = DecimalAmount.refine(
  (value) => value !== "0.00",
  "expected a positive decimal amount",
);

function bigintCentsToDecimal(cents: bigint): string {
  const negative = cents < 0n;
  const absolute = negative ? -cents : cents;
  const whole = absolute / 100n;
  const fraction = (absolute % 100n).toString().padStart(2, "0");
  return `${negative ? "-" : ""}${whole}.${fraction}`;
}

function parseDecimalToBigInt(value: string): bigint {
  const match = /^(-?)(0|[1-9]\d*)\.(\d{2})$/.exec(value);
  if (!match) throw new RangeError(`invalid decimal amount: ${value}`);
  const [, sign, whole, fraction] = match;
  if (sign === "-" && whole === "0" && fraction === "00") {
    throw new RangeError("negative zero is not a valid decimal amount");
  }
  const absolute = BigInt(whole!) * 100n + BigInt(fraction!);
  return sign === "-" ? -absolute : absolute;
}

/** Exact conversion from integer cents to a two-decimal string. */
export function centsToDecimal(cents: number): string {
  if (!Number.isSafeInteger(cents)) throw new RangeError("cents must be a safe integer");
  return bigintCentsToDecimal(BigInt(cents));
}

/** Exact conversion from a two-decimal string to integer cents; never goes through a float. */
export function decimalToCents(value: string): number {
  const cents = parseDecimalToBigInt(value);
  const result = Number(cents);
  if (!Number.isSafeInteger(result)) throw new RangeError("decimal amount is outside the safe integer range");
  return result;
}

export const TAX_KINDS = ["GST", "HST", "PST", "RST", "QST"] as const;
export const TaxKind = z.enum(TAX_KINDS);
export type TaxKind = z.infer<typeof TaxKind>;

export const TAX_JURISDICTIONS = [...CANADIAN_JURISDICTIONS, "CA", "EXPORT"] as const;
export const TaxJurisdiction = z.enum(TAX_JURISDICTIONS);
export type TaxJurisdiction = z.infer<typeof TaxJurisdiction>;

function taxKindAllowedInJurisdiction(kind: TaxKind, jurisdiction: TaxJurisdiction): boolean {
  switch (kind) {
    case "GST":
      // Exports are zero-rated for GST/HST.
      return jurisdiction === "CA" || jurisdiction === "EXPORT" || (CANADIAN_JURISDICTIONS as readonly string[]).includes(jurisdiction);
    case "HST":
      return jurisdiction === "ON" || jurisdiction === "NB" || jurisdiction === "NL" || jurisdiction === "NS" || jurisdiction === "PE";
    case "PST":
      return jurisdiction === "BC" || jurisdiction === "SK";
    case "RST":
      return jurisdiction === "MB";
    case "QST":
      return jurisdiction === "QC";
  }
}

export const JournalTax = z
  .strictObject({
    tax_kind: TaxKind.optional(),
    jurisdiction: TaxJurisdiction,
    rule: Identifier,
    tax_class: Identifier,
    base: SignedDecimalAmount,
    gross: SignedDecimalAmount,
    rebate: SignedDecimalAmount,
    collected: SignedDecimalAmount,
  })
  .superRefine((tax, ctx) => {
    const gross = parseDecimalToBigInt(tax.gross);
    const rebate = parseDecimalToBigInt(tax.rebate);
    const collected = parseDecimalToBigInt(tax.collected);
    if (gross - rebate !== collected) {
      ctx.addIssue({
        code: "custom",
        path: ["collected"],
        message: "gross minus rebate must equal collected",
      });
    }
    if (tax.tax_kind !== undefined && !taxKindAllowedInJurisdiction(tax.tax_kind, tax.jurisdiction)) {
      ctx.addIssue({
        code: "custom",
        path: ["jurisdiction"],
        message: `${tax.tax_kind} is not valid in ${tax.jurisdiction}`,
      });
    }
  });
export type JournalTax = z.infer<typeof JournalTax>;

/** A zero-rated export charges nothing, but its base must still reach the books. */
function isExportRecord(role: PostingRole, jurisdiction: TaxJurisdiction | undefined, hasBase: boolean, hasGross: boolean): boolean {
  return role === "tax_component" && jurisdiction === "EXPORT" && hasBase && !hasGross;
}

export const JournalLine = z
  .strictObject({
    key: z.uuid(),
    role: PostingRole,
    side: PostingSide,
    amount: DecimalAmount,
    category: Identifier.optional(),
    memo: z.string().min(1),
    tax: JournalTax.optional(),
  })
  .superRefine((line, ctx) => {
    const { role, tax } = line;
    if (line.amount === "0.00" && !isExportRecord(role, tax?.jurisdiction, tax?.base !== "0.00", tax?.gross !== "0.00")) {
      ctx.addIssue({ code: "custom", path: ["amount"], message: "expected a positive decimal amount" });
    }
    if ((role === "tax_component" || role === "pos_rebate") && !tax) {
      ctx.addIssue({ code: "custom", path: ["tax"], message: `${role} lines need tax detail` });
    }
  });
export type JournalLine = z.infer<typeof JournalLine>;

export const PostingBatchSource = z.strictObject({
  system: SourceSystem,
  tenant: Identifier,
});
export type PostingBatchSource = z.infer<typeof PostingBatchSource>;

export const PostingBatchTotals = z.strictObject({
  debits: DecimalAmount,
  credits: DecimalAmount,
  balanced: z.boolean(),
  difference: SignedDecimalAmount,
  lines: z.number().int().nonnegative(),
});
export type PostingBatchTotals = z.infer<typeof PostingBatchTotals>;

export const PostingBatch = z
  .strictObject({
    schema: z.literal(POSTING_BATCH_SCHEMA),
    plan_version: z.number().int().positive(),
    batch_id: z.uuid(),
    source: PostingBatchSource,
    legal_entity_ref: Identifier,
    business_date: IsoDate,
    timezone: IanaTimezone,
    kind: BatchKind,
    final: z.boolean(),
    lines: z.array(JournalLine),
    totals: PostingBatchTotals,
    payload_sha256: Sha256Hex,
  })
  .superRefine((batch, ctx) => {
    let debits = 0n;
    let credits = 0n;
    const seenKeys = new Set<string>();

    batch.lines.forEach((line, index) => {
      if (seenKeys.has(line.key)) {
        ctx.addIssue({
          code: "custom",
          path: ["lines", index, "key"],
          message: "duplicate line key",
        });
      }
      seenKeys.add(line.key);

      const amount = parseDecimalToBigInt(line.amount);
      if (line.side === "debit") debits += amount;
      else credits += amount;

      if (line.tax) {
        if (line.tax.tax_kind === undefined) {
          ctx.addIssue({ code: "custom", path: ["lines", index, "tax", "tax_kind"], message: "tax_kind is required" });
        }
        if (line.role === "tax_component") {
          const gross = parseDecimalToBigInt(line.tax.gross);
          const absoluteGross = gross < 0n ? -gross : gross;
          if (amount !== absoluteGross) {
            ctx.addIssue({
              code: "custom",
              path: ["lines", index, "amount"],
              message: "tax_component line amount must equal the absolute tax gross",
            });
          }
        } else if (line.role === "pos_rebate") {
          const rebate = parseDecimalToBigInt(line.tax.rebate);
          const absoluteRebate = rebate < 0n ? -rebate : rebate;
          if (amount !== absoluteRebate) {
            ctx.addIssue({
              code: "custom",
              path: ["lines", index, "amount"],
              message: "pos_rebate line amount must equal the absolute tax rebate",
            });
          }
        }
      }
    });

    const difference = debits - credits;
    if (batch.totals.debits !== bigintCentsToDecimal(debits)) {
      ctx.addIssue({ code: "custom", path: ["totals", "debits"], message: "totals.debits does not match the lines" });
    }
    if (batch.totals.credits !== bigintCentsToDecimal(credits)) {
      ctx.addIssue({ code: "custom", path: ["totals", "credits"], message: "totals.credits does not match the lines" });
    }
    if (batch.totals.difference !== bigintCentsToDecimal(difference)) {
      ctx.addIssue({ code: "custom", path: ["totals", "difference"], message: "totals.difference does not match the lines" });
    }
    if (batch.totals.balanced !== (difference === 0n)) {
      ctx.addIssue({ code: "custom", path: ["totals", "balanced"], message: "totals.balanced does not match the difference" });
    }
    if (batch.totals.balanced !== (batch.totals.difference === "0.00")) {
      ctx.addIssue({ code: "custom", path: ["totals", "balanced"], message: "balanced must be true exactly when difference is 0.00" });
    }
    if (batch.totals.lines !== batch.lines.length) {
      ctx.addIssue({ code: "custom", path: ["totals", "lines"], message: "totals.lines does not match the number of lines" });
    }
  });
export type PostingBatch = z.infer<typeof PostingBatch>;

const DraftCents = Cents.refine(Number.isSafeInteger, "expected a safe integer");

const postingTaxCentsFields = {
  jurisdiction: TaxJurisdiction,
  rule: Identifier,
  base_cents: DraftCents,
  gross_cents: DraftCents,
  rebate_cents: DraftCents,
  collected_cents: DraftCents,
};

function checkPostingTaxCents(
  tax: { tax_kind?: TaxKind | undefined; jurisdiction: TaxJurisdiction; gross_cents: number; rebate_cents: number; collected_cents: number },
  ctx: z.RefinementCtx,
): void {
  if (BigInt(tax.gross_cents) - BigInt(tax.rebate_cents) !== BigInt(tax.collected_cents)) {
    ctx.addIssue({
      code: "custom",
      path: ["collected_cents"],
      message: "gross_cents minus rebate_cents must equal collected_cents",
    });
  }
  if (tax.tax_kind !== undefined && !taxKindAllowedInJurisdiction(tax.tax_kind, tax.jurisdiction)) {
    ctx.addIssue({
      code: "custom",
      path: ["jurisdiction"],
      message: `${tax.tax_kind} is not valid in ${tax.jurisdiction}`,
    });
  }
}

export const PostingTaxDraft = z
  .strictObject({
    tax_kind: TaxKind.optional(),
    tax_class: Identifier,
    ...postingTaxCentsFields,
  })
  .superRefine(checkPostingTaxCents);
export type PostingTaxDraft = z.infer<typeof PostingTaxDraft>;

export const PostingDraft = z.strictObject({
  id: Identifier,
  role: PostingRole,
  side: PostingSide,
  cents: DraftCents,
  category: Identifier.optional(),
  memo: z.string().min(1),
  tax: PostingTaxDraft.optional(),
});
export type PostingDraft = z.infer<typeof PostingDraft>;

// Batch ids join these with ":", so a colon inside one could make two identities collide.
const IdentityPart = Identifier.refine((value) => !value.includes(":"), "must not contain a colon");

export const PostingBatchIdentity = z.strictObject({
  system: SourceSystem,
  kind: BatchKind,
  tenant: IdentityPart,
  legal_entity_ref: IdentityPart,
  business_date: IsoDate,
  discriminator: Identifier.optional(),
});
export type PostingBatchIdentity = z.infer<typeof PostingBatchIdentity>;

export const PostingBatchMeta = z.strictObject({
  system: SourceSystem,
  kind: BatchKind,
  tenant: IdentityPart,
  legal_entity_ref: IdentityPart,
  business_date: IsoDate,
  timezone: IanaTimezone,
  final: z.boolean(),
  plan_version: z.number().int().positive().optional(),
  discriminator: Identifier.optional(),
});
export type PostingBatchMeta = z.infer<typeof PostingBatchMeta>;

export const CanadianTaxComponent = z
  .strictObject({
    tax_kind: TaxKind,
    ...postingTaxCentsFields,
  })
  .superRefine(checkPostingTaxCents);
export type CanadianTaxComponent = z.infer<typeof CanadianTaxComponent>;

export const CanadianTaxDraftsInput = z.strictObject({
  id_prefix: Identifier,
  side: PostingSide,
  tax_class: Identifier,
  components: z.array(CanadianTaxComponent),
});
export type CanadianTaxDraftsInput = z.infer<typeof CanadianTaxDraftsInput>;

export async function postingBatchId(input: PostingBatchIdentity): Promise<string> {
  const identity = PostingBatchIdentity.parse(input);
  if (identity.kind === "supplier_bill_edi810" && identity.discriminator === undefined) {
    throw new Error("discriminator is required for supplier_bill_edi810 batches");
  }
  const base = `${identity.system}:${identity.kind}:${identity.tenant}:${identity.legal_entity_ref}:${identity.business_date}`;
  const name = identity.discriminator === undefined ? base : `${base}:${identity.discriminator}`;
  return uuidV5(name, POSTING_NAMESPACE);
}

export async function postingLineKey(batchId: string, lineId: string): Promise<string> {
  return uuidV5(`${batchId}:${lineId}`, POSTING_NAMESPACE);
}

function taxDraftToWire(tax: PostingTaxDraft): JournalTax {
  return {
    ...(tax.tax_kind !== undefined ? { tax_kind: tax.tax_kind } : {}),
    jurisdiction: tax.jurisdiction,
    rule: tax.rule,
    tax_class: tax.tax_class,
    base: centsToDecimal(tax.base_cents),
    gross: centsToDecimal(tax.gross_cents),
    rebate: centsToDecimal(tax.rebate_cents),
    collected: centsToDecimal(tax.collected_cents),
  };
}

export async function buildPostingBatch(drafts: PostingDraft[], meta: PostingBatchMeta): Promise<PostingBatch> {
  const parsedDrafts = z.array(PostingDraft).parse(drafts);
  const parsedMeta = PostingBatchMeta.parse(meta);
  const seenIds = new Set<string>();
  for (const draft of parsedDrafts) {
    if (seenIds.has(draft.id)) throw new Error(`duplicate posting draft id: ${draft.id}`);
    seenIds.add(draft.id);
  }

  const batchId = await postingBatchId({
    system: parsedMeta.system,
    kind: parsedMeta.kind,
    tenant: parsedMeta.tenant,
    legal_entity_ref: parsedMeta.legal_entity_ref,
    business_date: parsedMeta.business_date,
    ...(parsedMeta.discriminator !== undefined ? { discriminator: parsedMeta.discriminator } : {}),
  });

  const lines: JournalLine[] = [];
  let debits = 0n;
  let credits = 0n;

  for (const draft of parsedDrafts) {
    const { tax } = draft;
    if (draft.cents === 0 && !isExportRecord(draft.role, tax?.jurisdiction, tax?.base_cents !== 0, tax?.gross_cents !== 0)) continue;
    let side = draft.side;
    let absoluteCents = draft.cents;
    if (absoluteCents < 0) {
      absoluteCents = -absoluteCents;
      side = side === "debit" ? "credit" : "debit";
    }
    const cents = BigInt(absoluteCents);
    if (side === "debit") debits += cents;
    else credits += cents;

    const key = await postingLineKey(batchId, draft.id);
    lines.push({
      key,
      role: draft.role,
      side,
      amount: centsToDecimal(absoluteCents),
      ...(draft.category !== undefined ? { category: draft.category } : {}),
      memo: draft.memo,
      ...(draft.tax !== undefined ? { tax: taxDraftToWire(draft.tax) } : {}),
    });
  }

  const difference = debits - credits;
  const body = {
    schema: POSTING_BATCH_SCHEMA,
    plan_version: parsedMeta.plan_version ?? POSTING_PLAN_VERSION,
    batch_id: batchId,
    source: { system: parsedMeta.system, tenant: parsedMeta.tenant },
    legal_entity_ref: parsedMeta.legal_entity_ref,
    business_date: parsedMeta.business_date,
    timezone: parsedMeta.timezone,
    kind: parsedMeta.kind,
    final: parsedMeta.final,
    lines,
    totals: {
      debits: bigintCentsToDecimal(debits),
      credits: bigintCentsToDecimal(credits),
      balanced: difference === 0n,
      difference: bigintCentsToDecimal(difference),
      lines: lines.length,
    },
  };
  const payload_sha256 = await sha256Hex(canonicalJson(body));
  return PostingBatch.parse({ ...body, payload_sha256 });
}

export function computePayloadSha256(batch: Omit<PostingBatch, "payload_sha256"> | PostingBatch): Promise<string> {
  const { payload_sha256: _ignored, ...body } = batch as PostingBatch;
  return sha256Hex(canonicalJson(body));
}

function formatIssues(error: { issues: ReadonlyArray<{ path: readonly PropertyKey[]; message: string }> }): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.map(String).join(".");
    return `${path === "" ? "(root)" : path}: ${issue.message}`;
  });
}

export type PostingBatchVerification =
  | { ok: true; batch: PostingBatch }
  | { ok: false; reason: "invalid" | "hash_mismatch"; issues: string[] };

export async function verifyPostingBatch(input: unknown): Promise<PostingBatchVerification> {
  const parsed = PostingBatch.safeParse(input);
  if (!parsed.success) return { ok: false, reason: "invalid", issues: formatIssues(parsed.error) };

  let recomputed: string;
  try {
    // Hash the original members, before any parsing normalization.
    const { payload_sha256: _ignored, ...originalBody } = input as Record<string, unknown>;
    recomputed = await sha256Hex(canonicalJson(originalBody));
  } catch (error) {
    return {
      ok: false,
      reason: "invalid",
      issues: [error instanceof Error ? error.message : "posting batch cannot be canonicalized"],
    };
  }
  if (recomputed !== parsed.data.payload_sha256) {
    return {
      ok: false,
      reason: "hash_mismatch",
      issues: [`payload_sha256 mismatch: declared ${parsed.data.payload_sha256}, computed ${recomputed}`],
    };
  }
  return { ok: true, batch: parsed.data };
}

export function assertPostable(batch: PostingBatch): void {
  const reasons: string[] = [];
  if (!batch.final) reasons.push("batch is not final");
  if (!batch.totals.balanced || batch.totals.difference !== "0.00") reasons.push("batch is not balanced");
  if (reasons.length > 0) {
    throw new Error(`posting batch ${batch.batch_id} cannot be posted: ${reasons.join("; ")}`);
  }
}

export function canadianTaxDrafts(rawInput: CanadianTaxDraftsInput): PostingDraft[] {
  const input = CanadianTaxDraftsInput.parse(rawInput);
  const drafts: PostingDraft[] = [];
  const oppositeSide: PostingSide = input.side === "credit" ? "debit" : "credit";
  for (const component of input.components) {
    const tax: PostingTaxDraft = {
      tax_kind: component.tax_kind,
      jurisdiction: component.jurisdiction,
      rule: component.rule,
      tax_class: input.tax_class,
      base_cents: component.base_cents,
      gross_cents: component.gross_cents,
      rebate_cents: component.rebate_cents,
      collected_cents: component.collected_cents,
    };
    drafts.push({
      id: `${input.id_prefix}:tax:${input.tax_class}:${component.tax_kind}:${component.jurisdiction}:${component.rule}`,
      role: "tax_component",
      side: input.side,
      cents: component.gross_cents,
      category: input.tax_class,
      memo: `${component.tax_kind} (${component.rule})`,
      tax,
    });
    if (component.rebate_cents !== 0) {
      drafts.push({
        id: `${input.id_prefix}:rebate:${input.tax_class}:${component.tax_kind}:${component.jurisdiction}:${component.rule}`,
        role: "pos_rebate",
        side: oppositeSide,
        cents: component.rebate_cents,
        category: input.tax_class,
        memo: `${component.tax_kind} point-of-sale rebate (${component.rule})`,
        tax: { ...tax },
      });
    }
  }
  return drafts;
}

export const JournalFiledWebhook = z.strictObject({
  event: z.literal("journal.filed"),
  tenant: Identifier,
  legal_entity_ref: Identifier,
  business_date: IsoDate,
  revision: z.number().int().positive(),
  batch_id: z.uuid(),
  payload_sha256: Sha256Hex,
});
export type JournalFiledWebhook = z.infer<typeof JournalFiledWebhook>;

export type JournalFiledWebhookParseResult =
  | { ok: true; event: JournalFiledWebhook }
  | { ok: false; reason: "invalid_signature" | "invalid_payload"; issues: string[] };

export async function parseJournalFiledWebhook(input: {
  rawBody: string;
  signatureHeader: string;
  secret: string;
  nowSeconds: number;
}): Promise<JournalFiledWebhookParseResult> {
  const { rawBody, signatureHeader, secret, nowSeconds } = input;
  const verified = await verifyWebhook(rawBody, signatureHeader, secret, nowSeconds);
  if (!verified) {
    return { ok: false, reason: "invalid_signature", issues: ["webhook signature verification failed"] };
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawBody);
  } catch {
    return { ok: false, reason: "invalid_payload", issues: ["request body is not valid JSON"] };
  }
  const parsed = JournalFiledWebhook.safeParse(decoded);
  if (!parsed.success) return { ok: false, reason: "invalid_payload", issues: formatIssues(parsed.error) };
  return { ok: true, event: parsed.data };
}

export function matchesFiledJournal(event: JournalFiledWebhook, batch: PostingBatch): boolean {
  return (
    event.tenant === batch.source.tenant &&
    event.legal_entity_ref === batch.legal_entity_ref &&
    event.business_date === batch.business_date &&
    event.batch_id === batch.batch_id &&
    event.payload_sha256 === batch.payload_sha256
  );
}
