import {
  assertPostable, matchesFiledJournal, parseJournalFiledWebhook, type PostingBatch, verifyPostingBatch,
  WEBHOOK_SIGNATURE_HEADER,
} from "@endpaper/contracts";
import type { Province, TaxClass } from "@endpaper/domain";
import * as sale from "@endpaper/pos/sale";
import { beforeAll, describe, expect, it } from "vitest";
import { fileJournal, journalDay, journalResponse, listRevisions, readFiled, revisionsResponse } from "../src/books/filing.ts";
import { buildJournal, isProvisional } from "../src/books/journal.ts";
import { saveWebhook, sendNotice, webhookUrl } from "../src/books/notice.ts";
import type { Vault } from "../src/context.ts";
import { writeSetting } from "../src/db/store.ts";
import { AppError } from "../src/errors.ts";
import { recordSale } from "../src/pos/sales.ts";
import { closeShopOrder } from "../src/shop/orders.ts";
import { createVault, hasCredential, readCredential } from "../src/vault.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const DATE = "2026-12-21";
const NOW = "2026-12-22T15:00:00.000Z";
const SECRET = "synthetic-webhook-secret";
const HOOK = "https://books.example.com/hooks/journal";

let vault: Vault;
beforeAll(async () => { vault = await createVault(btoa("k".repeat(32)), "tenant_test"); });

function store(options: Parameters<typeof testTenant>[0] = {}): TestTenant {
  const ctx = testTenant({ now: NOW, vault, ...options });
  writeSetting(ctx, "setup.profile", { store_name: "Northern Leaf Books", province: "BC", timezone: "America/Vancouver" });
  writeSetting(ctx, "setup.accounting", {
    export: "borealbooks", source_tenant: "northern-leaf", legal_entity_ref: "northern-leaf-books", start_date: "2026-12-01",
  });
  return ctx;
}

let serial = 0;
/** A book at $20.00 and a tote at $10.01, rung up by the till's own code. */
function ring(province: Province, tender: (cart: sale.Cart) => sale.Cart, classes: TaxClass[] = ["book", "standard"], gst_hst_number: string | null = "123456782RT0001"): sale.SaleDocument {
  const cart = classes.reduce((c, tax_class) => sale.addItem(c, {
    sku: null, isbn: tax_class === "book" ? "9780000000019" : null, barcode: null, title: "Typed by a cashier",
    unit_cents: tax_class === "book" ? 2000 : 1001, tax_class,
  }), sale.emptyCart());
  serial += 1;
  const built = sale.buildSale(tender(cart), {
    sale_id: `sale-${serial}`, register_id: "TEST", receipt_number: `TEST-${serial}`, sold_at: new Date("2026-12-21T19:00:00.000Z"),
    store: { name: "Northern Leaf Books", address: [], gst_hst_number, province, time_zone: "America/Vancouver" },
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
const request = (ctx: TestTenant, query: string) => journalResponse(ctx, new URL(`https://store.test/api/books/journal?date=${DATE}${query}`));
const parse = (text: string) => JSON.parse(text) as PostingBatch;

async function failure(run: () => unknown): Promise<AppError> {
  try { await run(); } catch (error) { expect(error).toBeInstanceOf(AppError); return error as AppError; }
  throw new Error("expected a failure");
}

/** Each line as one readable row, sorted. */
const rows = (batch: PostingBatch): string[] => batch.lines.map((l) => [
  l.role, l.side, l.amount, l.category ?? "-",
  ...(l.tax ? [l.tax.tax_kind, l.tax.jurisdiction, l.tax.rule, l.tax.tax_class, l.tax.base, l.tax.gross, l.tax.rebate, l.tax.collected] : []),
].join(" ")).sort();

describe("daily journal", () => {
  it("states tenders, revenue, tax by class and rounding to the cent", async () => {
    const ctx = store();
    record(ctx, bc(), qc(), ns());
    const { batch, sale_count } = await buildJournal(ctx, DATE, false);
    expect(sale_count).toBe(3);
    expect(rows(batch)).toEqual([
      "pos_rebate debit 1.80 book HST NS NS@2025-04-01 book 20.00 2.80 1.80 1.00",
      "processor_clearing debit 42.44 -",
      "revenue credit 30.03 standard",
      "revenue credit 60.00 book",
      "rounding credit 0.01 -",
      "tax_component credit 0.50 standard GST CA BC@2013-04-01 standard 10.01 0.50 0.00 0.50",
      "tax_component credit 0.50 standard GST CA QC@2013-01-01 standard 10.01 0.50 0.00 0.50",
      "tax_component credit 0.70 standard PST BC BC@2013-04-01 standard 10.01 0.70 0.00 0.70",
      "tax_component credit 1.00 book GST CA BC@2013-04-01 book 20.00 1.00 0.00 1.00",
      "tax_component credit 1.00 book GST CA QC@2013-01-01 book 20.00 1.00 0.00 1.00",
      "tax_component credit 1.00 standard QST QC QC@2013-01-01 standard 10.01 1.00 0.00 1.00",
      "tax_component credit 1.40 standard HST NS NS@2025-04-01 standard 10.01 1.40 0.00 1.40",
      "tax_component credit 2.80 book HST NS NS@2025-04-01 book 20.00 2.80 1.80 1.00",
      "till_cash debit 54.70 -",
    ]);
    expect(batch.totals).toMatchObject({ debits: "98.94", credits: "98.94", balanced: true });
    expect(batch).toMatchObject({ kind: "daily_journal", final: false, timezone: "America/Vancouver", source: { system: "endpaper", tenant: "northern-leaf" } });
    expect(JSON.stringify(batch)).not.toContain("cashier");
    expect((await verifyPostingBatch(batch)).ok).toBe(true);
    expect(() => assertPostable(batch)).toThrow();
    await file(ctx, "c1");
    const filed = parse(readFiled(ctx, DATE, null)!.body);
    expect((await verifyPostingBatch(filed)).ok).toBe(true);
    expect(() => assertPostable(filed)).not.toThrow();
  });

  it("turns net rounding down into a debit, and does not depend on arrival order", async () => {
    const one = bc();
    const alone = store();
    record(alone, one);
    expect(rows((await buildJournal(alone, DATE, true)).batch)).toContain("rounding debit 0.01 -");
    const docs = [one, qc(), ns()];
    const forward = store(), backward = store();
    record(forward, ...docs);
    record(backward, ...[...docs].reverse());
    const bytes = async (ctx: TestTenant) => JSON.stringify((await buildJournal(ctx, DATE, true)).batch);
    expect(await bytes(backward)).toBe(await bytes(forward));
  });

  it("is a valid empty batch on a day with no sales", async () => {
    const { batch, sale_count } = await buildJournal(store(), DATE, true);
    expect([sale_count, batch.lines, batch.totals.debits, batch.totals.balanced]).toEqual([0, [], "0.00", true]);
    expect((await verifyPostingBatch(batch)).ok).toBe(true);
  });

  it("keeps what was really collected when tax rules were corrected later", async () => {
    const ctx = store();
    const doc = ns();
    // As if rung up when the rate was still 15%: the till's code of today would refuse it, so store it directly.
    const old = {
      ...doc,
      tenders: [{ kind: "card", amount_cents: 3251, approval_ref: "OK3", terminal: "standalone" }],
      totals: {
        ...doc.totals, tax_cents: 250, total_cents: 3251,
        tax_components: [{ kind: "HST", jurisdiction: "NS", rate_tenths_bp: 15000, base_cents: 3001, gross_cents: 450, rebate_cents: 200, collected_cents: 250 }],
      },
    };
    ctx.sql.run(
      "INSERT INTO sales (command_id, register_id, receipt_number, sold_at, business_date, tax_cents, total_cents, body, received_at) VALUES ('old', 'TEST', 'T-1', ?, ?, 250, 3251, ?, ?)",
      doc.sold_at, DATE, JSON.stringify(old), NOW,
    );
    const { batch } = await buildJournal(ctx, DATE, true);
    expect(rows(batch).filter((row) => row.includes("HST"))).toEqual([
      "pos_rebate debit 2.00 mixed HST NS NS@15% mixed 30.01 4.50 2.00 2.50",
      "tax_component credit 4.50 mixed HST NS NS@15% mixed 30.01 4.50 2.00 2.50",
    ]);
    expect(batch.totals.balanced).toBe(true);
  });

  it("keeps the split for a store that is not registered for GST/HST", async () => {
    const ctx = store();
    record(ctx, ring("QC", (c) => sale.addCashTender(c, 4000), ["book", "standard"], null), ring("BC", (c) => sale.addCashTender(c, 4000), ["standard"], null));
    const { batch } = await buildJournal(ctx, DATE, true);
    expect(rows(batch).filter((row) => row.startsWith("tax_component"))).toEqual([
      "tax_component credit 0.70 standard PST BC BC@2013-04-01 standard 10.01 0.70 0.00 0.70",
      "tax_component credit 1.00 standard QST QC QC@2013-01-01 standard 10.01 1.00 0.00 1.00",
    ]);
    expect(batch.totals.balanced).toBe(true);
  });

  it("balances a day with a sale flagged for its old rates", async () => {
    const ctx = store();
    writeSetting(ctx, "setup.profile", { store_name: "Northern Leaf Books", province: "NS", timezone: "America/Vancouver" });
    const doc = ns();
    // As a till still on 15% would have written it.
    record(ctx, bc(), {
      ...doc,
      lines: doc.lines.map((line) => ({ ...line, tax_cents: line.tax_class === "book" ? 100 : 150 })),
      tenders: [{ kind: "card", amount_cents: 3251, approval_ref: "OK3", terminal: "standalone" }],
      totals: {
        ...doc.totals, tax_cents: 250, total_cents: 3251,
        tax_components: [{ kind: "HST", jurisdiction: "NS", rate_tenths_bp: 15000, base_cents: 3001, gross_cents: 450, rebate_cents: 200, collected_cents: 250 }],
      },
    });
    expect(ctx.sql.get<{ flag: string }>("SELECT flag FROM sales WHERE command_id = ?", doc.sale_id)!.flag).toBe("own_rates");
    const { batch } = await buildJournal(ctx, DATE, true);
    expect(rows(batch)).toContain("tax_component credit 4.50 mixed HST NS NS@15% mixed 30.01 4.50 2.00 2.50");
    expect(batch.totals.balanced).toBe(true);
    expect((await verifyPostingBatch(batch)).ok).toBe(true);
  });

  /** A sale of one tote as a till on another HST rate would have written it, paid by card. */
  const toteAt = (rate_tenths_bp: number): sale.SaleDocument => {
    const doc = ring("NS", (c) => sale.addCashTender(c, 4000), ["standard"]);
    const tax = Math.round((1001 * rate_tenths_bp) / 100_000);
    return {
      ...doc,
      lines: doc.lines.map((line) => ({ ...line, tax_cents: tax })),
      tenders: [{ kind: "card", amount_cents: 1001 + tax, approval_ref: "OK4", terminal: "standalone" }],
      change_cents: 0,
      totals: {
        ...doc.totals, tax_cents: tax, total_cents: 1001 + tax, cash_rounding_cents: 0,
        tax_components: [{ kind: "HST", jurisdiction: "NS", rate_tenths_bp, base_cents: 1001, gross_cents: tax, rebate_cents: 0, collected_cents: tax }],
      },
    };
  };

  it("keeps two old rates on one day apart, without claiming today's rule", async () => {
    const ctx = store();
    record(ctx, toteAt(15000), toteAt(20000), toteAt(15000));
    const { batch } = await buildJournal(ctx, DATE, true);
    expect(rows(batch).filter((row) => row.includes("HST"))).toEqual([
      "tax_component credit 2.00 mixed HST NS NS@20% mixed 10.01 2.00 0.00 2.00",
      "tax_component credit 3.00 mixed HST NS NS@15% mixed 20.02 3.00 0.00 3.00",
    ]);
    expect(batch.totals.balanced).toBe(true);
    expect((await verifyPostingBatch(batch)).ok).toBe(true);
  });

  it("serves a journal filed under the current rule's id as stored, without building it again", async () => {
    const ctx = store();
    record(ctx, toteAt(15000));
    // As filed when such tax still carried that id.
    const sent = JSON.stringify((await buildJournal(ctx, DATE, true)).batch).replaceAll("NS@15%", "NS@2025-04-01");
    const { batch_id, payload_sha256 } = parse(sent);
    ctx.sql.run(
      "INSERT INTO journal_filings (business_date, revision, command_id, batch_id, payload_sha256, reason, filed_at, body) VALUES (?, 1, 'old', ?, ?, 'End of day', ?, ?)",
      DATE, batch_id, payload_sha256, NOW, sent,
    );
    record(ctx, toteAt(20000));
    expect(await (await request(ctx, "")).text()).toBe(sent);
  });

  it("counts online orders collected that day without posting them a second time", async () => {
    const ctx = store();
    const order = (id: string, at: string) => {
      ctx.at(at);
      const body = { customer: { name: "Sam Reader", email: "sam@example.com" }, lines: [], tax: { tax_cents: 154 }, total_cents: 3221 };
      ctx.sql.run("INSERT INTO shop_orders (id, command_id, reference, status, body, created_at) VALUES (?, ?, ?, 'open', ?, ?)", id, id, id, JSON.stringify(body), at);
      closeShopOrder(ctx, id, "collected");
    };
    order("so_before", "2026-12-21T07:59:59.999Z");
    order("so_late", "2026-12-22T07:30:00.000Z");
    order("so_after", "2026-12-22T08:00:00.000Z");
    ctx.at(NOW);
    // Collecting the order meant ringing it up at the till.
    record(ctx, bc());
    const { batch, collected_orders } = await buildJournal(ctx, DATE, true);
    expect(collected_orders).toEqual({ count: 1, total_cents: 3221 });
    expect(batch.totals.debits).toBe("32.21");
    expect(rows(batch)).toContain("revenue credit 20.00 book");
  });

  it("refuses when the export is off or the day is out of range", async () => {
    expect(await failure(() => buildJournal(testTenant(), DATE, true))).toMatchObject({ status: 409, code: "books_not_set_up" });
    const off = store();
    writeSetting(off, "setup.accounting", { export: "none", source_tenant: null, legal_entity_ref: null, start_date: null });
    expect(await failure(() => file(off, "c1"))).toMatchObject({ status: 409, code: "books_not_set_up" });
    const ctx = store();
    expect(await failure(() => buildJournal(ctx, "2026-02-30", true))).toMatchObject({ status: 422, code: "invalid", fields: { date: expect.any(String) } });
    expect(await failure(() => buildJournal(ctx, "2026-11-30", true))).toMatchObject({ status: 409, code: "before_start" });
    expect(await failure(() => buildJournal(ctx, "2026-12-23", true))).toMatchObject({ status: 409, code: "future_day" });
    expect([isProvisional(ctx, "2026-12-22"), isProvisional(ctx, DATE)]).toEqual([true, false]);
  });
});

describe("filing", () => {
  it("keeps filed bytes through late sales and adds a revision for a correction", async () => {
    const ctx = store();
    record(ctx, bc());
    const first = await file(ctx, "c1");
    expect(first).toMatchObject({ status: 201, filing: { revision: 1, status: "filed", reason: "End of day", notice: null, filed_at: NOW } });
    const frozen = await (await request(ctx, "")).text();
    record(ctx, ns());
    expect(await (await request(ctx, "")).text()).toBe(frozen);
    const day = await journalDay(ctx, DATE, { draft: false, revision: null });
    expect(day).toMatchObject({ status: "filed", revision: 1, changed_since_filed: true, sale_count: 2, batch: { payload_sha256: first.filing.payload_sha256 } });
    expect((await journalDay(ctx, DATE, { draft: true, revision: null })).status).toBe("draft");

    const second = await file(ctx, "c2", { reason: "A late sale" });
    expect(second.filing).toMatchObject({ revision: 2, batch_id: first.filing.batch_id });
    expect(second.filing.payload_sha256).not.toBe(first.filing.payload_sha256);
    expect(await (await request(ctx, "&revision=1")).text()).toBe(frozen);
    expect(revisionsResponse(ctx, new URL(`https://store.test/?date=${DATE}`)).items.map((r) => r.revision)).toEqual([2, 1]);
    expect((await journalDay(ctx, DATE, { draft: false, revision: null })).changed_since_filed).toBe(false);
    expect((await failure(() => journalDay(ctx, DATE, { draft: false, revision: 3 }))).status).toBe(404);
    expect(() => ctx.sql.run("UPDATE journal_filings SET reason = 'x' WHERE business_date = ? AND revision = 1", DATE)).toThrow(/never changes/);
  });

  it("answers a repeat with the stored revision and refuses everything else that should not file", async () => {
    const ctx = store();
    record(ctx, bc());
    const first = await file(ctx, "c1");
    writeSetting(ctx, "setup.accounting", { export: "none" });
    expect(await file(ctx, "c1")).toEqual({ status: 200, filing: first.filing });
    expect(await failure(() => file(ctx, "c1", { reason: "Something else" }))).toMatchObject({ status: 409, code: "idempotency_conflict" });
    expect(await failure(() => file(ctx, "c1", { date: "2026-12-20" }))).toMatchObject({ status: 409, code: "idempotency_conflict" });
    // Turning the export off leaves filed days readable.
    expect((await request(ctx, "")).status).toBe(200);

    const on = store();
    record(on, bc());
    await file(on, "c1");
    expect(await failure(() => file(on, "c2"))).toMatchObject({ status: 409, code: "nothing_changed" });
    for (const bad of [{ reason: "  " }, { reason: "two\nlines" }, { command_id: "no spaces" }, { confirm_provisional: "yes" }, { extra: 1 }]) {
      expect(await failure(() => file(on, "c3", bad))).toMatchObject({ status: 422, code: "invalid" });
    }
    expect(listRevisions(on, DATE)).toHaveLength(1);
  });

  it("files nothing when a sale arrives while the journal is being built", async () => {
    const ctx = store();
    record(ctx, bc());
    const filing = file(ctx, "c1");
    record(ctx, ns());
    expect(await failure(() => filing)).toMatchObject({ status: 409, code: "sales_arrived" });
    expect(listRevisions(ctx, DATE)).toEqual([]);
    expect(await file(ctx, "c1")).toMatchObject({ status: 201, filing: { revision: 1 } });
  });

  it("files only the draft that was looked at", async () => {
    const ctx = store();
    record(ctx, bc());
    const seen = (await journalDay(ctx, DATE, { draft: true, revision: null })).batch.payload_sha256;
    record(ctx, ns()); // a till that was offline, while the page was open
    expect(await failure(() => file(ctx, "c1", { draft_sha256: seen }))).toMatchObject({ status: 409, code: "amounts_changed" });
    expect(listRevisions(ctx, DATE)).toEqual([]);
    const now = (await journalDay(ctx, DATE, { draft: true, revision: null })).batch.payload_sha256;
    expect(await file(ctx, "c1", { draft_sha256: now })).toMatchObject({ status: 201 });
  });

  it("does not file a day again under another store identifier", async () => {
    const ctx = store();
    record(ctx, bc());
    await file(ctx, "c1");
    writeSetting(ctx, "setup.accounting", { export: "borealbooks", source_tenant: "renamed", legal_entity_ref: "northern-leaf-books", start_date: "2026-12-01" });
    expect(await failure(() => file(ctx, "c2"))).toMatchObject({ status: 409, code: "identity_changed" });
    expect(listRevisions(ctx, DATE)).toHaveLength(1);
  });

  it("files today only when confirmed", async () => {
    const ctx = store({ now: "2026-12-21T23:00:00.000Z" });
    record(ctx, bc());
    for (const extra of [{}, { confirm_provisional: false }]) {
      expect(await failure(() => file(ctx, "c1", extra))).toMatchObject({ status: 409, code: "day_not_over", fields: { confirm_provisional: expect.any(String) } });
    }
    expect((await file(ctx, "c1", { confirm_provisional: true })).status).toBe(201);
    // The repeat needs no second confirmation.
    expect((await file(ctx, "c1")).status).toBe(200);
  });

  it("serves the draft, filed bytes, envelope and spreadsheet with their headers", async () => {
    const ctx = store();
    record(ctx, bc());
    expect(await failure(() => request(ctx, ""))).toMatchObject({ status: 404, code: "not_filed" });
    const draft = await request(ctx, "&draft=1");
    expect(draft.headers.get("x-journal-status")).toBe("draft");
    expect(draft.headers.get("x-journal-revision")).toBeNull();
    expect(draft.headers.get("content-disposition")).toBe(`attachment; filename="journal-${DATE}-draft.json"`);
    expect(parse(await draft.text()).final).toBe(false);
    const draftEnvelope = await (await request(ctx, "&draft=1&format=envelope")).json();
    expect(draftEnvelope).toMatchObject({ status: "draft", revision: null, filed_at: null, reason: null, batch: { final: false } });

    const { filing } = await file(ctx, "c1");
    const stored = readFiled(ctx, DATE, 1)!.body;
    const json = await request(ctx, "");
    expect(await json.text()).toBe(stored);
    expect(Object.fromEntries(json.headers)).toMatchObject({
      "x-journal-status": "filed", "x-journal-revision": "1", "x-journal-payload-sha256": filing.payload_sha256,
      "x-journal-batch-id": filing.batch_id, "content-disposition": `attachment; filename="journal-${DATE}-r1.json"`,
    });
    const envelope = await (await request(ctx, "&format=envelope")).text();
    expect(envelope.endsWith(`,"batch":${stored}}`)).toBe(true);
    expect(JSON.parse(envelope)).toMatchObject({ status: "filed", revision: 1, filed_at: NOW, reason: "End of day", payload_sha256: filing.payload_sha256 });

    const csv = await request(ctx, "&format=csv");
    expect(csv.headers.get("content-disposition")).toBe(`attachment; filename="journal-${DATE}-r1.csv"`);
    const lines = (await csv.text()).split("\r\n");
    expect(lines[0]).toBe("business_date,status,revision,batch_id,line_key,role,category,side,debit,credit,memo,tax_kind,jurisdiction,tax_rule,tax_class,tax_base,tax_gross,tax_rebate,tax_collected");
    expect(lines).toHaveLength(parse(stored).lines.length + 2);
    const cash = parse(stored).lines.find((l) => l.role === "till_cash")!;
    expect(lines).toContain(`${DATE},filed,1,${filing.batch_id},${cash.key},till_cash,,debit,32.20,,"Cash taken at the till, after change",,,,,,,,`);

    for (const query of ["&draft=1&revision=1", "&format=xml", "&revision=0", "&revision=x"]) {
      expect(await failure(() => request(ctx, query))).toMatchObject({ status: 400 });
    }
    expect((await failure(() => request(ctx, "&revision=9"))).status).toBe(404);
  });

  it("quotes spreadsheet text and disarms formulas but not amounts", async () => {
    const ctx = store();
    const body = JSON.stringify({
      business_date: DATE, batch_id: "b", payload_sha256: "h",
      lines: [{ key: "k", role: "rounding", side: "debit", amount: "0.01", memo: '=SUM("a",1)', tax: { rule: "@x", base: "-1.00" } }],
    });
    ctx.sql.run(
      "INSERT INTO journal_filings (business_date, revision, command_id, batch_id, payload_sha256, reason, filed_at, body) VALUES (?, 1, 'c', 'b', 'h', 'r', ?, ?)",
      DATE, NOW, body,
    );
    const csv = await (await request(ctx, "&format=csv")).text();
    expect(csv.split("\r\n")[1]).toBe(`${DATE},filed,1,b,k,rounding,,debit,0.01,,"'=SUM(""a"",1)",,,'@x,,-1.00,,,`);
  });
});

describe("notices", () => {
  interface Sent { url: string; init: RequestInit }
  async function filedStore(answer: () => Promise<Response> = async () => new Response(null, { status: 204 })) {
    const sent: Sent[] = [];
    const ctx = store({ fetch: (url, init) => { sent.push({ url, init }); return answer(); } });
    record(ctx, bc());
    await file(ctx, "c1");
    return { ctx, sent };
  }

  it("sends a signed notice that matches the filed journal", async () => {
    const { ctx, sent } = await filedStore();
    await saveWebhook(ctx, { url: HOOK, secret: SECRET });
    expect(await sendNotice(ctx, DATE, 1)).toEqual({ status: "sent", at: NOW, error: null });
    expect(listRevisions(ctx, DATE)[0]!.notice).toEqual({ status: "sent", at: NOW, error: null });
    const { url, init } = sent[0]!;
    expect([url, init.method, init.redirect]).toEqual([HOOK, "POST", "manual"]);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const parsed = await parseJournalFiledWebhook({
      rawBody: init.body as string, secret: SECRET, nowSeconds: Date.parse(NOW) / 1000,
      signatureHeader: new Headers(init.headers).get(WEBHOOK_SIGNATURE_HEADER)!,
    });
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(parsed.event.revision).toBe(1);
    expect(matchesFiledJournal(parsed.event, parse(readFiled(ctx, DATE, 1)!.body))).toBe(true);
  });

  it("does nothing when not set up, and records failures without leaking anything", async () => {
    let answer: () => Promise<Response> = async () => new Response("the secret was rejected", { status: 500 });
    const { ctx, sent } = await filedStore(() => answer());
    expect(await sendNotice(ctx, DATE, 1)).toBeNull();
    expect(sent).toHaveLength(0);
    await saveWebhook(ctx, { url: HOOK, secret: SECRET });
    const failed = async () => {
      const notice = (await sendNotice(ctx, DATE, 1))!;
      expect(notice.status).toBe("failed");
      expect(notice.error).not.toMatch(/example\.com|hooks|synthetic|rejected the|secret was/);
      expect(listRevisions(ctx, DATE)[0]!.notice).toEqual(notice);
      return notice.error;
    };
    expect(await failed()).toContain("500");
    answer = async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com/" } });
    expect(await failed()).toContain("302");
    answer = () => Promise.reject(new Error(`could not connect to ${HOOK}`));
    expect(await failed()).toContain("could not be reached");
    ctx.sql.run("UPDATE credentials SET ciphertext = ? WHERE name = 'books.webhook'", new Uint8Array(32));
    expect(await failed()).toContain("Enter it again");
    expect(sent).toHaveLength(3);
    answer = async () => new Response("ok");
    await saveWebhook(ctx, { url: HOOK, secret: SECRET });
    expect((await sendNotice(ctx, DATE, 1))!.status).toBe("sent");
    expect((await failure(() => sendNotice(ctx, DATE, 2))).status).toBe(404);
  });

  it("accepts only safe addresses and never reuses a secret for another server", async () => {
    const ctx = store();
    for (const url of ["http://books.example.com/h", "https://user:pw@books.example.com/h", "https://books.example.com/h#part", "not an address"]) {
      expect(await failure(() => saveWebhook(ctx, { url, secret: SECRET }))).toMatchObject({ status: 422, fields: { url: expect.any(String) } });
    }
    for (const secret of ["too short", "x".repeat(201), "sixteen chars\u0007 long"]) {
      expect(await failure(() => saveWebhook(ctx, { url: HOOK, secret }))).toMatchObject({ status: 422, fields: { secret: expect.any(String) } });
    }
    expect(await failure(() => saveWebhook(ctx, { url: HOOK, secret: "" }))).toMatchObject({ fields: { secret: expect.any(String) } });
    expect(webhookUrl(ctx)).toBeNull();

    await saveWebhook(ctx, { url: HOOK, secret: SECRET });
    await saveWebhook(ctx, { url: "https://books.example.com/other", secret: "", date: DATE });
    expect(webhookUrl(ctx)).toBe("https://books.example.com/other");
    expect(await readCredential(ctx, "books.webhook")).toBe(SECRET);
    expect(await failure(() => saveWebhook(ctx, { url: "https://other.example.com/h", secret: "" }))).toMatchObject({ fields: { secret: expect.any(String) } });
    expect(webhookUrl(ctx)).toBe("https://books.example.com/other");

    await saveWebhook(ctx, { url: "  ", secret: "" });
    expect(webhookUrl(ctx)).toBeNull();
    expect(hasCredential(ctx, "books.webhook")).toBe(false);
  });
});
