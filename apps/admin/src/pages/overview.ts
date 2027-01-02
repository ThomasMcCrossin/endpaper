import { html, url, type SafeHtml } from "../html.ts";
import { documentName, plural, when } from "../format.ts";
import type { AttentionItem, AttentionKind, EdiOverview, Partner } from "../models.ts";
import { action, canSee, emptyState, environmentMark, facts, layout, linkButton, mark, pageHead, section, table, type Shell, type Tone } from "../ui.ts";
import { fileStatusMark, outboundStatusMark, partnerStatusMark } from "../status.ts";

const ATTENTION: Record<AttentionKind, [Tone, string]> = {
  send_failed: ["bad", "Not sent"],
  send_unknown: ["doubt", "May not have arrived"],
  manual_delivery: ["warn", "Upload by hand"],
  ack_overdue: ["warn", "No receipt yet"],
  ack_rejected: ["bad", "Rejected by supplier"],
  file_held: ["warn", "File held"],
  document_held: ["warn", "Document held"],
  ack_due: ["wait", "Receipt to send"],
  order_exceptions: ["warn", "Order differs"],
  reply_overdue: ["warn", "No reply yet"],
  delivery_overdue: ["warn", "Not counted yet"],
  tax_review: ["warn", "Tax class needed"],
  digest_failed: ["bad", "Daily email"],
  tax_not_set: ["bad", "Shop closed"],
  sale_flagged: ["warn", "Check till sale"],
  books_changed: ["warn", "File again"],
  mailbox_failing: ["bad", "Mailbox problem"],
  backup_problem: ["warn", "Backups"],
  shop_order_short: ["bad", "Held copy sold"],
  shop_order_overdue: ["warn", "Waiting over 7 days"],
  shop_order_email_failed: ["bad", "Order email not sent"],
};

function attentionAction(shell: Shell, item: AttentionItem): SafeHtml | null {
  const named = (label: string) => html`${label}<span class="sr">: ${item.title}</span>`;
  switch (item.kind) {
    case "send_failed":
    case "send_unknown":
    case "manual_delivery":
    case "ack_overdue":
    case "ack_rejected":
    case "reply_overdue":
      return linkButton(url`/admin/edi/outbound/${item.ref_id}`, named("Open the sent file"));
    case "file_held":
      return linkButton(url`/admin/edi/files/${item.ref_id}`, named("Open the held file"));
    case "document_held":
      return linkButton(url`/admin/edi/files/${item.ref_id}`, named("Open its file"));
    case "ack_due":
      return canSee(shell, "manager") ? action(url`/admin/edi/acks/${item.ref_id}/send`, named("Send receipt (997)")) : null;
    case "order_exceptions":
    case "delivery_overdue":
      return linkButton(url`/admin/edi/orders/${item.ref_id}`, named("Open the order"));
    case "digest_failed":
      return canSee(shell, "owner") ? linkButton("/admin/setup/providers", "Check email settings") : null;
    case "tax_not_set":
      return canSee(shell, "owner") ? linkButton("/admin/setup/tax", "Answer the sales tax question", true) : html`<p class="muted">The owner can answer it.</p>`;
    case "mailbox_failing":
      return canSee(shell, "owner") ? linkButton(url`/admin/edi/partners/${item.ref_id}`, named("Open the supplier")) : html`<p class="muted">The owner can check the connection.</p>`;
    case "sale_flagged":
      return null;
    case "books_changed":
      return canSee(shell, "owner") ? linkButton(url`/admin/books?date=${item.ref_id}&draft=1`, named("Open the day")) : html`<p class="muted">The owner can file it again.</p>`;
    case "tax_review":
      return canSee(shell, "manager") ? linkButton("/admin/catalogue/tax-review", "Set sales tax") : html`<p class="muted">A manager can set it.</p>`;
    case "backup_problem":
      return canSee(shell, "owner") ? linkButton("/admin/backups", "Open backups") : html`<p class="muted">The owner can check backups.</p>`;
    case "shop_order_short":
    case "shop_order_overdue":
    case "shop_order_email_failed":
      return linkButton(url`/admin/shop/orders/${item.ref_id}`, named("Open the order"));
  }
}

function holdBanner(shell: Shell, overview: EdiOverview): SafeHtml | null {
  const hold = overview.hold;
  if (!hold) return null;
  const head = html`<h2>${mark("bad", "Sending is stopped")}</h2><p>${hold.note}</p><p class="muted">Nothing goes to any supplier until this is released. Stopped since ${when(hold.since)}</p>`;
  if (hold.reason === "operator") {
    return html`<div class="hold">${head}${canSee(shell, "manager") ? action("/admin/edi/hold/release", "Start sending again", { tone: "primary" }) : html`<p>A manager or the owner can start sending again.</p>`}</div>`;
  }
  // Releasing after a restore means checking control numbers with every supplier, so it is the owner's job.
  if (!canSee(shell, "owner")) return html`<div class="hold">${head}<p>Your data was restored from a backup. The owner must release this before anything is sent.</p></div>`;
  return html`<div class="hold">${head}
<p>Your data was restored from a backup, so ask each supplier for the last interchange control number they received from you, to avoid reusing one.</p>
<form method="post" action="/admin/edi/restore-hold/release" class="form">
${overview.partners.map(
    (p) => html`<div class="field short"><label for="f-last_control-${p.id}">Last control number ${p.name} received</label><input id="f-last_control-${p.id}" name="last_control.${p.id}" type="number" min="0" max="999999000" required></div>`,
  )}
<button class="primary">Record numbers and start sending</button>
</form></div>`;
}

function partnerRows(shell: Shell, partners: Partner[]): SafeHtml {
  return table(
    "Suppliers",
    [{ label: "Supplier" }, { label: "Mode" }, { label: "Status" }, { label: "Last checked" }, { label: "Last problem" }],
    partners.map((p) => ({
      flag: p.last_error ? "warn" : undefined,
      cells: [
        canSee(shell, "owner") ? html`<a href="${url`/admin/edi/partners/${p.id}`}">${p.name}</a>` : p.name,
        environmentMark(p.environment),
        partnerStatusMark(p.status),
        when(p.last_polled_at, "Not yet"),
        p.last_error ?? html`<span class="muted">None</span>`,
      ],
    })),
  );
}

export function overviewPage(shell: Shell, overview: EdiOverview): string {
  const unsure = overview.attention.filter((a) => a.kind === "send_unknown").length;
  const live = overview.partners.filter((p) => p.environment === "production" && p.status === "active").length;
  const count = overview.attention.length;
  const brandNew = !overview.partners.length && !overview.recent_outbound.length && !overview.recent_inbound.length;

  return layout(shell, "Overview", [
    pageHead(
      "Orders in and out",
      "What went out, what came back, and what needs you.",
      !overview.hold && overview.partners.length && canSee(shell, "manager") ? action("/admin/edi/flush", "Send what is due now") : null,
    ),
    holdBanner(shell, overview) ?? "",
    facts([
      ["Needs you", count ? mark("warn", `${count}${overview.attention_truncated ? "+" : ""} waiting`) : mark("ok", "Nothing")],
      ["Unconfirmed sends", unsure ? mark("doubt", plural(unsure, "file")) : mark("ok", "None")],
      ["Sending", overview.hold ? mark("bad", "Stopped") : mark("ok", "On")],
      ["Live suppliers", live ? mark("warn", `${live}: orders are real`) : mark("off", "None, practice only")],
    ]),
    section(
      "Needs you",
      count
        ? html`<ol class="queue">${overview.attention.map((item) => {
            const [tone, label] = ATTENTION[item.kind];
            return html`<li class="flag-${tone}">${mark(tone, label)}<div><p class="queue-title">${item.title}</p><p>${item.detail}</p><p class="muted">${item.partner_name ? `${item.partner_name} · ` : ""}since ${when(item.since)}</p></div>${attentionAction(shell, item)}</li>`;
          })}</ol>${overview.attention_truncated ? html`<p class="muted">There is more. Clear these and the rest will appear.</p>` : ""}`
        : emptyState("Nothing needs you.", brandNew && canSee(shell, "owner") ? "Start by adding a supplier below." : "New problems will be listed here first."),
    ),
    section(
      "Suppliers",
      overview.partners.length ? partnerRows(shell, overview.partners) : emptyState("No suppliers yet.", canSee(shell, "owner") ? linkButton("/admin/edi/partners/new", "Add your first supplier", true) : "The owner adds suppliers."),
    ),
    html`<div class="two-up">`,
    section(
      "Recently sent",
      overview.recent_outbound.length
        ? html`${table(
            "Recently sent",
            [{ label: "What" }, { label: "Supplier" }, { label: "Status" }, { label: "When" }],
            overview.recent_outbound.map((o) => ({
              cells: [
                html`<a href="${url`/admin/edi/outbound/${o.id}`}">${documentName(o.kind)}</a><small>${o.references.join(", ")}</small>`,
                o.partner_name,
                outboundStatusMark(o.status),
                when(o.sent_at ?? o.created_at),
              ],
            })),
          )}<p><a href="/admin/edi/outbound">Everything sent</a></p>`
        : emptyState("Nothing sent yet.", html`Orders appear here once one is <a href="/admin/edi/orders/new">written</a> and released.`),
    ),
    section(
      "Recently received",
      overview.recent_inbound.length
        ? html`${table(
            "Recently received",
            [{ label: "File" }, { label: "Supplier" }, { label: "Status" }, { label: "When" }],
            overview.recent_inbound.map((f) => ({
              cells: [
                html`<a href="${url`/admin/edi/files/${f.id}`}">${f.filename}</a>`,
                f.partner_name ?? "Unknown sender",
                fileStatusMark(f.status),
                when(f.received_at),
              ],
            })),
          )}<p><a href="/admin/edi/inbound">Everything received</a></p>`
        : emptyState("Nothing received yet.", canSee(shell, "manager") ? html`Supplier replies land here. You can also <a href="/admin/edi/inbound">upload a file</a>.` : "Supplier replies land here."),
    ),
    html`</div>`,
    overview.hold
      ? ""
      : html`<details class="stop"><summary>Stop all sending</summary>
<form method="post" action="/admin/edi/hold" class="form"><p>Use this if something looks wrong. Queued files wait; nothing is lost.</p>
<div class="field"><label for="f-note">Why you are stopping (note)</label><input id="f-note" name="note" maxlength="200" autocomplete="off"></div>
<button class="danger">Stop all sending</button></form></details>`,
  ]);
}
