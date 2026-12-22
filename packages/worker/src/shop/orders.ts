// Online store orders. There is no payment adapter, so an order is collected and paid for at the till.
import type { Page, ShopOrder, ShopOrderStatus, StoreProfile, TaxSettings } from "@endpaper/admin";
import { computeCartTax, type Province } from "@endpaper/domain";
import type { OrderPort, OrderResult, OrderSubmission, RejectionReason } from "@endpaper/storefront";
import { type TenantContext, nowIso } from "../context.ts";
import { cursorId, type PageRequest, pageLimit, readSetting, takeNumbers, toPage } from "../db/store.ts";
import { AppError, conflict, notFound } from "../errors.ts";
import { gstRegistered, NOT_REGISTERED } from "../setup/steps.ts";
import { listedItem } from "./source.ts";

type BookLine = Extract<OrderSubmission["lines"][number], { kind: "book" }>;
interface Row { id: string; reference: string; status: ShopOrderStatus; body: string; created_at: string; closed_at: string | null }

const COLUMNS = "id, reference, status, body, created_at, closed_at";

/** JSON with sorted keys, so the same order always reads the same. */
const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v);

/** What the shopper asked for: not the language, prices or tax date, which can change between two tries. */
const asked = ({ customer, fulfilment, lines }: OrderSubmission): string =>
  stable({ customer, fulfilment, lines: lines.map((l) => `${l.kind === "book" ? l.isbn13 : l.denomination_cents}x${l.quantity}`).sort() });

const rejected = (reason: RejectionReason): OrderResult => ({ status: "rejected", reason });

/** Why the order no longer matches the shelf, or null when it still does. */
function problem(ctx: TenantContext, order: OrderSubmission, lines: readonly BookLine[]): RejectionReason | null {
  for (const line of lines) {
    const item = listedItem(ctx, line.isbn13);
    if (!item) return "out_of_stock";
    if (item.price_cents !== line.unit_price_cents || item.tax_class !== line.tax_class || line.amount_cents !== line.unit_price_cents * line.quantity) return "price_changed";
    // Nothing on the shelf is a special order; some but too few is not.
    if (item.on_hand !== null && item.on_hand > 0 && line.quantity > item.on_hand) return "out_of_stock";
  }
  const store = readSetting<StoreProfile>(ctx.sql, "setup.profile");
  if (!store) throw new AppError(409, "store_not_set_up", "Save the store profile before taking online orders.");
  const registered = gstRegistered(readSetting<TaxSettings>(ctx.sql, "setup.tax"));
  if (registered === null) return "other";
  const tax = computeCartTax({
    ...(!registered && { not_collected: NOT_REGISTERED }),
    destination: { country: "CA", province: store.province as Province },
    date: order.tax.date,
    lines: lines.map((line) => ({ id: line.isbn13, amount_cents: line.amount_cents, tax_class: line.tax_class })),
  });
  return tax.total_cents === order.total_cents ? null : "price_changed";
}

export function orderPort(ctx: TenantContext): OrderPort {
  return {
    async submit(order) {
      // Placing an order leaves stock alone (the till takes it at sale), so a double-submitted form sees the same shelf.
      return ctx.sql.tx((): OrderResult => {
        // A repeated key is answered first: the order exists, whatever would now be refused.
        const before = ctx.sql.get<{ reference: string; status: ShopOrderStatus; body: string }>("SELECT reference, status, body FROM shop_orders WHERE command_id = ?", order.idempotency_key);
        if (before) {
          // One already collected or cancelled is not a new order, so the shopper is told it is the earlier one.
          return { status: before.status === "open" && asked(JSON.parse(before.body) as OrderSubmission) === asked(order) ? "accepted" : "already_placed", reference: before.reference };
        }
        if (order.fulfilment.method === "shipping") return rejected("address_not_serviceable");
        const lines = order.lines.filter((line) => line.kind === "book");
        if (lines.length !== order.lines.length) return rejected("other");
        const reason = problem(ctx, order, lines);
        if (reason) return rejected(reason);
        const reference = `W-${takeNumbers(ctx.sql, "shop_order")}`;
        ctx.sql.run(
          "INSERT INTO shop_orders (id, command_id, reference, status, body, created_at) VALUES (?, ?, ?, 'open', ?, ?)",
          ctx.id("so"), order.idempotency_key, reference, stable(order), nowIso(ctx),
        );
        return { status: "accepted", reference };
      });
    },
  };
}

function toOrder({ body, ...row }: Row): ShopOrder {
  const order = JSON.parse(body) as OrderSubmission;
  return {
    ...row,
    customer: order.customer,
    lines: (order.lines as BookLine[]).map(({ isbn13, title, quantity, unit_price_cents, amount_cents }) => ({ isbn13, title, quantity, unit_price_cents, amount_cents })),
    tax_cents: order.tax.tax_cents,
    total_cents: order.total_cents,
  };
}

/** Newest first. */
export function listShopOrders(ctx: TenantContext, request: { status?: "open" } & PageRequest): Page<ShopOrder> {
  const limit = pageLimit(request);
  // Named index: otherwise SQLite may walk the primary key past every closed order.
  const from = request.status === "open" ? "shop_orders INDEXED BY shop_orders_open WHERE status = 'open' AND" : "shop_orders WHERE";
  const rows = ctx.sql.all<Row>(`SELECT ${COLUMNS} FROM ${from} id < ? ORDER BY id DESC LIMIT ?`, cursorId(request), limit + 1);
  return toPage(rows, limit, toOrder);
}

export function closeShopOrder(ctx: TenantContext, id: string, outcome: unknown): ShopOrder {
  if (outcome !== "collected" && outcome !== "cancelled") {
    throw new AppError(422, "invalid", "Mark the order as collected or cancelled.", { outcome: "Use collected or cancelled." });
  }
  return ctx.sql.tx(() => {
    const read = () => ctx.sql.get<Row>(`SELECT ${COLUMNS} FROM shop_orders WHERE id = ?`, id);
    const row = read();
    if (!row) throw notFound("The order");
    if (row.status === outcome) return toOrder(row);
    if (row.status !== "open") throw conflict("order_closed", `Order ${row.reference} is already ${row.status}.`);
    ctx.sql.run("UPDATE shop_orders SET status = ?, closed_at = ? WHERE id = ?", outcome, nowIso(ctx), id);
    return toOrder(read()!);
  });
}
