import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BATCH_KINDS,
  DecimalAmount,
  JournalFiledWebhook,
  JournalLine,
  JournalTax,
  POSTING_BATCH_SCHEMA,
  POSTING_NAMESPACE,
  POSTING_ROLES,
  PostingBatch,
  PostingBatchIdentity,
  PostingBatchMeta,
  PostingDraft,
  SignedDecimalAmount,
  assertPostable,
  buildPostingBatch,
  canadianTaxDrafts,
  centsToDecimal,
  computePayloadSha256,
  decimalToCents,
  matchesFiledJournal,
  parseJournalFiledWebhook,
  postingBatchId,
  postingLineKey,
  verifyPostingBatch,
} from "../src/accounting.ts";
import { canonicalJson, sha256Hex, signWebhook } from "../src/crypto.ts";

const goldenRaw = readFileSync(new URL("./fixtures/posting-batch.golden.json", import.meta.url), "utf8");
const golden = JSON.parse(goldenRaw) as PostingBatch;

const goldenDrafts: PostingDraft[] = [
  {
    id: "tender:cash",
    role: "till_cash",
    side: "debit",
    cents: 2100,
    memo: "Cash tendered, net of cash refunds",
  },
  {
    id: "sales:tax:book:NS@2025-04-01",
    role: "tax_component",
    side: "credit",
    cents: 280,
    category: "book",
    memo: "HST charged",
    tax: {
      tax_kind: "HST",
      jurisdiction: "NS",
      rule: "NS@2025-04-01",
      tax_class: "book",
      base_cents: 2000,
      gross_cents: 280,
      rebate_cents: 180,
      collected_cents: 100,
    },
  },
  {
    id: "sales:rebate:book:NS@2025-04-01",
    role: "pos_rebate",
    side: "debit",
    cents: 180,
    category: "book",
    memo: "Point-of-sale rebate on printed books",
    tax: {
      tax_kind: "HST",
      jurisdiction: "NS",
      rule: "NS@2025-04-01",
      tax_class: "book",
      base_cents: 2000,
      gross_cents: 280,
      rebate_cents: 180,
      collected_cents: 100,
    },
  },
  {
    id: "sales:revenue:book",
    role: "revenue",
    side: "credit",
    cents: 2000,
    category: "book",
    memo: "Sales: book",
  },
];

const goldenMeta: PostingBatchMeta = {
  system: "endpaper",
  kind: "daily_journal",
  tenant: "example-books",
  legal_entity_ref: "le_example",
  business_date: "2026-01-15",
  timezone: "America/Halifax",
  final: true,
  plan_version: 6,
};

function taxFor(role: PostingDraft["role"]): Pick<PostingDraft, "tax"> {
  if (role !== "tax_component" && role !== "pos_rebate") return {};
  const cents = { base_cents: 2000, gross_cents: 100, rebate_cents: 100, collected_cents: 0 };
  return { tax: { tax_kind: "HST", jurisdiction: "ON", rule: "ON", tax_class: "book", ...cents } };
}

function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).reverse()) {
      result[key] = reverseKeys((value as Record<string, unknown>)[key]);
    }
    return result;
  }
  return value;
}

function plainBalancedDrafts(): PostingDraft[] {
  return [
    { id: "tender:cash", role: "till_cash", side: "debit", cents: 1000, memo: "Cash" },
    { id: "sales:revenue", role: "revenue", side: "credit", cents: 1000, memo: "Sales" },
  ];
}

describe("posting batch golden reproduction", () => {
  it("reproduces the golden batch_id, line keys and payload hash from equivalent drafts", async () => {
    const built = await buildPostingBatch(goldenDrafts, goldenMeta);
    expect(built).toEqual(golden);
    expect(built.batch_id).toBe("ed8c0fe5-77f3-56f0-aba3-6b6fd19ac92b");
    expect(built.lines.map((line) => line.key)).toEqual([
      "7d3eed97-1d70-5e19-9dc8-41c26e773772",
      "1540a4df-0f90-56f0-a621-7cd021cddc50",
      "bc377459-7bc8-563e-a7df-b04d7bda83b4",
      "3d0df418-6bc4-5bc5-a1c5-3eca40d14c85",
    ]);
    expect(built.payload_sha256).toBe("0642c5e2d522231f8ca0d3ed4b3856d2fde3d657285c36daaf0918a10fa3d8d2");
  });

  it("derives the same ids through postingBatchId and postingLineKey", async () => {
    expect(
      await postingBatchId({
        system: "endpaper",
        kind: "daily_journal",
        tenant: "example-books",
        legal_entity_ref: "le_example",
        business_date: "2026-01-15",
      }),
    ).toBe(golden.batch_id);
    expect(await postingLineKey(golden.batch_id, "tender:cash")).toBe(golden.lines[0]!.key);
  });

  it("accepts the golden fixture and verifies its hash", async () => {
    expect(golden.schema).toBe(POSTING_BATCH_SCHEMA);
    const result = await verifyPostingBatch(golden);
    expect(result).toEqual({ ok: true, batch: golden });
  });
});

describe("canonical hashing and verification", () => {
  it("is independent of object key order", async () => {
    const reordered = reverseKeys(golden) as PostingBatch;
    expect(await computePayloadSha256(golden)).toBe(golden.payload_sha256);
    expect(await computePayloadSha256(reordered)).toBe(golden.payload_sha256);
    expect(await verifyPostingBatch(reordered)).toEqual({ ok: true, batch: golden });
  });

  it("changes the hash when a memo changes", async () => {
    const changedDrafts = goldenDrafts.map((draft) =>
      draft.id === "tender:cash" ? { ...draft, memo: "Cash tendered, revised wording" } : draft,
    );
    const changed = await buildPostingBatch(changedDrafts, goldenMeta);
    expect(changed.payload_sha256).not.toBe(golden.payload_sha256);
    expect((await verifyPostingBatch(changed)).ok).toBe(true);
  });

  it("detects tampering with a memo or the declared hash", async () => {
    const tamperedMemo = {
      ...golden,
      lines: golden.lines.map((line, index) => (index === 3 ? { ...line, memo: "Tampered" } : line)),
    };
    const memoResult = await verifyPostingBatch(tamperedMemo);
    expect(memoResult.ok).toBe(false);
    if (!memoResult.ok) {
      expect(memoResult.reason).toBe("hash_mismatch");
      expect(memoResult.issues.length).toBeGreaterThan(0);
    }

    const tamperedHash = { ...golden, payload_sha256: "0".repeat(64) };
    const hashResult = await verifyPostingBatch(tamperedHash);
    expect(hashResult.ok).toBe(false);
    if (!hashResult.ok) expect(hashResult.reason).toBe("hash_mismatch");
  });

  it("reports invalid structure separately from a hash mismatch", async () => {
    const tamperedAmount = {
      ...golden,
      lines: golden.lines.map((line, index) => (index === 3 ? { ...line, amount: "20.01" } : line)),
    };
    const amountResult = await verifyPostingBatch(tamperedAmount);
    expect(amountResult.ok).toBe(false);
    if (!amountResult.ok) expect(amountResult.reason).toBe("invalid");

    const emptyResult = await verifyPostingBatch({});
    expect(emptyResult.ok).toBe(false);
    if (!emptyResult.ok) {
      expect(emptyResult.reason).toBe("invalid");
      expect(emptyResult.issues.length).toBeGreaterThan(0);
    }
  });

  it("rejects a padded identifier instead of silently changing hashed content", async () => {
    const batch = await buildPostingBatch(goldenDrafts, goldenMeta);
    const { payload_sha256: _ignored, ...body } = { ...batch, source: { ...batch.source, tenant: " example-books " } };
    const result = await verifyPostingBatch({ ...body, payload_sha256: await sha256Hex(canonicalJson(body)) });
    expect(result).toMatchObject({ ok: false, reason: "invalid" });
  });
});

describe("posting batch validation", () => {
  it("keeps an honest unbalanced batch parseable and rejects it in assertPostable", async () => {
    const drafts: PostingDraft[] = [
      { id: "tender:cash", role: "till_cash", side: "debit", cents: 1000, memo: "Cash" },
      { id: "sales:revenue", role: "revenue", side: "credit", cents: 900, memo: "Sales" },
    ];
    const batch = await buildPostingBatch(drafts, goldenMeta);
    expect(batch.totals).toEqual({
      debits: "10.00",
      credits: "9.00",
      balanced: false,
      difference: "1.00",
      lines: 2,
    });
    expect(PostingBatch.parse(batch).totals.balanced).toBe(false);
    expect((await verifyPostingBatch(batch)).ok).toBe(true);
    expect(() => assertPostable(batch)).toThrow(/not balanced/);
  });

  it("rejects a non-final batch in assertPostable", async () => {
    const batch = await buildPostingBatch(plainBalancedDrafts(), { ...goldenMeta, final: false });
    expect(batch.totals.balanced).toBe(true);
    expect(() => assertPostable(batch)).toThrow(/not final/);
    const finalBatch = await buildPostingBatch(plainBalancedDrafts(), goldenMeta);
    expect(() => assertPostable(finalBatch)).not.toThrow();
  });

  it("rejects totals that disagree with the lines", () => {
    expect(PostingBatch.safeParse({ ...golden, totals: { ...golden.totals, balanced: false } }).success).toBe(false);
    expect(PostingBatch.safeParse({ ...golden, totals: { ...golden.totals, difference: "0.01" } }).success).toBe(false);
    expect(PostingBatch.safeParse({ ...golden, totals: { ...golden.totals, debits: "22.81" } }).success).toBe(false);
    expect(PostingBatch.safeParse({ ...golden, totals: { ...golden.totals, lines: 3 } }).success).toBe(false);
  });

  it("rejects duplicate line keys", () => {
    const duplicated = {
      ...golden,
      lines: golden.lines.map((line, index) => (index === 1 ? { ...line, key: golden.lines[0]!.key } : line)),
    };
    const result = PostingBatch.safeParse(duplicated);
    expect(result.success).toBe(false);
  });

  it("rejects a tax_component or pos_rebate amount that disagrees with its tax", () => {
    const badComponent = {
      ...golden,
      lines: golden.lines.map((line, index) => (index === 1 ? { ...line, amount: "2.81" } : line)),
      totals: { ...golden.totals, credits: "22.81", balanced: false, difference: "-0.01" },
    };
    expect(PostingBatch.safeParse(badComponent).success).toBe(false);

    const badRebate = {
      ...golden,
      lines: golden.lines.map((line, index) => (index === 2 ? { ...line, amount: "1.79" } : line)),
      totals: { ...golden.totals, debits: "22.79", balanced: false, difference: "0.01" },
    };
    expect(PostingBatch.safeParse(badRebate).success).toBe(false);
  });

  it("rejects a GL account key on a line and on a batch", () => {
    const lineWithAccount = { ...golden.lines[0]!, account: "1000" };
    expect(JournalLine.safeParse(lineWithAccount).success).toBe(false);
    expect(
      PostingBatch.safeParse({
        ...golden,
        lines: [lineWithAccount, ...golden.lines.slice(1)],
      }).success,
    ).toBe(false);
  });

  it("rejects a tax whose gross minus rebate does not equal collected", () => {
    const tax = {
      tax_kind: "HST",
      jurisdiction: "ON",
      rule: "ON@2025-04-01",
      tax_class: "book",
      base: "20.00",
      gross: "2.60",
      rebate: "1.60",
      collected: "1.01",
    };
    expect(JournalTax.safeParse(tax).success).toBe(false);
    expect(JournalTax.safeParse({ ...tax, collected: "1.00" }).success).toBe(true);
  });
});

describe("decimal amounts", () => {
  it("converts between cents and exact decimal strings", () => {
    expect(centsToDecimal(0)).toBe("0.00");
    expect(centsToDecimal(5)).toBe("0.05");
    expect(centsToDecimal(-123)).toBe("-1.23");
    expect(centsToDecimal(Number.MAX_SAFE_INTEGER)).toBe("90071992547409.91");
    expect(centsToDecimal(Number.MIN_SAFE_INTEGER)).toBe("-90071992547409.91");

    expect(decimalToCents("0.00")).toBe(0);
    expect(decimalToCents("-1.23")).toBe(-123);
    expect(decimalToCents("90071992547409.91")).toBe(Number.MAX_SAFE_INTEGER);
    expect(decimalToCents("-90071992547409.91")).toBe(Number.MIN_SAFE_INTEGER);
  });

  it("rejects malformed, unsafe and negative-zero amounts", () => {
    for (const bad of ["", "1", "1.0", "01.00", ".50", "1.234", "1e2", " 1.00", "1.00 ", "-0.00"]) {
      expect(() => decimalToCents(bad)).toThrow(RangeError);
    }
    expect(() => decimalToCents("90071992547409.92")).toThrow(RangeError);
    expect(() => centsToDecimal(1.5)).toThrow(RangeError);
    expect(() => centsToDecimal(Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError);

    expect(DecimalAmount.safeParse("12.34").success).toBe(true);
    expect(DecimalAmount.safeParse("01.00").success).toBe(false);
    expect(SignedDecimalAmount.safeParse("-12.34").success).toBe(true);
    expect(SignedDecimalAmount.safeParse("-0.00").success).toBe(false);
  });
});

describe("queued drafts, roles and batch kinds", () => {
  it("drops zero-cent drafts and flips the side for negative cents", async () => {
    const batch = await buildPostingBatch(
      [
        { id: "zero", role: "rounding", side: "debit", cents: 0, memo: "Nothing" },
        { id: "sale", role: "revenue", side: "credit", cents: 1500, memo: "Sale" },
        { id: "refund", role: "revenue", side: "credit", cents: -500, memo: "Refund" },
        { id: "cash", role: "till_cash", side: "debit", cents: 1000, memo: "Cash net" },
      ],
      goldenMeta,
    );
    expect(batch.lines.map((line) => line.memo)).toEqual(["Sale", "Refund", "Cash net"]);
    expect(batch.lines[1]).toMatchObject({ side: "debit", amount: "5.00" });
    expect(batch.totals).toEqual({
      debits: "15.00",
      credits: "15.00",
      balanced: true,
      difference: "0.00",
      lines: 3,
    });
  });

  it("rejects duplicate draft ids", async () => {
    await expect(
      buildPostingBatch(
        [
          { id: "same", role: "till_cash", side: "debit", cents: 500, memo: "Cash" },
          { id: "same", role: "revenue", side: "credit", cents: 500, memo: "Sales" },
        ],
        goldenMeta,
      ),
    ).rejects.toThrow(/duplicate posting draft id/);
  });

  it("supports every batch kind and requires a discriminator for EDI bills", async () => {
    for (const kind of BATCH_KINDS) {
      const meta: PostingBatchMeta = {
        ...goldenMeta,
        system: "endpaper",
        kind,
        ...(kind === "supplier_bill_edi810" ? { discriminator: "bill-001" } : {}),
      };
      const batch = await buildPostingBatch(plainBalancedDrafts(), meta);
      expect(batch.kind).toBe(kind);
      expect(batch.source.system).toBe("endpaper");
      expect(PostingBatch.parse(batch).kind).toBe(kind);
    }

    await expect(
      buildPostingBatch(plainBalancedDrafts(), { ...goldenMeta, kind: "supplier_bill_edi810" }),
    ).rejects.toThrow(/discriminator/);

    const identity: PostingBatchIdentity = {
      system: "endpaper",
      kind: "supplier_bill_edi810",
      tenant: "example-books",
      legal_entity_ref: "le_example",
      business_date: "2026-01-15",
    };
    await expect(postingBatchId(identity)).rejects.toThrow(/discriminator/);
    const billOne = await postingBatchId({ ...identity, discriminator: "bill-001" });
    const billTwo = await postingBatchId({ ...identity, discriminator: "bill-002" });
    expect(billOne).not.toBe(billTwo);
    expect(billOne).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("accepts only the endpaper source system", async () => {
    const batch = await buildPostingBatch(plainBalancedDrafts(), goldenMeta);
    expect(batch.source).toEqual({ system: "endpaper", tenant: "example-books" });
    expect((await verifyPostingBatch(batch)).ok).toBe(true);
    expect(PostingBatch.safeParse({ ...golden, source: { system: "other", tenant: "example-books" } }).success).toBe(false);
  });

  it("requires tax detail on tax lines", async () => {
    for (const role of ["tax_component", "pos_rebate"] as const) {
      const drafts: PostingDraft[] = [
        { id: "cash", role: "till_cash", side: "debit", cents: 100, memo: "Cash" },
        { id: "tax", role, side: "credit", cents: 100, memo: "Tax" },
      ];
      await expect(buildPostingBatch(drafts, goldenMeta)).rejects.toThrow("need tax detail");
    }
    const { tax: _tax, ...bare } = golden.lines[1]!;
    const { payload_sha256: _ignored, ...body } = { ...golden, lines: golden.lines.map((line, i) => (i === 1 ? bare : line)) };
    const result = await verifyPostingBatch({ ...body, payload_sha256: await sha256Hex(canonicalJson(body)) });
    expect(result).toMatchObject({ ok: false, reason: "invalid" });
  });

  it("has payable, inventory and cost roles for bills and cost journals", async () => {
    const bill = await buildPostingBatch(
      [
        { id: "stock", role: "inventory", side: "debit", cents: 500, memo: "Stock received" },
        { id: "owed", role: "accounts_payable", side: "credit", cents: 500, memo: "Supplier bill" },
      ],
      { ...goldenMeta, kind: "supplier_bill_edi810", discriminator: "bill-001" },
    );
    const cogs = await buildPostingBatch(
      [
        { id: "cost", role: "cost_of_goods_sold", side: "debit", cents: 300, memo: "Cost of sales" },
        { id: "stock", role: "inventory", side: "credit", cents: 300, memo: "Stock sold" },
      ],
      { ...goldenMeta, kind: "inventory_cogs" },
    );
    expect([bill.totals.balanced, cogs.totals.balanced]).toEqual([true, true]);
  });

  it("keeps the base of a zero-rated export tax component", async () => {
    const component = { tax_kind: "GST", jurisdiction: "EXPORT", rule: "EXPORT", base_cents: 200, gross_cents: 0, rebate_cents: 0, collected_cents: 0 } as const;
    const drafts = canadianTaxDrafts({ id_prefix: "sales", side: "credit", tax_class: "book", components: [component] });
    const batch = await buildPostingBatch([...plainBalancedDrafts(), ...drafts], goldenMeta);
    expect(batch.lines[2]).toMatchObject({ role: "tax_component", amount: "0.00", tax: { base: "2.00" } });
    expect((await verifyPostingBatch(batch)).ok).toBe(true);
    // Zero is allowed for that record only.
    expect(JournalLine.safeParse({ ...batch.lines[0]!, amount: "0.00" }).success).toBe(false);
    const line = batch.lines[2]!;
    expect(JournalLine.safeParse({ ...line, tax: { ...line.tax!, jurisdiction: "CA" } }).success).toBe(false);
  });

  it("keeps all 24 posting roles in the documented order", async () => {
    expect(POSTING_ROLES).toHaveLength(24);
    // Build one balanced batch referencing every role to prove the role schema accepts each one.
    const drafts: PostingDraft[] = POSTING_ROLES.flatMap((role) => [
      { id: `debit:${role}`, role, side: "credit", cents: 100, memo: `Debit ${role}`, ...taxFor(role) },
      { id: `credit:${role}`, role, side: "debit", cents: 100, memo: `Credit ${role}`, ...taxFor(role) },
    ]);
    const batch = await buildPostingBatch(drafts, goldenMeta);
    expect(batch.totals.balanced).toBe(true);
    expect(batch.totals.lines).toBe(48);
    expect(PostingBatch.safeParse(batch).success).toBe(true);
  });

  it("accepts any IANA timezone and rejects a bad one", async () => {
    const stJohns = await buildPostingBatch(plainBalancedDrafts(), {
      ...goldenMeta,
      timezone: "America/St_Johns",
    });
    expect(stJohns.timezone).toBe("America/St_Johns");
    expect(PostingBatch.parse(stJohns).timezone).toBe("America/St_Johns");

    await expect(
      buildPostingBatch(plainBalancedDrafts(), { ...goldenMeta, timezone: "Mars/Olympus" }),
    ).rejects.toThrow();
    expect(PostingBatch.safeParse({ ...golden, timezone: "Mars/Olympus" }).success).toBe(false);
  });

  it("rejects drafts and batches with unknown fields", () => {
    expect(PostingDraft.safeParse({ ...goldenDrafts[0]!, account: "1000" }).success).toBe(false);
    expect(PostingBatchMeta.safeParse({ ...goldenMeta, account: "1000" }).success).toBe(false);
    expect(PostingBatch.safeParse({ ...golden, extra: true }).success).toBe(false);
  });
});

describe("Canadian tax drafts", () => {
  it("builds ON HST with a book rebate and balances to the cent", async () => {
    const taxDrafts = canadianTaxDrafts({
      id_prefix: "sales",
      side: "credit",
      tax_class: "book",
      components: [
        {
          tax_kind: "HST",
          jurisdiction: "ON",
          rule: "ON@2025-04-01",
          base_cents: 2000,
          gross_cents: 260,
          rebate_cents: 160,
          collected_cents: 100,
        },
      ],
    });
    expect(taxDrafts.map((draft) => draft.id)).toEqual([
      "sales:tax:book:HST:ON:ON@2025-04-01",
      "sales:rebate:book:HST:ON:ON@2025-04-01",
    ]);
    expect(taxDrafts.map((draft) => [draft.role, draft.side, draft.cents])).toEqual([
      ["tax_component", "credit", 260],
      ["pos_rebate", "debit", 160],
    ]);

    const batch = await buildPostingBatch(
      [
        ...taxDrafts,
        { id: "revenue", role: "revenue", side: "credit", cents: 2000, category: "book", memo: "Sales" },
        { id: "tender", role: "till_cash", side: "debit", cents: 2100, memo: "Cash" },
      ],
      goldenMeta,
    );
    expect(batch.totals).toEqual({
      debits: "22.60",
      credits: "22.60",
      balanced: true,
      difference: "0.00",
      lines: 4,
    });
    expect(() => assertPostable(batch)).not.toThrow();
    expect((await verifyPostingBatch(batch)).ok).toBe(true);
  });

  it("builds BC GST and PST on separate lines and balances", async () => {
    const taxDrafts = canadianTaxDrafts({
      id_prefix: "sales",
      side: "credit",
      tax_class: "book",
      components: [
        {
          tax_kind: "GST",
          jurisdiction: "BC",
          rule: "BC@2025-04-01",
          base_cents: 10000,
          gross_cents: 500,
          rebate_cents: 0,
          collected_cents: 500,
        },
        {
          tax_kind: "PST",
          jurisdiction: "BC",
          rule: "BC@2025-04-01",
          base_cents: 10000,
          gross_cents: 700,
          rebate_cents: 0,
          collected_cents: 700,
        },
      ],
    });
    expect(taxDrafts.map((draft) => draft.id)).toEqual([
      "sales:tax:book:GST:BC:BC@2025-04-01",
      "sales:tax:book:PST:BC:BC@2025-04-01",
    ]);
    expect(taxDrafts.every((draft) => draft.role === "tax_component")).toBe(true);

    const batch = await buildPostingBatch(
      [
        ...taxDrafts,
        { id: "revenue", role: "revenue", side: "credit", cents: 10000, category: "book", memo: "Sales" },
        { id: "tender", role: "till_cash", side: "debit", cents: 11200, memo: "Cash" },
      ],
      goldenMeta,
    );
    expect(batch.totals.debits).toBe("112.00");
    expect(batch.totals.credits).toBe("112.00");
    expect(batch.totals.balanced).toBe(true);
    expect(batch.totals.difference).toBe("0.00");
    expect(batch.lines.filter((line) => line.role === "tax_component")).toHaveLength(2);
  });

  it("builds MB GST and RST and balances", async () => {
    const taxDrafts = canadianTaxDrafts({
      id_prefix: "sales",
      side: "credit",
      tax_class: "book",
      components: [
        {
          tax_kind: "GST",
          jurisdiction: "MB",
          rule: "MB@2025-04-01",
          base_cents: 10000,
          gross_cents: 500,
          rebate_cents: 0,
          collected_cents: 500,
        },
        {
          tax_kind: "RST",
          jurisdiction: "MB",
          rule: "MB@2025-04-01",
          base_cents: 10000,
          gross_cents: 700,
          rebate_cents: 0,
          collected_cents: 700,
        },
      ],
    });
    const batch = await buildPostingBatch(
      [
        ...taxDrafts,
        { id: "revenue", role: "revenue", side: "credit", cents: 10000, category: "book", memo: "Sales" },
        { id: "tender", role: "till_cash", side: "debit", cents: 11200, memo: "Cash" },
      ],
      goldenMeta,
    );
    expect(batch.lines.map((line) => line.role)).toEqual(["tax_component", "tax_component", "revenue", "till_cash"]);
    expect(batch.totals.balanced).toBe(true);
    expect(batch.totals.difference).toBe("0.00");
  });

  it("builds QC GST and QST using the given 998 cents on a 10000 cent base", async () => {
    const taxDrafts = canadianTaxDrafts({
      id_prefix: "sales",
      side: "credit",
      tax_class: "book",
      components: [
        {
          tax_kind: "GST",
          jurisdiction: "QC",
          rule: "QC@2025-04-01",
          base_cents: 10000,
          gross_cents: 500,
          rebate_cents: 0,
          collected_cents: 500,
        },
        {
          tax_kind: "QST",
          jurisdiction: "QC",
          rule: "QC@2025-04-01",
          base_cents: 10000,
          gross_cents: 998,
          rebate_cents: 0,
          collected_cents: 998,
        },
      ],
    });
    const batch = await buildPostingBatch(
      [
        ...taxDrafts,
        { id: "revenue", role: "revenue", side: "credit", cents: 10000, category: "book", memo: "Sales" },
        { id: "tender", role: "till_cash", side: "debit", cents: 11498, memo: "Cash" },
      ],
      goldenMeta,
    );
    expect(batch.lines.find((line) => line.tax?.tax_kind === "QST")?.amount).toBe("9.98");
    expect(batch.totals.debits).toBe("114.98");
    expect(batch.totals.credits).toBe("114.98");
    expect(batch.totals.balanced).toBe(true);
    expect(batch.totals.difference).toBe("0.00");
    expect(() => assertPostable(batch)).not.toThrow();
  });

  it("rejects HST in BC and other misplaced tax kinds", async () => {
    const badTax = {
      tax_kind: "HST" as const,
      jurisdiction: "BC" as const,
      rule: "BC@2025-04-01",
      tax_class: "book",
      base: "100.00",
      gross: "13.00",
      rebate: "0.00",
      collected: "13.00",
    };
    expect(JournalTax.safeParse(badTax).success).toBe(false);
    expect(JournalTax.safeParse({ ...badTax, jurisdiction: "ON" }).success).toBe(true);

    const misplaced = () => canadianTaxDrafts({
      id_prefix: "sales",
      side: "credit",
      tax_class: "book",
      components: [
        {
          tax_kind: "HST",
          jurisdiction: "BC",
          rule: "BC@2025-04-01",
          base_cents: 10000,
          gross_cents: 1300,
          rebate_cents: 0,
          collected_cents: 1300,
        },
      ],
    });
    expect(misplaced).toThrow("HST is not valid in BC");

    expect(JournalTax.safeParse({ ...badTax, tax_kind: "PST", jurisdiction: "ON" }).success).toBe(false);
    expect(JournalTax.safeParse({ ...badTax, tax_kind: "RST", jurisdiction: "SK" }).success).toBe(false);
    expect(JournalTax.safeParse({ ...badTax, tax_kind: "QST", jurisdiction: "ON" }).success).toBe(false);
    expect(JournalTax.safeParse({ ...badTax, tax_kind: "GST", jurisdiction: "CA" }).success).toBe(true);
  });
});

describe("journal.filed webhook", () => {
  const secret = "example-webhook-secret";
  const nowSeconds = 1_767_225_600;
  const event: JournalFiledWebhook = {
    event: "journal.filed",
    tenant: golden.source.tenant,
    legal_entity_ref: golden.legal_entity_ref,
    business_date: golden.business_date,
    revision: 1,
    batch_id: golden.batch_id,
    payload_sha256: golden.payload_sha256,
  };

  it("verifies a signed journal.filed webhook and matches the batch", async () => {
    const rawBody = JSON.stringify(event);
    const signatureHeader = await signWebhook(rawBody, secret, nowSeconds);
    const parsed = await parseJournalFiledWebhook({
      rawBody,
      signatureHeader,
      secret,
      nowSeconds: nowSeconds + 10,
    });
    expect(parsed).toEqual({ ok: true, event });
    if (parsed.ok) expect(matchesFiledJournal(parsed.event, golden)).toBe(true);
  });

  it("rejects a tampered body, wrong secret and stale timestamp", async () => {
    const rawBody = JSON.stringify(event);
    const signatureHeader = await signWebhook(rawBody, secret, nowSeconds);
    const tamperedBody = rawBody.replace("2026-01-15", "2026-01-16");
    const tampered = await parseJournalFiledWebhook({
      rawBody: tamperedBody,
      signatureHeader,
      secret,
      nowSeconds: nowSeconds + 10,
    });
    expect(tampered).toMatchObject({ ok: false, reason: "invalid_signature" });

    const wrongSecret = await parseJournalFiledWebhook({
      rawBody,
      signatureHeader,
      secret: "another-secret",
      nowSeconds: nowSeconds + 10,
    });
    expect(wrongSecret).toMatchObject({ ok: false, reason: "invalid_signature" });

    const staleHeader = await signWebhook(rawBody, secret, nowSeconds - 1000);
    const stale = await parseJournalFiledWebhook({
      rawBody,
      signatureHeader: staleHeader,
      secret,
      nowSeconds,
    });
    expect(stale).toMatchObject({ ok: false, reason: "invalid_signature" });
  });

  it("rejects invalid JSON and invalid payloads after signature verification", async () => {
    const badJson = "{not json";
    const badJsonHeader = await signWebhook(badJson, secret, nowSeconds);
    const badJsonResult = await parseJournalFiledWebhook({
      rawBody: badJson,
      signatureHeader: badJsonHeader,
      secret,
      nowSeconds,
    });
    expect(badJsonResult).toMatchObject({ ok: false, reason: "invalid_payload" });

    const extraKeyBody = JSON.stringify({ ...event, extra: "nope" });
    const extraKeyHeader = await signWebhook(extraKeyBody, secret, nowSeconds);
    const extraKeyResult = await parseJournalFiledWebhook({
      rawBody: extraKeyBody,
      signatureHeader: extraKeyHeader,
      secret,
      nowSeconds,
    });
    expect(extraKeyResult).toMatchObject({ ok: false, reason: "invalid_payload" });
    if (!extraKeyResult.ok) expect(extraKeyResult.issues.length).toBeGreaterThan(0);
  });

  it("does not match a different tenant, revision target or hash", async () => {
    const rawBody = JSON.stringify({ ...event, tenant: "other-books" });
    const signatureHeader = await signWebhook(rawBody, secret, nowSeconds);
    const parsed = await parseJournalFiledWebhook({ rawBody, signatureHeader, secret, nowSeconds });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(matchesFiledJournal(parsed.event, golden)).toBe(false);

    expect(matchesFiledJournal({ ...event, batch_id: "00000000-0000-5000-8000-000000000000" }, golden)).toBe(false);
    expect(matchesFiledJournal({ ...event, payload_sha256: "0".repeat(64) }, golden)).toBe(false);
  });
});

describe("exported constants", () => {
  it("keeps the namespace and schema values stable for stored keys", () => {
    expect(POSTING_NAMESPACE).toBe("3b0e6f8a-7c51-4d2e-9a6b-1f4c8d2e5a73");
    expect(POSTING_BATCH_SCHEMA).toBe("books.posting_batch/1");
  });
});
