// End-to-end till refunds in the Workers runtime: staff roles, idempotency, concurrent races,
// backup/restore number continuity, and bounded Durable Object row reads.
import { cashRound } from "@endpaper/domain";
import { parseCatalogue } from "@endpaper/pos/catalogue";
import { createRefundClient, REFUND_REQUEST_SCHEMA, type RefundRequest } from "@endpaper/pos/refund";
import { addCashTender, addItem, addStandaloneCardTender, buildSale, cartTotals, emptyCart, settle, storeDate, type SaleDocument } from "@endpaper/pos/sale";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deploy, type Deployment, ok, PROFILE, type Store } from "../support/deployment.ts";

const BOOK = "9780000000019";

function sellCopies(catalogue: ReturnType<typeof parseCatalogue>, qty: number, receipt: string, byCard = false): SaleDocument {
  const item = catalogue.items.find((i) => i.isbn === BOOK)!;
  const { store } = catalogue;
  const line = { sku: item.sku, isbn: item.isbn ?? null, barcode: item.barcode ?? null, title: item.title, unit_cents: item.price_cents, tax_class: item.tax_class };
  const cart = addItem(emptyCart(), line, qty);
  const soldAt = new Date();
  const total = cartTotals(cart, store.province, storeDate(soldAt, store.time_zone), store.gst_hst_number).total_cents;
  const tendered = byCard
    ? addStandaloneCardTender(cart, total, "AUTH-1")
    : addCashTender(cart, settle(total, [{ kind: "cash", tendered_cents: 0 }]).cash_due_cents);
  const built = buildSale(tendered, { sale_id: crypto.randomUUID(), register_id: "R1", receipt_number: receipt, sold_at: soldAt, store });
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  return built.sale;
}

describe("till refunds end to end", () => {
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
      lines: [{ isbn13: BOOK, quantity: 5, title: "Harbour Lights", price_cents: 2000, tax_class: "book" }],
    }));
    for (const [name, role] of [["Robin", "associate"], ["Sam", "manager"]] as const) {
      keys[name] = ok(await store.post("/staff", {
        name: `${name} Example`, email: `${name.toLowerCase()}@example.com`, role,
      })).sign_in_key;
    }
  }, 60_000);
  afterAll(() => app?.dispose());

  it("lets any signed-in staff member look up and refund a receipt, keeps list to managers, and handles a two-till race", async () => {
    const catalogue = parseCatalogue(ok(await as("Robin").get("/pos/catalogue")));
    const sold = sellCopies(catalogue, 2, "R1-100");
    expect((await as("Robin").post("/pos/sales", sold, { "idempotency-key": sold.sale_id })).status).toBe(201);
    expect(await stock()).toBe(3);

    // Unauthenticated callers are turned away.
    expect((await app.fetch(`${store.origin}/api/pos/sales/lookup?receipt_number=R1-100`)).status).toBe(401);
    expect((await app.fetch(`${store.origin}/api/pos/refunds`, { method: "POST", body: "{}" })).status).toBe(401);

    // Wire the POS online-only refund client straight to the Worker.
    const client = createRefundClient({
      online: () => true,
      lookupUrl: `${store.origin}/api/pos/sales/lookup`,
      refundUrl: `${store.origin}/api/pos/refunds`,
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set("authorization", `Bearer ${keys.Robin}`);
        const reply = await app.fetch(String(input), { ...init, headers });
        return new Response(reply.text, { status: reply.status, headers: reply.headers });
      },
    });

    const found = await client.lookup("R1-100");
    expect(found.kind).toBe("found");
    if (found.kind !== "found") return;
    expect(found.lookup.refundable.lines[0]!.remaining_quantity).toBe(2);

    // Refund 1 copy (restocked), then replay the same refund_id.
    const oneCopyTotal = 2100;
    const firstReq: RefundRequest = {
      schema: REFUND_REQUEST_SCHEMA,
      refund_id: "ref-e2e-1",
      register_id: sold.register_id,
      sale_id: sold.sale_id,
      receipt_number: sold.receipt_number,
      lines: [{ line_id: "L1", quantity: 1, restock_quantity: 1 }],
      tenders: [{ kind: "cash", amount_cents: cashRound(oneCopyTotal) }],
      reason: "Customer bought two by mistake",
      expected_total_cents: oneCopyTotal,
    };
    const first = await client.submit(firstReq);
    expect(first).toMatchObject({
      kind: "accepted",
      refund: { refund_number: "R-1", actor_name: "Robin Example", receipt_number: "R1-100" },
    });
    expect(await stock()).toBe(4);

    // Repeating the same request answers already_accepted and does not restock again.
    expect(await client.submit(firstReq)).toMatchObject({ kind: "already_accepted", refund: { refund_number: "R-1" } });
    expect(await stock()).toBe(4);

    // Associate can fetch the refund receipt, but cannot list all refunds (manager+).
    expect(ok(await as("Robin").get("/pos/refunds/R-1")).refund_number).toBe("R-1");
    expect((await as("Robin").get("/pos/refunds")).status).toBe(403);
    expect(ok(await as("Sam").get("/pos/refunds")).items).toMatchObject([{ refund_number: "R-1", actor_name: "Robin Example" }]);

    // Two tills racing to refund the last remaining copy at once: one succeeds, the other gets 409.
    const reqA: RefundRequest = { ...firstReq, refund_id: "ref-race-a", lines: [{ line_id: "L1", quantity: 1, restock_quantity: 0 }], reason: "Damaged cover" };
    const reqB: RefundRequest = { ...firstReq, refund_id: "ref-race-b", lines: [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], reason: "Second till" };
    const [resA, resB] = await Promise.all([
      as("Robin").post("/pos/refunds", reqA, { "idempotency-key": reqA.refund_id }),
      as("Sam").post("/pos/refunds", reqB, { "idempotency-key": reqB.refund_id }),
    ]);
    expect([resA.status, resB.status].sort()).toEqual([201, 409]);
    const loser = resA.status === 409 ? resA : resB;
    expect(loser.body.error).toBe("exceeds_remaining");
    expect(loser.body.message).toMatch(/already been refunded/i);
  });

  it("keeps refund numbers moving forward across a backup restore and reads few rows on receipt lookup", async () => {
    const backup = (await store.get("/admin/backup/export")).text;
    const catalogue = parseCatalogue(ok(await as("Robin").get("/pos/catalogue")));
    const extraSale = sellCopies(catalogue, 1, "R1-200");
    ok(await as("Robin").post("/pos/sales", extraSale, { "idempotency-key": extraSale.sale_id }));
    const afterBackup = ok(await as("Robin").post("/pos/refunds", {
      schema: REFUND_REQUEST_SCHEMA,
      refund_id: "ref-after-backup",
      register_id: extraSale.register_id,
      sale_id: extraSale.sale_id,
      receipt_number: extraSale.receipt_number,
      lines: [{ line_id: "L1", quantity: 1, restock_quantity: 1 }],
      tenders: [{ kind: "cash", amount_cents: 2100 }],
      reason: "Changed mind",
    }, { "idempotency-key": "ref-after-backup" }));
    expect(afterBackup.refund.refund_number).toBe("R-3");

    // Restore the backup taken when R-2 was the latest refund.
    const restored = await app.fetch(`${store.origin}/api/admin/backup/restore?confirm=${encodeURIComponent("Northern Leaf Books")}`, {
      method: "POST",
      headers: { authorization: `Bearer ${store.owner_key}` },
      body: backup,
    });
    expect(restored.status).toBe(200);

    // Next refund must be R-4, never repeating R-3.
    const anotherSale = sellCopies(catalogue, 1, "R1-201");
    ok(await as("Robin").post("/pos/sales", anotherSale, { "idempotency-key": anotherSale.sale_id }));
    const afterRestore = ok(await as("Robin").post("/pos/refunds", {
      schema: REFUND_REQUEST_SCHEMA,
      refund_id: "ref-after-restore",
      register_id: anotherSale.register_id,
      sale_id: anotherSale.sale_id,
      receipt_number: anotherSale.receipt_number,
      lines: [{ line_id: "L1", quantity: 1, restock_quantity: 1 }],
      tenders: [{ kind: "cash", amount_cents: 2100 }],
      reason: "After restore",
    }, { "idempotency-key": "ref-after-restore" }));
    expect(afterRestore.refund.refund_number).toBe("R-4");

    // Receipt lookup stays indexed even with hundreds of historical sales.
    await app.sql(store, `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
      INSERT INTO sales (command_id, register_id, receipt_number, sold_at, business_date, tax_cents, total_cents, body, received_at)
      SELECT printf('old-sale-%d', i), 'OLD', printf('OLD-%d', i), '2025-01-01T12:00:00.000Z', '2025-01-01', 100, 2100, '{}', '2025-01-01T12:00:00.000Z' FROM n`);
    const lookedUp = await as("Robin").get("/pos/sales/lookup?receipt_number=R1-201");
    expect(lookedUp.status).toBe(200);
    expect(lookedUp.rowsRead).toBeGreaterThan(0);
    expect(lookedUp.rowsRead).toBeLessThan(30);
  });

  it("refunds a card sale in cash only for a signed-in manager, whatever the till claims, and records it", async () => {
    const catalogue = parseCatalogue(ok(await as("Robin").get("/pos/catalogue")));
    const sold = sellCopies(catalogue, 1, "R1-300", true);
    ok(await as("Robin").post("/pos/sales", sold, { "idempotency-key": sold.sale_id }));
    const request: RefundRequest = {
      schema: REFUND_REQUEST_SCHEMA,
      refund_id: "ref-card-as-cash",
      register_id: sold.register_id,
      sale_id: sold.sale_id,
      receipt_number: sold.receipt_number,
      lines: [{ line_id: "L1", quantity: 1, restock_quantity: 1 }],
      tenders: [{ kind: "cash", amount_cents: cashRound(sold.totals.total_cents) }],
      reason: "Card was cancelled",
    };
    const headers = { "idempotency-key": request.refund_id };

    const refused = await as("Robin").post("/pos/refunds", request, headers);
    expect([refused.status, refused.body.error]).toEqual([409, "cash_needs_manager"]);
    const claimed = await as("Robin").post("/pos/refunds?manager=true", request, { ...headers, "x-role": "manager" });
    expect([claimed.status, claimed.body.error]).toEqual([409, "cash_needs_manager"]);
    expect((await as("Robin").post("/pos/refunds", { ...request, manager: true }, headers)).status).toBe(422);

    const accepted = ok(await as("Sam").post("/pos/refunds", request, headers));
    const record = { actor_name: "Sam Example", card_money_as_cash_cents: sold.totals.total_cents };
    expect(accepted.refund).toMatchObject(record);
    expect(ok(await as("Robin").get(`/pos/refunds/${accepted.refund.refund_number}`))).toMatchObject(record);
  });
});
