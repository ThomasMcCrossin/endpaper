import { describe, expect, it } from "vitest";
import {
  Base64,
  CheckoutSessionResult,
  EmailProviderConfig,
  HttpUrl,
  RefundRequest,
  San,
  canadianTaxDrafts,
  CatalogueRecord,
  EmailAttachment,
  FileName,
  Identifier,
  PostingBatch,
  buildPostingBatch,
  computePayloadSha256,
  isPoBoxAddress,
  nextOutboxAction,
  poBoxReason,
  postingBatchId,
} from "../src/index.ts";
import type { PostingBatchMeta, PostingDraft } from "../src/index.ts";

describe("identifiers and files", () => {
  it("never rewrites an identifier while parsing", () => {
    expect(Identifier.parse("order 12")).toBe("order 12");
    for (const bad of [" order", "order ", "a\r\nBcc: x@example.com", "a\u0000b", ""]) {
      expect(Identifier.safeParse(bad).success).toBe(false);
    }
  });

  it("rejects path-like file names", () => {
    expect(FileName.safeParse("invoice 12.pdf").success).toBe(true);
    for (const bad of ["../a.pdf", "a/b.pdf", "a\\b.pdf", "..", "a\nb.pdf"]) expect(FileName.safeParse(bad).success).toBe(false);
  });

  it("validates a 12 MB base64 attachment without overflowing the stack", () => {
    const content_base64 = "QUJD".repeat(3 * 1024 * 1024);
    expect(EmailAttachment.safeParse({ filename: "a.pdf", content_type: "application/pdf", content_base64 }).success).toBe(true);
    expect(Base64.safeParse(`${content_base64}!`).success).toBe(false);
    for (const bad of ["", "QUJ", "QU=D", "Q===", "QUJD\n"]) expect(Base64.safeParse(bad).success).toBe(false);
  });

  it("rejects header injection through a content type", () => {
    const attachment = { filename: "a.txt", content_base64: "QUJD" };
    expect(EmailAttachment.safeParse({ ...attachment, content_type: "text/plain; charset=utf-8" }).success).toBe(true);
    expect(EmailAttachment.safeParse({ ...attachment, content_type: "text/plain;\r\n x=y" }).success).toBe(false);
  });

  it("checks many content type parameters in linear time", () => {
    const attachment = { filename: "a.txt", content_base64: "QUJD" };
    const accepts = (content_type: string) => EmailAttachment.safeParse({ ...attachment, content_type }).success;
    for (const good of ["a/b;x=y", "a/b \t; x=y z ;q=\"1 2\" \t ; r= ", "a/b; x=y\t;z=1 "]) expect(accepts(good)).toBe(true);
    for (const bad of ["a/b;", "a/b; x=", "a/b; x=y\t", "a/b; x=\ty", "a/b; x y=1"]) expect(accepts(bad)).toBe(false);
    // Kept short of the 255 cap, which would otherwise answer without the pattern mattering.
    const started = performance.now();
    expect(accepts(`a/b${";a=  ".repeat(50)};`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("provider-specific shapes", () => {
  it("rejects script URLs wherever a browser may follow them", () => {
    const url = "javascript:alert(1)";
    expect(HttpUrl.safeParse(url).success).toBe(false);
    expect(CheckoutSessionResult.safeParse({ status: "pending", provider_ref: "cs_1", redirect_url: url }).success).toBe(false);
  });
  it("needs a way to continue only while a checkout is open", () => {
    expect(CheckoutSessionResult.safeParse({ status: "failed", provider_ref: "cs_1" }).success).toBe(true);
    expect(CheckoutSessionResult.safeParse({ status: "pending", provider_ref: "cs_1" }).success).toBe(false);
  });
  it("names the reader for a card-present refund", () => {
    expect(RefundRequest.parse({ payment_ref: "pay_1", reader_id: "tmr_1" })).toEqual({ payment_ref: "pay_1", reader_id: "tmr_1" });
  });
  it("accepts temporary SES credentials", () => {
    const ses = { kind: "ses", region: "ca-central-1", access_key_id: "id", secret_access_key: "secret", session_token: "token" };
    expect(EmailProviderConfig.safeParse(ses).success).toBe(true);
  });
  it("accepts a SAN whose check character is X", () => {
    expect(San.safeParse("123451X").success).toBe(true);
    for (const bad of ["12345X1", "123451x", "123-4567", "123456"]) expect(San.safeParse(bad).success).toBe(false);
  });
  it("refuses a SAN with a wrong check digit", () => {
    for (const san of ["1000012", "2000024", "100008X"]) expect(San.safeParse(san).success).toBe(true);
    for (const bad of ["1000013", "1234567", "1000080", "1234510"]) expect(San.safeParse(bad).success).toBe(false);
  });
  it("rejects a result that would produce an unusable retry delay", () => {
    const policy = { max_attempts: 3, base_delay_seconds: 10, max_delay_seconds: 60, provider_deduplicates: false };
    for (const retry_after_seconds of [Number.NaN, 12.5, -1]) {
      expect(() => nextOutboxAction({ status: "deferred", code: "rate_limited", message: "slow", retry_after_seconds }, 1, policy)).toThrow();
    }
  });
});

it("sends a possibly delivered email to review, not failed, when attempts run out", () => {
  const policy = { max_attempts: 3, base_delay_seconds: 10, max_delay_seconds: 60, provider_deduplicates: true };
  expect(nextOutboxAction({ status: "unknown", message: "timeout" }, 2, policy)).toEqual({ action: "retry", delay_seconds: 20 });
  expect(nextOutboxAction({ status: "unknown", message: "timeout" }, 3, policy)).toEqual({ action: "review" });
});

describe("PO box detection", () => {
  it.each(["P.O. Bag 12", "PO Drawer 7", "Drawer 7", "123 Main St Box 45", "123 Main St Box 45, Halifax", "123 rue Principale CP 45", "123 rue Principale C.P. 45 Montreal", "45 rue Principale Case postale 9", "CP 45 Place Example", "PO Box12", "POBox12", "P.O.Box #12", "Box45", "CP123", "C.P.123", "CP no 123", "BP7", "Case postale", "Case postale no 12", "12 Main St, CP 45", "RPO Main Box 45", "LCD 1 Box 45", "BDP Centre-ville Box 45", "POB 123", "P.O.B. 123", "Postal Box 45", "Post Box 45", "Boîte 45", "Case 45", "Succ Centre-ville, Boîte 45"])(
    "flags %s",
    (line) => expect(poBoxReason(line)).toBe("po_box"),
  );
  it.each(["RR2", "R.R.#2", "RR No. 2", "Site 5 Comp 12 RR 2", "1234 RR 2", "1234 R.R. 2", "12-1234 R.R. 2"])("flags rural route %s", (line) => {
    expect(poBoxReason(line)).toBe("rural_route");
  });
  it.each(["123 Route 105, RR 1", "1234, rue Principale, RR 2", "12B Main St RR 3", "Example Farm, 1234 Highway 7, RR 2", "12 Boxwood Lane", "3 Drawer Pond Rd", "45 CP 100 Ave", "45 BP 100 Street", "12 Bagshot Row", "22 BP Plaza", "7 CP Rail Road", "4-123 Main St, RR 2", "4-1234, rue Principale, RR 2", "1234 100 Street, RR 2", "10025 102 Ave\nRR 2", "1234 Station Road, RR 2", "1234 General Brock Pkwy, RR 2", "22 Post Box Lane"])(
    "accepts %s",
    (line) => expect(isPoBoxAddress(line)).toBe(false),
  );
  it.each(["G.D. STN Main", "G.D. Succ Centre-ville", "GD RPO Main", "GD", "Poste restante"])("flags general delivery %s", (line) => {
    expect(poBoxReason(line)).toBe("general_delivery");
  });
  it("ignores box-like business names at a street address, but not an explicit PO box", () => {
    expect(poBoxReason({ company: "CP24", line1: "299 Queen St W" })).toBeNull();
    expect(poBoxReason({ company: "Box 45 Publishing", line1: "123 Main St" })).toBeNull();
    expect(poBoxReason({ company: "PO Box 45", line1: "123 Main St" })).toBe("po_box");
  });
  it("does not treat a number in the company name as a civic address", () => {
    expect(poBoxReason({ company: "3 Brothers Books", line1: "RR 2" })).toBe("rural_route");
    expect(poBoxReason({ company: "3 Brothers Books", line1: "1234 Highway 7", line2: "RR 2" })).toBeNull();
  });
});

it("accepts a sparse feed record and partial ONIX dates", () => {
  const record = {
    isbn13: "9780306406157",
    title: "Example Title",
    contributors: [],
    languages: [],
    subjects: [],
    prices: [],
    source: { feed: "onix", record_reference: "ref-1" },
  };
  expect(CatalogueRecord.safeParse(record).success).toBe(true);
  for (const publication_date of ["2026", "2026-03", "2026-03-10"]) expect(CatalogueRecord.safeParse({ ...record, publication_date }).success).toBe(true);
  for (const publication_date of ["2026-13", "2026-02-30", "26"]) expect(CatalogueRecord.safeParse({ ...record, publication_date }).success).toBe(false);
});

describe("posting batches", () => {
  const meta: PostingBatchMeta = {
    system: "endpaper",
    kind: "daily_journal",
    tenant: "example-books",
    legal_entity_ref: "le_example",
    business_date: "2026-01-15",
    timezone: "America/Vancouver",
    final: true,
  };
  const drafts = (tax_kind?: "GST"): PostingDraft[] => [
    { id: "tender:cash", role: "till_cash", side: "debit", cents: 105, memo: "Cash" },
    { id: "sales:revenue", role: "revenue", side: "credit", cents: 100, memo: "Sales" },
    {
      id: "sales:tax",
      role: "tax_component",
      side: "credit",
      cents: 5,
      memo: "GST",
      tax: { ...(tax_kind ? { tax_kind } : {}), jurisdiction: "CA", rule: "GST", tax_class: "book", base_cents: 100, gross_cents: 5, rebate_cents: 0, collected_cents: 5 },
    },
  ];

  it("requires tax_kind on tax detail", async () => {
    await expect(buildPostingBatch(drafts(), meta)).rejects.toThrow("tax_kind is required");
    expect((await buildPostingBatch(drafts("GST"), meta)).totals.balanced).toBe(true);
  });

  it("records a zero-rated export and keeps two provinces' GST lines apart", async () => {
    const component = { tax_kind: "GST" as const, rule: "GST", base_cents: 100, gross_cents: 5, rebate_cents: 0, collected_cents: 5 };
    const taxes = canadianTaxDrafts({
      id_prefix: "sales",
      side: "credit",
      tax_class: "book",
      components: [
        { ...component, jurisdiction: "AB" },
        { ...component, jurisdiction: "BC" },
      ],
    });
    const zero = { tax_kind: "GST", jurisdiction: "EXPORT", rule: "EXPORT", tax_class: "book", base_cents: 200, gross_cents: 0, rebate_cents: 0, collected_cents: 0 } as const;
    const batch = await buildPostingBatch(
      [
        { id: "cash", role: "till_cash", side: "debit", cents: 410, memo: "Cash" },
        { id: "revenue", role: "revenue", side: "credit", cents: 200, memo: "Sales" },
        { id: "revenue:export", role: "revenue", side: "credit", cents: 200, memo: "Exports", tax: zero },
        ...taxes,
      ],
      meta,
    );
    expect(batch.totals).toEqual({ debits: "4.10", credits: "4.10", balanced: true, difference: "0.00", lines: 5 });
  });

  it("refuses to build a line whose amount disagrees with its tax detail", async () => {
    const bad = drafts("GST").map((d) => (d.id === "sales:tax" ? { ...d, cents: 6 } : d));
    await expect(buildPostingBatch(bad, meta)).rejects.toThrow("absolute tax gross");
  });

  it("hashes the same before and after a parse", async () => {
    const batch = await buildPostingBatch(drafts("GST"), meta);
    expect(await computePayloadSha256(PostingBatch.parse(JSON.parse(JSON.stringify(batch))))).toBe(batch.payload_sha256);
  });

  it("does not let a colon make two batch identities collide", async () => {
    const identity = { system: "endpaper", kind: "daily_journal", business_date: "2026-01-15" } as const;
    await expect(postingBatchId({ ...identity, tenant: "a:b", legal_entity_ref: "c" })).rejects.toThrow("colon");
    await expect(postingBatchId({ ...identity, tenant: "a", legal_entity_ref: "b:c" })).rejects.toThrow("colon");
  });
});
