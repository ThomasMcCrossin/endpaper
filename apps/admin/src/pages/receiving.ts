import { html, url, type SafeHtml } from "../html.ts";
import { formatDate, money, plural, when } from "../format.ts";
import type { Invoice, Page, ReceivingPack, Shipment, ShipmentDetail } from "../models.ts";
import { emptyState, facts, layout, mark, pageHead, pager, section, table, type Shell } from "../ui.ts";
import { matchStatusMark } from "../status.ts";

export function shipmentsPage(shell: Shell, page: Page<Shipment>): string {
  return layout(shell, "Shipments", [
    pageHead("Shipments on the way", "From shipping notices (856). Use them to check boxes as they arrive."),
    page.items.length
      ? table(
          "Shipments",
          [{ label: "Shipment" }, { label: "Supplier" }, { label: "Ship date" }, { label: "Cartons", numeric: true }, { label: "Copies", numeric: true }, { label: "Notice received" }],
          page.items.map((s) => ({
            cells: [
              html`<a href="${url`/admin/edi/shipments/${s.transaction_id}`}">${s.shipment_id}</a>`,
              s.partner_name,
              formatDate(s.ship_date),
              s.carton_count,
              s.unit_count,
              when(s.received_at),
            ],
          })),
        )
      : emptyState("No shipments yet.", "A supplier's shipping notice will appear here after you order."),
    pager("/admin/edi/shipments", page.next_cursor),
  ]);
}

const KIND = { shipment: "Shipment", order: "Order", pallet: "Pallet", carton: "Carton", item: "Item" } as const;

function packTree(packs: ReceivingPack[]): SafeHtml {
  const known = new Set(packs.map((p) => p.hl));
  const seen = new Set<number>();
  const node = (pack: ReceivingPack): SafeHtml => {
    seen.add(pack.hl);
    const children = packs.filter((p) => p.parent_hl === pack.hl && !seen.has(p.hl));
    return html`<li class="pack ${pack.kind}"><p class="pack-head"><strong>${KIND[pack.kind]}</strong>${pack.sscc ? html` <span class="muted">SSCC-18</span> <code class="sscc">${pack.sscc}</code>` : ""}</p>
${pack.items.length ? html`<ul class="items">${pack.items.map(
      (i) => html`<li><span class="qty">${i.quantity ?? "?"} ×</span> <code>${i.isbn13 ?? "No ISBN"}</code>${i.po_number ? html` <span class="muted">PO ${i.po_number}</span>` : ""}${i.ordered ? "" : html` ${mark("warn", "Not on the order")}`}</li>`,
    )}</ul>` : ""}
${children.length ? html`<ul>${children.map(node)}</ul>` : ""}</li>`;
  };
  const roots = packs.filter((p) => p.parent_hl === null || !known.has(p.parent_hl)).map(node);
  // Packs whose parents form a loop would otherwise vanish.
  const stranded = packs.filter((p) => !seen.has(p.hl)).map((p) => (seen.has(p.hl) ? "" : node(p)));
  return html`<ul class="packs">${roots}${stranded}</ul>`;
}

export function shipmentPage(shell: Shell, s: ShipmentDetail): string {
  return layout(shell, `Shipment ${s.shipment_id}`, [
    pageHead(`Shipment ${s.shipment_id}`, `From ${s.partner_name}`),
    facts([
      ["Ship date", formatDate(s.ship_date)],
      ["Cartons", s.carton_count],
      ["Copies", s.unit_count],
      ["Notice received", when(s.received_at)],
    ]),
    section("What is in each box", s.packs.length ? packTree(s.packs) : emptyState(`No packing detail for ${plural(s.unit_count, "copy", "copies")}.`, "Check the delivery against the order.")),
  ]);
}

export function invoicesPage(shell: Shell, page: Page<Invoice>): string {
  return layout(shell, "Invoices", [
    pageHead("Supplier invoices", "From invoice files (810), checked against your orders and shipments."),
    page.items.length
      ? table(
          "Invoices",
          [{ label: "Invoice" }, { label: "Supplier" }, { label: "Date" }, { label: "PO" }, { label: "Total", numeric: true }, { label: "Unexplained", numeric: true }, { label: "Check" }],
          page.items.map((i) => ({
            flag: i.match === "matched" ? undefined : i.match === "held" ? "bad" : "warn",
            cells: [
              i.invoice_number,
              i.partner_name,
              formatDate(i.invoice_date),
              i.po_numbers.join(", "),
              money(i.total_cents, i.currency),
              i.residual_cents === null ? "Cannot check" : money(i.residual_cents),
              matchStatusMark(i.match),
            ],
          })),
        )
      : emptyState("No invoices yet.", "Invoices from suppliers will appear here after they ship."),
    pager("/admin/edi/invoices", page.next_cursor),
  ]);
}
