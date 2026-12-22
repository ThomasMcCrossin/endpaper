// Read side of what suppliers have shipped and billed, for the receiving and invoice screens.
import type { Invoice, Page, ReceivingItem, ReceivingPack, Shipment, ShipmentDetail } from "@endpaper/admin";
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
  const items = new Map<number, ReceivingItem[]>();
  for (const row of ctx.sql.all<{ hl: number; isbn13: string | null; po_number: string | null; quantity: number | null; ordered: number }>(
    "SELECT hl, isbn13, po_number, quantity, ordered FROM shipment_items WHERE transaction_id = ? ORDER BY hl, ordinal", transaction_id,
  )) {
    const { hl, ordered, ...item } = row;
    const list = items.get(hl) ?? [];
    list.push({ ...item, ordered: ordered === 1 });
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
  const rows = ctx.sql.all<Omit<Invoice, "po_numbers"> & { po_numbers: string }>(
    `SELECT i.transaction_id, i.partner_id, COALESCE(p.name, '') AS partner_name, p.environment, i.invoice_number, i.invoice_date, i.currency, i.po_numbers,
       i.total_cents, i.residual_cents, i.match, i.received_at
     FROM invoices i LEFT JOIN partners p ON p.id = i.partner_id WHERE i.transaction_id < ? ORDER BY i.transaction_id DESC LIMIT ?`,
    cursorId(request), limit + 1,
  );
  return toPage(rows.map((row) => ({ id: row.transaction_id, row })), limit, ({ row }) => ({ ...row, po_numbers: JSON.parse(row.po_numbers) as string[] }));
}
