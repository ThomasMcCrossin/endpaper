// End-to-end stored-value tests in the Workers runtime (Miniflare + Durable Object):
// concurrent two-till race attack, credit-card gift card cash-extraction attack, rate limiting,
// role checks, code secrecy, and bounded Durable Object row reads.
import { parseCatalogue } from "@endpaper/pos/catalogue";
import { REFUND_REQUEST_SCHEMA, type RefundRequest } from "@endpaper/pos/refund";
import {
  addGiftCardLine,
  addItem,
  addStandaloneCardTender,
  addStoredValueTender,
  buildSale,
  cartTotals,
  emptyCart,
  storeDate,
  type SaleDocument,
} from "@endpaper/pos/sale";
import { createStoredValueClient, makeStoredValueTender, type StoredValueAccount } from "@endpaper/pos/stored-value";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deploy, type Deployment, ok, PROFILE, type Store } from "../support/deployment.ts";

const BOOK = "9780000000019";

describe("stored value end to end", () => {
  let app: Deployment, store: Store;
  const keys: Record<string, string> = {};

  const as = (who: string) => {
    const auth = { authorization: `Bearer ${keys[who]}` };
    return {
      get: (path: string) => app.fetch(`${store.origin}/api${path}`, { headers: auth }),
      post: (path: string, body: unknown, extra: Record<string, string> = {}) =>
        app.fetch(`${store.origin}/api${path}`, {
          method: "POST",
          headers: { ...auth, "content-type": "application/json", ...extra },
          body: JSON.stringify(body),
        }),
    };
  };

  const stock = async () =>
    (await app.sql(store, "SELECT on_hand FROM catalogue_items WHERE isbn13 = ?", BOOK))[0]?.on_hand;

  beforeAll(async () => {
    app = await deploy();
    store = await app.store("Northern Leaf Books", "north.test");
    ok(await store.post("/setup/profile", PROFILE));
    ok(await store.post("/setup/tax", { confirmed: true, gst_hst_number: "123456782RT0001" }));
    ok(await store.post("/receiving", {
      command_id: "init-stock",
      lines: [{ isbn13: BOOK, quantity: 10, title: "Harbour Lights", price_cents: 2000, tax_class: "book" }],
    }));
    for (const [name, role] of [["Robin", "associate"], ["Sam", "manager"]] as const) {
      keys[name] = ok(await store.post("/staff", {
        name: `${name} Example`, email: `${name.toLowerCase()}@example.com`, role,
      })).sign_in_key;
    }
  }, 60_000);
  afterAll(() => app?.dispose());

  it("blocks two tills racing to spend the same gift card balance at once (Till Attack 1)", async () => {
    const catalogue = parseCatalogue(ok(await as("Robin").get("/pos/catalogue")));
    const item = catalogue.items.find((i) => i.isbn === BOOK)!;

    // 1. Sell a $21.00 gift card via the POS online client.
    const client = createStoredValueClient({
      online: () => true,
      baseUrl: `${store.origin}/api/pos`,
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set("authorization", `Bearer ${keys.Robin}`);
        const reply = await app.fetch(String(input), { ...init, headers });
        return new Response(reply.text, { status: reply.status, headers: reply.headers });
      },
    });

    const gcCart = addStandaloneCardTender(addGiftCardLine(emptyCart(), 2100), 2100, "BUY-GC");
    const gcBuilt = buildSale(gcCart, {
      sale_id: "e2e-gc-sale",
      register_id: "R1",
      receipt_number: "R1-GC1",
      sold_at: new Date(),
      store: catalogue.store,
    });
    if (!gcBuilt.ok) throw new Error(gcBuilt.error.kind);
    const issued = await client.submitOnlineSale(gcBuilt.sale);
    expect(issued.kind).toBe("accepted");
    if (issued.kind !== "accepted") return;
    const code = issued.issued_cards[0]!.code!;
    expect(code).toMatch(/^[0-9A-HJ-NP-TV-Z]{4}(?:-[0-9A-HJ-NP-TV-Z]{4}){3}$/);

    // Look up the card with its code from BOTH tills (each gets its own actor-bound lookup token).
    const looked = await client.lookupCard(code);
    expect(looked.kind).toBe("found");
    if (looked.kind !== "found") return;
    const account: StoredValueAccount = looked.account;
    expect(account.balance_cents).toBe(2100);
    expect(looked.code_token).toMatch(/^svt_[0-9a-f]{32}$/);

    const samLookup = ok(await as("Sam").post("/pos/stored-value/lookup", { code }));
    expect(samLookup.code_token).toMatch(/^svt_[0-9a-f]{32}$/);

    // 2. Two tills race to spend the exact same $21.00 gift card at the same instant.
    const makeSpendSale = (saleId: string, registerId: string, token: string): SaleDocument => {
      let cart = addItem(emptyCart(), {
        sku: item.sku, isbn: item.isbn ?? null, barcode: item.barcode ?? null,
        title: item.title, unit_cents: item.price_cents, tax_class: item.tax_class,
      });
      const soldAt = new Date();
      const total = cartTotals(cart, catalogue.store.province, storeDate(soldAt, catalogue.store.time_zone), catalogue.store.gst_hst_number).total_cents;
      cart = addStoredValueTender(cart, makeStoredValueTender(account, total, token));
      const built = buildSale(cart, { sale_id: saleId, register_id: registerId, receipt_number: saleId, sold_at: soldAt, store: catalogue.store });
      if (!built.ok) throw new Error(built.error.kind);
      return built.sale;
    };

    const sA = makeSpendSale("e2e-race-a", "R1", looked.code_token!);
    const sB = makeSpendSale("e2e-race-b", "R2", samLookup.code_token);
    const [resA, resB] = await Promise.all([
      as("Robin").post("/pos/sales", sA, { "idempotency-key": sA.sale_id }),
      as("Sam").post("/pos/sales", sB, { "idempotency-key": sB.sale_id }),
    ]);
    expect([resA.status, resB.status].sort()).toEqual([201, 409]);
    const loser = resA.status === 409 ? resA : resB;
    expect(loser.body.error).toBe("insufficient_balance");

    // Balance is strictly $0.00 (never negative) and stock fell by 1 copy only (10 -> 9).
    const after = await client.lookupCard(code);
    expect(after).toMatchObject({ kind: "found", account: { balance_cents: 0 } });
    expect(await stock()).toBe(9);
  });

  it("blocks extracting cash from a credit-card gift card over HTTP, enforces roles, rate limits, and hides full codes (Till Attack 2)", async () => {
    const catalogue = parseCatalogue(ok(await as("Robin").get("/pos/catalogue")));

    // Unauthenticated callers get 401.
    expect((await app.fetch(`${store.origin}/api/pos/stored-value/lookup`, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await app.fetch(`${store.origin}/api/stored-value/summary`)).status).toBe(401);

    // Associate buys a $50.00 gift card by credit card.
    const gcCart = addStandaloneCardTender(addGiftCardLine(emptyCart(), 5000), 5000, "CC-50");
    const gcBuilt = buildSale(gcCart, {
      sale_id: "e2e-cc-gc",
      register_id: "R1",
      receipt_number: "R1-CC50",
      sold_at: new Date(),
      store: catalogue.store,
    });
    if (!gcBuilt.ok) throw new Error(gcBuilt.error.kind);
    const issuedReply = ok(await as("Robin").post("/pos/sales", gcBuilt.sale, { "idempotency-key": gcBuilt.sale.sale_id }));
    const secretCode: string = issuedReply.issued_cards[0].code;
    const accountId: string = issuedReply.issued_cards[0].account_id;

    // Full code never appears in manager lists or account detail; associates cannot enumerate gift cards by GC-N/ID.
    const listReply = await as("Sam").get("/stored-value/accounts");
    expect(listReply.status).toBe(200);
    expect(listReply.text).not.toContain(secretCode);
    const detailReply = await as("Sam").get(`/pos/stored-value/accounts/${accountId}`);
    expect(detailReply.status).toBe(200);
    expect(detailReply.text).not.toContain(secretCode);
    expect((await as("Robin").get(`/pos/stored-value/accounts/${accountId}`)).status).toBe(403);
    expect((await as("Robin").get("/pos/stored-value/accounts/GC-1")).status).toBe(403);

    // Associate cannot access manager-only lists or manual adjustments/replacements.
    expect((await as("Robin").get("/stored-value/accounts")).status).toBe(403);
    expect((await as("Robin").get("/stored-value/summary")).status).toBe(403);
    expect((await as("Robin").get("/stored-value/flagged")).status).toBe(403);
    expect((await as("Robin").post(`/pos/stored-value/${accountId}/adjust`, { command_id: "a1", delta_cents: 100, reason: "Try" })).status).toBe(409);

    // Attempt cash refund of the credit-card-bought gift card as associate (with spoofed manager hints) -> refused!
    const cashRefundReq: RefundRequest = {
      schema: REFUND_REQUEST_SCHEMA,
      refund_id: "e2e-att-cash",
      register_id: "R1",
      sale_id: gcBuilt.sale.sale_id,
      receipt_number: gcBuilt.sale.receipt_number,
      lines: [{ line_id: "L1", quantity: 1, restock_quantity: 0 }],
      tenders: [{ kind: "cash", amount_cents: 5000 }],
      reason: "Want cash",
    };
    const refused = await as("Robin").post("/pos/refunds?manager=true", cashRefundReq, {
      "idempotency-key": cashRefundReq.refund_id,
      "x-role": "manager",
    });
    expect([refused.status, refused.body.error]).toEqual([409, "cash_needs_manager"]);

    // Rate limit wrong card code guesses -> 5 x 404, 6th -> 429 with Retry-After.
    for (let i = 0; i < 5; i += 1) {
      const miss = await as("Robin").post("/pos/stored-value/lookup", { code: "0000-0000-0000-0000" });
      expect(miss.status).toBe(404);
      expect(miss.text).not.toContain("0000-0000-0000-0000");
    }
    const blocked = await as("Robin").post("/pos/stored-value/lookup", { code: secretCode });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toBe("too_many_attempts");
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);

    // Bounded Durable Object row reads on summary even with 500 historical accounts.
    await app.sql(store, `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
      INSERT INTO stored_value_accounts (id, account_number, kind, status, balance_cents, created_at, updated_at)
      SELECT printf('sv_bulk_%d', i), printf('GC-%d', 1000 + i), 'gift_card', 'active', 100, '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z' FROM n`);
    const summaryReply = await as("Sam").get("/stored-value/summary");
    expect(summaryReply.status).toBe(200);
    expect(summaryReply.rowsRead).toBeGreaterThan(0);
    expect(summaryReply.rowsRead).toBeLessThan(30);
  });
});
