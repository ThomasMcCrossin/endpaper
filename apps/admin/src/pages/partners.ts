import { html, url, type SafeHtml } from "../html.ts";
import { dollars, DOCUMENT_NAMES, documentName, when } from "../format.ts";
import type { DirectoryEntry, DocumentType, Partner, SftpCheckStatus, SftpTestResult } from "../models.ts";
import {
  action, checkbox, emptyState, environmentMark, facts, fieldset, formBlock, layout, linkButton, mark, pageHead, radios, section, table,
  textArea, textField, type FormState, type Shell, type Tone,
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

export function partnerFormPage(
  shell: Shell,
  data: { partner: Partner | null; directory: DirectoryEntry[]; form: FormState; test_result?: SftpTestResult },
): string {
  const { partner, form, test_result } = data;
  const values = form.values;
  const entry = data.directory.find((d) => d.id === (values.distributor_id ?? partner?.distributor_id));
  // A directory entry arrives with name and SAN filled in; only a submitted form carries the radios.
  const submitted = "environment" in values || "transport.kind" in values;
  const sftp = partner?.transport.kind === "sftp" ? partner.transport : null;
  const flag = (name: string, saved: boolean) => (submitted ? name in values && values[name] !== "false" : saved);
  const documents = submitted ? (values.documents ?? "").split(/[,\s]+/) : (partner?.documents ?? entry?.documents ?? ["850", "855", "856", "810", "997"]);
  const name = partner?.name ?? entry?.name ?? "";
  const authMode = values.credential_auth === "key" ? "key" : "password";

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
      textField(form, "transport.host", "Server address", { value: sftp?.host ?? "", hint: "Full domain name, such as sftp.example.com." }),
      textField(form, "transport.port", "Port", { value: String(sftp?.port ?? 22), inputmode: "numeric", wrap: "short" }),
      textField(form, "transport.username", "Username", { value: sftp?.username ?? "" }),
    ]}</div><div class="sftp-auth">${radios(form, "credential_auth", "Sign-in method", [
      ["password", "Password", "Use the password the supplier gave you."],
      ["key", "Private key", "Paste an SSH private key (OpenSSH or PEM)."],
    ], authMode)}<div class="sftp-auth-fields"><div class="sftp-password-field">${textField(form, "credential", "Password", {
      type: "password",
      hint: partner?.has_credential ? "One is stored. Leave blank to keep it." : "Stored encrypted. Never shown again.",
    })}</div><div class="sftp-key-fields">${[
      textArea(form, "credential_key", "Private key", {
        rows: 5,
        secret: true,
        hint: partner?.has_credential ? "A credential is stored. Leave blank to keep it, or paste a new key to replace it." : "Paste the whole private key. Stored encrypted and never shown again.",
      }),
      textField(form, "credential_passphrase", "Key passphrase (optional)", {
        type: "password",
        hint: "Only if your private key is protected with a passphrase.",
      }),
    ]}</div></div></div>${textField(form, "transport.known_host_fingerprint", "Server fingerprint", {
      value: sftp?.known_host_fingerprint ?? "",
      hint: "Paste the supplier's SHA256 fingerprint, or leave blank, save, and click Test connection to inspect and confirm it on first use.",
    })}<div class="row">${[
      textField(form, "transport.folders.inbound", "Folder they send to you", { value: sftp?.folders.inbound ?? "/outbox" }),
      textField(form, "transport.folders.outbound", "Folder you send to them", { value: sftp?.folders.outbound ?? "/inbox" }),
      textField(form, "transport.folders.archive", "Folder for finished files", { value: sftp?.folders.archive ?? "/archive" }),
      textField(form, "transport.folders.rejected", "Folder for refused files (optional)", { value: sftp?.folders.rejected ?? "" }),
    ]}</div>${checkbox(
      "transport.allow_legacy_ciphers",
      html`Allow older SSH ciphers for this supplier<small>Leave off unless this supplier's server refuses modern encryption.</small>`,
      flag("transport.allow_legacy_ciphers", Boolean(sftp?.allow_legacy_ciphers)),
    )}</div></div>`),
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
    partner && test_result ? sftpTestPanel(partner, test_result) : "",
    formBlock(form, partner ? url`/admin/edi/partners/${partner.id}` : "/admin/edi/partners/new", fields, { guard: true }),
  ]);
}

const CHECK_TONE: Record<SftpCheckStatus, Tone> = { ok: "ok", warn: "warn", fail: "bad", skipped: "off" };
const CHECK_LABEL: Record<SftpCheckStatus, string> = { ok: "Worked", warn: "Needs confirmation", fail: "Did not work", skipped: "Skipped" };
const FOLDER_LABEL = {
  inbound: "Inbound",
  outbound: "Outbound",
  archive: "Archive",
  rejected: "Rejected",
} as const;

function sftpTestPanel(partner: Partner, result: SftpTestResult): SafeHtml {
  const base = url`/admin/edi/partners/${partner.id}`;
  const overall = result.ok
    ? mark("ok", "Ready to exchange files")
    : result.needs_fingerprint_confirmation
      ? mark("warn", "Confirm server fingerprint")
      : result.fingerprint_changed
        ? mark("bad", "Server fingerprint changed")
        : mark("bad", "Connection test did not pass");

  const { reach, fingerprint, sign_in, folders } = result.steps;
  const rows: [string, SftpCheckStatus, SafeHtml][] = [
    ["Reached server", reach.status, html`${reach.detail}`],
    ["Fingerprint", fingerprint.status, html`${fingerprint.detail}`],
    ["Signed in", sign_in.status, html`${sign_in.detail}`],
    [
      "Folders",
      folders.status,
      html`${folders.detail}${folders.items.length
        ? html`<ul class="folder-checks">${folders.items.map((item) => html`<li>${mark(item.status === "ok" ? "ok" : "bad", FOLDER_LABEL[item.label])} <code>${item.path}</code> <span class="muted">${item.detail}</span></li>`)}</ul>`
        : ""}`,
    ],
  ];

  return html`<section class="${result.fingerprint_changed ? "hold" : "status-block"}" aria-live="polite">
<h2>Connection test ${overall}</h2>
<p class="muted">Read-only check against <code>${result.host}:${result.port}</code>. Nothing was sent or deleted.</p>
<ul class="checklist">${rows.map(([label, status, detail]) => html`<li>${mark(CHECK_TONE[status], CHECK_LABEL[status])}<span><strong>${label}:</strong> ${detail}</span><span></span></li>`)}</ul>
${result.needs_fingerprint_confirmation && result.observed_fingerprint
    ? html`<div class="banner">
<p><strong>Server fingerprint:</strong> <code class="hash">${result.observed_fingerprint}</code>${result.observed_key_type ? html` (${result.observed_key_type})` : ""}</p>
<p>Check this fingerprint with ${partner.name}. Once you confirm it, Endpaper will remember it and warn you if the server ever presents a different one.</p>
<div class="actions">${action(`${base}/confirm-fingerprint`, "Confirm this fingerprint and save", {
      tone: "primary",
      hidden: { fingerprint: result.observed_fingerprint, host: result.host, port: String(result.port) },
    })}</div>
</div>`
    : ""}
${result.fingerprint_changed && result.observed_fingerprint
    ? html`<p><strong>New fingerprint presented:</strong> <code class="hash">${result.observed_fingerprint}</code>. Do not send files until ${partner.name} confirms they changed their server key. If they did, paste the new fingerprint and re-enter the password or private key below.</p>`
    : ""}
</section>`;
}

function partnerControls(partner: Partner): SafeHtml {
  const base = url`/admin/edi/partners/${partner.id}`;
  const sftp = partner.transport.kind === "sftp" ? partner.transport : null;
  const needsSan = partner.environment === "production" && !partner.san_confirmed_at;
  const needsFingerprint = sftp !== null && !sftp.known_host_fingerprint;
  const rows: [string, SafeHtml | string][] = [
    ["SAN confirmed", partner.san_confirmed_at ? when(partner.san_confirmed_at) : mark("warn", "Not yet")],
    ["Last checked", when(partner.last_polled_at, "Not yet")],
    ["Last problem", partner.last_error ? mark("bad", partner.last_error) : "None"],
  ];
  if (sftp) {
    rows.push([
      "Server fingerprint",
      sftp.known_host_fingerprint
        ? html`${mark("ok", "Confirmed")} <code class="hash">${sftp.known_host_fingerprint}</code>`
        : mark("warn", "Not confirmed yet"),
    ]);
    if (sftp.allow_legacy_ciphers) rows.push(["SSH ciphers", mark("warn", "Older ciphers allowed")]);
  }
  return html`<div class="controls">
${facts(rows)}
${needsFingerprint ? html`<p>Before switching this supplier on, click <strong>Test connection</strong> to check and confirm their server fingerprint.</p>` : ""}
${needsSan ? html`<p>Before a live supplier can be switched on, ask ${partner.name} to confirm SAN <code>${partner.san}</code>.</p>` : ""}
<div class="actions">
${sftp ? action(`${base}/test`, "Test connection", needsFingerprint ? { tone: "primary" } : {}) : ""}
${partner.san_confirmed_at ? "" : action(`${base}/confirm-san`, `I confirmed SAN ${partner.san} with them`)}
${partner.status !== "active" && !needsSan && !needsFingerprint ? action(`${base}/activate`, partner.status === "paused" ? "Resume this supplier" : "Switch this supplier on", { tone: "primary" }) : ""}
${partner.status === "active" ? action(`${base}/pause`, "Pause this supplier") : ""}
${partner.status !== "setup" && partner.transport.kind !== "manual" ? action(`${base}/poll`, "Check their mailbox now") : ""}
</div></div>`;
}
