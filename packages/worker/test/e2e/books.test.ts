// A day's sales from three provinces become one filed journal, and the store hears what needs it, in
// the Workers runtime.
import { assertPostable, type PostingBatch, verifyPostingBatch } from "@endpaper/contracts";
import { addCashTender, addItem, addStandaloneCardTender, buildSale, cartTotals, emptyCart, settle, storeDate } from "@endpaper/pos/sale";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Browser } from "../support/browser.ts";
import { deploy, type Deployment, type Reply, type Store } from "../support/deployment.ts";

const DATE = "2026-12-21";
const SOLD_AT = new Date("2026-12-21T18:00:00.000Z");
const ok = (reply: Reply): any => { if (reply.status >= 300) throw new Error(`${reply.status} ${reply.text}`); return reply.body; };

/** One sale as the till sends it. `card` pays that much by card and the rest in cash. */
function sale(province: "NS" | "BC" | "QC", lines: ["book" | "standard", number][], card = 0) {
  const store = { name: "Northern Leaf Books", address: ["12 Example Lane"], gst_hst_number: "123456782RT0001", province, time_zone: "America/Halifax" };
  let cart = emptyCart();
  for (const [tax_class, unit_cents] of lines) cart = addItem(cart, { sku: `${tax_class}-${unit_cents}`, isbn: null, barcode: null, title: "Small Harbours", unit_cents, tax_class });
  const total = cartTotals(cart, province, storeDate(SOLD_AT, store.time_zone)).total_cents;
  if (card) cart = addStandaloneCardTender(cart, card, "A1234");
  const due = settle(total, [...cart.tenders, { kind: "cash", tendered_cents: 0 }]).cash_due_cents;
  if (due > 0) cart = addCashTender(cart, due);
  const built = buildSale(cart, { sale_id: crypto.randomUUID(), register_id: "R1", receipt_number: "R1-1", sold_at: SOLD_AT, store });
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  return built.sale;
}
const amounts = (batch: PostingBatch) => batch.lines
  .map(({ role, side, amount, category, tax }) => [role, category ?? "", tax ? `${tax.tax_kind} ${tax.rule}` : "", side, amount].join("|")).sort();

describe("a day's books in the Workers runtime", () => {
  let app: Deployment, store: Store;
  const sell = async (document: ReturnType<typeof sale>) => expect((await app.fetch(`${store.origin}/api/pos/sales`, {
    method: "POST", headers: { authorization: `Bearer ${store.owner_key}`, "content-type": "application/json", "idempotency-key": document.sale_id }, body: JSON.stringify(document),
  })).status).toBe(201);
  const pull = (query = "") => store.get(`/books/journal?date=${DATE}${query}`);

  beforeAll(async () => {
    app = await deploy();
    store = await app.store("Northern Leaf Books", "north.test");
    // The digest goes out at 8:00 store time, so use a zone where that has passed whenever this runs.
    const timezone = new Date().getUTCHours() >= 8 ? "UTC" : "Pacific/Kiritimati";
    ok(await store.post("/setup/profile", { store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books Ltd.", san: "1000012", province: "NS", timezone, contact_email: "owner@northern-leaf.test" }));
  }, 60_000);
  afterAll(() => app?.dispose());

  it("says what is missing before the export is set up", async () => {
    expect(await pull("&draft=1")).toMatchObject({ status: 409, body: { error: { code: "books_not_set_up" } } });
    ok(await store.post("/setup/accounting", { export: "borealbooks", source_tenant: "northern-leaf", legal_entity_ref: "le-1", start_date: "2026-12-01" }));
    expect((await pull()).status).toBe(404);
  });

  it("turns tills in three provinces into one balanced draft", async () => {
    await sell(sale("NS", [["book", 1999]])); // HST 2.80 less 1.80 rebate; 20.99 rounds up to 21.00
    await sell(sale("BC", [["book", 1000], ["standard", 1000]], 1000)); // GST 0.50 each, PST 0.70; 21.70, 10.00 of it by card
    await sell(sale("QC", [["standard", 1002]])); // GST 0.50, QST 1.00; 11.52 rounds down to 11.50
    const reply = await pull("&draft=1"), batch = ok(reply) as PostingBatch;
    expect(reply.headers.get("x-journal-status")).toBe("draft");
    expect(batch.final).toBe(false);
    expect(await verifyPostingBatch(batch)).toMatchObject({ ok: true });
    expect(amounts(batch)).toEqual([
      "pos_rebate|book|HST NS@2025-04-01|debit|1.80",
      "processor_clearing|||debit|10.00",
      "revenue|book||credit|29.99",
      "revenue|standard||credit|20.02",
      "rounding|||debit|0.01",
      "tax_component|book|GST BC@2013-04-01|credit|0.50",
      "tax_component|book|HST NS@2025-04-01|credit|2.80",
      "tax_component|standard|GST BC@2013-04-01|credit|0.50",
      "tax_component|standard|GST QC@2013-01-01|credit|0.50",
      "tax_component|standard|PST BC@2013-04-01|credit|0.70",
      "tax_component|standard|QST QC@2013-01-01|credit|1.00",
      "till_cash|||debit|44.20",
    ]);
    expect(batch.totals).toMatchObject({ debits: "56.01", credits: "56.01", balanced: true });
  });

  it("files the day once, only for the owner, and never changes what was filed", async () => {
    const command = { date: DATE, reason: "End of day", command_id: "close-1" };
    const stranger = await app.fetch(`${store.origin}/api/books/journal/file`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command) });
    expect(stranger.status).toBe(401);
    const filed = await store.post("/books/journal/file", command);
    expect(filed).toMatchObject({ status: 201, body: { revision: 1, status: "filed", notice: null } });
    expect(await store.post("/books/journal/file", command)).toMatchObject({ status: 200, body: { revision: 1 } });
    expect((await store.post("/books/journal/file", { ...command, command_id: "close-2" })).body.error.code).toBe("nothing_changed");

    const first = await pull();
    assertPostable(ok(first));
    expect(Object.fromEntries(["status", "revision", "payload-sha256"].map((name) => [name, first.headers.get(`x-journal-${name}`)])))
      .toEqual({ status: "filed", revision: "1", "payload-sha256": first.body.payload_sha256 });

    await sell(sale("NS", [["book", 1000]])); // a till that was offline
    expect((await pull()).text).toBe(first.text);
    ok(await store.post("/books/journal/file", { date: DATE, reason: "Late till", command_id: "close-3" }));
    const second = await pull();
    expect(second.headers.get("x-journal-revision")).toBe("2");
    expect(second.body.batch_id).toBe(first.body.batch_id);
    expect((await pull("&revision=1")).text).toBe(first.text);
    expect(ok(await pull("&format=envelope"))).toMatchObject({ status: "filed", revision: 2, batch: second.body });
    expect((await pull("&format=csv")).text).toContain("filed");
    expect(ok(await store.get(`/books/journal/revisions?date=${DATE}`)).items.map((item: any) => item.revision)).toEqual([2, 1]);
  });

  it("files a correction from the admin page, without script", async () => {
    await sell(sale("NS", [["standard", 500]]));
    const owner = new Browser(app, store.origin);
    await owner.visit("/admin/login");
    await owner.submit("/admin/login", { key: store.owner_key });
    await owner.visit(`/admin/books?date=${DATE}`);
    expect(owner.html).not.toContain("/admin/books/journal/file"); // only the draft can be filed
    await owner.visit(`/admin/books?date=${DATE}&draft=1`);
    await owner.submit("/admin/books/journal/file", { reason: "" });
    expect(owner.status).toBe(422);
    await sell(sale("NS", [["standard", 700]])); // while the page is open
    await owner.submit("/admin/books/journal/file", { reason: "Found another sale" });
    expect(owner.status).toBe(409);
    expect(owner.html).toContain("The amounts changed since you opened this day");
    await owner.submit("/admin/books/journal/file");
    expect(owner.html).toContain("is filed as revision 3");
    await owner.submit("/admin/books/webhook", { url: "http://books.example.com/hook", secret: "0123456789abcdef-secret" });
    expect(owner.status).toBe(422);
    expect(owner.html).not.toContain("0123456789abcdef-secret");
    await owner.submit("/admin/books/webhook", { url: "https://books.example.com/hook", secret: "0123456789abcdef-secret" });
    expect(owner.html).toContain("BorealBooks will be told");
    expect(owner.html).not.toContain("0123456789abcdef-secret");
  });

  it("emails the store once when something is waiting", async () => {
    const digest = async () => JSON.parse(((await app.sql(store, "SELECT value FROM settings WHERE key = 'notify.digest'"))[0]?.value ?? "null") as string);
    ok(await store.upload("not x12", "junk.edi"));
    await app.sql(store, "ALARM");
    expect(await digest()).toBeNull(); // no email service is chosen
    ok(await store.post("/setup/providers", { payments: { kind: "mock" }, email: { kind: "mock" }, shipping: { kind: "mock" } }));
    const [{ at }] = await app.sql(store, "ALARM") as [{ at: number }];
    expect(at).toBeGreaterThan(0);
    expect(await digest()).toMatchObject({ status: "sent", attempts: 1 });
    await app.sql(store, "ALARM");
    expect(await digest()).toMatchObject({ status: "sent", attempts: 1 });
  });
});
