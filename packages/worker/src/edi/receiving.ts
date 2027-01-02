// Read side of what suppliers have shipped and billed, for the receiving and invoice screens.
import type { Invoice, OrderException, Page, ReceivingItem, ReceivingPack, Shipment, ShipmentDetail } from "@endpaper/admin";
import { cursorId, pageLimit, type PageRequest, toPage } from "../db/store.ts";
import type { TenantContext } from "../context.ts";
import { notFound } from "../errors.ts";

const SHIPMENT = `SELECT s.transaction_id, s.partner_id, COALESCE(p.name, '') AS partner_name, p.environment, s.shipment_id, s.ship_date, s.carton_count, s.unit_count, s.received_at
  FROM shipments s LEFT JOIN partners p ON p.id = s.partner_id`;

export function listShipments(ctx: TenantContext, request: PageRequest = {}): Page<Shipment> {
  const limit = pageLimit(request);
  const rows = ctx.sql.all<Shipment>(`${SHIPMENT} WHERE s.transaction_id < ? ORDER BY s.transaction_id DESC LIMIT ?`, cursorId(request), limit + 1);
  return toPage(rows.map((row) => ({ id: row.transaction_id, row })), limit, ({ row }) => row);
}

const readShipment = (ctx: TenantContext, transaction_id: string): Shipment | null =>
  ctx.sql.get<Shipment>(`${SHIPMENT} WHERE s.transaction_id = ?`, transaction_id);

export function getShipment(ctx: TenantContext, transaction_id: string): ShipmentDetail {
  const shipment = readShipment(ctx, transaction_id);
  if (!shipment) throw notFound("The shipment");
  const orderIds = new Map<string, string | null>();
  const lookupOrderId = (po: string | null): string | null => {
    if (!po) return null;
    if (orderIds.has(po)) return orderIds.get(po)!;
    const found = ctx.sql.get<{ id: string }>(
      "SELECT id FROM orders WHERE po_number = ? AND partner_id = ? AND status <> 'draft'",
      po, shipment.partner_id,
    )?.id ?? null;
    orderIds.set(po, found);
    return found;
  };
  const orderTitles = new Map<string, Map<string, string>>();
  const linesForOrder = (orderId: string): Map<string, string> => {
    let map = orderTitles.get(orderId);
    if (!map) {
      map = new Map();
      for (const row of ctx.sql.all<{ isbn13: string; description: string }>(
        "SELECT isbn13, description FROM order_lines WHERE order_id = ? ORDER BY line_no",
        orderId,
      )) {
        if (row.description && !map.has(row.isbn13)) map.set(row.isbn13, row.description);
      }
      orderTitles.set(orderId, map);
    }
    return map;
  };
  const catalogueTitles = new Map<string, string | null>();
  const lookupTitle = (orderId: string | null, isbn13: string | null): string | null => {
    if (!isbn13) return null;
    if (orderId) {
      const orderedTitle = linesForOrder(orderId).get(isbn13);
      if (orderedTitle) return orderedTitle;
    }
    if (catalogueTitles.has(isbn13)) return catalogueTitles.get(isbn13)!;
    const title = ctx.sql.get<{ title: string }>(
      "SELECT title FROM catalogue_items WHERE key = ?",
      isbn13,
    )?.title || null;
    catalogueTitles.set(isbn13, title);
    return title;
  };
  const items = new Map<number, ReceivingItem[]>();
  for (const row of ctx.sql.all<{ hl: number; isbn13: string | null; po_number: string | null; quantity: number | null; ordered: number }>(
    "SELECT hl, isbn13, po_number, quantity, ordered FROM shipment_items WHERE transaction_id = ? ORDER BY hl, ordinal", transaction_id,
  )) {
    const { hl, ordered, ...item } = row;
    const order_id = lookupOrderId(item.po_number);
    const title = lookupTitle(order_id, item.isbn13);
    const list = items.get(hl) ?? [];
    list.push({ ...item, order_id, title, ordered: ordered === 1 });
    items.set(hl, list);
  }
  const packs = ctx.sql.all<Omit<ReceivingPack, "items">>(
    "SELECT hl, parent_hl, kind, sscc FROM shipment_packs WHERE transaction_id = ? ORDER BY hl", transaction_id,
  ).map((pack) => ({ ...pack, items: items.get(pack.hl) ?? [] }));
  return { ...shipment, packs };
}

/** Shipments holding a scanned carton label. Scanners may include the `00` application identifier. */
export function findBySscc(ctx: TenantContext, sscc: string): Shipment[] {
  const digits = sscc.replace(/[\s()]/g, "").replace(/^00(?=\d{18}$)/, "");
  const ids = ctx.sql.all<{ transaction_id: string }>("SELECT transaction_id FROM shipment_packs WHERE sscc = ?", digits);
  return [...new Set(ids.map((r) => r.transaction_id))].flatMap((id) => readShipment(ctx, id) ?? []);
}

export function listInvoices(ctx: TenantContext, request: PageRequest = {}): Page<Invoice> {
  const limit = pageLimit(request);
  const rows = ctx.sql.all<Omit<Invoice, "po_numbers" | "file_id" | "orders"> & { po_numbers: string; file_id: string | null }>(
    `SELECT i.transaction_id, t.file_id, i.partner_id, COALESCE(p.name, '') AS partner_name, p.environment, i.invoice_number, i.invoice_date, i.currency, i.po_numbers,
       i.total_cents, i.residual_cents, i.match, i.received_at
     FROM invoices i LEFT JOIN partners p ON p.id = i.partner_id LEFT JOIN transactions t ON t.id = i.transaction_id
     WHERE i.transaction_id < ? ORDER BY i.transaction_id DESC LIMIT ?`,
    cursorId(request), limit + 1,
  );
  return toPage(rows.map((row) => ({ id: row.transaction_id, row })), limit, ({ row }) => {
    const { file_id, po_numbers, ...rest } = row;
    const linked = ctx.sql.all<{ id: string; po_number: string; exceptions: string }>(
      `SELECT o.id, o.po_number, o.exceptions FROM transaction_orders to_link INDEXED BY transaction_orders_tx
       JOIN orders o ON o.id = to_link.order_id WHERE to_link.transaction_id = ? ORDER BY o.po_number`,
      row.transaction_id,
    );
    const priceWarnings = new Set<string>();
    for (const order of linked) {
      let exceptions: OrderException[] = [];
      try { exceptions = JSON.parse(order.exceptions) as OrderException[]; } catch { exceptions = []; }
      for (const e of exceptions) {
        if (e.code !== "PRICE_ABOVE_ORDER" || e.transaction_id !== row.transaction_id) continue;
        priceWarnings.add(/net price (?:is )?above/i.test(e.message) ? "Net price above list price" : "Price higher than ordered");
      }
    }
    return {
      ...rest,
      ...(file_id !== null ? { file_id } : {}),
      po_numbers: JSON.parse(po_numbers) as string[],
      orders: linked.map(({ id, po_number }) => ({ id, po_number })),
      ...(priceWarnings.size ? { price_warnings: [...priceWarnings] } : {}),
    };
  });
}
