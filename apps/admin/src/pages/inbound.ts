import { html, url } from "../html.ts";
import { byteSize, documentName, poLabel, when } from "../format.ts";
import { type AckObligation, type EdiFileDetail, type EdiFileSummary, type EdiTransactionSummary, type InspectorView, NOT_STORED, type Page } from "../models.ts";
import { action, canSee, emptyState, facts, layout, mark, pageHead, pager, section, table, type Shell } from "../ui.ts";
import { fileStatusMark, obligationStatusMark, transactionStatusMark } from "../status.ts";
import { findingList, inspector } from "./inspector.ts";

const SOURCE = { upload: "Uploaded", transport: "Collected from supplier", generated: "Made here" } as const;

export function inboundPage(shell: Shell, page: Page<EdiFileSummary>): string {
  const manages = canSee(shell, "manager");
  return layout(shell, "Received", [
    pageHead("Received from suppliers"),
    manages ? html`<form method="post" action="/admin/edi/inbound" enctype="multipart/form-data" class="upload">
<div class="field"><label for="f-file">Upload a file a supplier gave you</label><input id="f-file" name="file" type="file" required></div>
<button class="primary">Upload and read</button></form>` : "",
    page.items.length
      ? table(
          "Received files",
          [{ label: "File" }, { label: "Supplier" }, { label: "Status" }, { label: "Control no.", numeric: true }, { label: "Size", numeric: true }, { label: "Received" }],
          page.items.map((f) => ({
            flag: f.status === "held" ? "warn" : undefined,
            cells: [
              html`<a href="${url`/admin/edi/files/${f.id}`}">${f.filename}</a>${f.hold_reason ? html`<small>${f.hold_reason}</small>` : ""}`,
              f.partner_name ?? "Unknown sender",
              fileStatusMark(f.status),
              f.isa13,
              byteSize(f.byte_length),
              when(f.received_at),
            ],
          })),
        )
      : emptyState("Nothing received yet.", manages ? "Upload a supplier's file above, or switch on a supplier to collect files automatically." : "Supplier replies will be listed here."),
    pager("/admin/edi/inbound", page.next_cursor),
  ]);
}

function transaction(t: EdiTransactionSummary, manages: boolean) {
  const base = url`/admin/edi/transactions/${t.id}`;
  const canApply = ["997", "855", "856", "810"].includes(t.st01)
    && !t.findings.some((f) => ["TOO_MANY_LINES", "HL_LIMIT", "ITEM_LIMIT", "EVIDENCE_LIMIT"].includes(f.code))
    && !/arrived damaged|cannot read|Record it by hand|more than 2,?000 lines|lines after 2,?000 were not read|cut off|cut short/i.test(t.hold_reason ?? "");
  return html`<li class="doc${t.status === "held" ? " flag-warn" : ""}">
<div class="doc-head"><h3>${documentName(t.st01)} ${t.reference}</h3>${transactionStatusMark(t.status)}</div>
<p class="muted">ST02 <code>${t.st02}</code>, GS06 <code>${t.gs06}</code>${t.po_numbers.length ? `, for ${t.po_numbers.map(poLabel).join(", ")}` : ""}</p>
${t.hold_reason ? (t.status === "held" ? html`<p><strong>Held:</strong> ${t.hold_reason}</p>` : html`<p class="muted">${t.hold_reason}</p>`) : ""}${findingList(t.findings)}
${manages && t.status === "held" ? html`<div class="actions">${canApply ? action(`${base}/apply`, html`Apply this document<span class="sr"> (${documentName(t.st01)} ${t.reference})</span>`, { tone: "primary" }) : ""}${action(`${base}/dismiss`, html`Dismiss this document<span class="sr"> (${documentName(t.st01)} ${t.reference})</span>`)}</div>` : ""}</li>`;
}

const RESULT = { A: "Everything accepted", P: "Partly accepted", R: "Rejected" } as const;

function obligation(o: AckObligation, manages: boolean) {
  const base = url`/admin/edi/acks/${o.id}`;
  return html`<li class="doc"><div class="doc-head"><h3>Receipt (997) for group ${o.group_control} (${o.group_code})</h3>${obligationStatusMark(o.status)}</div>
<p>${RESULT[o.result]}: ${o.accepted} of ${o.received} documents.</p>
<div class="actions">${manages && o.status === "due" ? html`${action(`${base}/send`, html`Send receipt<span class="sr"> for group ${o.group_control}</span>`, { tone: "primary" })}${action(`${base}/waive`, html`Do not send one<span class="sr"> for group ${o.group_control}</span>`)}` : ""}${
    o.outbound_id ? html`<a href="${url`/admin/edi/outbound/${o.outbound_id}`}">See the receipt file<span class="sr"> for group ${o.group_control}</span></a>` : ""
  }</div></li>`;
}

export function filePage(shell: Shell, file: EdiFileDetail, view: InspectorView | null): string {
  const base = url`/admin/edi/files/${file.id}`;
  const manages = canSee(shell, "manager");
  const stored = !file.sha256.startsWith(NOT_STORED);
  return layout(shell, file.filename, [
    pageHead(file.filename, html`${fileStatusMark(file.status)} from ${file.partner_name ?? "an unknown sender"}`, view && stored ? html`<a class="button" href="${base}/raw">Download raw file</a>` : ""),
    file.status === "held"
      ? html`<div class="status-block"><p>${mark("warn", "Held")} ${file.hold_reason ?? "This file needs you before anything in it is used."}</p>
${manages ? html`<div class="actions">${stored ? action(`${base}/reprocess`, "Read the file again", { tone: "primary" }) : ""}${action(`${base}/dismiss`, "Dismiss this file")}</div>` : html`<p>A manager or the owner deals with held files.</p>`}</div>`
      : "",
    facts([
      ["Received", when(file.received_at)],
      ["How", SOURCE[file.source]],
      ["Sender ID", html`<code>${file.sender_id}</code>`],
      ["Receiver ID", html`<code>${file.receiver_id}</code>`],
      ["ISA13", html`<code>${file.isa13}</code>`],
      ["Size", byteSize(file.byte_length)],
      ["SHA-256", stored ? html`<code class="hash">${file.sha256}</code>` : "None, as the contents were not stored"],
    ]),
    file.findings.length ? section("Problems in the file", findingList(file.findings)) : "",
    stored ? section("Documents inside", file.transactions.length ? html`<ul class="docs">${file.transactions.map((t) => transaction(t, manages))}</ul>` : emptyState("No documents could be read.", "Look at the problems and the text below.")) : "",
    file.obligations.length ? section("Receipts you owe", html`<ul class="docs">${file.obligations.map((o) => obligation(o, manages))}</ul>`) : "",
    stored ? section("Inside the file", inspector(view, base), "wire") : "",
  ]);
}
