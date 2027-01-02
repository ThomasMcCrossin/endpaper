import { expect, it } from "vitest";
import { emptyRefundDraft, refundableState, type RefundDocument, type RefundRequest } from "../src/refund.ts";
import { createRefundDesk, refundPlan, stillRefundable, type OpenRefund } from "../src/refund-desk.ts";
import * as sale from "../src/sale.ts";
import { openStore } from "../src/store.ts";
import { syntheticCatalogue } from "./support/catalogue.ts";
import { item, newTill, ring } from "./support/till.ts";

const openRefund = (refund_id: string): OpenRefund => ({
  refund_id,
  rev: 0,
  draft: emptyRefundDraft({ sale_id: "sale-1", receipt_number: "ABCD-000001" }),
  sent: null,
});

it("keeps one open refund through a reload and never lets a stale window overwrite it", async () => {
  const { factory, store } = await newTill();
  const first = await store.saveRefund(openRefund("ref-1"));
  const second = await store.saveRefund(first);
  store.close();
  const again = await openStore({ factory });
  expect(await again.loadRefund()).toEqual(second);
  await expect(again.saveRefund(first)).rejects.toThrow("changed in another window");
  await expect(again.saveRefund(openRefund("ref-2"))).rejects.toThrow("Another refund is open");
  await again.clearRefund("ref-2");
  expect(await again.loadRefund()).toEqual(second);
  await again.clearRefund("ref-1");
  expect(await again.loadRefund()).toBeUndefined();
});

it("names the same till on refunds as on its sales", async () => {
  const { store } = await newTill();
  const register = await store.registerId();
  expect((await ring(store)).register_id).toBe(register);
  expect(await store.registerId()).toBe(register);
});

it("plans stored value first, then the card, then cash with its rounding", () => {
  const cart = sale.addStandaloneCardTender(
    sale.addStoredValueTender(sale.addItem(sale.emptyCart(), item(1000), 3), {
      account_id: "sv_1", account_number: "GC-1", stored_value_kind: "gift_card", code_last4: "1234", customer_name: null, amount_cents: 1000,
    }), 1000, "AUTH-1");
  const built = sale.buildSale(sale.addCashTender(cart, 1390), {
    sale_id: "sale-1", register_id: "ABCD", receipt_number: "ABCD-000001", sold_at: new Date("2026-01-15T17:00:00Z"), store: syntheticCatalogue().store,
  });
  if (!built.ok) throw new Error(built.error.kind);
  const state = refundableState(built.sale, []);
  const draft = { ...emptyRefundDraft(built.sale), lines: [{ line_id: "L1", quantity: 2, restock_quantity: 2 }] };
  // Two of three at $11.30: the card waits for the gift card's $10.00.
  expect(refundPlan(state, draft, 2260)).toMatchObject({
    left_cents: 2260,
    stored_values: [{ limit_cents: 1000 }],
    cards: [{ limit_cents: 1000 }],
    cash: { due_cents: 2260, rounding_cents: 0 },
  });
  const returned = { kind: "stored_value" as const, amount_cents: 1000, account_id: "sv_1", account_number: "GC-1", stored_value_kind: "gift_card" as const, code_last4: "1234", customer_name: null, original_tender_index: 0 };
  expect(refundPlan(state, { ...draft, tenders: [returned] }, 2262)).toMatchObject({
    left_cents: 1262,
    stored_values: [{ limit_cents: 0 }],
    cards: [{ limit_cents: 1000 }],
    cash: { due_cents: 1260, rounding_cents: -2 },
  });
  expect(refundPlan(state, { ...draft, tenders: [returned] }, 900)).toMatchObject({ left_cents: 0, over_cents: 100, cash: null });
});

it("drops copies another till has refunded since they were chosen", () => {
  const state = { lines: [{ line_id: "L1", remaining_quantity: 1 }, { line_id: "L2", remaining_quantity: 0 }] } as never;
  expect(stillRefundable([{ line_id: "L1", quantity: 3, restock_quantity: 2 }, { line_id: "L2", quantity: 1, restock_quantity: 1 }], state))
    .toEqual([{ line_id: "L1", quantity: 1, restock_quantity: 1 }]);
});

function makeSale(qty = 2): sale.SaleDocument {
  const cart = sale.addItem(sale.emptyCart(), item(1000), qty);
  const built = sale.buildSale(sale.addCashTender(cart, qty * 1130), {
    sale_id: "sale-refund-1",
    register_id: "ABCD",
    receipt_number: "ABCD-000001",
    sold_at: new Date("2026-01-15T17:00:00Z"),
    store: syntheticCatalogue().store,
  });
  if (!built.ok) throw new Error(built.error.kind);
  return built.sale;
}

function makeRecorded(sold: sale.SaleDocument, refundId: string, refundNumber: string, qty: number, reason: string): RefundDocument {
  const line = sold.lines[0]!;
  const net = -qty * line.unit_cents;
  const tax = Math.round(net * 0.13);
  const total = net + tax;
  return {
    schema: "endpaper.pos_refund/1",
    refund_id: refundId,
    refund_number: refundNumber,
    sale_id: sold.sale_id,
    receipt_number: sold.receipt_number,
    register_id: sold.register_id,
    sale_business_date: sold.business_date,
    refunded_at: "2026-01-15T18:00:00.000Z",
    business_date: "2026-01-15",
    currency: "CAD",
    reason,
    actor_id: "s_1",
    actor_name: "Casey",
    store: sold.store,
    lines: [{
      line_id: line.line_id,
      sku: line.sku,
      isbn: line.isbn,
      barcode: line.barcode,
      title: line.title,
      unit_cents: line.unit_cents,
      tax_class: line.tax_class,
      quantity: qty,
      restock_quantity: qty,
      net_cents: net,
      tax_cents: tax,
    }],
    totals: {
      subtotal_cents: net,
      tax_cents: tax,
      total_cents: total,
      cash_rounding_cents: 0,
      tax_components: [],
      tax_breakdown: [],
    },
    tenders: [{ kind: "cash", amount_cents: -total }],
  };
}

const fmt = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const jsonReply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

it("handles Check again with GET only: 200 shows recorded and keeps saved until Finish; 404 keeps refund_id and was_sent and re-reads permissions", async () => {
  const { store } = await newTill();
  const sold = makeSale(2);
  let permissionsCalls = 0;
  let serverRefund: RefundDocument | null = null;
  let failPost = true;
  const calls: string[] = [];

  const desk = createRefundDesk({
    store,
    money: fmt,
    online: () => true,
    newId: () => "ref-check-1",
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);
      if (url === "/api/pos/permissions") {
        permissionsCalls += 1;
        return jsonReply(200, { may_refund: true, may_approve: false, areas: { refunds: { needs_approval: false } } });
      }
      if (url.startsWith("/api/pos/sales/lookup")) {
        return jsonReply(200, {
          sale: sold,
          sale_meta: { received_at: sold.sold_at, actor_id: "s_1", actor_name: "Casey", flag: null },
          refunds: serverRefund ? [{ id: serverRefund.refund_id, refund_number: serverRefund.refund_number, sale_id: sold.sale_id, receipt_number: sold.receipt_number, refunded_at: serverRefund.refunded_at, business_date: serverRefund.business_date, total_cents: serverRefund.totals.total_cents, reason: serverRefund.reason, received_at: serverRefund.refunded_at, actor_id: "s_1", actor_name: "Casey" }] : [],
          refundable: refundableState(sold, serverRefund ? [serverRefund] : []),
        });
      }
      if (url === "/api/pos/refunds/ref-check-1" && method === "GET") {
        return serverRefund ? jsonReply(200, serverRefund) : jsonReply(404, { error: "not_found", message: "Not found." });
      }
      if (url === "/api/pos/refunds" && method === "POST") {
        if (failPost) throw new TypeError("timeout");
        const req = JSON.parse(String(init?.body)) as RefundRequest;
        serverRefund = makeRecorded(sold, req.refund_id, "R-10", req.lines[0]!.quantity, req.reason);
        return jsonReply(201, { refund_id: req.refund_id, status: "accepted", refund: serverRefund });
      }
      return jsonReply(404, {});
    },
  });

  await desk.find(sold.receipt_number);
  await desk.choose(refundableState(sold, []).lines[0]!, 1, 0);
  await desk.toPay("Damaged");
  await desk.record();
  expect(desk.step).toBe("unanswered");

  // 404 on Check again: ONLY GET /api/pos/refunds/<id> (no POST), clears sent, keeps was_sent and refund_id, re-reads permissions, returns to pay.
  const permsBefore = permissionsCalls;
  calls.length = 0;
  expect(await desk.checkAgain()).toBeNull();
  expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);
  expect(calls[0]).toBe("GET /api/pos/refunds/ref-check-1");
  expect(permissionsCalls).toBe(permsBefore + 1);
  expect(desk.step).toBe("pay");
  expect(desk.open?.refund_id).toBe("ref-check-1");
  expect(desk.open?.sent).toBeNull();
  expect(desk.open?.was_sent).toBe(true);

  // Send again and lose answer; this time server recorded it -> Check again 200 shows it and still keeps the saved refund.
  await desk.record();
  expect(desk.step).toBe("unanswered");
  serverRefund = makeRecorded(sold, "ref-check-1", "R-10", 1, "Damaged");
  calls.length = 0;
  expect(await desk.checkAgain()).toBeNull();
  expect(calls).toEqual(["GET /api/pos/refunds/ref-check-1"]);
  expect(desk.step).toBe("done");
  expect(desk.recorded?.refund_number).toBe("R-10");
  expect((await store.loadRefund())?.refund_id).toBe("ref-check-1");
  // Leaving the recorded screen another way keeps it; only Finish clears it.
  desk.leave();
  expect((await store.loadRefund())?.refund_id).toBe("ref-check-1");
  const again = createRefundDesk({
    store,
    money: fmt,
    online: () => true,
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);
      if (url === "/api/pos/refunds/ref-check-1" && method === "GET") return jsonReply(200, serverRefund!);
      return jsonReply(404, {});
    },
  });
  expect(await again.attention()).toBe(true);
  expect(again.step).toBe("unanswered");
  expect(await again.checkAgain()).toBeNull();
  expect(again.step).toBe("done");
  expect(await again.finish()).toBeNull();
  expect(await store.loadRefund()).toBeUndefined();
});

it("handles a late first request after Check again said nothing recorded, unchanged", async () => {
  const { store } = await newTill();
  const sold = makeSale(2);
  let serverRefund: RefundDocument | null = null;
  let storedBody: string | null = null;
  let firstRequest: RefundRequest | null = null;
  let postCount = 0;

  const desk = createRefundDesk({
    store,
    money: fmt,
    online: () => true,
    newId: () => "ref-same-1",
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/pos/permissions") {
        return jsonReply(200, { may_refund: true, may_approve: false, areas: { refunds: { needs_approval: false } } });
      }
      if (url.startsWith("/api/pos/sales/lookup")) {
        return jsonReply(200, {
          sale: sold,
          sale_meta: { received_at: sold.sold_at, actor_id: "s_1", actor_name: "Casey", flag: null },
          refunds: [],
          refundable: refundableState(sold, []),
        });
      }
      if (url === "/api/pos/refunds/ref-same-1" && method === "GET") {
        return serverRefund ? jsonReply(200, serverRefund) : jsonReply(404, { error: "not_found", message: "Not found." });
      }
      if (url === "/api/pos/refunds" && method === "POST") {
        postCount += 1;
        const body = String(init?.body);
        const req = JSON.parse(body) as RefundRequest;
        if (postCount === 1) {
          firstRequest = req;
          throw new TypeError("timed out before answer");
        }
        // First request had landed on the server in the meantime with the exact same body.
        if (storedBody === body && serverRefund) {
          return jsonReply(200, { refund_id: req.refund_id, status: "already_accepted", refund: serverRefund });
        }
        return jsonReply(409, { error: "idempotency_conflict", message: "Different refund already stored." });
      }
      return jsonReply(404, {});
    },
  });

  await desk.find(sold.receipt_number);
  await desk.choose(refundableState(sold, []).lines[0]!, 1, 0);
  await desk.toPay("Changed mind");
  await desk.record();
  expect(desk.step).toBe("unanswered");

  // Check again reads 404 while the first request is still on the way.
  expect(await desk.checkAgain()).toBeNull();
  expect(desk.step).toBe("pay");
  expect(desk.open?.refund_id).toBe("ref-same-1");

  // Now the late first request lands on the server.
  storedBody = JSON.stringify(firstRequest);
  serverRefund = makeRecorded(sold, "ref-same-1", "R-21", 1, "Changed mind");

  // Cashier presses Record again (unchanged) -> server replies already_accepted and till shows R-21.
  expect(await desk.record()).toBeNull();
  expect(desk.step).toBe("done");
  expect(desk.recorded?.refund_number).toBe("R-21");
  expect(postCount).toBe(2);
  expect((await store.loadRefund())?.refund_id).toBe("ref-same-1");
  await desk.finish();
  expect(await store.loadRefund()).toBeUndefined();
});

it("handles a late first request after Check again said nothing recorded, edited, and the reverse order", async () => {
  const { store } = await newTill();
  const sold = makeSale(2);
  let serverRefund: RefundDocument | null = null;
  let storedBody: string | null = null;
  let firstRequest: RefundRequest | null = null;
  let postBodies: RefundRequest[] = [];

  const desk = createRefundDesk({
    store,
    money: fmt,
    online: () => true,
    newId: () => "ref-edit-1",
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/pos/permissions") {
        return jsonReply(200, { may_refund: true, may_approve: false, areas: { refunds: { needs_approval: false } } });
      }
      if (url.startsWith("/api/pos/sales/lookup")) {
        return jsonReply(200, {
          sale: sold,
          sale_meta: { received_at: sold.sold_at, actor_id: "s_1", actor_name: "Casey", flag: null },
          refunds: [],
          refundable: refundableState(sold, []),
        });
      }
      if (url === "/api/pos/refunds/ref-edit-1" && method === "GET") {
        return serverRefund ? jsonReply(200, serverRefund) : jsonReply(404, { error: "not_found", message: "Not found." });
      }
      if (url === "/api/pos/refunds" && method === "POST") {
        const body = String(init?.body);
        const req = JSON.parse(body) as RefundRequest;
        postBodies.push(req);
        if (postBodies.length === 1) {
          firstRequest = req;
          throw new TypeError("timed out before answer");
        }
        if (storedBody && storedBody !== body) {
          return jsonReply(409, { error: "idempotency_conflict", message: "A different refund is already stored under this refund number." });
        }
        storedBody = body;
        serverRefund = makeRecorded(sold, req.refund_id, "R-31", req.lines[0]!.quantity, req.reason);
        return jsonReply(201, { refund_id: req.refund_id, status: "accepted", refund: serverRefund });
      }
      return jsonReply(404, {});
    },
  });

  await desk.find(sold.receipt_number);
  await desk.choose(refundableState(sold, []).lines[0]!, 1, 0);
  await desk.toPay("Changed mind");
  await desk.record();
  expect(desk.step).toBe("unanswered");

  // Check again says 404 while the first request is in flight.
  expect(await desk.checkAgain()).toBeNull();
  expect(desk.step).toBe("pay");

  // Cashier edits the refund (2 copies, different reason). Same refund_id is kept!
  await desk.toPick();
  await desk.choose(refundableState(sold, []).lines[0]!, 2, 0);
  await desk.toPay("Wrong item");
  expect(desk.open?.refund_id).toBe("ref-edit-1");
  expect(desk.open?.was_sent).toBe(true);

  // Late first request (1 copy) lands before the edited second request.
  storedBody = JSON.stringify(firstRequest);
  serverRefund = makeRecorded(sold, "ref-edit-1", "R-30", 1, "Changed mind");

  // Second request (edited, same refund_id) gets 409 idempotency_conflict -> GET returns R-30 and shows it.
  expect(await desk.record()).toBe("This refund was already recorded. Check the details shown.");
  expect(postBodies[1]!.refund_id).toBe("ref-edit-1");
  expect(postBodies[1]!.lines[0]!.quantity).toBe(2);
  expect(desk.step).toBe("done");
  expect(desk.recorded?.refund_number).toBe("R-30");
  expect(desk.recorded?.lines[0]!.quantity).toBe(1);
  expect((await store.loadRefund())?.refund_id).toBe("ref-edit-1");
  await desk.finish();
  expect(await store.loadRefund()).toBeUndefined();
});

it("keeps the edited refund when it lands before a late first request (reverse order)", async () => {
  const { store } = await newTill();
  const sold = makeSale(2);
  let serverRefund: RefundDocument | null = null;
  let storedBody: string | null = null;
  let firstBody: string | null = null;
  let firstId = "";

  const desk = createRefundDesk({
    store,
    money: fmt,
    online: () => true,
    newId: () => "ref-rev-1",
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/pos/permissions") {
        return jsonReply(200, { may_refund: true, may_approve: false, areas: { refunds: { needs_approval: false } } });
      }
      if (url.startsWith("/api/pos/sales/lookup")) {
        return jsonReply(200, {
          sale: sold,
          sale_meta: { received_at: sold.sold_at, actor_id: "s_1", actor_name: "Casey", flag: null },
          refunds: [],
          refundable: refundableState(sold, []),
        });
      }
      if (url === "/api/pos/refunds/ref-rev-1" && method === "GET") {
        return serverRefund ? jsonReply(200, serverRefund) : jsonReply(404, { error: "not_found", message: "Not found." });
      }
      if (url === "/api/pos/refunds" && method === "POST") {
        const body = String(init?.body);
        const req = JSON.parse(body) as RefundRequest;
        if (!firstBody) {
          firstBody = body;
          firstId = req.refund_id;
          throw new TypeError("timed out before answer");
        }
        storedBody = body;
        serverRefund = makeRecorded(sold, req.refund_id, "R-35", req.lines[0]!.quantity, req.reason);
        return jsonReply(201, { refund_id: req.refund_id, status: "accepted", refund: serverRefund });
      }
      return jsonReply(404, {});
    },
  });

  await desk.find(sold.receipt_number);
  await desk.choose(refundableState(sold, []).lines[0]!, 1, 0);
  await desk.toPay("Changed mind");
  await desk.record();
  expect(desk.step).toBe("unanswered");

  // Check again reads 404 while the first request is in flight.
  expect(await desk.checkAgain()).toBeNull();
  expect(desk.step).toBe("pay");

  // Cashier edits to 2 copies; this edited request lands FIRST under the same refund_id.
  await desk.toPick();
  await desk.choose(refundableState(sold, []).lines[0]!, 2, 0);
  await desk.toPay("Wrong item");
  expect(await desk.record()).toBeNull();
  expect(desk.step).toBe("done");
  expect(desk.recorded?.refund_number).toBe("R-35");
  expect(desk.recorded?.lines[0]!.quantity).toBe(2);
  expect((await store.loadRefund())?.refund_id).toBe("ref-rev-1");
  await desk.finish();
  expect(await store.loadRefund()).toBeUndefined();

  // Late first request arrives with the same refund_id and different body -> rejected as already stored.
  expect(firstId).toBe("ref-rev-1");
  expect(storedBody).not.toBe(firstBody);
});

it("reuses the refund_id when a sent refund is cancelled and the same sale is refunded again", async () => {
  const { store } = await newTill();
  const sold = makeSale(2);
  let counter = 0;
  let serverRefund: RefundDocument | null = null;

  const desk = createRefundDesk({
    store,
    money: fmt,
    online: () => true,
    newId: () => `ref-reuse-${++counter}`,
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/pos/permissions") {
        return jsonReply(200, { may_refund: true, may_approve: false, areas: { refunds: { needs_approval: false } } });
      }
      if (url.startsWith("/api/pos/sales/lookup")) {
        return jsonReply(200, {
          sale: sold,
          sale_meta: { received_at: sold.sold_at, actor_id: "s_1", actor_name: "Casey", flag: null },
          refunds: serverRefund ? [{ id: serverRefund.refund_id, refund_number: serverRefund.refund_number, sale_id: sold.sale_id, receipt_number: sold.receipt_number, refunded_at: serverRefund.refunded_at, business_date: serverRefund.business_date, total_cents: serverRefund.totals.total_cents, reason: serverRefund.reason, received_at: serverRefund.refunded_at, actor_id: "s_1", actor_name: "Casey" }] : [],
          refundable: refundableState(sold, serverRefund ? [serverRefund] : []),
        });
      }
      if (url.startsWith("/api/pos/refunds/") && method === "GET") {
        const id = decodeURIComponent(url.slice("/api/pos/refunds/".length));
        return serverRefund?.refund_id === id ? jsonReply(200, serverRefund) : jsonReply(404, { error: "not_found", message: "Not found." });
      }
      if (url === "/api/pos/refunds" && method === "POST") {
        const req = JSON.parse(String(init?.body)) as RefundRequest;
        if (counter === 1 && !serverRefund) throw new TypeError("timeout");
        serverRefund = makeRecorded(sold, req.refund_id, "R-40", req.lines[0]!.quantity, req.reason);
        return jsonReply(201, { refund_id: req.refund_id, status: "accepted", refund: serverRefund });
      }
      return jsonReply(404, {});
    },
  });

  await desk.find(sold.receipt_number);
  await desk.choose(refundableState(sold, []).lines[0]!, 1, 0);
  await desk.toPay("Changed mind");
  await desk.record();
  expect(desk.step).toBe("unanswered");

  // Cancel confirms 404 and remembers ref-reuse-1 for this sale.
  expect(await desk.cancel()).toBeNull();
  expect(await store.loadRefund()).toBeUndefined();
  expect(await store.cancelledRefundId(sold.sale_id)).toBe("ref-reuse-1");

  // Starting a new refund of the same sale reuses ref-reuse-1 and keeps was_sent: true.
  await desk.find(sold.receipt_number);
  expect(desk.open?.refund_id).toBe("ref-reuse-1");
  expect(desk.open?.was_sent).toBe(true);
  await desk.choose(refundableState(sold, []).lines[0]!, 1, 0);
  await desk.toPay("Changed mind");
  counter = 2;
  expect(await desk.record()).toBeNull();
  expect(desk.step).toBe("done");
  // Until Finish, both the recorded refund and its remembered cancelled id stay saved.
  expect((await store.loadRefund())?.refund_id).toBe("ref-reuse-1");
  expect(await store.cancelledRefundId(sold.sale_id)).toBe("ref-reuse-1");
  await desk.finish();
  expect(await store.loadRefund()).toBeUndefined();
  expect(await store.cancelledRefundId(sold.sale_id)).toBeUndefined();
});

it("keeps a refund saved as sent when the page locks at the instant it is being saved", async () => {
  const { store } = await newTill();
  const sold = makeSale(2);
  let dead = false;
  let posts = 0;
  const realSave = store.saveRefund.bind(store);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  store.saveRefund = async (next) => {
    if (next.sent) {
      entered();
      await gate;
    }
    return realSave(next);
  };
  const desk = createRefundDesk({
    store,
    money: fmt,
    online: () => true,
    newId: () => "ref-lock-save",
    isDead: () => dead,
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/pos/permissions") {
        return jsonReply(200, { may_refund: true, may_approve: false, areas: { refunds: { needs_approval: false } } });
      }
      if (url.startsWith("/api/pos/sales/lookup")) {
        return jsonReply(200, {
          sale: sold,
          sale_meta: { received_at: sold.sold_at, actor_id: "s_1", actor_name: "Casey", flag: null },
          refunds: [],
          refundable: refundableState(sold, []),
        });
      }
      if (url === "/api/pos/refunds" && method === "POST") {
        posts += 1;
        return jsonReply(201, {});
      }
      return jsonReply(404, {});
    },
  });
  await desk.find(sold.receipt_number);
  await desk.choose(refundableState(sold, []).lines[0]!, 1, 0);
  await desk.toPay("Changed mind");
  const pending = desk.record();
  await started;
  dead = true;
  release();
  expect(await pending).toBeNull();
  expect(posts).toBe(0);
  const saved = await store.loadRefund();
  expect(saved?.refund_id).toBe("ref-lock-save");
  expect(saved?.sent).not.toBeNull();
  expect(saved?.was_sent).toBe(true);
  const next = createRefundDesk({
    store,
    money: fmt,
    online: () => true,
    fetch: async () => jsonReply(404, {}),
  });
  expect(await next.attention()).toBe(true);
  expect(next.step).toBe("unanswered");
});

it("treats a kept refund with was_sent as sent after a reload", async () => {
  const { store } = await newTill();
  await store.saveRefund({ ...openRefund("ref-was"), was_sent: true });
  const desk = createRefundDesk({
    store,
    money: fmt,
    online: () => true,
    fetch: async () => jsonReply(404, {}),
  });
  expect(await desk.start()).toBeNull();
  expect(desk.step).toBe("unanswered");
});

for (const [name, response] of [
  ["wrong PIN", () => jsonReply(409, { error: { code: "pin_wrong", message: "That PIN is not right." } })],
  ["sign-in", () => jsonReply(401, { error: "unauthorized", message: "Sign in." })],
  ["locked", () => jsonReply(409, { error: "locked", message: "Locked." })],
] as const) {
  it(`does not clear sent on a ${name} answer after an earlier send`, async () => {
    const { store } = await newTill();
    const sold = makeSale(2);
    let posts = 0;
    const desk = createRefundDesk({
      store,
      money: fmt,
      online: () => true,
      newId: () => "ref-keep-sent",
      fetch: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/pos/permissions") {
          return jsonReply(200, { may_refund: true, may_approve: false, areas: { refunds: { needs_approval: false } } });
        }
        if (url.startsWith("/api/pos/sales/lookup")) {
          return jsonReply(200, {
            sale: sold,
            sale_meta: { received_at: sold.sold_at, actor_id: "s_1", actor_name: "Casey", flag: null },
            refunds: [],
            refundable: refundableState(sold, []),
          });
        }
        if (url === "/api/pos/refunds/ref-keep-sent" && method === "GET") {
          return jsonReply(404, { error: "not_found", message: "Not found." });
        }
        if (url === "/api/pos/refunds" && method === "POST") {
          posts += 1;
          if (posts === 1) throw new TypeError("timeout");
          return response();
        }
        return jsonReply(404, {});
      },
    });
    await desk.find(sold.receipt_number);
    await desk.choose(refundableState(sold, []).lines[0]!, 1, 0);
    await desk.toPay("Changed mind");
    await desk.record();
    expect(desk.step).toBe("unanswered");
    // Check again 404 clears sent but keeps was_sent, so the next try had been sent before.
    expect(await desk.checkAgain()).toBeNull();
    expect(desk.open?.sent).toBeNull();
    expect(desk.open?.was_sent).toBe(true);
    expect(await desk.record()).not.toBeNull();
    expect(desk.open?.sent).not.toBeNull();
    expect((await store.loadRefund())?.sent).not.toBeNull();
    expect(desk.step).toBe("unanswered");
  });
}

it("clears sent on a first wrong approver PIN as a definite refusal", async () => {
  const { store } = await newTill();
  const sold = makeSale(2);
  const desk = createRefundDesk({
    store,
    money: fmt,
    online: () => true,
    newId: () => "ref-first-wrong-pin",
    isTrustedTill: () => true,
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/pos/permissions") {
        return jsonReply(200, { may_refund: true, may_approve: false, areas: { refunds: { needs_approval: true } } });
      }
      if (url.startsWith("/api/pos/sales/lookup")) {
        return jsonReply(200, {
          sale: sold,
          sale_meta: { received_at: sold.sold_at, actor_id: "s_1", actor_name: "Casey", flag: null },
          refunds: [],
          refundable: refundableState(sold, []),
        });
      }
      if (url === "/api/pos/refunds" && method === "POST") {
        return jsonReply(409, { error: { code: "pin_wrong", message: "That PIN is not right." } });
      }
      return jsonReply(404, {});
    },
  });
  await desk.find(sold.receipt_number);
  await desk.choose(refundableState(sold, []).lines[0]!, 1, 0);
  await desk.toPay("Changed mind");
  expect(await desk.record("0000")).toBe("That PIN is not right.");
  expect(desk.open?.sent).toBeNull();
  expect(desk.open?.was_sent).toBe(true);
  expect(desk.step).toBe("pay");
  expect(desk.lastPinError?.code).toBe("pin_wrong");
});

it("keeps remembered cancelled ids through 404 and errors, shows recorded on look-up and opening the panel, and drops only on Finish", async () => {
  const { store } = await newTill();
  const sold = makeSale(2);
  const rec = makeRecorded(sold, "ref-cancel-kept", "R-60", 1, "Changed mind");
  const summary = {
    id: rec.refund_id, refund_number: rec.refund_number, sale_id: rec.sale_id,
    receipt_number: rec.receipt_number, refunded_at: rec.refunded_at, business_date: rec.business_date,
    total_cents: rec.totals.total_cents, reason: rec.reason, received_at: rec.refunded_at,
    actor_id: rec.actor_id, actor_name: rec.actor_name,
  };
  await store.clearRefund("ref-cancel-kept", sold.sale_id);
  let mode: "404" | "error" | "recorded" = "404";
  let posts = 0;
  const desk = createRefundDesk({
    store,
    money: fmt,
    online: () => true,
    newId: () => "unused",
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/pos/permissions") {
        return jsonReply(200, { may_refund: true, may_approve: false, areas: { refunds: { needs_approval: false } } });
      }
      if (url.startsWith("/api/pos/sales/lookup")) {
        return jsonReply(200, {
          sale: sold,
          sale_meta: { received_at: sold.sold_at, actor_id: "s_1", actor_name: "Casey", flag: null },
          refunds: mode === "recorded" ? [summary] : [],
          refundable: refundableState(sold, mode === "recorded" ? [rec] : []),
        });
      }
      if (url === "/api/pos/refunds/ref-cancel-kept" && method === "GET") {
        if (mode === "error") throw new TypeError("offline");
        if (mode === "recorded") return jsonReply(200, rec);
        return jsonReply(404, { error: "not_found", message: "Not found." });
      }
      if (url === "/api/pos/refunds" && method === "POST") {
        posts += 1;
        return jsonReply(201, {});
      }
      return jsonReply(404, {});
    },
  });
  // Opening the refund panel reads remembered ids; 404 and an error keep the id.
  expect(await desk.start()).toBeNull();
  expect(await store.cancelledRefundId(sold.sale_id)).toBe("ref-cancel-kept");
  mode = "error";
  expect(await desk.start()).toContain("could not be reached");
  expect(await store.cancelledRefundId(sold.sale_id)).toBe("ref-cancel-kept");
  mode = "recorded";
  expect(await desk.start()).toBeNull();
  expect(desk.step).toBe("done");
  expect(desk.recorded?.refund_number).toBe("R-60");
  expect(await store.cancelledRefundId(sold.sale_id)).toBe("ref-cancel-kept");
  await desk.finish();
  expect(await store.cancelledRefundId(sold.sale_id)).toBeUndefined();

  // A receipt look-up that finds it shows the recorded Give cash screen and still keeps the id until Finish.
  await store.clearRefund("ref-cancel-kept", sold.sale_id);
  expect(await desk.find(sold.receipt_number)).toBeNull();
  expect(desk.step).toBe("done");
  expect(desk.recorded?.refund_number).toBe("R-60");
  expect(await store.cancelledRefundId(sold.sale_id)).toBe("ref-cancel-kept");
  expect(posts).toBe(0);
  await desk.finish();
  expect(await store.cancelledRefundId(sold.sale_id)).toBeUndefined();
});

it("shows remembered recorded refunds one after another, keeps each id on its own and resumes the open refund", async () => {
  const { store } = await newTill();
  const sold = makeSale(2);
  const sold2 = { ...sold, sale_id: "sale-refund-2", receipt_number: "ABCD-000002" };
  const rec1 = makeRecorded(sold, "ref-cancelled-1", "R-70", 1, "Changed mind");
  const rec2 = makeRecorded(sold2, "ref-cancelled-2", "R-71", 1, "Damaged");
  await store.clearRefund(rec1.refund_id, rec1.sale_id);
  await store.clearRefund(rec2.refund_id, rec2.sale_id);
  await store.saveRefund({
    refund_id: "ref-open-kept",
    rev: 0,
    draft: emptyRefundDraft({ sale_id: "sale-open", receipt_number: "ABCD-000009" }),
    sent: null,
  });
  const desk = createRefundDesk({
    store,
    money: fmt,
    online: () => true,
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === `/api/pos/refunds/${rec1.refund_id}` && method === "GET") return jsonReply(200, rec1);
      if (url === `/api/pos/refunds/${rec2.refund_id}` && method === "GET") return jsonReply(200, rec2);
      return jsonReply(404, {});
    },
  });
  expect(await desk.attention()).toBe(true);
  expect(desk.step).toBe("done");
  expect(desk.recorded?.refund_id).toBe("ref-cancelled-1");
  expect((await store.loadRefund())?.refund_id).toBe("ref-open-kept");
  await desk.finish();
  expect(desk.step).toBe("done");
  expect(desk.recorded?.refund_id).toBe("ref-cancelled-2");
  expect(await store.cancelledRefundId(rec1.sale_id)).toBeUndefined();
  expect(await store.cancelledRefundId(rec2.sale_id)).toBe("ref-cancelled-2");
  expect((await store.loadRefund())?.refund_id).toBe("ref-open-kept");
  await desk.finish();
  expect(desk.step).toBe("resume");
  expect(desk.open?.refund_id).toBe("ref-open-kept");
  expect(await store.cancelledRefundId(rec2.sale_id)).toBeUndefined();
  expect((await store.loadRefund())?.refund_id).toBe("ref-open-kept");
});

it("allows one request at a time and ignores a replaced desk's late answer when answers cross", async () => {
  // Two different refunds cannot be in flight from one desk: one open refund slot and one action at a time.
  // Across pages, the old page is replaced (and locked pages are dead), so its late answer does nothing.
  const { store } = await newTill();
  const sold = makeSale(2);
  let posts = 0;
  const release: (() => void)[] = [];
  let serverRefund: RefundDocument | null = null;
  const waitForPosts = async (count: number) => {
    while (posts < count) await new Promise((resolve) => setTimeout(resolve, 1));
  };
  const makeDesk = () =>
    createRefundDesk({
      store,
      money: fmt,
      online: () => true,
      newId: () => "ref-cross-order",
      fetch: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/pos/permissions") {
          return jsonReply(200, { may_refund: true, may_approve: false, areas: { refunds: { needs_approval: false } } });
        }
        if (url.startsWith("/api/pos/sales/lookup")) {
          return jsonReply(200, {
            sale: sold,
            sale_meta: { received_at: sold.sold_at, actor_id: "s_1", actor_name: "Casey", flag: null },
            refunds: serverRefund ? [{
              id: serverRefund.refund_id, refund_number: serverRefund.refund_number, sale_id: serverRefund.sale_id,
              receipt_number: serverRefund.receipt_number, refunded_at: serverRefund.refunded_at,
              business_date: serverRefund.business_date, total_cents: serverRefund.totals.total_cents,
              reason: serverRefund.reason, received_at: serverRefund.refunded_at,
              actor_id: serverRefund.actor_id, actor_name: serverRefund.actor_name,
            }] : [],
            refundable: refundableState(sold, serverRefund ? [serverRefund] : []),
          });
        }
        if (url === "/api/pos/refunds/ref-cross-order" && method === "GET") {
          return serverRefund ? jsonReply(200, serverRefund) : jsonReply(404, { error: "not_found", message: "Not found." });
        }
        if (url === "/api/pos/refunds" && method === "POST") {
          const index = posts++;
          const req = JSON.parse(String(init?.body)) as RefundRequest;
          const rec = makeRecorded(sold, req.refund_id, `R-8${index}`, req.lines[0]!.quantity, req.reason);
          return new Promise<Response>((resolve) => {
            release.push(() => {
              if (index === 1) serverRefund = rec;
              resolve(jsonReply(201, { refund_id: req.refund_id, status: "accepted", refund: rec }));
            });
          });
        }
        return jsonReply(404, {});
      },
    });
  const first = makeDesk();
  await first.find(sold.receipt_number);
  await first.choose(refundableState(sold, []).lines[0]!, 1, 0);
  await first.toPay("Changed mind");
  const firstWork = first.record();
  await waitForPosts(1);
  // A second tap on the same desk does nothing while the first request is in flight.
  expect(await first.record()).toBeNull();
  expect(posts).toBe(1);
  first.replace();
  const second = makeDesk();
  expect(await second.attention()).toBe(true);
  expect(second.step).toBe("unanswered");
  expect(await second.checkAgain()).toBeNull();
  const secondWork = second.record();
  await waitForPosts(2);
  // The new page's request is answered first, then the replaced desk's late answer arrives.
  release[1]!();
  expect(await secondWork).toBeNull();
  expect(second.step).toBe("done");
  expect(second.recorded?.refund_number).toBe("R-81");
  release[0]!();
  expect(await firstWork).toBeNull();
  expect(first.step).not.toBe("done");
  expect(first.recorded).toBeNull();
  expect(second.step).toBe("done");
  expect(second.recorded?.refund_number).toBe("R-81");
  expect((await store.loadRefund())?.refund_id).toBe("ref-cross-order");
  await second.finish();
  expect(await store.loadRefund()).toBeUndefined();

  // A replaced desk receiving a late 409 locked refusal does not call onLocked or clear the kept sent refund.
  let lateLocked = 0;
  let releaseRefusal!: () => void;
  let refusalStarted!: () => void;
  const refusalBegan = new Promise<void>((resolve) => { refusalStarted = resolve; });
  const lateDesk = createRefundDesk({
    store,
    money: fmt,
    online: () => true,
    newId: () => "ref-replaced-refusal",
    onLocked: () => { lateLocked += 1; },
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/pos/permissions") {
        return jsonReply(200, { may_refund: true, may_approve: false, areas: { refunds: { needs_approval: false } } });
      }
      if (url.startsWith("/api/pos/sales/lookup")) {
        return jsonReply(200, {
          sale: sold,
          sale_meta: { received_at: sold.sold_at, actor_id: "s_1", actor_name: "Casey", flag: null },
          refunds: [],
          refundable: refundableState(sold, []),
        });
      }
      if (url === "/api/pos/refunds" && method === "POST") {
        refusalStarted();
        return new Promise<Response>((resolve) => {
          releaseRefusal = () => resolve(jsonReply(409, { error: "locked", message: "Locked." }));
        });
      }
      return jsonReply(404, {});
    },
  });
  await lateDesk.find(sold.receipt_number);
  await lateDesk.choose(refundableState(sold, []).lines[0]!, 1, 0);
  await lateDesk.toPay("Changed mind");
  const lateWork = lateDesk.record();
  await refusalBegan;
  lateDesk.replace();
  releaseRefusal();
  expect(await lateWork).toBeNull();
  expect(lateLocked).toBe(0);
  expect((await store.loadRefund())?.sent).not.toBeNull();
});
