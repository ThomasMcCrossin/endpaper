import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DecimalAmount,
  JournalLine,
  JournalTax,
  PostingBatch,
  SignedDecimalAmount,
  assertPostable,
  buildPostingBatch,
  canadianTaxDrafts,
  centsToDecimal,
  postingBatchId,
  verifyPostingBatch,
} from "../src/accounting.ts";
import type { CanadianTaxComponent, PostingBatchMeta, PostingDraft } from "../src/accounting.ts";

const golden = JSON.parse(readFileSync(new URL("./fixtures/posting-batch.golden.json", import.meta.url), "utf8"));

const meta: PostingBatchMeta = {
  system: "endpaper",
  kind: "daily_journal",
  tenant: "example-books",
  legal_entity_ref: "le_example",
  business_date: "2026-01-15",
  timezone: "America/Halifax",
  final: true,
  plan_version: 6,
};

const hst = {
  tax_kind: "HST",
  jurisdiction: "NS",
  rule: "NS@2025-04-01",
  tax_class: "book",
  base_cents: 2000,
  gross_cents: 280,
  rebate_cents: 180,
  collected_cents: 100,
} as const;

const till = (cents: number): PostingDraft => ({
  id: "tender:cash",
  role: "till_cash",
  side: "debit",
  cents,
  memo: "Cash tendered, net of cash refunds",
});
const sales = (cents: number): PostingDraft => ({
  id: "sales:revenue:book",
  role: "revenue",
  side: "credit",
  cents,
  category: "book",
  memo: "Sales: book",
});

const goldenDrafts: PostingDraft[] = [
  till(2100),
  {
    id: "sales:tax:book:NS@2025-04-01",
    role: "tax_component",
    side: "credit",
    cents: 280,
    category: "book",
    memo: "HST charged",
    tax: hst,
  },
  {
    id: "sales:rebate:book:NS@2025-04-01",
    role: "pos_rebate",
    side: "debit",
    cents: 180,
    category: "book",
    memo: "Point-of-sale rebate on printed books",
    tax: hst,
  },
  sales(2000),
];

/** The golden batch with one line or the totals changed. */
const withLine = (index: number, change: object) => ({
  ...golden,
  lines: golden.lines.map((line: object, i: number) => (i === index ? { ...line, ...change } : line)),
});
const withTotals = (change: object) => ({ ...golden, totals: { ...golden.totals, ...change } });

describe("posting batch identity and hash", () => {
  it("reproduces the golden batch id, line keys and payload hash", async () => {
    const batch = await buildPostingBatch(goldenDrafts, meta);
    expect(batch.batch_id).toBe("ed8c0fe5-77f3-56f0-aba3-6b6fd19ac92b");
    expect(batch.lines.map((line) => line.key)).toEqual([
      "7d3eed97-1d70-5e19-9dc8-41c26e773772",
      "1540a4df-0f90-56f0-a621-7cd021cddc50",
      "bc377459-7bc8-563e-a7df-b04d7bda83b4",
      "3d0df418-6bc4-5bc5-a1c5-3eca40d14c85",
    ]);
    expect(batch.payload_sha256).toBe("0642c5e2d522231f8ca0d3ed4b3856d2fde3d657285c36daaf0918a10fa3d8d2");
    expect(batch).toEqual(golden);
  });

  it("verifies whatever the key order and hashes a changed memo differently", async () => {
    const reordered = Object.fromEntries(Object.entries(golden).reverse());
    expect(await verifyPostingBatch(reordered)).toMatchObject({ ok: true });
    const changed = await buildPostingBatch([{ ...till(2100), memo: "Cash" }, ...goldenDrafts.slice(1)], meta);
    expect(changed.payload_sha256).not.toBe("0642c5e2d522231f8ca0d3ed4b3856d2fde3d657285c36daaf0918a10fa3d8d2");
  });

  it("fails verification of a tampered batch", async () => {
    expect(await verifyPostingBatch(withLine(3, { memo: "Tampered" }))).toMatchObject({
      ok: false,
      reason: "hash_mismatch",
    });
    expect(await verifyPostingBatch(withLine(3, { amount: "20.01" }))).toMatchObject({ ok: false, reason: "invalid" });
  });

  it("never gives two different identities the same batch id", async () => {
    const identity = { system: "endpaper", kind: "daily_journal", business_date: "2026-01-15" } as const;
    await expect(postingBatchId({ ...identity, tenant: "a:b", legal_entity_ref: "c" })).rejects.toThrow("colon");
    await expect(postingBatchId({ ...identity, tenant: "a", legal_entity_ref: "b:c" })).rejects.toThrow("colon");

    const bill = { ...identity, kind: "supplier_bill_edi810", tenant: "a", legal_entity_ref: "b" } as const;
    await expect(postingBatchId(bill)).rejects.toThrow("discriminator");
    const first = await postingBatchId({ ...bill, discriminator: "bill-1" });
    expect(await postingBatchId({ ...bill, discriminator: "bill-2" })).not.toBe(first);
  });
});

describe("what may be posted", () => {
  it("refuses to post an unbalanced or non-final batch", async () => {
    const unbalanced = await buildPostingBatch([till(1000), sales(900)], meta);
    expect(unbalanced.totals).toMatchObject({ balanced: false, difference: "1.00" });
    expect(() => assertPostable(unbalanced)).toThrow("not balanced");
    const misstated = { ...unbalanced, totals: { ...unbalanced.totals, difference: "2.00" } };
    expect(PostingBatch.safeParse(misstated).success).toBe(false);

    const open = await buildPostingBatch([till(1000), sales(1000)], { ...meta, final: false });
    expect(() => assertPostable(open)).toThrow("not final");
  });

  it("refuses duplicate line keys and totals that do not match the lines", () => {
    expect(PostingBatch.safeParse(golden).success).toBe(true);
    expect(PostingBatch.safeParse(withLine(1, { key: golden.lines[0].key })).success).toBe(false);
    for (const wrong of [
      { debits: "22.81" },
      { credits: "22.81" },
      { difference: "0.01" },
      { balanced: false },
      { lines: 3 },
    ]) {
      expect(PostingBatch.safeParse(withTotals(wrong)).success, JSON.stringify(wrong)).toBe(false);
    }
  });

  it("refuses an amount that disagrees with its tax detail", async () => {
    for (const [index, cents] of [[1, 281], [2, 179]] as const) {
      const drafts = goldenDrafts.map((draft, i) => (i === index ? { ...draft, cents } : draft));
      await expect(buildPostingBatch(drafts, meta)).rejects.toThrow("must equal the absolute tax");
    }
    expect(JournalTax.safeParse({ ...golden.lines[1].tax, collected: "1.01" }).success).toBe(false);
    const drafts = [{ ...goldenDrafts[1]!, tax: { ...hst, collected_cents: 101 } }];
    await expect(buildPostingBatch(drafts, meta)).rejects.toThrow("must equal collected_cents");
  });

  it("requires tax lines to carry tax detail that names the tax", async () => {
    const { tax: _tax, ...bare } = goldenDrafts[1]!;
    await expect(buildPostingBatch([bare], meta)).rejects.toThrow("need tax detail");
    const { tax_kind: _kind, ...unnamed } = hst;
    await expect(buildPostingBatch([{ ...goldenDrafts[1]!, tax: unnamed }], meta)).rejects.toThrow("tax_kind");
  });

  it("refuses a ledger account on a line", () => {
    expect(JournalLine.safeParse(golden.lines[0]).success).toBe(true);
    expect(JournalLine.safeParse({ ...golden.lines[0], account: "1000" }).success).toBe(false);
  });
});

describe("drafts to lines", () => {
  it("drops zero drafts and puts a negative amount on the other side", async () => {
    const batch = await buildPostingBatch(
      [
        { id: "nothing", role: "rounding", side: "debit", cents: 0, memo: "Nothing" },
        sales(1500),
        { id: "refund", role: "revenue", side: "credit", cents: -500, memo: "Refund" },
        till(1000),
      ],
      meta,
    );
    expect(batch.lines.map((line) => [line.role, line.side, line.amount])).toEqual([
      ["revenue", "credit", "15.00"],
      ["revenue", "debit", "5.00"],
      ["till_cash", "debit", "10.00"],
    ]);
    expect(batch.totals).toMatchObject({ debits: "15.00", credits: "15.00", balanced: true });
  });

  it("refuses two drafts with the same id", async () => {
    await expect(buildPostingBatch([till(500), till(500)], meta)).rejects.toThrow("duplicate posting draft id");
  });

  it("keeps the base of a zero-rated export and no other zero line", async () => {
    const zero = { jurisdiction: "EXPORT", rule: "EXPORT", gross_cents: 0, rebate_cents: 0, collected_cents: 0 } as const;
    const drafts = canadianTaxDrafts({
      id_prefix: "sales",
      side: "credit",
      tax_class: "book",
      components: [{ ...zero, tax_kind: "GST", base_cents: 200 }],
    });
    const batch = await buildPostingBatch(drafts, meta);
    expect(batch.lines).toMatchObject([{ role: "tax_component", amount: "0.00", tax: { base: "2.00" } }]);
    const line = batch.lines[0]!;
    expect(JournalLine.safeParse({ ...line, tax: { ...line.tax!, jurisdiction: "CA" } }).success).toBe(false);
  });

  it("refuses malformed or unsafe decimal amounts", () => {
    for (const bad of ["1", "1.0", "01.00", "1.234", "1e2", " 1.00"]) {
      expect(DecimalAmount.safeParse(bad).success, bad).toBe(false);
      expect(SignedDecimalAmount.safeParse(bad).success, bad).toBe(false);
    }
    expect(SignedDecimalAmount.safeParse("-0.00").success).toBe(false);
    expect(() => centsToDecimal(1.5)).toThrow(RangeError);
    expect(() => centsToDecimal(2 ** 53)).toThrow(RangeError);
  });
});

describe("Canadian tax lines", () => {
  const component = (
    jurisdiction: CanadianTaxComponent["jurisdiction"],
    tax_kind: CanadianTaxComponent["tax_kind"],
    base_cents: number,
    gross_cents: number,
    rebate_cents = 0,
  ): CanadianTaxComponent => ({
    tax_kind,
    jurisdiction,
    rule: jurisdiction,
    base_cents,
    gross_cents,
    rebate_cents,
    collected_cents: gross_cents - rebate_cents,
  });

  it.each([
    {
      province: "ON HST with a book rebate",
      components: [component("ON", "HST", 2000, 260, 160)],
      revenue: 2000,
      cash: 2100,
      lines: ["tax_component credit 2.60 HST", "pos_rebate debit 1.60 HST"],
      total: "22.60",
    },
    {
      province: "BC GST and PST",
      components: [component("BC", "GST", 10000, 500), component("BC", "PST", 10000, 700)],
      revenue: 10000,
      cash: 11200,
      lines: ["tax_component credit 5.00 GST", "tax_component credit 7.00 PST"],
      total: "112.00",
    },
    {
      province: "MB GST and RST",
      components: [component("MB", "GST", 10000, 500), component("MB", "RST", 10000, 700)],
      revenue: 10000,
      cash: 11200,
      lines: ["tax_component credit 5.00 GST", "tax_component credit 7.00 RST"],
      total: "112.00",
    },
    {
      province: "QC GST and QST",
      components: [component("QC", "GST", 10000, 500), component("QC", "QST", 10000, 998)],
      revenue: 10000,
      cash: 11498,
      lines: ["tax_component credit 5.00 GST", "tax_component credit 9.98 QST"],
      total: "114.98",
    },
  ])("balances $province to the cent", async ({ components, revenue, cash, lines, total }) => {
    const taxes = canadianTaxDrafts({ id_prefix: "sales", side: "credit", tax_class: "book", components });
    const batch = await buildPostingBatch([...taxes, sales(revenue), till(cash)], meta);
    const taxLines = batch.lines.filter((line) => line.tax);
    expect(taxLines.map((line) => `${line.role} ${line.side} ${line.amount} ${line.tax!.tax_kind}`)).toEqual(lines);
    expect(batch.totals).toMatchObject({ debits: total, credits: total, balanced: true });
  });

  it("refuses a tax that the province does not have", () => {
    const input = { id_prefix: "s", side: "credit", tax_class: "book" } as const;
    for (const [province, kind] of [["BC", "HST"], ["ON", "PST"], ["SK", "RST"], ["ON", "QST"]] as const) {
      expect(() => canadianTaxDrafts({ ...input, components: [component(province, kind, 100, 5)] })).toThrow(
        `${kind} is not valid in ${province}`,
      );
      const wire = { ...golden.lines[1].tax, jurisdiction: province, tax_kind: kind };
      expect(JournalTax.safeParse(wire).success).toBe(false);
    }
  });
});
