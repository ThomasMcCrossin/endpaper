import { html, url, type SafeHtml } from "../html.ts";
import { byteSize, documentName, environmentName, when } from "../format.ts";
import type { InspectorView, OutboundInterchange, OutboundStatus, Page, PartnerStatus } from "../models.ts";
import { action, canSee, emptyState, environmentMark, facts, layout, linkButton, mark, orderLink, pageHead, pager, section, table, type Shell } from "../ui.ts";
import { ackStatusMark, outboundStatusMark } from "../status.ts";
import { inspector } from "./inspector.ts";

export function outboundPage(shell: Shell, page: Page<OutboundInterchange>): string {
  return layout(shell, "Sent", [
    pageHead("Sent to suppliers", "Orders and receipts on their way out, newest first."),
    page.items.length
      ? table(
          "Outgoing files",
          [{ label: "What" }, { label: "Supplier" }, { label: "Status" }, { label: "Their reply" }, { label: "Control no.", numeric: true }, { label: "Sent" }],
          page.items.map((o) => ({
            flag: o.status === "failed" ? "bad" : o.status === "unknown" ? "doubt" : o.status === "manual" ? "warn" : undefined,
            cells: [
              html`<a href="${url`/admin/edi/outbound/${o.id}`}">${documentName(o.kind)}</a><small>${o.references.join(", ")}</small>`,
              html`${o.partner_name} ${environmentMark(o.environment)}`,
              outboundStatusMark(o.status),
              ackStatusMark(o.ack_status),
              o.isa13,
              when(o.sent_at, "Not sent"),
            ],
          })),
        )
      : emptyState("Nothing has been sent.", linkButton("/admin/edi/orders", "Go to orders")),
    pager("/admin/edi/outbound", page.next_cursor),
  ]);
}

/** Used when an earlier try may have arrived: one that failed or has yet to go says nothing about it. */
const EXPLAIN_DOUBT: Partial<Record<OutboundStatus, string>> = {
  queued: "Waiting to be sent again. The supplier may already have it from an earlier try.",
  manual: "The supplier may already have this file from an earlier try. Ask them before you upload it.",
  failed: "The last try did not arrive, but the supplier may have this file from an earlier one.",
};
const EXPLAIN: Record<OutboundStatus, string> = {
  frozen: "The file is ready and fixed. It will not go anywhere until you release it.",
  queued: "Released and waiting its turn to be sent.",
  sending: "Being sent right now. Reload in a moment.",
  sent: "The supplier's system accepted the file.",
  manual: "Download the file, upload it on the supplier's site, then mark it delivered.",
  failed: "This file certainly did not arrive. You can try again or cancel it.",
  unknown: "The connection broke while sending. The supplier may or may not have this file.",
  cancelled: "This file was never sent.",
};

function controls(o: OutboundInterchange, manages: boolean): SafeHtml | "" {
  const base = url`/admin/edi/outbound/${o.id}`;
  const download = url`/admin/edi/files/${o.file_id}/raw`;
  const liveOrder = o.kind === "850" && o.environment === "production";
  const cancel = (label: string) => o.may_have_arrived
    ? html`<form method="post" action="${base}/cancel"><label class="check"><input type="checkbox" name="confirm_not_received" value="true" required><span>${o.partner_name} told me they did not receive it</span></label><button class="danger">Cancel this file</button></form>`
    : action(`${base}/cancel`, label, { tone: "danger" });
  if (!manages) {
    if (o.status === "manual") return html`<div class="actions">${linkButton(download, "Download file", true)}</div><p>A manager or the owner marks it delivered.</p>`;
    return o.status === "frozen" || o.status === "failed" || o.status === "unknown" ? html`<p>A manager or the owner decides what happens next.</p>` : "";
  }
  switch (o.status) {
    case "frozen":
      return html`${liveOrder ? html`<p class="real"><strong>This is a real order.</strong> Once released, ${o.partner_name} will ship and bill it.</p>` : ""}
<div class="actions">${action(`${base}/release`, liveOrder ? `Send real order to ${o.partner_name}` : o.kind === "850" ? "Release practice order" : "Release receipt", { tone: "primary" })}${cancel("Cancel, do not send")}</div>`;
    case "queued":
      return html`<div class="actions">${o.may_have_arrived ? action(`${base}/delivered`, "They have it: mark delivered") : ""}${cancel("Cancel, do not send")}</div>`;
    case "manual":
      return html`<div class="actions">${linkButton(download, "Download file", true)}${action(`${base}/delivered`, "I uploaded it: mark delivered")}${cancel("Cancel (only if not uploaded)")}</div>`;
    case "failed":
      return html`<div class="actions">${action(`${base}/retry`, "Try sending again", { tone: "primary" })}${cancel("Cancel this file")}</div>`;
    case "unknown":
      return html`<div class="real"><p><strong>Ask ${o.partner_name} before doing anything.</strong> Sending a second copy can mean a double order, shipped and billed twice.</p>
<p>Quote interchange control number <code>${o.isa13}</code>${o.kind === "850" && o.references.length ? html` and PO ${o.references.join(", ")}` : ""}.</p>
<div class="choices">
<form method="post" action="${base}/resolve"><h2>They have it</h2><input type="hidden" name="outcome" value="delivered"><button class="primary">Mark as delivered</button></form>
<form method="post" action="${base}/resolve"><h2>They do not have it</h2><input type="hidden" name="outcome" value="resend"><label class="check"><input type="checkbox" name="confirm_not_received" value="true" required><span>${o.partner_name} told me they did not receive ${o.kind === "850" ? "it, or these orders in any other file" : "it"}</span></label><button class="danger">Send it again</button></form>
</div></div>`;
    case "sending":
    case "sent":
    case "cancelled":
      return "";
  }
}

export function outboundDetailPage(
  shell: Shell,
  o: OutboundInterchange,
  view: InspectorView | null,
  options?: { partner_status?: PartnerStatus; orders?: { id: string; po_number: string }[] },
): string {
  const refs = options?.orders?.length
    ? o.references.map((ref, i) => {
        const ord = options.orders!.find((x) => x.po_number === ref);
        return html`${i ? ", " : ""}${ord ? orderLink(ord.id, ord.po_number) : ref}`;
      })
    : o.references.join(", ");
  const partnerBlocked = (o.status === "frozen" || o.status === "queued" || o.status === "failed") && options?.partner_status && options.partner_status !== "active";
  return layout(shell, `${documentName(o.kind)} to ${o.partner_name}`, [
    pageHead(`${documentName(o.kind)} to ${o.partner_name}`, html`${outboundStatusMark(o.status)} ${environmentMark(o.environment)} ${refs}`),
    html`<div class="status-block"><p>${(o.may_have_arrived && EXPLAIN_DOUBT[o.status]) || EXPLAIN[o.status]}</p>${o.last_error ? html`<p>${mark("bad", "Last problem")} ${o.last_error}</p>` : ""}${
      partnerBlocked
        ? html`<p>${mark("warn", options!.partner_status === "paused" ? "Supplier paused" : "Supplier not switched on")} ${o.partner_name} must be switched on before files can go out.${canSee(shell, "owner") ? html` <a href="${url`/admin/edi/partners/${o.partner_id}`}">Open supplier settings</a>` : " Ask the owner to switch this supplier on."}</p>`
        : ""
    }${controls(o, canSee(shell, "manager"))}</div>`,
    facts([
      ["Supplier's reply", ackStatusMark(o.ack_status)],
      ["Mode", environmentName(o.environment)],
      ["Created", when(o.created_at)],
      ["Sent", when(o.sent_at, "Not sent")],
      ["Reply received", when(o.acknowledged_at, "Not yet")],
      ["Attempts", o.attempts],
      ["Next attempt", when(o.next_attempt_at, "None planned")],
    ]),
    o.ack_issues.length ? section("What the supplier reported", html`<ul>${o.ack_issues.map((i) => html`<li>${i}</li>`)}</ul>`) : "",
    section("The file", [
      facts([
        ["Name", html`<code>${o.filename}</code>`],
        ["Size", byteSize(o.byte_length)],
        ["Interchange / group no. (ISA13 / GS06)", html`<code>${o.isa13} / ${o.gs06}</code>`],
        ["SHA-256", html`<code class="hash">${o.sha256}</code>`],
      ]),
      view ? html`<p><a href="${url`/admin/edi/files/${o.file_id}/raw`}">Download raw file</a></p>` : "",
    ]),
    section("Inside the file", inspector(view, url`/admin/edi/outbound/${o.id}`), "wire"),
  ]);
}
