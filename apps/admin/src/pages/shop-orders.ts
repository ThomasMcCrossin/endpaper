import { html, url, type SafeHtml } from "../html.ts";
import { money, when } from "../format.ts";
import type { Page, ShopOrder, ShopOrderEmailKind, ShopOrderEmailStatus, ShopOrderEmailSummary, ShopOrderStatus } from "../models.ts";
import { action, canSee, emptyState, facts, layout, linkButton, mark, pageHead, pager, section, table, type Shell } from "../ui.ts";

const STATUS: Record<ShopOrderStatus, SafeHtml> = {
  open: mark("wait", "Waiting for pickup"),
  ready: mark("ok", "Ready for pickup"),
  collected: mark("ok", "Collected"),
  cancelled: mark("off", "Cancelled"),
};

const EMAIL_KIND: Record<ShopOrderEmailKind, string> = {
  order_received: "Order received (shopper)",
  shop_new_order: "New online order (store)",
  ready_for_pickup: "Ready for pickup (shopper)",
};

const EMAIL_STATUS: Record<ShopOrderEmailStatus, SafeHtml> = {
  queued: mark("wait", "Queued"),
  sending: mark("wait", "Sending"),
  retry: mark("warn", "Retrying"),
  sent: mark("ok", "Sent"),
  failed: mark("bad", "Failed"),
  review: mark("doubt", "May not have arrived"),
  unconfigured: mark("off", "Not sent (no email set up)"),
  dismissed: mark("off", "Dismissed"),
};

function orderActions(order: ShopOrder, scoped = false): SafeHtml {
  if (order.status !== "open" && order.status !== "ready") return html``;
  const closeTarget = url`/admin/shop/orders/${order.id}/close`;
  const label = (text: string) => (scoped ? html`${text}<span class="sr"> ${order.reference}</span>` : text);
  return html`<div class="actions">${order.status === "open" ? action(url`/admin/shop/orders/${order.id}/ready`, label("Ready for pickup"), { tone: "primary" }) : ""}${action(closeTarget, label("Collected"), { hidden: { outcome: "collected" } })}${action(closeTarget, label("Cancel order"), { tone: "danger", hidden: { outcome: "cancelled" } })}</div>`;
}

function noEmailBanner(shell: Shell, configured: boolean): SafeHtml {
  if (configured) return html``;
  return html`<div class="hold"><h2>${mark("warn", "No email service set up")}</h2><p>Shoppers and your store are not being emailed about online orders yet.</p>${canSee(shell, "owner") ? html`<p>${linkButton("/admin/setup/providers", "Set up email in Setup")}</p>` : html`<p class="muted">Ask the owner to configure email in Setup.</p>`}</div>`;
}

function orderFlags(order: ShopOrder): SafeHtml[] {
  const flags: SafeHtml[] = [];
  if (order.stock_short_at) flags.push(mark("bad", "Held copy sold"));
  if (order.overdue) flags.push(mark("warn", "Waiting over 7 days"));
  if (order.emails.some((e) => e.status === "failed" || e.status === "review")) flags.push(mark("bad", "Email failed"));
  return flags;
}

const stockNumber = (value: number | null | undefined): string => (value === null || value === undefined ? "—" : String(value));

export function shopOrdersPage(
  shell: Shell,
  page: Page<ShopOrder>,
  filter: { all: boolean; emailConfigured?: boolean },
): string {
  const emailConfigured = filter.emailConfigured ?? true;
  return layout(shell, "Online orders", [
    pageHead("Online orders", "Placed in your online store. In-stock copies are held for pickup; ring up the sale at the till, then mark the order Collected right away. Until you do, it may show as short of stock if no spare copy is left."),
    noEmailBanner(shell, emailConfigured),
    html`<p>${filter.all ? html`<a href="/admin/shop/orders">Show only active orders</a>` : html`<a href="/admin/shop/orders?all=1">Show all orders</a>`}</p>`,
    page.items.length
      ? table(
          "Online orders",
          [{ label: "Order" }, { label: "Placed" }, { label: "Customer" }, { label: "Books" }, { label: "Total", numeric: true }, { label: "Status" }],
          page.items.map((o) => {
            const flags = orderFlags(o);
            return {
              flag: o.stock_short_at || o.emails.some((e) => e.status === "failed" || e.status === "review") ? "bad" : o.overdue ? "warn" : undefined,
              cells: [
                html`<a href="${url`/admin/shop/orders/${o.id}`}">${o.reference}</a>${flags.length ? html`<div class="flags">${flags}</div>` : ""}`,
                when(o.created_at),
                html`<div>${o.customer.name}<br>${o.customer.email}${o.customer.phone ? html`<br>${o.customer.phone}` : ""}</div>`,
                html`<div>${o.lines.map((l) => html`<div>${l.quantity} × ${l.title} <code>${l.isbn13}</code>${l.short_quantity > 0 ? html` ${mark("bad", `${l.short_quantity} short`)}` : l.held_quantity > 0 ? html` <small>${l.held_quantity} held</small>` : l.special_order ? html` <small>Special order</small>` : ""}</div>`)}</div>`,
                money(o.total_cents),
                html`${STATUS[o.status]}${orderActions(o, true)}`,
              ],
            };
          }),
        )
      : filter.all
        ? emptyState("No online orders yet.", "When someone orders from your online store, it appears here.")
        : emptyState("No orders waiting for pickup.", "New orders from your online store appear here. Set the books aside, mark them ready for pickup, and mark each order collected when the customer pays."),
    pager("/admin/shop/orders", page.next_cursor, filter.all ? { all: "1" } : {}),
  ]);
}

function emailRow(order: ShopOrder, email: ShopOrderEmailSummary, emailConfigured: boolean) {
  const canRetry = emailConfigured && (email.status === "failed" || email.status === "unconfigured")
    && (email.kind === "shop_new_order" || order.status === (email.kind === "ready_for_pickup" ? "ready" : "open"));
  const canDismiss = email.status === "failed" || email.status === "review";
  return {
    flag: email.status === "failed" || email.status === "review" ? ("bad" as const) : undefined,
    cells: [
      EMAIL_KIND[email.kind],
      email.recipient,
      email.locale === "fr-CA" ? "Français" : "English",
      html`${EMAIL_STATUS[email.status]}${email.error ? html`<small>${email.error}</small>` : ""}`,
      when(email.sent_at ?? email.updated_at),
      canRetry || canDismiss
        ? html`<div class="actions">${canRetry ? action(url`/admin/shop/orders/${order.id}/emails/${email.id}/retry`, html`Retry email<span class="sr"> (${EMAIL_KIND[email.kind]})</span>`) : ""}${canDismiss ? action(url`/admin/shop/orders/${order.id}/emails/${email.id}/dismiss`, html`Dismiss<span class="sr"> (${EMAIL_KIND[email.kind]})</span>`) : ""}</div>`
        : "",
    ],
  };
}

export function shopOrderDetailPage(
  shell: Shell,
  order: ShopOrder,
  options: { emailConfigured?: boolean } = {},
): string {
  const emailConfigured = options.emailConfigured ?? true;
  return layout(shell, `Order ${order.reference}`, [
    pageHead(
      `Order ${order.reference}`,
      "Online pickup order. Ring up the sale at the till, then mark the order Collected right away (until you do, it may show as short of stock if no spare copy is left); no payment was taken online.",
      orderActions(order),
    ),
    html`<p><a href="/admin/shop/orders">Back to online orders</a></p>`,
    noEmailBanner(shell, emailConfigured),
    order.stock_short_at
      ? html`<div class="hold"><h2>${mark("bad", "Held copy sold or removed")}</h2><p>Shelf stock dropped below the copies held for this order (since ${when(order.stock_short_at)}). The till is never blocked, and nothing is cancelled automatically. Check the shelf, contact the customer, or cancel the order.</p></div>`
      : "",
    order.overdue
      ? html`<div class="hold"><h2>${mark("warn", "Waiting over 7 days")}</h2><p>This order was placed ${when(order.created_at)} and is still waiting for pickup. Nothing is cancelled automatically.</p></div>`
      : "",
    facts([
      ["Status", STATUS[order.status]],
      ["Placed", when(order.created_at)],
      ...(order.ready_at ? [["Ready", when(order.ready_at)] as [string, SafeHtml | string]] : []),
      ...(order.closed_at ? [["Closed", when(order.closed_at)] as [string, SafeHtml | string]] : []),
      ["Shopper page", order.locale === "fr-CA" ? "Français" : "English"],
      ["Total", money(order.total_cents)],
    ]),
    section(
      "Customer",
      html`<p><strong>${order.customer.name}</strong><br>${order.customer.email}${order.customer.phone ? html`<br>${order.customer.phone}` : ""}</p>`,
    ),
    section(
      "Books and stock",
      table(
        "Order lines",
        [
          { label: "Book" },
          { label: "Ordered", numeric: true },
          { label: "Held (this order)", numeric: true },
          { label: "On shelf", numeric: true },
          { label: "Held (all)", numeric: true },
          { label: "Free to sell", numeric: true },
          { label: "Amount", numeric: true },
        ],
        order.lines.map((l) => ({
          flag: l.short_quantity > 0 ? "bad" : undefined,
          cells: [
            html`${l.title}<small><code>${l.isbn13}</code>${l.special_order ? " · Special order" : ""}${l.short_quantity > 0 ? html` · ${mark("bad", `${l.short_quantity} short`)}` : ""}</small>`,
            String(l.quantity),
            String(l.held_quantity),
            stockNumber(l.stock?.on_hand),
            stockNumber(l.stock?.held),
            stockNumber(l.stock?.free),
            money(l.amount_cents),
          ],
        })),
      ),
    ),
    section(
      "Emails",
      order.emails.length
        ? table(
            "Order emails",
            [{ label: "Message" }, { label: "To" }, { label: "Language" }, { label: "Status" }, { label: "Updated" }, { label: "Action" }],
            order.emails.map((email) => emailRow(order, email, emailConfigured)),
          )
        : emptyState("No emails recorded for this order.", "Emails are queued when an order is placed or marked ready for pickup."),
    ),
  ]);
}
