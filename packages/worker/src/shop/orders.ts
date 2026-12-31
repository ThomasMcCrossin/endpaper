// Online store orders. Placing an order holds in-stock copies in one transaction; the till is never
// blocked from selling a held copy, and any shortage or 7-day wait is flagged for staff.
import type {
  AttentionItem, Page, ShopOrder, ShopOrderEmailSummary, ShopOrderLine, ShopOrderStatus, StoreProfile, TaxSettings,
} from "@endpaper/admin";
import { computeCartTax, type Province } from "@endpaper/domain";
import type { OrderPort, OrderResult, OrderSubmission, RejectionReason } from "@endpaper/storefront";
import { getItem, syncHoldShortages } from "../catalogue/items.ts";
import { type TenantContext, nowIso } from "../context.ts";
import { cursorId, type PageRequest, pageLimit, readSetting, takeNumbers, toPage } from "../db/store.ts";
import { AppError, conflict, notFound } from "../errors.ts";
import { queueOrderPlacedEmails, queueReadyForPickupEmail } from "../notifications/order-emails.ts";
import { gstRegistered, NOT_REGISTERED } from "../setup/steps.ts";
import { listedItem } from "./source.ts";

type BookLine = Extract<OrderSubmission["lines"][number], { kind: "book" }>;
interface Row {
  id: string;
  reference: string;
  status: ShopOrderStatus;
  body: string;
  created_at: string;
  ready_at: string | null;
  closed_at: string | null;
  stock_short_at: string | null;
}
interface HoldRow { item_key: string; quantity: number; short_qty: number }

const COLUMNS = "id, reference, status, body, created_at, ready_at, closed_at, stock_short_at";
export const SHOP_ORDER_OVERDUE_MS = 7 * 86_400_000;
const ATTENTION_EACH = 20;

const isActive = (status: ShopOrderStatus): boolean => status === "open" || status === "ready";

/** JSON with sorted keys, so the same order always reads the same. */
const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v);

/** What the shopper asked for: not the language, prices or tax date, which can change between two tries. */
const asked = ({ customer, fulfilment, lines }: OrderSubmission): string =>
  stable({ customer, fulfilment, lines: lines.map((l) => `${l.kind === "book" ? l.isbn13 : l.denomination_cents}x${l.quantity}`).sort() });

const rejected = (reason: RejectionReason): OrderResult => ({ status: "rejected", reason });

/**
 * Check whether the order still matches the catalogue, free stock, and tax rules, and return how many
 * copies of each ISBN to hold if accepted.
 */
function checkAndPlanHolds(
  ctx: TenantContext,
  order: OrderSubmission,
  lines: readonly BookLine[],
): { ok: true; holds: Map<string, number> } | { ok: false; reason: RejectionReason } {
  // Aggregate quantities per ISBN in case a submission repeats an ISBN.
  const wanted = new Map<string, { qty: number; expectedInStock: boolean }>();
  for (const line of lines) {
    const item = listedItem(ctx, line.isbn13);
    if (!item) return { ok: false, reason: "out_of_stock" };
    if (item.price_cents !== line.unit_price_cents || item.tax_class !== line.tax_class || line.amount_cents !== line.unit_price_cents * line.quantity) {
      return { ok: false, reason: "price_changed" };
    }
    const prev = wanted.get(line.isbn13);
    wanted.set(line.isbn13, {
      qty: (prev?.qty ?? 0) + line.quantity,
      expectedInStock: (prev?.expectedInStock ?? false) || line.special_order === false,
    });
  }

  const holds = new Map<string, number>();
  for (const [isbn13, { qty, expectedInStock }] of wanted) {
    const item = listedItem(ctx, isbn13)!;
    const free = item.free ?? 0;
    // Shopper was shown "In stock": if another shopper or the till took the copy first, refuse so they
    // are told plainly and can choose to place it as a special order.
    if (expectedInStock && free < qty) return { ok: false, reason: "out_of_stock" };
    // Even without the explicit flag: some copies free, but fewer than requested, is not a special order.
    if (free > 0 && qty > free) return { ok: false, reason: "out_of_stock" };
    const holdQty = Math.min(qty, free);
    if (holdQty > 0) holds.set(isbn13, holdQty);
  }

  const store = readSetting<StoreProfile>(ctx.sql, "setup.profile");
  if (!store) throw new AppError(409, "store_not_set_up", "Save the store profile before taking online orders.");
  const registered = gstRegistered(readSetting<TaxSettings>(ctx.sql, "setup.tax"));
  if (registered === null) return { ok: false, reason: "other" };
  const tax = computeCartTax({
    ...(!registered && { not_collected: NOT_REGISTERED }),
    destination: { country: "CA", province: store.province as Province },
    date: order.tax.date,
    lines: lines.map((line) => ({ id: line.isbn13, amount_cents: line.amount_cents, tax_class: line.tax_class })),
  });
  return tax.total_cents === order.total_cents ? { ok: true, holds } : { ok: false, reason: "price_changed" };
}

export function orderPort(ctx: TenantContext): OrderPort {
  const existing = (order: OrderSubmission): Extract<OrderResult, { status: "accepted" | "already_placed" }> | null => {
    const before = ctx.sql.get<{ reference: string; status: ShopOrderStatus; body: string }>(
      "SELECT reference, status, body FROM shop_orders WHERE command_id = ?",
      order.idempotency_key,
    );
    if (!before) return null;
    return {
      status: isActive(before.status) && asked(JSON.parse(before.body) as OrderSubmission) === asked(order) ? "accepted" : "already_placed",
      reference: before.reference,
    };
  };
  return {
    async lookup(order) {
      return existing(order);
    },
    async submit(order) {
      return ctx.sql.tx((): OrderResult => {
        // A repeated key is answered first: the order exists, whatever would now be refused.
        const before = existing(order);
        if (before) return before;
        if (order.fulfilment.method === "shipping") return rejected("address_not_serviceable");
        const lines = order.lines.filter((line) => line.kind === "book");
        if (lines.length !== order.lines.length) return rejected("other");

        const plan = checkAndPlanHolds(ctx, order, lines);
        if (!plan.ok) return rejected(plan.reason);

        const id = ctx.id("so");
        const reference = `W-${takeNumbers(ctx.sql, "shop_order")}`;
        const createdAt = nowIso(ctx);
        ctx.sql.run(
          "INSERT INTO shop_orders (id, command_id, reference, status, body, created_at) VALUES (?, ?, ?, 'open', ?, ?)",
          id, order.idempotency_key, reference, stable(order), createdAt,
        );
        for (const [isbn13, holdQty] of plan.holds) {
          ctx.sql.run(
            "INSERT INTO shop_order_holds (order_id, item_key, quantity, short_qty, created_at) VALUES (?, ?, ?, 0, ?)",
            id, isbn13, holdQty, createdAt,
          );
          ctx.sql.run("UPDATE catalogue_items SET held = held + ? WHERE key = ?", holdQty, isbn13);
        }
        const row = ctx.sql.get<Row>(`SELECT ${COLUMNS} FROM shop_orders WHERE id = ?`, id)!;
        queueOrderPlacedEmails(ctx, toOrder(ctx, row, false));
        return { status: "accepted", reference };
      });
    },
  };
}

function readEmails(ctx: TenantContext, orderId: string): ShopOrderEmailSummary[] {
  return ctx.sql.all<ShopOrderEmailSummary>(
    "SELECT id, kind, recipient, locale, status, attempts, error, sent_at, updated_at FROM shop_order_emails WHERE order_id = ? ORDER BY kind",
    orderId,
  );
}

function toOrder(ctx: TenantContext, { body, ...row }: Row, includeStock: boolean): ShopOrder {
  const order = JSON.parse(body) as OrderSubmission;
  const holdRows = ctx.sql.all<HoldRow>(
    "SELECT item_key, quantity, short_qty FROM shop_order_holds WHERE order_id = ?",
    row.id,
  );
  const holds = new Map(holdRows.map((h) => [h.item_key, h]));
  const lines: ShopOrderLine[] = (order.lines as BookLine[]).map(({ isbn13, title, quantity, unit_price_cents, amount_cents, special_order }) => {
    const hold = holds.get(isbn13);
    const held_quantity = hold?.quantity ?? 0;
    const short_quantity = hold?.short_qty ?? 0;
    const item = includeStock ? getItem(ctx.sql, isbn13) : null;
    return {
      isbn13,
      title,
      quantity,
      unit_price_cents,
      amount_cents,
      held_quantity,
      short_quantity,
      special_order: special_order ?? (isActive(row.status) && held_quantity === 0),
      ...(item ? { stock: { on_hand: item.on_hand, held: item.held, free: item.free } } : {}),
    };
  });
  const overdue = isActive(row.status) && (ctx.now().getTime() - Date.parse(row.created_at)) > SHOP_ORDER_OVERDUE_MS;
  return {
    ...row,
    locale: order.locale === "fr-CA" ? "fr-CA" : "en-CA",
    overdue,
    customer: order.customer,
    lines,
    tax_cents: order.tax.tax_cents,
    total_cents: order.total_cents,
    emails: readEmails(ctx, row.id),
  };
}

/** Newest first. `status: "open"` lists all active orders (waiting for pickup and ready). */
export function listShopOrders(ctx: TenantContext, request: { status?: "open" } & PageRequest): Page<ShopOrder> {
  const limit = pageLimit(request);
  const from = request.status === "open"
    ? "shop_orders INDEXED BY shop_orders_active WHERE status IN ('open', 'ready') AND"
    : "shop_orders WHERE";
  const rows = ctx.sql.all<Row>(`SELECT ${COLUMNS} FROM ${from} id < ? ORDER BY id DESC LIMIT ?`, cursorId(request), limit + 1);
  return toPage(rows, limit, (row) => toOrder(ctx, row, false));
}

export function getShopOrder(ctx: TenantContext, id: string): ShopOrder {
  const row = ctx.sql.get<Row>(`SELECT ${COLUMNS} FROM shop_orders WHERE id = ?`, id);
  if (!row) throw notFound("The order");
  return toOrder(ctx, row, true);
}

/**
 * Hold the copies of an order that are not held yet (a special order that has come in), so the copy
 * announced to one shopper is never sold to another. Refused while a counted copy is not free on the
 * shelf. An uncounted item is held too, so that counting it later does not offer the copy again.
 * Call inside a transaction.
 */
function holdArrivedCopies(ctx: TenantContext, row: Row): void {
  const wanted = new Map<string, { quantity: number; title: string }>();
  for (const { isbn13, quantity, title } of (JSON.parse(row.body) as OrderSubmission).lines as BookLine[]) {
    wanted.set(isbn13, { quantity: (wanted.get(isbn13)?.quantity ?? 0) + quantity, title });
  }
  for (const [isbn13, { quantity, title }] of wanted) {
    const hold = ctx.sql.get<HoldRow>("SELECT item_key, quantity, short_qty FROM shop_order_holds WHERE order_id = ? AND item_key = ?", row.id, isbn13);
    const missing = quantity - (hold?.quantity ?? 0);
    const item = getItem(ctx.sql, isbn13);
    if ((hold?.short_qty ?? 0) > 0 || (item && item.free !== null && item.free < missing)) {
      throw conflict("not_in_stock", `There is no free copy of ${title} on the shelf for order ${row.reference}. Receive or count it first.`);
    }
    if (missing <= 0 || !item) continue;
    ctx.sql.run(
      `INSERT INTO shop_order_holds (order_id, item_key, quantity, short_qty, created_at) VALUES (?, ?, ?, 0, ?)
       ON CONFLICT (order_id, item_key) DO UPDATE SET quantity = quantity + excluded.quantity`,
      row.id, isbn13, missing, row.created_at,
    );
    ctx.sql.run("UPDATE catalogue_items SET held = held + ? WHERE key = ?", missing, isbn13);
  }
}

/** Mark an open order ready for pickup and queue the shopper's ready-for-pickup email (once). */
export function markShopOrderReady(ctx: TenantContext, id: string): ShopOrder {
  return ctx.sql.tx(() => {
    const read = () => ctx.sql.get<Row>(`SELECT ${COLUMNS} FROM shop_orders WHERE id = ?`, id);
    const row = read();
    if (!row) throw notFound("The order");
    if (row.status === "ready") return toOrder(ctx, row, true);
    if (row.status !== "open") throw conflict("order_closed", `Order ${row.reference} is already ${row.status}.`);
    holdArrivedCopies(ctx, row);
    ctx.sql.run("UPDATE shop_orders SET status = 'ready', ready_at = ? WHERE id = ?", nowIso(ctx), id);
    const updated = toOrder(ctx, read()!, true);
    queueReadyForPickupEmail(ctx, updated);
    return toOrder(ctx, read()!, true);
  });
}

export function closeShopOrder(ctx: TenantContext, id: string, outcome: unknown): ShopOrder {
  if (outcome !== "collected" && outcome !== "cancelled") {
    throw new AppError(422, "invalid", "Mark the order as collected or cancelled.", { outcome: "Use collected or cancelled." });
  }
  return ctx.sql.tx(() => {
    const read = () => ctx.sql.get<Row>(`SELECT ${COLUMNS} FROM shop_orders WHERE id = ?`, id);
    const row = read();
    if (!row) throw notFound("The order");
    if (row.status === outcome) return toOrder(ctx, row, true);
    if (!isActive(row.status)) throw conflict("order_closed", `Order ${row.reference} is already ${row.status}.`);
    const now = nowIso(ctx);
    const holds = ctx.sql.all<{ item_key: string; quantity: number }>(
      "SELECT item_key, quantity FROM shop_order_holds WHERE order_id = ?",
      id,
    );
    ctx.sql.run("DELETE FROM shop_order_holds WHERE order_id = ?", id);
    for (const hold of holds) {
      ctx.sql.run("UPDATE catalogue_items SET held = max(0, held - ?) WHERE key = ?", hold.quantity, hold.item_key);
      syncHoldShortages(ctx.sql, hold.item_key, now);
    }
    ctx.sql.run("UPDATE shop_orders SET status = ?, closed_at = ?, stock_short_at = NULL WHERE id = ?", outcome, now, id);
    // Drop any pending ready-for-pickup email so a cancelled or already-collected order never emails "ready".
    ctx.sql.run(
      "UPDATE shop_order_emails SET status = 'dismissed', next_attempt_at = NULL, error = NULL, updated_at = ? WHERE order_id = ? AND kind = 'ready_for_pickup' AND status IN ('queued', 'retry')",
      now, id,
    );
    return toOrder(ctx, read()!, true);
  });
}

/** Attention items for online orders: short stock, waiting over 7 days, and failed/unconfirmed emails. */
export function shopOrderAttention(ctx: TenantContext): { items: AttentionItem[]; truncated: boolean } {
  const items: AttentionItem[] = [];
  let truncated = false;
  const take = <R>(rows: R[], map: (row: R) => AttentionItem) => {
    if (rows.length > ATTENTION_EACH) truncated = true;
    items.push(...rows.slice(0, ATTENTION_EACH).map(map));
  };

  // 1. Active orders whose held copies are no longer covered by shelf stock.
  take(
    ctx.sql.all<{ id: string; reference: string; body: string; stock_short_at: string }>(
      `SELECT id, reference, body, stock_short_at FROM shop_orders INDEXED BY shop_orders_flagged
       WHERE status IN ('open', 'ready') AND stock_short_at IS NOT NULL ORDER BY id DESC LIMIT ?`,
      ATTENTION_EACH + 1,
    ),
    (row) => {
      const order = JSON.parse(row.body) as OrderSubmission;
      return {
        kind: "shop_order_short",
        title: `Online order ${row.reference} is short of held stock`,
        detail: `A held copy for ${order.customer.name} was sold or removed from the shelf. If you just rang up this order, mark it Collected; otherwise open the order to decide how to handle it.`,
        ref_id: row.id,
        partner_name: null,
        since: row.stock_short_at,
      };
    },
  );

  // 2. Active orders still waiting after 7 days.
  const cutoff = new Date(ctx.now().getTime() - SHOP_ORDER_OVERDUE_MS).toISOString();
  take(
    ctx.sql.all<{ id: string; reference: string; status: ShopOrderStatus; body: string; created_at: string }>(
      `SELECT id, reference, status, body, created_at FROM shop_orders INDEXED BY shop_orders_active_created
       WHERE status IN ('open', 'ready') AND created_at < ? ORDER BY created_at ASC, id ASC LIMIT ?`,
      cutoff,
      ATTENTION_EACH + 1,
    ),
    (row) => {
      const order = JSON.parse(row.body) as OrderSubmission;
      return {
        kind: "shop_order_overdue",
        title: `Online order ${row.reference} has been waiting over 7 days`,
        detail: `${order.customer.name} (${row.status === "ready" ? "marked ready for pickup" : "waiting for pickup"}). Nothing is cancelled automatically.`,
        ref_id: row.id,
        partner_name: null,
        since: row.created_at,
      };
    },
  );

  // 3. Order emails that failed or need review (active orders, or closed orders updated within 7 days).
  take(
    ctx.sql.all<{ id: string; order_id: string; kind: string; status: string; error: string | null; updated_at: string; reference: string }>(
      `SELECT e.id, e.order_id, e.kind, e.status, e.error, e.updated_at, o.reference
       FROM shop_order_emails e INDEXED BY shop_order_emails_failed
       JOIN shop_orders o ON o.id = e.order_id
       WHERE e.status IN ('failed', 'review')
         AND (o.status IN ('open', 'ready') OR e.updated_at >= ?)
       ORDER BY e.updated_at DESC, e.id DESC LIMIT ?`,
      cutoff,
      ATTENTION_EACH + 1,
    ),
    (row) => {
      const label = row.kind === "ready_for_pickup"
        ? "Ready-for-pickup email"
        : row.kind === "shop_new_order"
          ? "Store notification email"
          : "Order confirmation email";
      return {
        kind: "shop_order_email_failed",
        title: `${label} for ${row.reference} ${row.status === "failed" ? "was not sent" : "may not have arrived"}`,
        detail: row.error ?? "Check the email settings and order page.",
        ref_id: row.order_id,
        partner_name: null,
        since: row.updated_at,
      };
    },
  );

  return { items, truncated };
}
