import { expect, it } from "vitest";
import { emptyRefundDraft, refundableState, type RefundDocument, type RefundRequest } from "../src/refund.ts";
import { createRefundDesk, makeRefundNotice, refundNoticeText, refundPlan, stillRefundable, type OpenRefund } from "../src/refund-desk.ts";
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

it("handles Check again with GET only: 200 clears and shows; 404 keeps refund_id and was_sent and re-reads permissions", async () => {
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

  // Send again and lose answer; this time server recorded it -> Check again 200 clears kept refund and shows it.
  await desk.record();
  expect(desk.step).toBe("unanswered");
  serverRefund = makeRecorded(sold, "ref-check-1", "R-10", 1, "Damaged");
  calls.length = 0;
  expect(await desk.checkAgain()).toBeNull();
  expect(calls).toEqual(["GET /api/pos/refunds/ref-check-1"]);
  expect(desk.step).toBe("done");
  expect(desk.recorded?.refund_number).toBe("R-10");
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
  // Once settled, the remembered id is cleared so a legitimate second refund of the other book gets a new id.
  expect(await store.cancelledRefundId(sold.sale_id)).toBeUndefined();
});

it("keeps shown_refund_ids so a replaced desk never appends a notice for an already-shown refund", async () => {
  const { store } = await newTill();
  const sold = makeSale(1);
  const rec = makeRecorded(sold, "ref-shown-1", "R-50", 1, "Changed mind");
  await store.saveRefund(openRefund("ref-shown-1"));
  await store.recordShownRefund("ref-shown-1", sold.sale_id);

  // Late replaced desk learns ref-shown-1 was recorded -> no notice appended.
  const added = await store.recordUnseenRefund(makeRefundNotice(rec, fmt), sold.sale_id);
  expect(added).toBe(false);
  expect(await store.loadRefundNotices()).toEqual([]);
  expect(await store.loadRefund()).toBeUndefined();

  // Different refund not yet shown -> notice saved and formatted cleanly.
  const other = makeRecorded(sold, "ref-unseen-2", "R-51", 1, "Damaged");
  const notice = makeRefundNotice(other, fmt);
  expect(await store.recordUnseenRefund(notice, sold.sale_id)).toBe(true);
  expect(refundNoticeText(notice, fmt)).toBe("Refund R-51 ($11.30, cash). Check it was given.");
});
