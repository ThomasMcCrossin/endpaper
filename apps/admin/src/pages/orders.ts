import { html, raw, url, type SafeHtml } from "../html.ts";
import { documentName, dollars, environmentName, formatDate, money, plural, poLabel, when } from "../format.ts";
import type { Environment, ExceptionCode, OrderDetail, OrderException, OrderLine, OrderSummary, Page, Partner } from "../models.ts";
import {
  action, canSee, emptyState, environmentMark, facts, formBlock, layout, linkButton, mark, orderLink, pageHead, pager, section, selectField, table, textArea, textField,
  type FormState, type Shell,
} from "../ui.ts";
import { ORDER_STATUS, orderStatusMark, transactionStatusMark } from "../status.ts";

type PartnerChoice = Pick<Partner, "id" | "name" | "environment">;
export interface OrderFilter {
  status?: string | undefined;
  partner_id?: string | undefined;
  exceptions?: boolean | undefined;
}

const ASK_FIRST = mark("doubt", "May have been sent");

export function ordersPage(shell: Shell, page: Page<OrderSummary>, filter: OrderFilter, partners: PartnerChoice[]): string {
  const partner = partners.find((p) => p.id === filter.partner_id);
  const manages = canSee(shell, "manager");
  const selectable = manages && !!partner && page.items.some((o) => o.status === "draft" && o.partner_id === partner.id);
  const asked = selectable && page.items.some((o) => o.may_have_been_sent);
  const query: Record<string, string> = {};
  if (filter.status) query.status = filter.status;
  if (filter.partner_id) query.partner_id = filter.partner_id;
  if (filter.exceptions) query.exceptions = "true";
  const filtered = Object.keys(query).length > 0;

  const rows = table(
    "Purchase orders",
    [...(selectable ? [{ label: "Include" }] : []), { label: "PO number" }, { label: "Supplier" }, { label: "Date" }, { label: "Titles", numeric: true }, { label: "Copies", numeric: true }, { label: "Status" }, { label: "Differences" }],
    page.items.map((o) => ({
      flag: o.status === "rejected" ? "bad" : o.exception_count ? "warn" : undefined,
      cells: [
        ...(selectable
          ? [o.status === "draft" && o.partner_id === partner?.id
              ? html`<label class="pick"><input type="checkbox" name="order_ids" value="${o.id}" checked><span class="sr">Include ${o.po_number}</span></label>`
              : ""]
          : []),
        orderLink(o.id, o.po_number),
        o.partner_name,
        formatDate(o.order_date),
        o.line_count,
        o.unit_count,
        html`${orderStatusMark(o.status)}${o.may_have_been_sent ? html` ${ASK_FIRST}` : ""}`,
        o.exception_count ? mark("warn", plural(o.exception_count, "difference")) : html`<span class="muted">None</span>`,
      ],
    })),
  );

  return layout(shell, "Orders", [
    pageHead("Purchase orders", null, linkButton("/admin/edi/orders/new", "Write a new order", true)),
    html`<form method="get" action="/admin/edi/orders" class="filters">
<div class="field"><label for="f-status">Status</label><select id="f-status" name="status"><option value="">Any status</option>${Object.entries(ORDER_STATUS).map(
      ([value, [, label]]) => html`<option value="${value}"${filter.status === value ? raw(" selected") : ""}>${label}</option>`,
    )}</select></div>
<div class="field"><label for="f-partner_id">Supplier</label><select id="f-partner_id" name="partner_id"><option value="">All suppliers</option>${partners.map(
      (p) => html`<option value="${p.id}"${filter.partner_id === p.id ? raw(" selected") : ""}>${p.name}</option>`,
    )}</select></div>
<label class="check"><input type="checkbox" name="exceptions" value="true"${filter.exceptions ? raw(" checked") : ""}><span>Only orders with differences</span></label>
<button>Show</button></form>`,
    manages && !partner && partners.length
      ? html`<p class="shortcuts">To send drafts, pick a supplier: ${partners.map((p) => html`<a href="${url`/admin/edi/orders?status=draft&partner_id=${p.id}`}">Drafts for ${p.name}</a> `)}</p>`
      : "",
    !page.items.length
      ? filtered
        ? emptyState("No orders match.", html`<a href="/admin/edi/orders">Show all orders</a>`)
        : emptyState("No orders yet.", partners.length ? linkButton("/admin/edi/orders/new", "Write your first order") : canSee(shell, "owner") ? linkButton("/admin/edi/partners/new", "Add a supplier first") : "The owner adds suppliers.")
      : selectable
        ? html`<form method="post" action="/admin/edi/orders/freeze"><input type="hidden" name="partner_id" value="${partner!.id}">${rows}
${asked ? html`<label class="check"><input type="checkbox" name="confirm_not_received" value="true"><span>I asked about each ticked order marked “May have been sent”, and the supplier did not receive it</span></label>` : ""}
<div class="submit-bar"><button class="primary">Prepare to send</button><p>Builds the order file for ${partner!.name} (${environmentName(partner!.environment)}). Nothing goes out until you release it.</p></div></form>`
        : rows,
    pager("/admin/edi/orders", page.next_cursor, query),
  ]);
}

// --- Writing an order --------------------------------------------------------------------------

export const BLANK_ORDER_ROWS = 8;

export function orderFormPage(shell: Shell, data: { order: OrderDetail | null; partners: PartnerChoice[]; form: FormState; next_po?: string | undefined; command_id?: string }): string {
  const { order, partners, form, next_po, command_id } = data;
  const typed = Object.keys(form.values).flatMap((k) => /^lines\.(\d+)\./.exec(k)?.[1] ?? []).map(Number);
  const rejected = Object.keys(form.values).length > 0;
  const count = rejected ? Math.max(BLANK_ORDER_ROWS, ...typed.map((n) => n + 1)) : (order?.lines.length ?? 0) + BLANK_ORDER_ROWS;
  const target = order ? url`/admin/edi/orders/${order.id}/edit` : "/admin/edi/orders/new";

  const line = (n: number): SafeHtml => {
    const saved: OrderLine | undefined = rejected ? undefined : order?.lines[n];
    const at = (field: string) => `lines.${n}.${field}`;
    const label = (text: string) => `${text}, line ${n + 1}`;
    return html`<div class="line" data-line>${[
      textField(form, at("isbn13"), label("ISBN-13"), { value: saved?.isbn13 ?? "", compact: true, inputmode: "numeric", wrap: "isbn" }),
      textField(form, at("description"), label("Title"), { value: saved?.description ?? "", compact: true, wrap: "title" }),
      textField(form, at("qty"), label("Copies"), { value: saved ? String(saved.ordered) : "", compact: true, inputmode: "numeric", wrap: "qty" }),
      selectField(form, at("price_basis"), label("Price type"), [["SR", "List price"], ["NT", "Net price"]], { value: saved?.price_basis ?? "SR", compact: true, wrap: "basis" }),
      textField(form, at("unit_price"), label("Price each"), { value: saved ? dollars(saved.unit_price_cents).replace(/,/g, "") : "", compact: true, inputmode: "decimal", wrap: "price" }),
    ]}</div>`;
  };

  if (!partners.length) {
    return layout(shell, "New order", [pageHead("New order"), emptyState("You need a supplier before you can order.", canSee(shell, "owner") ? linkButton("/admin/edi/partners/new", "Add a supplier", true) : "Ask the owner to add one.")]);
  }

  return layout(shell, order ? `Edit ${order.po_number}` : "New order", [
    pageHead(order ? `Edit order ${order.po_number}` : "New order", "Saved as a draft. Nothing is sent from this screen."),
    formBlock(form, target, [
      // Only a new order has one, so saving the page twice makes one order.
      command_id ? html`<input type="hidden" name="command_id" value="${command_id}">` : "",
      form.notes?.length ? html`<div class="notice ok" role="status">${form.notes.map((note) => html`<p>${note}</p>`)}</div>` : "",
      html`<div class="row">`,
      selectField(form, "partner_id", "Supplier", [["", "Choose a supplier"], ...partners.map((p): [string, string] => [p.id, `${p.name} (${environmentName(p.environment)})`])], { value: order?.partner_id ?? "" }),
      textField(form, "po_number", "PO number", { value: order?.po_number ?? "", hint: next_po ? `Leave blank to use ${next_po}, or enter your own.` : "Your own reference. Use each one once." }),
      textField(form, "order_date", "Order date", { value: order?.order_date ?? "", type: "date" }),
      selectField(form, "currency", "Currency", [["CAD", "Canadian dollars"], ["USD", "US dollars"]], { value: order?.currency ?? "CAD" }),
      html`</div><div class="row">`,
      selectField(form, "backorder", "If a title is out of stock", [["O", "Backorder out-of-stock and upcoming titles"], ["Y", "Backorder if out of stock"], ["B", "Backorder upcoming titles only"], ["N", "Do not backorder"]], { value: order?.backorder ?? "O" }),
      textField(form, "promo_code", "Promotion code (optional)", { value: order?.promo_code ?? "" }),
      textField(form, "cancel_after", "Cancel if not shipped by (optional)", { value: order?.cancel_after ?? "", type: "date" }),
      html`</div>`,
      textArea(form, "paste", "Paste a list", { hint: "One title per line: the ISBN, then the copies if more than one, such as 9780000000019, 3. A tab, a semicolon, a space or x3 works too." }),
      html`<p class="actions"><button name="step" value="check">Check titles</button></p>`,
      html`<fieldset id="f-lines" tabindex="-1" class="lines"><legend>Titles</legend>${form.errors.lines ? html`<p class="field-error">${form.errors.lines}</p>` : ""}
<div class="line line-head" aria-hidden="true"><span>ISBN-13</span><span>Title</span><span>Copies</span><span>Price type</span><span>Price each</span></div>
<div data-lines>${Array.from({ length: count }, (_, n) => line(n))}</div></fieldset>`,
      html`<p class="actions"><button class="primary">Save draft</button> <a href="${order ? url`/admin/edi/orders/${order.id}` : "/admin/edi/orders"}">Cancel</a></p>`,
    ], { guard: true, unsaved: !!form.notes }),
  ]);
}

// --- One order ---------------------------------------------------------------------------------

const EXCEPTIONS: Record<ExceptionCode, string> = {
  ORDER_REJECTED: "Order rejected",
  NOT_ACKNOWLEDGED: "Not confirmed",
  ACK_SHORT: "Fewer confirmed",
  BACKORDERED: "Backordered",
  CANCELLED: "Cancelled",
  SUBSTITUTED: "Substituted",
  SHIPPED_OVER_ORDER: "Shipped too many",
  SHIPPED_NOT_ACKNOWLEDGED: "Shipped without confirmation",
  COUNTED_OVER_ORDER: "Counted too many",
  INVOICED_NOT_SHIPPED: "Billed, not shipped",
  INVOICED_OVER_SHIPPED: "Billed more than shipped",
  PRICE_ABOVE_ORDER: "Price higher than ordered",
  NOT_ORDERED: "Not on your order",
  INVOICE_ARITHMETIC: "Invoice does not add up",
  CURRENCY_MISMATCH: "Wrong currency",
};

function exceptionLabel(e: OrderException, order: OrderDetail): string {
  if (e.code === "INVOICED_OVER_SHIPPED") {
    if (/none have been counted/i.test(e.message)) return "Billed, not counted yet";
    if (/have been counted/i.test(e.message)) return "Billed more than counted";
    if (order.lines.some((l) => l.received > 0)) {
      const line = e.isbn13 ? order.lines.find((l) => l.isbn13 === e.isbn13) : undefined;
      if (line && line.received === 0) return "Billed, not counted yet";
      return "Billed more than counted";
    }
  }
  return EXCEPTIONS[e.code];
}

export function orderPage(shell: Shell, order: OrderDetail, options?: { environment?: Environment }): string {
  const base = url`/admin/edi/orders/${order.id}`;
  const outbound = order.outbound_id ? url`/admin/edi/outbound/${order.outbound_id}` : null;
  const manages = canSee(shell, "manager");
  const practice = options?.environment === "sandbox";
  const receivable = !practice && (order.status === "sent" || order.status === "acknowledged" || order.status === "shipping" || order.status === "invoiced");
  const actions = [
    order.status === "draft" ? linkButton(`${base}/edit`, "Edit order") : null,
    manages && order.status === "draft" && !order.may_have_been_sent ? action("/admin/edi/orders/freeze", "Prepare to send", { tone: "primary", hidden: { partner_id: order.partner_id, order_ids: order.id } }) : null,
    order.status === "draft" ? action(`${base}/delete`, "Delete draft", { tone: "danger" }) : null,
    manages && order.status === "rejected" ? action(`${base}/reopen`, "Reopen as draft", { tone: "primary" }) : null,
    order.status === "frozen" && outbound ? linkButton(outbound, manages ? "Review and release" : "See the file waiting to go", manages) : null,
    order.status !== "frozen" && outbound ? linkButton(outbound, "See the sent file") : null,
    receivable ? linkButton(url`/admin/receiving/${order.id}`, "Count delivery", true) : null,
    !practice && order.status !== "draft" && order.status !== "frozen" ? linkButton(url`/admin/receiving/receipts?order_id=${order.id}`, "Counts for this order") : null,
  ];
  const differs = new Set(order.exceptions.map((e) => e.isbn13).filter(Boolean));
  const short = (n: number) => (n ? html`<strong>${n}</strong>` : html`<span class="muted">0</span>`);

  return layout(shell, `Order ${order.po_number}`, [
    pageHead(`Order ${order.po_number}`, html`${orderStatusMark(order.status)}${options?.environment ? html` ${environmentMark(options.environment)}` : ""} to ${order.partner_name}`, actions.some(Boolean) ? actions : null),
    order.may_have_been_sent ? html`<div class="real"><p><strong>The supplier may already have this order.</strong> They have files from you that the restored backup does not. Sending it again can mean a double order.</p>
${manages ? html`<p>Ask about ${poLabel(order.po_number)}. If they have it, delete this draft.</p>
<form method="post" action="/admin/edi/orders/freeze"><input type="hidden" name="partner_id" value="${order.partner_id}"><input type="hidden" name="order_ids" value="${order.id}"><label class="check"><input type="checkbox" name="confirm_not_received" value="true" required><span>The supplier told me they did not receive it</span></label><button class="danger">Prepare to send</button></form>` : html`<p>A manager or the owner decides what happens next.</p>`}</div>` : "",
    facts([
      ["Ordered on", formatDate(order.order_date)],
      ["Created by", order.actor_name ?? "Not recorded"],
      ["Copies", `${order.unit_count} across ${plural(order.line_count, "title")}`],
      ["Currency", order.currency],
      ["Cancel after", order.cancel_after ? formatDate(order.cancel_after) : "No date"],
      ["Promotion", order.promo_code ?? "None"],
    ]),
    order.exceptions.length
      ? section(
          `What is different (${order.exceptions.length})`,
          html`<ul class="exceptions">${order.exceptions.map(
            (e) => html`<li>${mark(e.code === "ORDER_REJECTED" ? "bad" : "warn", exceptionLabel(e, order))}<p>${e.message}${e.isbn13 && !e.message.includes(e.isbn13) ? html` <code>${e.isbn13}</code>` : ""}</p></li>`,
          )}</ul>`,
        )
      : "",
    section(
      "Titles",
      table(
        "Order lines",
        [{ label: "Title" }, { label: "Price", numeric: true }, { label: "Ordered", numeric: true }, { label: "Confirmed", numeric: true }, { label: "Backordered", numeric: true }, { label: "Cancelled", numeric: true }, { label: "Substituted", numeric: true }, { label: "Shipped", numeric: true }, { label: "Counted", numeric: true }, { label: "Billed", numeric: true }],
        order.lines.map((l) => ({
          flag: differs.has(l.isbn13) ? "warn" : undefined,
          cells: [
            html`${differs.has(l.isbn13) ? html`<span class="sr">Differs: </span>` : ""}${l.description || "Untitled"}<small><code>${l.isbn13}</code></small>`,
            html`${money(l.unit_price_cents)}<small>${l.price_basis === "SR" ? "list" : "net"}</small>`,
            l.ordered,
            l.acknowledged ?? html`<span class="muted">Waiting</span>`,
            short(l.backordered),
            short(l.cancelled),
            short(l.substituted),
            l.shipped,
            l.received,
            l.invoiced,
          ],
        })),
      ),
    ),
    section(
      "Paper trail",
      order.documents.length
        ? html`<ol class="timeline">${[...order.documents].sort((a, b) => a.received_at.localeCompare(b.received_at)).map(
            (d) => html`<li><span class="muted">${when(d.received_at)}</span><span><a href="${url`/admin/edi/files/${d.file_id}`}">${documentName(d.st01)} ${d.reference}</a>${d.st01 === "856" && d.status === "applied" && d.has_shipment !== false ? html` · <a href="${url`/admin/edi/shipments/${d.transaction_id}`}">See boxes</a>` : ""}</span>${transactionStatusMark(d.status)}</li>`,
          )}</ol>`
        : emptyState("No replies from the supplier yet.", order.status === "draft" ? (manages ? "Prepare the order to send it." : "A manager or the owner sends it.") : "Their confirmation, shipping notice and invoice will be listed here."),
    ),
  ]);
}
