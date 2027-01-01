import { html, raw } from "../html.ts";
import { money } from "../format.ts";
import type { Page, TaxReviewItem } from "../models.ts";
import { emptyState, layout, pageHead, pager, type FormState, type Shell } from "../ui.ts";

const PATH = "/admin/catalogue/tax-review";
const CHOICES: [string, string][] = [["", "Choose one"], ["book", "Book"], ["standard", "Standard rate"], ["zero", "Zero-rated"]];

/** One small form per item, so each is saved on its own. */
export function taxReviewPage(shell: Shell, page: Page<TaxReviewItem>, form: FormState): string {
  const failedItem = form.values.key ? page.items.find((item) => item.key === form.values.key) : undefined;
  const failedId = failedItem ? `f-tax-class-${failedItem.id}` : null;
  const errors = Object.entries(form.errors);
  return layout(shell, "Set sales tax", [
    pageHead("Set sales tax", "The till and online store do not offer these until their tax class is set."),
    form.message || errors.length
      ? html`<div class="error-summary" role="alert" tabindex="-1" data-focus><h2>${form.message ?? "Please fix the following"}</h2>${
          errors.length
            ? html`<ul>${errors.map(([name, text]) =>
                name === "tax_class" && failedId ? html`<li><a href="#${failedId}">${text}</a></li>` : html`<li>${text}</li>`,
              )}</ul>`
            : ""
        }</div>`
      : "",
    page.items.length
      ? page.items.map((item) => {
          const id = `f-tax-class-${item.id}`;
          const title = item.title || "Untitled";
          const mine = form.values.key === item.key;
          const chosen = mine ? form.values.tax_class : "";
          const error = mine ? form.errors.tax_class : undefined;
          const describedBy = error ? `${id}-hint ${id}-error` : `${id}-hint`;
          return html`<form method="post" action="/admin/catalogue/tax-class" class="form">
<input type="hidden" name="key" value="${item.key}">
<div class="field"><label for="${id}">Sales tax for ${title}</label>
<p class="hint" id="${id}-hint">${[item.isbn13 ?? item.sku, item.format, money(item.price_cents)].filter(Boolean).join(" · ")}</p>
<select id="${id}" name="tax_class" aria-describedby="${describedBy}"${error ? raw(' aria-invalid="true"') : ""} required>${CHOICES.map(
            ([value, label]) => html`<option value="${value}"${value === chosen ? raw(" selected") : ""}>${label}</option>`,
          )}</select>${error ? html`<p class="field-error" id="${id}-error">${error}</p>` : ""}</div>
<button>Save<span class="sr"> sales tax for ${title}</span></button>
</form>`;
        })
      : emptyState("Nothing needs a tax class.", "Items appear here when Endpaper cannot tell which sales tax applies."),
    pager(PATH, page.next_cursor),
  ]);
}
