import { html, raw, url, type SafeHtml } from "../html.ts";
import { formatDate, money, plural, when } from "../format.ts";
import type { BooksView, JournalDay, JournalRevision } from "../models.ts";
import {
  action, checkbox, emptyForm, emptyState, facts, fieldId, formBlock, layout, mark, pageHead, section, table, textField, type FormState, type Shell,
} from "../ui.ts";

/** Plain names for the posting roles of the books export contract. */
const ACCOUNTS: Record<string, string> = {
  till_cash: "Cash in the till",
  cash_buyback: "Cash paid for used books",
  processor_clearing: "Card payments on their way to the bank",
  etransfer_bank: "E-transfers on their way to the bank",
  stored_value_redeem: "Store credit and gift cards used",
  stored_value_issue: "Store credit and gift cards issued",
  stored_value_adjustment: "Store credit and gift card corrections",
  promo_bonus: "Bonus credit given away",
  deposit: "Customer deposits held",
  unapplied_payments: "Payments not yet matched to a sale",
  revenue: "Sales",
  tax_component: "Sales tax",
  pos_rebate: "Sales tax rebate at the till",
  rounding: "Rounding",
  used_inventory: "Used book stock",
  trade_in_credit: "Credit given for trade-ins",
  cash_over_short: "Till over or short",
  cash_paid_out: "Cash paid out of the till",
  cash_drop: "Cash moved to the safe or bank",
  due_to_cafe: "Owed to the cafe",
  cafe_paid: "Paid to the cafe",
};

const WEBHOOK_FIELDS = ["url", "secret"];

/** Each form shows only its own errors. */
function splitErrors(form: FormState): { filing: FormState; webhook: FormState } {
  const entries = Object.entries(form.errors);
  const mine = (webhook: boolean) => Object.fromEntries(entries.filter(([name]) => WEBHOOK_FIELDS.includes(name) === webhook));
  const aboutWebhook = entries.some(([name]) => WEBHOOK_FIELDS.includes(name));
  const part = (webhook: boolean): FormState => ({
    values: form.values,
    errors: mine(webhook),
    ...(form.message && webhook === aboutWebhook ? { message: form.message } : {}),
  });
  return { filing: part(false), webhook: part(true) };
}

function summary(day: JournalDay, date: string): SafeHtml {
  const { batch, collected_orders: collected } = day;
  const one = collected.count === 1;
  return html`<p>${day.status === "filed" ? mark("ok", `Filed, revision ${day.revision}`) : mark("wait", "Draft (not filed)")} ${formatDate(date)}</p>
${day.changed_since_filed ? html`<p class="banner">Sales, refunds, cash drawers, gift cards, store credit or store settings changed after this day was filed. What is filed has not changed. Filing again adds a corrected revision.${day.status === "filed" ? html` <a href="${url`/admin/books?date=${date}&draft=1`}">See the day as it is now and file it</a>` : ""}</p>` : ""}
${day.provisional ? html`<p>This day is not over yet, so more sales or refunds may come.</p>` : ""}
${collected.count > 0 ? html`<p>${plural(collected.count, "online order")} (${money(collected.total_cents)}) ${one ? "was" : "were"} collected this day. ${
    one ? "It is paid at the till, so it is already in the till sales. Check that it was rung up." : "They are paid at the till, so they are already in the till sales. Check that they were rung up."
  }</p>` : ""}
${facts([
    ["Sales counted", day.sale_count],
    ["Debits", batch.totals.debits],
    ["Credits", batch.totals.credits],
    ["Balanced", batch.totals.balanced ? mark("ok", "Yes") : mark("bad", "No")],
    ["Time zone", batch.timezone],
    ["Fingerprint", html`<code>${batch.payload_sha256}</code>`],
  ])}`;
}

function entry(day: JournalDay): SafeHtml {
  const { lines, totals } = day.batch;
  if (!lines.length) return html`<p>No sales this day.</p>`;
  return table(
    "Journal entry",
    [{ label: "Account" }, { label: "Note" }, { label: "Debit", numeric: true }, { label: "Credit", numeric: true }],
    [
      ...lines.map((l) => ({
        cells: [`${ACCOUNTS[l.role] ?? l.role}${l.category ? ` (${l.category})` : ""}`, l.memo, l.side === "debit" ? l.amount : "", l.side === "credit" ? l.amount : ""],
      })),
      { cells: [html`<strong>Total</strong>`, "", html`<strong>${totals.debits}</strong>`, html`<strong>${totals.credits}</strong>`] },
    ],
    false, // Stacked on a phone, every line would show an empty debit or credit.
  );
}

function downloads(day: JournalDay, date: string): SafeHtml {
  const shown = day.status === "filed" && day.revision !== null ? url`revision=${day.revision}` : "draft=1";
  const file = `${url`/api/books/journal?date=${date}`}&${shown}`;
  return html`<p class="actions"><a href="${file}">Download as JSON</a> <a href="${`${file}&format=csv`}">Download as CSV</a></p>`;
}

function filingForm(day: JournalDay, date: string, commandId: string, form: FormState): SafeHtml {
  const correction = day.revisions.length > 0;
  return section(correction ? "File a corrected revision" : "File this day", formBlock(form, "/admin/books/journal/file", [
    html`<input type="hidden" name="date" value="${date}"><input type="hidden" name="command_id" value="${commandId}"><input type="hidden" name="draft_sha256" value="${day.batch.payload_sha256}">
<p>Filing saves the entry above. A filed revision never changes. If sales or refunds arrive later, or a cash drawer, gift card or store credit balance changes, file again to add a corrected one.</p>
${day.listed_to_file_again && !day.changed_since_filed ? html`<p>This day is listed to be filed again, but its amounts match what was filed. Filing checks that and takes it off the list.</p>` : ""}`,
    textField(form, "reason", "Reason", correction ? {} : { value: "End of day" }),
    day.provisional
      ? html`${checkbox(
          "confirm_provisional",
          "The day is not over. File it anyway.",
          form.values.confirm_provisional === "true",
          "true",
          html` id="${fieldId("confirm_provisional")}"${form.errors.confirm_provisional ? raw(' aria-invalid="true" aria-describedby="f-confirm_provisional-error"') : ""}`,
        )}${form.errors.confirm_provisional ? html`<p class="field-error" id="f-confirm_provisional-error">${form.errors.confirm_provisional}</p>` : ""}`
      : "",
    html`<p class="actions"><button class="primary">${correction ? "File corrected revision" : "File this day"}</button></p>`,
  ]));
}

function told(revision: JournalRevision): SafeHtml {
  const { notice } = revision;
  if (!notice) return mark("off", "Not told");
  if (notice.status === "sent") return mark("ok", "Sent");
  return html`${mark("bad", "Failed")}${notice.error ? html`<p>${notice.error}</p>` : ""}`;
}

function revisionTable(revisions: JournalRevision[], canNotify: boolean): SafeHtml {
  return section("Filed revisions", table(
    "Filed revisions",
    [{ label: "Revision" }, { label: "Filed" }, { label: "Reason" }, { label: "Fingerprint" }, { label: "BorealBooks told" }],
    revisions.map((r) => ({
      cells: [
        html`<a href="${url`/admin/books?date=${r.business_date}&revision=${r.revision}`}"><span class="sr">Revision </span>${r.revision}</a>`,
        when(r.filed_at),
        r.reason,
        html`<code>${r.payload_sha256.slice(0, 12)}</code>`,
        html`${told(r)}${canNotify && r.notice?.status !== "sent" ? action("/admin/books/journal/notify", html`Send notice again<span class="sr"> for revision ${r.revision}</span>`, { hidden: { date: r.business_date, revision: String(r.revision) } }) : ""}`,
      ],
    })),
  ));
}

function webhookForm(view: BooksView, form: FormState): SafeHtml {
  return section("Tell BorealBooks when a day is filed", formBlock(form, "/admin/books/webhook", [
    html`<input type="hidden" name="date" value="${view.date}">`,
    textField(form, "url", "BorealBooks web address", { type: "url", value: view.webhook_url ?? "", hint: "Leave blank to turn this off." }),
    textField(form, "secret", "Shared secret", { type: "password", hint: "Leave blank to keep the saved one. It is never shown." }),
    html`<p class="actions"><button>Save</button></p>`,
  ]));
}

/** `command_id` makes pressing the filing button twice file once. */
export function booksPage(shell: Shell, view: BooksView, ids: { command_id: string }, form: FormState): string {
  const { day, date } = view;
  const errors = splitErrors(form);
  // Only beside the draft, so nobody files amounts they are not looking at.
  const canFile = day?.status === "draft" && (day.revisions.length === 0 || day.changed_since_filed || day.listed_to_file_again);
  // With no filing form on screen, its errors still have to be said somewhere.
  const stray = canFile ? [] : [errors.filing.message, ...Object.values(errors.filing.errors)].filter(Boolean);
  return layout(shell, "Books", [
    pageHead("Books", "A day's till sales and refunds as one balanced entry for BorealBooks."),
    stray.length ? html`<div class="error-summary" role="alert" tabindex="-1" data-focus>${stray.map((text) => html`<p>${text}</p>`)}</div>` : "",
    html`<form method="get" action="/admin/books" class="form">${textField(emptyForm(), "date", "Day", { type: "date", value: date })}<p class="actions"><button>Show day</button></p></form>`,
    day === null
      ? emptyState(view.problem ?? "There is no journal for this day.", html`<a href="/admin/setup/accounting">Check your bookkeeping setup</a>`)
      : [
          summary(day, date),
          entry(day),
          downloads(day, date),
          canFile ? filingForm(day, date, ids.command_id, errors.filing) : "",
          day.revisions.length ? revisionTable(day.revisions, view.webhook_url !== null) : "",
          webhookForm(view, errors.webhook),
        ],
  ]);
}
