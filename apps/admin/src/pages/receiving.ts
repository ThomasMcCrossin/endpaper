import { html, raw, url, type SafeHtml } from "../html.ts";
import { dollars, formatDate, money, plural, poLabel, when } from "../format.ts";
import type { Invoice, OpenOrder, OpenOrderLine, Page, Receipt, ReceivingPack, Shipment, ShipmentDetail } from "../models.ts";
import {
  canSee, emptyState, environmentMark, facts, formBlock, layout, linkButton, mark, orderLink, pageHead, pager, section, selectField, table, textField, type FormState, type Shell,
} from "../ui.ts";
import { matchStatusMark, orderStatusMark } from "../status.ts";

// --- Counting deliveries into stock --------------------------------------------------------------

const copies = (count: number): string => plural(count, "copy", "copies");
const NO_NOTICE = html`<span class="muted">No notice</span>`;
const TAX_CLASSES: [string, string][] = [["", "Not set"], ["book", "Book"], ["standard", "Standard rate"], ["zero", "Zero-rated"]];

export function openOrdersPage(shell: Shell, page: Page<OpenOrder>): string {
  return layout(shell, "Receive stock", [
    pageHead("Receive stock", "Count the books in a delivery. Stock goes up only when you save a count.", [linkButton("/admin/receiving/new", "Delivery without an order"), linkButton("/admin/receiving/receipts", "Past counts")]),
    page.items.length
      ? table(
          "Orders with books to count",
          [{ label: "PO number" }, { label: "Supplier" }, { label: "Ordered on" }, { label: "Status" }, { label: "Ordered", numeric: true }, { label: "On shipping notice", numeric: true }, { label: "Counted", numeric: true }, { label: "Still to come", numeric: true }],
          page.items.map((o) => ({
            flag: o.price_warnings?.length ? "warn" : undefined,
            cells: [
              html`<a href="${url`/admin/receiving/${o.id}`}">${o.po_number}</a>`, o.partner_name, formatDate(o.order_date),
              html`${orderStatusMark(o.status)}${o.price_warnings?.length ? html` ${mark("warn", "Check price")}` : ""}`,
              o.ordered, o.expected ?? NO_NOTICE, o.received,
              o.closed ? html`${o.outstanding}<small>${copies(o.closed)} closed</small>` : o.outstanding,
            ],
          })),
        )
      : emptyState("No orders are waiting for books.", "Live orders appear here once sent, whether or not the supplier sends a shipping notice. Practice orders are not listed because no real books arrive."),
    pager("/admin/receiving", page.next_cursor),
  ]);
}

/** Books not on the order are numbered from here, above any order line, so a line added meanwhile cannot shift them. */
export const EXTRA_ROWS_FROM = 5_000;
const BLANK_ROWS = 8;
const EXTRA_ROWS = 4;

/** `order` is null for a delivery without a purchase order. `command_id` makes saving the page twice count once. */
export function countPage(shell: Shell, data: { order: OpenOrder | null; command_id: string; close_command_id?: string; form: FormState }): string {
  const { order, form } = data;
  const typed = Object.entries(form.values).flatMap(([name, value]) => { const n = /^lines\.(\d+)\.isbn13$/.exec(name)?.[1]; return n ? [[Number(n), value] as const] : []; });
  // Keep each typed count with its book, even if the order's list has changed since the page was opened.
  const rowOf = new Map(typed.filter(([n]) => n < EXTRA_ROWS_FROM).map(([n, isbn]) => [isbn, n]));
  let next = Math.max(-1, ...rowOf.values());

  const orderLine = (line: OpenOrderLine) => {
    const n = rowOf.get(line.isbn13) ?? (next += 1);
    const at = (field: string) => `lines.${n}.${field}`;
    const name = line.title || line.isbn13;
    const onNoticeUncounted = Math.max(0, (line.expected ?? 0) - line.received);
    const stillBackordered = Math.min(line.backordered ?? 0, Math.max(0, line.outstanding - onNoticeUncounted));
    return {
      cells: [
        html`<div class="count-book">${line.title || "Untitled"}<small><code>${line.isbn13}</code></small>${[
          line.ordered ? "" : mark("warn", "Not on the order"),
          line.price_warning ? mark("warn", /net price (?:is )?above/i.test(line.price_warning) ? "Net price above list" : "Price higher than ordered") : "",
          line.closed ? mark("off", `${line.closed} closed`) : "",
          line.closed_received ? mark("ok", `${line.closed_received} closed arrived`) : "",
          line.cancelled && line.cancelled > (line.closed ?? 0) ? mark("off", `${line.cancelled - (line.closed ?? 0)} cancelled`) : "",
          line.substituted ? mark("warn", `${line.substituted} replaced`) : "",
          stillBackordered ? mark("wait", `${stillBackordered} backordered`) : "",
        ].filter(Boolean).map((m) => html` ${m}`)}${
          line.in_catalogue ? "" : html`<p class="hint">New to your catalogue. Check these before you save.</p><div class="new-book" role="group" aria-label="${`Catalogue details for ${name}`}">${[
            textField(form, at("title"), "Title", { value: line.title }),
            textField(form, at("price"), "Selling price", { value: line.price_cents === null ? "" : dollars(line.price_cents).replace(/,/g, ""), inputmode: "decimal" }),
            selectField(form, at("tax_class"), "Sales tax", TAX_CLASSES),
          ]}</div>`
        }</div>`,
        line.ordered,
        line.expected ?? NO_NOTICE,
        line.received,
        line.outstanding,
        html`<input type="hidden" name="${at("isbn13")}" value="${line.isbn13}">${textField(form, at("quantity"), `Copies of ${name} counted now`, { compact: true, inputmode: "numeric", wrap: "count-now" })}`,
      ],
    };
  };
  const blank = (n: number, label: number): SafeHtml => {
    const at = (field: string) => `lines.${n}.${field}`;
    const called = (text: string) => `${text}, line ${label}`;
    return html`<div class="line">${[
      textField(form, at("isbn13"), called("ISBN"), { compact: true, inputmode: "numeric", wrap: "isbn" }),
      textField(form, at("title"), called("Title"), { compact: true, wrap: "title" }),
      textField(form, at("quantity"), called("Copies"), { compact: true, inputmode: "numeric", wrap: "qty" }),
      selectField(form, at("tax_class"), called("Sales tax"), TAX_CLASSES, { compact: true, wrap: "basis" }),
      textField(form, at("price"), called("Selling price"), { compact: true, inputmode: "decimal", wrap: "price" }),
    ]}</div>`;
  };
  const from = order ? EXTRA_ROWS_FROM : 0;
  const rows = Math.max(order ? EXTRA_ROWS : BLANK_ROWS, ...typed.filter(([n]) => n >= from).map(([n]) => n - from + 1));
  const linesDescribedBy = form.errors.lines ? "f-lines-hint f-lines-error" : "f-lines-hint";
  const blanks = html`<fieldset id="f-lines" tabindex="-1" class="lines" aria-describedby="${linesDescribedBy}"${form.errors.lines ? raw(' aria-invalid="true"') : ""}><legend>${order ? "Books that are not on the order" : "Books"}</legend>
<p class="hint" id="f-lines-hint">Title, tax and selling price are needed only for books that are new to your catalogue.</p>
${form.errors.lines ? html`<p class="field-error" id="f-lines-error">${form.errors.lines}</p>` : ""}
<div class="line line-head" aria-hidden="true"><span>ISBN</span><span>Title</span><span>Copies</span><span>Sales tax</span><span>Selling price</span></div>
<div${order ? "" : raw(" data-lines")}>${Array.from({ length: rows }, (_, i) => blank(from + i, i + 1))}</div></fieldset>`;

  const substitutesLeft = order ? Math.max(0, order.outstanding - order.lines.reduce((sum, l) => sum + l.outstanding, 0)) : 0;
  const title = order ? `Count order ${order.po_number}` : "Delivery without an order";
  const cancelledOpen = order?.supplier_cancelled_open ?? 0;
  return layout(shell, title, [
    pageHead(
      title,
      order ? html`${orderStatusMark(order.status)} from ${order.partner_name}` : "For books that came without a purchase order in Endpaper.",
      order ? [order.outstanding > 0 ? linkButton(url`/admin/edi/orders/${order.id}#close-short`, "Close short") : null, orderLink(order.id, "See the order")] : null,
    ),
    order ? facts([
      ["Ordered", copies(order.ordered)],
      ["On shipping notices", order.expected === null ? "No notice yet" : copies(order.expected)],
      ["Counted", copies(order.received)],
      ...(order.closed ? [["Closed short", copies(order.closed)] as [string, string]] : []),
      ["Still to come", copies(order.outstanding)],
      ...(order.shipments.length ? [["What is in each box", order.shipments.map((s, i) => html`${i ? ", " : ""}<a href="${url`/admin/edi/shipments/${s.transaction_id}`}">${s.shipment_id}</a> (${plural(s.carton_count, "carton")})`)] as [string, SafeHtml[]]] : []),
    ]) : "",
    order?.status === "closed"
      ? html`<div class="banner"><p>This order is closed short. If closed copies turned up anyway, enter them below to add them to stock.</p></div>`
      : "",
    order && cancelledOpen > 0
      ? html`<div class="banner"><p><strong>The supplier's file says ${copies(cancelledOpen)} ${cancelledOpen === 1 ? "is" : "are"} cancelled.</strong> Endpaper does not close copies by itself. Closing here updates Endpaper only and sends nothing to ${order.partner_name}.</p>
<form method="post" action="${url`/admin/edi/orders/${order.id}/close`}" class="actions"><input type="hidden" name="command_id" value="${data.close_command_id ?? `sc-${order.id}`}"><input type="hidden" name="reason" value="cancelled_by_supplier"><input type="hidden" name="mode" value="supplier_cancelled"><button class="primary">Close ${copies(cancelledOpen)} cancelled by supplier</button></form></div>`
      : "",
    formBlock(form, "/admin/receiving", [
      html`<input type="hidden" name="command_id" value="${data.command_id}">${order ? html`<input type="hidden" name="order_id" value="${order.id}">` : ""}`,
      order ? html`<p>Enter only the copies in front of you. Leave a book blank if it has not come. The shipping notice is the supplier's word, not a count.</p>${
        substitutesLeft > 0
          ? html`<p class="hint">Still to come includes ${copies(substitutesLeft)} from a replacement edition. Count each replacement copy once: in its row in the table below if the book is already listed there, otherwise under “Books that are not on the order”.</p>`
          : ""
      }${order.price_warnings?.length
        ? html`<div class="banner"><p><strong>Check these prices before paying.</strong> A supplier document quotes a price above your order.</p><ul>${order.price_warnings.map((w) => html`<li>${w.message}</li>`)}</ul></div>`
        : ""}${table(
        "Books on the order",
        [{ label: "Book" }, { label: "Ordered", numeric: true }, { label: "On notice", numeric: true }, { label: "Counted", numeric: true }, { label: "Still to come", numeric: true }, { label: "Count now" }],
        order.lines.map(orderLine),
      )}` : "",
      blanks,
      textField(form, "reference", "Packing slip number or note (optional)", { wrap: "short" }),
      html`<p class="actions"><button class="primary">Add to stock</button> <a href="/admin/receiving">Cancel</a></p>`,
    ], { guard: true }),
  ]);
}

/** `imported`: stock was imported after this count, so cancelling asks what to do with stock. */
export function receiptPage(shell: Shell, receipt: Receipt, imported = false): string {
  const review = receipt.lines.some((l) => l.needs_review);
  const voided = receipt.voided_at !== null;
  return layout(shell, voided ? "Count cancelled" : "Count recorded", [
    pageHead(
      receipt.po_number ? `Counted for order ${receipt.po_number}` : "Counted delivery",
      html`${copies(receipt.unit_count)} added to stock ${when(receipt.received_at)}`,
      [receipt.order_id && (voided || receipt.order_status !== "complete") ? linkButton(url`/admin/receiving/${receipt.order_id}`, voided ? "Count this order again" : "Count more for this order") : null, linkButton("/admin/receiving", "Next delivery", true)],
    ),
    voided ? html`<p class="banner">This count was cancelled ${when(receipt.voided_at)} by ${receipt.voided_by_name ?? "someone not recorded"}. ${receipt.stock_kept ? "Stock was left as a later import had set it." : "Its copies were taken back off stock."}</p>` : "",
    facts([
      ["Order", receipt.order_id ? orderLink(receipt.order_id, receipt.po_number ?? "") : "None"],
      ...(receipt.order_status ? [["Order status after this count", orderStatusMark(receipt.order_status)] as [string, SafeHtml]] : []),
      ["Packing slip or note", receipt.reference ?? "None"],
      ["Counted by", receipt.actor_name ?? "Not recorded"],
    ]),
    review ? html`<p class="banner">Books marked “Tax not set” are in stock, but the till and online store will not offer them until their tax class is set. ${canSee(shell, "manager") ? html`<a href="/admin/catalogue/tax-review">Set their sales tax</a>` : "A manager can set it."}</p>` : "",
    table(
      "Books counted",
      [
        { label: "Book" },
        { label: "Added", numeric: true },
        { label: "On shelf", numeric: true },
        { label: "Held", numeric: true },
        { label: "Free to sell", numeric: true },
        { label: "Notes" },
      ],
      receipt.lines.map((l) => {
        const held = l.held ?? 0;
        const free = l.free ?? Math.max(0, l.on_hand - held);
        return {
          flag: l.needs_review ? "warn" : undefined,
          cells: [
            html`${l.title || "Untitled"}<small><code>${l.isbn13}</code></small>`, l.quantity, l.on_hand, held, free,
            html`${[l.added ? mark("ok", "New in catalogue") : "", l.needs_review ? mark("warn", "Tax not set") : "", receipt.order_id && !l.on_order ? mark("warn", "Not on the order") : ""].map((note) => (note ? html`<div>${note}</div>` : ""))}`,
          ],
        };
      }),
    ),
    voided ? "" : section("Counted by mistake?", canSee(shell, "manager")
      ? html`<p>${imported
          ? `Stock was imported after this count, so choose what happens to stock.${receipt.order_id ? " The copies come off the order either way." : ""}`
          : `Cancelling takes these copies back off stock${receipt.order_id ? " and off the order" : ""}.`} Then count the delivery again.</p>
<form method="post" action="${url`/admin/receiving/receipts/${receipt.id}/void`}">${imported ? html`<fieldset><legend>Stock</legend>
<label class="check"><input type="radio" name="stock" value="take" required><span>Take ${copies(receipt.unit_count)} off stock<small>Right if the import did not set stock for these books.</small></span></label>
<label class="check"><input type="radio" name="stock" value="keep" required><span>Keep stock as it is<small>Right if the import set stock for these books.</small></span></label></fieldset>` : ""}<label class="check"><input type="checkbox" name="confirm" value="true" required><span>${imported ? "Yes, cancel this count" : `Yes, take ${copies(receipt.unit_count)} back off stock`}</span></label><button class="danger">Cancel this count</button></form>`
      : html`<p>A manager or the owner can cancel this count.</p>`),
  ]);
}

export function receiptsPage(shell: Shell, page: Page<Receipt>, filter: { order_id?: string | undefined } = {}): string {
  const query: Record<string, string> = filter.order_id ? { order_id: filter.order_id } : {};
  return layout(shell, "Past counts", [
    pageHead("Past counts", filter.order_id ? "Counts for one order, newest first." : "Every count, newest first.", [
      filter.order_id ? orderLink(filter.order_id, "See the order") : null,
      filter.order_id ? linkButton("/admin/receiving/receipts", "All counts") : null,
    ]),
    page.items.length
      ? table(
          "Counts",
          [{ label: "Counted" }, { label: "Order" }, { label: "Copies", numeric: true }, { label: "Counted by" }, { label: "State" }],
          page.items.map((r) => ({
            cells: [
              html`<a href="${url`/admin/receiving/receipts/${r.id}`}">${when(r.received_at)}</a>`,
              r.order_id ? orderLink(r.order_id, r.po_number ?? "Order") : "None",
              r.unit_count,
              r.actor_name ?? "Not recorded",
              r.voided_at ? mark("off", "Cancelled") : mark("ok", "In stock"),
            ],
          })),
        )
      : emptyState("No counts yet.", html`<a href="/admin/receiving">Receive stock</a>`),
    pager("/admin/receiving/receipts", page.next_cursor, query),
  ]);
}

// --- What suppliers' documents say ---------------------------------------------------------------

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
              html`${s.partner_name} ${environmentMark(s.environment)}`,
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
      (i) => html`<li><span class="qty">${i.quantity ?? "?"} ×</span> <code>${i.isbn13 ?? "No ISBN"}</code>${i.title ? html` ${i.title}` : ""}${i.po_number ? html` <span class="muted">${i.order_id ? orderLink(i.order_id, poLabel(i.po_number)) : poLabel(i.po_number)}</span>` : ""}${i.ordered ? "" : html` ${mark("warn", i.po_number ? "Not on the order" : "Order not known")}`}</li>`,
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
    pageHead(`Shipment ${s.shipment_id}`, html`From ${s.partner_name} ${environmentMark(s.environment)}`),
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
    pageHead("Supplier invoices", "From invoice files (810), checked against your orders, shipments and counts."),
    page.items.length
      ? table(
          "Invoices",
          [{ label: "Invoice" }, { label: "Supplier" }, { label: "Date" }, { label: "PO" }, { label: "Total", numeric: true }, { label: "Unexplained", numeric: true }, { label: "Check" }],
          page.items.map((i) => ({
            flag: i.match === "matched" ? undefined : i.match === "held" ? "bad" : "warn",
            cells: [
              i.file_id ? html`<a href="${url`/admin/edi/files/${i.file_id}`}">${i.invoice_number}</a>` : i.invoice_number,
              html`${i.partner_name} ${environmentMark(i.environment)}`,
              formatDate(i.invoice_date),
              (() => {
                const pos = i.po_numbers.map((po, idx) => {
                  const ord = i.orders?.find((x) => x.po_number === po);
                  return html`${idx ? ", " : ""}${ord ? orderLink(ord.id, ord.po_number) : po}`;
                });
                return i.po_numbers.length > 1 ? html`<span>${pos}</span>` : pos;
              })(),
              money(i.total_cents, i.currency),
              i.residual_cents === null ? "Cannot check" : money(i.residual_cents),
              html`${matchStatusMark(i.match)}${i.price_warnings?.length ? i.price_warnings.map((warning) => html`<small>${warning}</small>`) : ""}`,
            ],
          })),
        )
      : emptyState("No invoices yet.", "Invoices from suppliers will appear here after they ship."),
    pager("/admin/edi/invoices", page.next_cursor),
  ]);
}
