import { html, url, type SafeHtml } from "../html.ts";
import { dollars, DOCUMENT_NAMES, documentName, when } from "../format.ts";
import type { DirectoryEntry, DocumentType, Partner } from "../models.ts";
import {
  action, checkbox, emptyState, environmentMark, facts, fieldset, formBlock, layout, linkButton, mark, pageHead, radios, section, table,
  textField, type FormState, type Shell,
} from "../ui.ts";
import { partnerStatusMark } from "../status.ts";

export function partnersPage(shell: Shell, partners: Partner[], directory: DirectoryEntry[]): string {
  const unused = directory.filter((d) => !d.partner_id);
  return layout(shell, "Suppliers", [
    pageHead("Suppliers", "The distributors you exchange orders and invoices with.", linkButton("/admin/edi/partners/new", "Add a supplier", true)),
    partners.length
      ? table(
          "Your suppliers",
          [{ label: "Supplier" }, { label: "SAN" }, { label: "Mode" }, { label: "Status" }, { label: "SAN confirmed" }, { label: "Last checked" }],
          partners.map((p) => ({
            flag: p.last_error ? "warn" : undefined,
            cells: [
              html`<a href="${url`/admin/edi/partners/${p.id}`}">${p.name}</a>${p.last_error ? html`<small>${p.last_error}</small>` : ""}`,
              html`<code>${p.san}</code>`,
              environmentMark(p.environment),
              partnerStatusMark(p.status),
              p.san_confirmed_at ? when(p.san_confirmed_at) : mark("warn", "Not yet"),
              when(p.last_polled_at, "Not yet"),
            ],
          })),
        )
      : emptyState("No suppliers yet.", "Pick one from the directory below, or add one that is not listed."),
    unused.length
      ? section(
          "Distributor directory",
          table(
            "Distributor directory",
            [{ label: "Distributor" }, { label: "SAN" }, { label: "Documents" }, { label: "Add" }],
            unused.map((d) => ({
              cells: [
                d.name,
                d.san ? html`<code>${d.san}</code>${d.san_source ? html`<small class="wrap">Source: ${d.san_source}</small>` : ""}` : html`<span class="muted">Not published. Ask them.</span>`,
                d.documents ? d.documents.map((doc) => DOCUMENT_NAMES[doc]).join(", ") : html`<span class="muted">Ask them</span>`,
                html`<a href="${url`/admin/edi/partners/new?distributor_id=${d.id}`}">Set up<span class="sr"> ${d.name}</span></a>`,
              ],
            })),
          ),
        )
      : "",
  ]);
}

const DOCUMENTS: DocumentType[] = ["850", "855", "856", "810", "997"];

export function partnerFormPage(shell: Shell, data: { partner: Partner | null; directory: DirectoryEntry[]; form: FormState }): string {
  const { partner, form } = data;
  const values = form.values;
  const entry = data.directory.find((d) => d.id === (values.distributor_id ?? partner?.distributor_id));
  // A directory entry arrives with name and SAN filled in; only a submitted form carries the radios.
  const submitted = "environment" in values || "transport.kind" in values;
  const sftp = partner?.transport.kind === "sftp" ? partner.transport : null;
  const flag = (name: string, saved: boolean) => (submitted ? name in values && values[name] !== "false" : saved);
  const documents = submitted ? (values.documents ?? "").split(/[,\s]+/) : (partner?.documents ?? entry?.documents ?? ["850", "855", "856", "810", "997"]);
  const name = partner?.name ?? entry?.name ?? "";

  const fields = [
    html`<input type="hidden" name="distributor_id" value="${values.distributor_id ?? partner?.distributor_id ?? ""}">`,
    section("Who they are", [
      textField(form, "name", "Supplier name", { value: name, required: true }),
      html`<div class="row">`,
      textField(form, "san", "Their SAN", { value: partner?.san ?? entry?.san ?? "", hint: "Seven characters. Confirm it with them before your first live order.", required: true }),
      textField(form, "mailbox_id", "Mailbox ID", { value: partner?.mailbox_id ?? "", hint: "Usually S followed by the SAN." }),
      textField(form, "qualifier", "ID qualifier", { value: partner?.qualifier ?? "ZZ", hint: "Leave as is unless they tell you otherwise." }),
      html`</div>`,
      radios(form, "environment", "Practice or live", [
        ["sandbox", "Practice", "Test files only. Nothing is ordered."],
        ["production", "Live", "Released orders are real orders that the supplier will ship and bill."],
      ], partner?.environment ?? "sandbox"),
    ]),
    section("How files travel", html`<div class="transport">${radios(form, "transport.kind", "Method", [
      ["virtual", "Built-in practice supplier", "Answers on its own. Good for learning the screens."],
      ["manual", "By hand", "You download each file and upload it on their site."],
      ["sftp", "Automatic (SFTP)", "Files are sent and collected from their server."],
    ], partner?.transport.kind ?? "manual")}
<div class="sftp-fields"><div class="row">${[
      textField(form, "transport.host", "Server address", { value: sftp?.host ?? "" }),
      textField(form, "transport.port", "Port", { value: String(sftp?.port ?? 22), inputmode: "numeric", wrap: "short" }),
      textField(form, "transport.username", "Username", { value: sftp?.username ?? "" }),
    ]}</div>${[
      textField(form, "credential", "Password or private key", {
        type: "password",
        hint: partner?.has_credential ? "One is stored. Leave blank to keep it." : "None is stored yet.",
      }),
      textField(form, "transport.known_host_fingerprint", "Server fingerprint", { value: sftp?.known_host_fingerprint ?? "", hint: "Ask the supplier for it. It proves you are talking to their server." }),
    ]}<div class="row">${[
      textField(form, "transport.folders.inbound", "Folder they send to you", { value: sftp?.folders.inbound ?? "/outbox" }),
      textField(form, "transport.folders.outbound", "Folder you send to them", { value: sftp?.folders.outbound ?? "/inbox" }),
      textField(form, "transport.folders.archive", "Folder for finished files", { value: sftp?.folders.archive ?? "/archive" }),
      textField(form, "transport.folders.rejected", "Folder for refused files (optional)", { value: sftp?.folders.rejected ?? "" }),
    ]}</div></div></div>`),
    section("What they handle", [
      fieldset(form, "documents", "Documents you exchange", html`<div class="checks">${DOCUMENTS.map((d) => checkbox("documents", documentName(d), documents.includes(d), d))}</div>`),
      checkbox("supports_multi_st", "They accept several orders in one file", flag("supports_multi_st", partner?.supports_multi_st ?? false)),
      checkbox("auto_997", "Send a receipt (997) as soon as their files arrive", flag("auto_997", partner?.auto_997 ?? true)),
      html`<div class="row">`,
      textField(form, "max_po_length", "Longest PO number they accept", { value: String(partner?.max_po_length ?? 22), inputmode: "numeric", wrap: "short" }),
      textField(form, "poll_minutes", "Check their mailbox every (minutes)", { value: partner?.poll_minutes == null ? "" : String(partner.poll_minutes), inputmode: "numeric", wrap: "short", hint: "Leave empty to check only when you ask." }),
      textField(form, "min_order", "Minimum order, CAD (optional)", { value: partner?.min_order_cents == null ? "" : dollars(partner.min_order_cents).replace(/,/g, ""), inputmode: "decimal", wrap: "short", hint: "Shown on Friday Reorder. Leave empty if none." }),
      html`</div>`,
    ]),
    html`<p class="actions"><button class="primary">${partner ? "Save changes" : "Add supplier"}</button> <a href="/admin/edi/partners">Cancel</a></p>`,
  ];

  return layout(shell, partner ? partner.name : "Add a supplier", [
    pageHead(partner ? partner.name : "Add a supplier", partner ? html`${partnerStatusMark(partner.status)} ${environmentMark(partner.environment)}` : null),
    partner ? partnerControls(partner) : "",
    formBlock(form, partner ? url`/admin/edi/partners/${partner.id}` : "/admin/edi/partners/new", fields, { guard: true }),
  ]);
}

function partnerControls(partner: Partner): SafeHtml {
  const base = url`/admin/edi/partners/${partner.id}`;
  const needsSan = partner.environment === "production" && !partner.san_confirmed_at;
  return html`<div class="controls">
${facts([
    ["SAN confirmed", partner.san_confirmed_at ? when(partner.san_confirmed_at) : mark("warn", "Not yet")],
    ["Last checked", when(partner.last_polled_at, "Not yet")],
    ["Last problem", partner.last_error ? mark("bad", partner.last_error) : "None"],
  ])}
${needsSan ? html`<p>Before a live supplier can be switched on, ask ${partner.name} to confirm SAN <code>${partner.san}</code>.</p>` : ""}
<div class="actions">
${partner.san_confirmed_at ? "" : action(`${base}/confirm-san`, `I confirmed SAN ${partner.san} with them`)}
${partner.status !== "active" && !needsSan ? action(`${base}/activate`, partner.status === "paused" ? "Resume this supplier" : "Switch this supplier on", { tone: "primary" }) : ""}
${partner.status === "active" ? action(`${base}/pause`, "Pause this supplier") : ""}
${partner.status !== "setup" && partner.transport.kind !== "manual" ? action(`${base}/poll`, "Check their mailbox now") : ""}
</div></div>`;
}
