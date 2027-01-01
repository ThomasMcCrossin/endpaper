import {
  matchesFiledJournal, parseJournalFiledWebhook, type PostingBatch, verifyPostingBatch, WEBHOOK_SIGNATURE_HEADER,
} from "@endpaper/contracts";
import type { Province } from "@endpaper/domain";
import { REFUND_REQUEST_SCHEMA } from "@endpaper/pos/refund";
import * as sale from "@endpaper/pos/sale";
import { describe, expect, it } from "vitest";
import { fileJournal, journalDay, journalResponse, listRevisions, readFiled } from "../src/books/filing.ts";
import { buildJournal } from "../src/books/journal.ts";
import { saveWebhook, sendNotice, webhookUrl } from "../src/books/notice.ts";
import { writeSetting } from "../src/db/store.ts";
import { attention } from "../src/edi/attention.ts";
import { recordRefund } from "../src/pos/refunds.ts";
import { recordSale } from "../src/pos/sales.ts";
import { closeShopOrder } from "../src/shop/orders.ts";
import { createVault, readCredential } from "../src/vault.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const DATE = "2026-12-21";
const NOW = "2026-12-22T15:00:00.000Z";
const SECRET = "synthetic-webhook-secret";
const HOOK = "https://books.example.com/hooks/journal";
const ACCOUNTING = {
  export: "borealbooks", source_tenant: "northern-leaf", legal_entity_ref: "northern-leaf-books",
  start_date: "2026-12-01",
};

async function store(options: Parameters<typeof testTenant>[0] = {}): Promise<TestTenant> {
  const ctx = testTenant({ now: NOW, vault: await createVault(btoa("k".repeat(32)), "tenant_test"), ...options });
  writeSetting(
    ctx, "setup.profile", { store_name: "Northern Leaf Books", province: "BC", timezone: "America/Vancouver" },
  );
  writeSetting(ctx, "setup.accounting", ACCOUNTING);
  return ctx;
}

let serial = 0;
/** A book at $20.00 and a tote at $10.01, rung up by the till's own code. */
function ring(
  province: Province, tender: (cart: sale.Cart) => sale.Cart, numbers: Partial<sale.StoreProfile> = {},
): sale.SaleDocument {
  const typed = { sku: null, barcode: null, title: "Typed by a cashier" };
  const book = sale.addItem(sale.emptyCart(), { ...typed, isbn: "9780000000019", unit_cents: 2000, tax_class: "book" });
  const both = sale.addItem(book, { ...typed, isbn: null, unit_cents: 1001, tax_class: "standard" });
  serial += 1;
  const built = sale.buildSale(tender(both), {
    sale_id: `sale-${serial}`, register_id: "TEST", receipt_number: `TEST-${serial}`, sold_at: new Date(
      "2026-12-21T19:00:00.000Z",
    ),
    store: {
      name: "Northern Leaf Books", address: [], gst_hst_number: "123456782RT0001", province,
      time_zone: "America/Vancouver", ...numbers,
    },
  });
  if (!built.ok) throw new Error(built.error.kind);
  return built.sale;
}
/** BC: $32.21 paid in cash, rounded down a cent. */
const bc = () => ring("BC", (c) => sale.addCashTender(c, 4000));
/** QC: $32.51, $10.03 on a card and the rest in cash, rounded up two cents. */
const qc = () => ring("QC", (c) => sale.addCashTender(sale.addStandaloneCardTender(c, 1003, "OK1"), 2250));
/** NS: $32.41, all on a card. */
const ns = () => ring("NS", (c) => sale.addStandaloneCardTender(c, 3241, "OK2"));

const record = (ctx: TestTenant, ...docs: sale.SaleDocument[]) => {
  for (const doc of docs) recordSale(ctx, doc.sale_id, new TextEncoder().encode(JSON.stringify(doc)));
};
const file = (ctx: TestTenant, command_id: string, extra: Record<string, unknown> = {}) =>
  fileJournal(ctx, { date: DATE, reason: "End of day", command_id, ...extra });
const request = (ctx: TestTenant, query = "") => journalResponse(
  ctx, new URL(`https://store.test/api/books/journal?date=${DATE}${query}`),
);
/** Each line as one readable row, sorted. */
const rows = (batch: PostingBatch): string[] => batch.lines.map((l) => [
  l.role, l.side, l.amount, l.category ?? "-",
  ...(l.tax ? [
    l.tax.tax_kind, l.tax.jurisdiction, l.tax.tax_class, l.tax.base, l.tax.gross, l.tax.rebate, l.tax.collected,
  ] : []),
].join(" ")).sort();

describe("daily journal", () => {
  it("states tenders, revenue, tax by class and rounding to the cent, and balances", async () => {
    const ctx = await store();
    record(ctx, bc(), qc(), ns());
    // An online order collected that day was rung up at the till, so it must not be posted a second time.
    ctx.sql.run(
      `INSERT INTO shop_orders (id, command_id, reference, status, body, created_at)
        VALUES ('so_1', 'c', 'W-1', 'open', ?, ?)`,
      JSON.stringify({ customer: {}, lines: [], tax: { tax_cents: 154 }, total_cents: 3221 }), NOW,
    );
    ctx.at("2026-12-21T20:00:00.000Z");
    closeShopOrder(ctx, "so_1", "collected");
    ctx.at(NOW);

    const { batch, sale_count, collected_orders } = await buildJournal(ctx, DATE, true);
    expect([sale_count, collected_orders]).toEqual([3, { count: 1, total_cents: 3221 }]);
    expect(rows(batch)).toEqual([
      "pos_rebate debit 1.80 book HST NS book 20.00 2.80 1.80 1.00",
      "processor_clearing debit 42.44 -",
      "revenue credit 30.03 standard",
      "revenue credit 60.00 book",
      "rounding credit 0.01 -",
      "tax_component credit 0.50 standard GST CA standard 10.01 0.50 0.00 0.50",
      "tax_component credit 0.50 standard GST CA standard 10.01 0.50 0.00 0.50",
      "tax_component credit 0.70 standard PST BC standard 10.01 0.70 0.00 0.70",
      "tax_component credit 1.00 book GST CA book 20.00 1.00 0.00 1.00",
      "tax_component credit 1.00 book GST CA book 20.00 1.00 0.00 1.00",
      "tax_component credit 1.00 standard QST QC standard 10.01 1.00 0.00 1.00",
      "tax_component credit 1.40 standard HST NS standard 10.01 1.40 0.00 1.40",
      "tax_component credit 2.80 book HST NS book 20.00 2.80 1.80 1.00",
      "till_cash debit 54.70 -",
    ]);
    expect(batch.totals).toMatchObject({ debits: "98.94", credits: "98.94", balanced: true });
    expect((await verifyPostingBatch(batch)).ok).toBe(true);
  });

  it("keeps what was really collected under old rates", async () => {
    const ctx = await store();
    const doc = ns();
    // As a till still on 15% HST would have written it.
    record(ctx, {
      ...doc,
      lines: doc.lines.map((line) => ({ ...line, tax_cents: line.tax_class === "book" ? 100 : 150 })),
      tenders: [{ kind: "card", amount_cents: 3251, approval_ref: "OK3", terminal: "standalone" }],
      totals: {
        ...doc.totals, tax_cents: 250, total_cents: 3251,
        tax_components: [{
          kind: "HST", jurisdiction: "NS", rate_tenths_bp: 15000, base_cents: 3001, gross_cents: 450, rebate_cents: 200,
          collected_cents: 250,
        }],
      },
    });
    const { batch } = await buildJournal(ctx, DATE, true);
    expect(rows(batch)).toContain("tax_component credit 4.50 mixed HST NS mixed 30.01 4.50 2.00 2.50");
    expect(batch.totals).toMatchObject({ debits: "34.51", balanced: true });
  });

  it("keeps QST that an older till charged in a store registered for neither tax", async () => {
    const ctx = await store();
    const sold = ring("QC", (c) => sale.addCashTender(c, 4000), { gst_hst_number: null, qst_number: "1000000000TQ0001" });
    delete sold.store.qst_number; // an older till charged it with no number
    record(ctx, sold);
    const { batch } = await buildJournal(ctx, DATE, true);
    expect(rows(batch).filter((row) => row.startsWith("tax_component"))).toEqual([
      "tax_component credit 1.00 standard QST QC standard 10.01 1.00 0.00 1.00",
    ]);
    expect(batch.totals.balanced).toBe(true);

    // Returning the tote gives that QST back, in the class the sale was journalled in.
    ctx.at("2026-12-21T20:00:00.000Z");
    const request = {
      schema: REFUND_REQUEST_SCHEMA, refund_id: "ref-qst", sale_id: sold.sale_id, receipt_number: sold.receipt_number,
      lines: [{ line_id: "L2", quantity: 1, restock_quantity: 1 }], tenders: [{ kind: "cash", amount_cents: 1100 }],
      reason: "Changed mind", register_id: "TEST",
    };
    recordRefund(ctx, request.refund_id, new TextEncoder().encode(JSON.stringify(request)));
    ctx.at(NOW);
    const after = await buildJournal(ctx, DATE, true);
    expect(rows(after.batch).filter((row) => row.startsWith("tax_component"))).toEqual([
      "tax_component credit 1.00 standard QST QC standard 10.01 1.00 0.00 1.00",
      "tax_component debit 1.00 standard QST QC standard -10.01 -1.00 0.00 -1.00",
    ]);
    expect(after.batch.totals.balanced).toBe(true);
  });

  it("posts a returned unused gift card as a stored_value_issue debit, not revenue", async () => {
    const ctx = await store();
    const doc = {
      business_date: DATE,
      lines: [{ tax_class: "zero", net_cents: 2500, stored_value: { kind: "gift_card" } }],
      tenders: [{ kind: "cash", amount_cents: 2500 }],
      totals: { cash_rounding_cents: 0, tax_breakdown: [] },
    };
    ctx.sql.run(
      `INSERT INTO refunds (command_id, refund_number, sale_id, receipt_number, refunded_at, business_date, tax_cents, total_cents, reason, request_body, body, received_at)
       VALUES ('rf_1', 'R-1', 's_1', '1', ?, ?, 0, 2500, 'mistake', '{}', ?, ?)`,
      NOW, DATE, JSON.stringify(doc), NOW,
    );

    const { batch } = await buildJournal(ctx, DATE, true);

    expect(rows(batch)).toEqual([
      "stored_value_issue debit 25.00 gift_card",
      "till_cash credit 25.00 -",
    ]);
  });

  it("refuses a day that has not happened or is before the export starts", async () => {
    const ctx = await store();
    await expect(buildJournal(ctx, "2026-12-23", true)).rejects.toMatchObject({ code: "future_day" });
    await expect(buildJournal(ctx, "2026-11-30", true)).rejects.toMatchObject({ code: "before_start" });
  });

  it("refuses to build or file while the export is off", async () => {
    const ctx = await store();
    writeSetting(ctx, "setup.accounting", { ...ACCOUNTING, export: "none" });
    record(ctx, bc());
    await expect(buildJournal(ctx, DATE, true)).rejects.toMatchObject({ status: 409, code: "books_not_set_up" });
    await expect(file(ctx, "c1")).rejects.toMatchObject({ status: 409, code: "books_not_set_up" });
    expect(listRevisions(ctx, DATE)).toEqual([]);
  });
});

describe("filing", () => {
  it("stores bytes that never change, and adds a revision for a correction", async () => {
    const ctx = await store();
    record(ctx, bc());
    const first = await file(ctx, "c1");
    expect(first).toMatchObject({ status: 201, filing: { revision: 1 } });
    const frozen = await (await request(ctx)).text();
    expect((JSON.parse(frozen) as PostingBatch).final).toBe(true);
    record(ctx, ns());
    expect(await (await request(ctx)).text()).toBe(frozen);
    expect((await journalDay(ctx, DATE, { draft: false, revision: null })).changed_since_filed).toBe(true);
    writeSetting(ctx, "setup.accounting", { ...ACCOUNTING, export: "none" });
    expect(await file(ctx, "c1")).toEqual({ status: 200, filing: first.filing });
    writeSetting(ctx, "setup.accounting", ACCOUNTING);

    expect(await file(ctx, "c2", { reason: "A late sale" })).toMatchObject({
      filing: { revision: 2, batch_id: first.filing.batch_id },
    });
    expect(await (await request(ctx, "&revision=1")).text()).toBe(frozen);
    await expect(file(ctx, "c3")).rejects.toMatchObject({ code: "nothing_changed" });
    expect(() => ctx.sql.run(
      "UPDATE journal_filings SET reason = 'x' WHERE business_date = ? AND revision = 1", DATE,
    )).toThrow(/never changes/);
  });

  it("asks for a filed day to be filed again when a late sale reaches it", async () => {
    const ctx = await store();
    record(ctx, bc());
    await file(ctx, "file-1");
    expect(attention(ctx).items).toEqual([]);
    ctx.at("2026-12-22T16:00:00.000Z");
    record(ctx, bc());
    expect(attention(ctx).items).toMatchObject([{ kind: "books_changed", ref_id: DATE, since: "2026-12-22T16:00:00.000Z" }]);
    ctx.at("2026-12-22T17:00:00.000Z");
    await file(ctx, "file-2");
    expect(attention(ctx).items).toEqual([]);
  });

  it("reports a late sale even when the clock has not moved since the filing", async () => {
    const ctx = await store();
    record(ctx, bc());
    await file(ctx, "file-1");
    record(ctx, bc());
    expect(attention(ctx).items).toMatchObject([{ kind: "books_changed", ref_id: DATE }]);
  });

  it("ignores a restored late-sale mark from an earlier filing revision", async () => {
    const ctx = await store();
    record(ctx, bc());
    await file(ctx, "file-1");
    record(ctx, bc());
    await file(ctx, "file-2");
    writeSetting(ctx, "books.late_sales", { [DATE]: { revision: 1, since: NOW, sales: true } });

    expect(attention(ctx).items).toEqual([]);
  });

  it("leaves today's provisional filing out of the late-sales attention list", async () => {
    const ctx = await store({ now: "2026-12-21T23:00:00.000Z" });
    record(ctx, bc());
    await file(ctx, "file-today", { confirm_provisional: true });
    record(ctx, bc());

    expect(attention(ctx).items).toEqual([]);
  });

  it("files nothing when a sale arrives while the journal is being built", async () => {
    const ctx = await store();
    record(ctx, bc());
    const filing = file(ctx, "c1");
    record(ctx, ns());
    await expect(filing).rejects.toMatchObject({ status: 409, code: "sales_arrived" });
    expect(listRevisions(ctx, DATE)).toEqual([]);
  });

  it("files only the draft that was looked at", async () => {
    const ctx = await store();
    record(ctx, bc());
    const draft = async () => (await journalDay(ctx, DATE, { draft: true, revision: null })).batch.payload_sha256;
    const seen = await draft();
    record(ctx, ns());
    await expect(file(ctx, "c1", { draft_sha256: seen })).rejects.toMatchObject({
      status: 409, code: "amounts_changed",
    });
    expect(listRevisions(ctx, DATE)).toEqual([]);
    expect((await file(ctx, "c1", { draft_sha256: await draft() })).status).toBe(201);
  });

  it("files today only when confirmed", async () => {
    const ctx = await store({ now: "2026-12-21T23:00:00.000Z" });
    record(ctx, bc());
    await expect(file(ctx, "c1")).rejects.toMatchObject({ status: 409, code: "day_not_over" });
    await expect(file(ctx, "c1", { confirm_provisional: false })).rejects.toMatchObject({ code: "day_not_over" });
    expect((await file(ctx, "c1", { confirm_provisional: true })).status).toBe(201);
  });

  it("does not file a day again under another store identifier", async () => {
    const ctx = await store();
    record(ctx, bc());
    await file(ctx, "c1");
    writeSetting(ctx, "setup.accounting", { ...ACCOUNTING, source_tenant: "renamed" });
    await expect(file(ctx, "c2")).rejects.toMatchObject({ status: 409, code: "identity_changed" });
    expect(listRevisions(ctx, DATE)).toHaveLength(1);
  });

  it("disarms formulas in the spreadsheet but leaves amounts alone", async () => {
    const ctx = await store();
    const body = JSON.stringify({
      business_date: DATE, batch_id: "b", payload_sha256: "h",
      lines: [{
        key: "k", role: "rounding", side: "debit", amount: "0.01", memo: '=SUM("a",1)',
        tax: { rule: "@x", base: "-1.00" },
      }],
    });
    ctx.sql.run(
      `INSERT INTO journal_filings (business_date, revision, command_id, batch_id, payload_sha256, reason, filed_at,
      body)
        VALUES (?, 1, 'c', 'b', 'h', 'r', ?, ?)`,
      DATE, NOW, body,
    );
    const csv = await (await request(ctx, "&format=csv")).text();
    expect(csv.split("\r\n")[1]).toBe(`${DATE},filed,1,b,k,rounding,,debit,0.01,,"'=SUM(""a"",1)",,,'@x,,-1.00,,,`);
  });
});

describe("notices", () => {
  it("sends a signed notice that matches the filed journal", async () => {
    const sent: { url: string; init: RequestInit }[] = [];
    const ctx = await store({
      fetch: async (url, init) => { sent.push({ url, init }); return new Response(null, { status: 204 }); },
    });
    record(ctx, bc());
    await file(ctx, "c1");
    await saveWebhook(ctx, { url: HOOK, secret: SECRET });
    expect(await sendNotice(ctx, DATE, 1)).toEqual({ status: "sent", at: NOW, error: null });
    const { url, init } = sent[0]!;
    expect([url, init.method, init.redirect]).toEqual([HOOK, "POST", "manual"]);
    const parsed = await parseJournalFiledWebhook({
      rawBody: init.body as string, secret: SECRET, nowSeconds: Date.parse(NOW) / 1000,
      signatureHeader: new Headers(init.headers).get(WEBHOOK_SIGNATURE_HEADER)!,
    });
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(matchesFiledJournal(parsed.event, JSON.parse(readFiled(ctx, DATE, 1)!.body) as PostingBatch)).toBe(true);
  });

  it("takes only a safe address and never reuses or leaks the secret", async () => {
    const ctx = await store({ fetch: () => Promise.reject(new Error(`could not connect to ${HOOK} with ${SECRET}`)) });
    for (const url of [
      "http://books.example.com/h", "https://user:pw@books.example.com/h", "https://books.example.com/h#part",
    ]) {
      await expect(saveWebhook(ctx, { url, secret: SECRET }), url).rejects.toMatchObject({ status: 422 });
    }
    expect(webhookUrl(ctx)).toBeNull();

    await saveWebhook(ctx, { url: HOOK, secret: SECRET });
    await saveWebhook(ctx, { url: "https://books.example.com/other", secret: "" });
    expect(await readCredential(ctx, "books.webhook")).toBe(SECRET);
    await expect(saveWebhook(
      ctx, { url: "https://other.example.com/h", secret: "" },
    )).rejects.toMatchObject({ status: 422 });
    expect(webhookUrl(ctx)).toBe("https://books.example.com/other");

    record(ctx, bc());
    await file(ctx, "c1");
    const notice = await sendNotice(ctx, DATE, 1);
    expect(notice).toMatchObject({ status: "failed" });
    expect(notice!.error).not.toMatch(/synthetic|example\.com/);
  });
});
