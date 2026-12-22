import { html, url, type SafeHtml } from "../html.ts";
import { money, when } from "../format.ts";
import type { Page, ShopOrder, ShopOrderStatus } from "../models.ts";
import { action, emptyState, layout, mark, pageHead, pager, table, type Shell } from "../ui.ts";

const STATUS: Record<ShopOrderStatus, SafeHtml> = {
  open: mark("wait", "Waiting for pickup"),
  collected: mark("ok", "Collected"),
  cancelled: mark("off", "Cancelled"),
};

function closeButtons(order: ShopOrder): SafeHtml {
  const target = url`/admin/shop/orders/${order.id}/close`;
  return html`<div class="actions">${action(target, "Collected", { hidden: { outcome: "collected" } })}${action(target, "Cancel order", { tone: "danger", hidden: { outcome: "cancelled" } })}</div>`;
}

export function shopOrdersPage(shell: Shell, page: Page<ShopOrder>, filter: { all: boolean }): string {
  return layout(shell, "Online orders", [
    pageHead("Online orders", "Placed in your online store. The customer pays when they collect."),
    html`<p>${filter.all ? html`<a href="/admin/shop/orders">Show only orders waiting for pickup</a>` : html`<a href="/admin/shop/orders?all=1">Show all orders</a>`}</p>`,
    page.items.length
      ? table(
          "Online orders",
          [{ label: "Order" }, { label: "Placed" }, { label: "Customer" }, { label: "Books" }, { label: "Total", numeric: true }, { label: "Status" }],
          page.items.map((o) => ({
            cells: [
              o.reference,
              when(o.created_at),
              html`${o.customer.name}<br>${o.customer.email}${o.customer.phone ? html`<br>${o.customer.phone}` : ""}`,
              html`<ul class="items">${o.lines.map((l) => html`<li><span class="qty">${l.quantity} ×</span> ${l.title} <code>${l.isbn13}</code></li>`)}</ul>`,
              money(o.total_cents),
              html`${STATUS[o.status]}${o.status === "open" ? closeButtons(o) : ""}`,
            ],
          })),
        )
      : filter.all
        ? emptyState("No online orders yet.", "When someone orders from your online store, it appears here.")
        : emptyState("No orders waiting for pickup.", "New orders from your online store appear here. Set the books aside and mark each order collected when the customer pays."),
    pager("/admin/shop/orders", page.next_cursor, filter.all ? { all: "1" } : {}),
  ]);
}
