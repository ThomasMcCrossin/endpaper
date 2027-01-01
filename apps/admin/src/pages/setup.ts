import { html, raw, url, type SafeHtml } from "../html.ts";
import { money } from "../format.ts";
import { SETUP_STEPS, type ProviderChoice, type ProviderField, type ProviderOption, type SetupState, type SetupStep, type TaxPreview } from "../models.ts";
import {
  checkbox, emptyState, fieldId, formBlock, layout, linkButton, mark, pageHead, radios, selectField, table, textField, type FormState, type Shell,
} from "../ui.ts";

const PROVINCES: [string, string][] = [
  ["AB", "Alberta"], ["BC", "British Columbia"], ["MB", "Manitoba"], ["NB", "New Brunswick"], ["NL", "Newfoundland and Labrador"], ["NS", "Nova Scotia"],
  ["NT", "Northwest Territories"], ["NU", "Nunavut"], ["ON", "Ontario"], ["PE", "Prince Edward Island"], ["QC", "Quebec"], ["SK", "Saskatchewan"], ["YT", "Yukon"],
];
const TIMEZONES: [string, string][] = [
  ["America/St_Johns", "Newfoundland"], ["America/Halifax", "Atlantic"], ["America/Toronto", "Eastern"], ["America/Winnipeg", "Central"],
  ["America/Regina", "Saskatchewan"], ["America/Edmonton", "Mountain"], ["America/Whitehorse", "Yukon"], ["America/Vancouver", "Pacific"],
];

const INTRO: Record<SetupStep, string> = {
  profile: "Who your store is. Suppliers know you by your SAN.",
  tax: "The sales tax your till and website will charge.",
  brand: "How your online store introduces itself.",
  catalogue: "Where your book list comes from.",
  providers: "The services that take payments, send email and ship parcels. Practice versions let you try everything without an account.",
  suppliers: "The distributors you order from.",
  accounting: "Whether sales and purchases are exported to your bookkeeping.",
  pins: "How the till knows who is selling.",
  publish: "Check everything, then open your online store.",
};

/** Service kinds with a working adapter. Whoever ships or overrides one adds it here. */
export const CONNECTED_PROVIDERS = new Set(["mock", "resend", "postmark"]);

type TaxExample = TaxPreview["merchandise"];

function exampleTable(caption: string, book: TaxExample, merchandise: TaxExample): SafeHtml {
  const rows = [
    { name: "A printed book", item: book },
    { name: "Other goods (cards, gifts)", item: merchandise },
  ];
  return table(caption, [{ label: "Example" }, { label: "Price", numeric: true }, { label: "Taxes" }, { label: "Tax charged", numeric: true }], rows.map(({ name, item }) => ({
    cells: [name, money(item.price_cents), item.components.length ? html`${item.components.map((c) => html`<span class="tax-part">${c.kind} ${c.rate_percent}% (${c.jurisdiction}): ${money(c.collected_cents)}</span>`)}` : "No tax", money(item.tax_cents)],
  })));
}

/** The same example for a store that collects no GST or HST, nor QST without a number for it. */
function unregistered(item: TaxExample, qst: boolean): TaxExample {
  const components = item.components.filter((c) => c.kind !== "GST" && c.kind !== "HST" && (qst || c.kind !== "QST"));
  return { ...item, components, tax_cents: components.reduce((sum, c) => sum + c.collected_cents, 0) };
}

/** Both cases are shown, so whichever is chosen below, the owner confirms what will be charged. */
function taxTable(preview: TaxPreview, qst: boolean): SafeHtml {
  const { book, merchandise } = preview;
  return html`<h2>What customers in ${preview.province} will pay</h2>
<h3>If your store is registered for GST/HST</h3>
${exampleTable("Tax examples for a registered store", book, merchandise)}
<p>${book.rebate_cents > 0
    ? `Printed books get a rebate: ${money(book.rebate_cents)} of the provincial part on this ${money(book.price_cents)} book is taken off at the till, so the customer does not pay it.`
    : "There is no book rebate to take off here. Books are charged only the taxes listed above."}</p>
<h3>If your store is not registered for GST/HST</h3>
${exampleTable("Tax examples for a store that is not registered", unregistered(book, qst), unregistered(merchandise, qst))}
${preview.province === "QC" && !qst ? html`<p>If you have a QST number without a GST number, enter it below and QST is charged.</p>` : ""}
<p class="muted">Rates as of ${preview.date}. Ask your accountant if anything looks wrong.</p>`;
}

// --- Providers ---------------------------------------------------------------------------------

/** One input per field name, shown for whichever kinds use it, so nothing is posted twice. */
function providerSection(
  form: FormState, group: "payments" | "email" | "shipping", title: string, options: ProviderOption[], saved: ProviderChoice | undefined, keys: boolean,
): SafeHtml {
  const connected = (o: ProviderOption) => CONNECTED_PROVIDERS.has(o.kind);
  // A store's saved choice stays selectable, so the step can be saved without changing it.
  const usable = (o: ProviderOption) => o.kind === saved?.kind || (connected(o) && (keys || o.kind === "mock"));
  const kept = options.find((o) => o.kind === saved?.kind && !connected(o) && saved.has_credential);
  // Its key boxes are not on the page, so an error on one has to be explained here.
  const refused = kept?.fields.some((f) => f.secret && form.errors[`${group}.${f.name}`]);
  const chosen = form.values[`${group}.kind`] ?? saved?.kind ?? "mock";
  const fields = new Map<string, { field: ProviderField; kinds: number[]; choices: Set<string> }>();
  options.forEach((option, i) => {
    if (!usable(option)) return;
    for (const field of option.fields) {
      if (field.secret && !connected(option)) continue;
      const entry = fields.get(field.name) ?? { field, kinds: [], choices: new Set<string>() };
      entry.kinds.push(i);
      field.options?.forEach((c) => entry.choices.add(c));
      fields.set(field.name, entry);
    }
  });
  const name = `${group}.kind`;
  const id = fieldId(name);
  const describedBy = [form.errors[name] ? `${id}-error` : "", kept ? `${id}-hint` : "", refused ? `${id}-refused-error` : ""].filter(Boolean).join(" ");
  const invalid = Boolean(form.errors[name] || refused);
  return html`<fieldset class="provider" id="${id}" tabindex="-1"${describedBy ? html` aria-describedby="${describedBy}"` : ""}${invalid ? raw(' aria-invalid="true"') : ""}><legend>${title}</legend>${form.errors[name] ? html`<p class="field-error" id="${id}-error">${form.errors[name]}</p>` : ""}
<div class="kinds">${options.map(
    (o, i) => html`<label class="check"><input type="radio" class="k${i}" name="${name}" value="${o.kind}"${o.kind === chosen ? raw(" checked") : ""}${usable(o) ? "" : raw(" disabled")}><span>${o.label}${connected(o) ? "" : html`<small>Not connected yet</small>`}</span></label>`,
  )}</div>
${kept ? html`<p class="hint" id="${id}-hint">The keys you saved for ${kept.label} are kept while it stays selected.</p>` : ""}
${refused ? html`<p class="field-error" id="${id}-refused-error">The keys saved for ${kept!.label} are no longer accepted. Choose the practice service instead.</p>` : ""}
${[...fields].map(([key, { field, kinds, choices }]) => {
    const fieldName = `${group}.${key}`;
    const label = field.required ? field.label : `${field.label} (optional)`;
    // A stored key belongs to the service it was entered for.
    const stored = field.secret && saved?.has_credential ? options.find((o, i) => o.kind === saved.kind && kinds.includes(i)) : undefined;
    const input = choices.size
      ? selectField(form, fieldName, label, [...choices].map((c): [string, string] => [c, c]), { value: saved?.settings[key] ?? "" })
      : textField(form, fieldName, label, {
          type: field.secret ? "password" : "text",
          value: saved?.settings[key] ?? "",
          hint: field.secret ? (stored ? `One is stored for ${stored.label}. Leave blank to keep it.` : "Stored encrypted. It is never shown again.") : undefined,
        });
    return html`<div class="pf ${kinds.map((i) => `for-k${i}`).join(" ")}">${input}</div>`;
  })}</fieldset>`;
}

// --- Steps -------------------------------------------------------------------------------------

function stepBody(state: SetupState, step: SetupStep, form: FormState): SafeHtml | SafeHtml[] {
  switch (step) {
    case "profile": {
      const p = state.profile;
      return [
        textField(form, "store_name", "Store name", { value: p?.store_name ?? "", required: true }),
        textField(form, "legal_name", "Legal business name", { value: p?.legal_name ?? "", hint: "As it appears on your tax registration.", required: true }),
        textField(form, "san", "SAN", { value: p?.san ?? "", hint: "Your seven-character Standard Address Number. Book suppliers use it to identify your store.", required: true }),
        textField(form, "mailbox_id", "EDI mailbox ID", { value: p?.mailbox_id ?? "", hint: "Usually S followed by your SAN." }),
        selectField(form, "province", "Province or territory", [["", "Choose one"], ...PROVINCES], { value: p?.province ?? "", hint: "Sets which sales tax you charge." }),
        selectField(form, "timezone", "Time zone", TIMEZONES.concat(p && !TIMEZONES.some(([z]) => z === p.timezone) ? [[p.timezone, p.timezone]] : []), { value: p?.timezone ?? "America/Toronto" }),
        textField(form, "street", "Street address (optional)", { value: p?.street ?? "", hint: "Printed on receipts and shown in your online store." }),
        textField(form, "city", "City or town (optional)", { value: p?.city ?? "" }),
        textField(form, "postal_code", "Postal code (optional)", { value: p?.postal_code ?? "", wrap: "short" }),
        textField(form, "phone", "Phone (optional)", { value: p?.phone ?? "", type: "tel" }),
        textField(form, "contact_email", "Contact email", { value: p?.contact_email ?? "", type: "email", autocomplete: "email", required: true }),
      ];
    }
    case "tax": {
      const t = state.tax;
      return [
        state.tax_preview ? taxTable(state.tax_preview, !!t?.provincial_tax_number) : emptyState("No rates to show yet.", html`<a href="/admin/setup/profile">Save your store profile first</a>, then the rates for your province appear here.`),
        radios(form, "gst_hst_registered", "GST/HST registration", [
          ["true", "Registered for GST/HST"],
          ["false", "Not registered: charge no GST or HST"],
        ], t?.gst_hst_registered === false ? "false" : t?.gst_hst_number ? "true" : ""),
        textField(form, "gst_hst_number", "GST/HST number", { value: t?.gst_hst_number ?? "", hint: "Needed if you are registered. Leave it empty if you are not." }),
        textField(form, "provincial_tax_number", "Provincial tax number", { value: t?.provincial_tax_number ?? "", hint: state.profile?.province === "QC" ? "Your QST number. Without a GST number, QST is charged only while there is one here." : "Only if your province has its own sales tax registration." }),
        html`<div class="field">${checkbox(
          "confirmed",
          "I have checked these taxes and they are right for my store",
          form.values.confirmed === "true" || (!Object.keys(form.values).length && !!t),
          "true",
          html` id="${fieldId("confirmed")}" required${form.errors.confirmed ? raw(' aria-invalid="true" aria-describedby="f-confirmed-error"') : ""}`,
        )}${form.errors.confirmed ? html`<p class="field-error" id="f-confirmed-error">${form.errors.confirmed}</p>` : ""}</div>`,
      ];
    }
    case "brand": {
      const b = state.brand;
      return [
        textField(form, "display_name", "Name shown to customers", { value: b?.display_name ?? state.profile?.store_name ?? "", required: true }),
        textField(form, "tagline", "Short line under the name (optional)", { value: b?.tagline ?? "" }),
        textField(form, "accent", "Accent colour", { value: b?.accent ?? "#2f5d50", type: "color", wrap: "short" }),
      ];
    }
    case "catalogue":
      return radios(form, "source", "Where your book list comes from", [
        ["empty", "Start empty", "Add titles as you order and receive them."],
        ["csv", "Spreadsheet file (CSV)", "Bring a list exported from your old system."],
        ["bookmanager", "Bookmanager export", "Bring your list over from Bookmanager."],
        ["onix", "Publisher feeds (ONIX)", "Load the files publishers and distributors send."],
      ], state.catalogue?.source ?? "empty");
    case "providers": {
      const { providers: saved, provider_options: options, credentials_available: keys } = state;
      const needsKey = [...options.payments, ...options.email, ...options.shipping].some((o) => o.kind !== "mock" && CONNECTED_PROVIDERS.has(o.kind));
      return [
        keys || !needsKey ? html`` : html`<p class="notice">Only practice services can be saved for now. Whoever hosts your store needs to set a credential key before real accounts can be connected.</p>`,
        providerSection(form, "payments", "Taking payments", options.payments, saved?.payments, keys),
        providerSection(form, "email", "Sending email", options.email, saved?.email, keys),
        providerSection(form, "shipping", "Shipping parcels", options.shipping, saved?.shipping, keys),
      ];
    }
    case "suppliers": {
      const fresh = state.directory.filter((d) => !d.partner_id);
      const partnersDescribedBy = form.errors.partners ? "f-partners-hint f-partners-error" : "f-partners-hint";
      const row = (n: number, id: string, name: string, san: string | null, listed: boolean): SafeHtml => {
        const at = (f: string) => `partners.${n}.${f}`;
        const headingId = fieldId(at("heading"));
        return html`<li class="supplier"><input type="hidden" name="${at("distributor_id")}" value="${id}">
${listed
          ? html`<input type="hidden" name="${at("name")}" value="${name}">${checkbox(at("selected"), html`<strong id="${headingId}">${name}</strong>`, form.values[at("selected")] === "true")}`
          : html`${checkbox(at("selected"), html`<strong id="${headingId}">A supplier not listed here</strong>`, form.values[at("selected")] === "true")}`}
<div class="row" role="group" aria-labelledby="${headingId}">${listed ? "" : textField(form, at("name"), "Their name")}${textField(form, at("san"), "Their SAN", { value: san ?? "", hint: listed && !san ? "Not published. Ask the distributor for it." : undefined })}${selectField(form, at("environment"), "Mode", [["sandbox", "Practice"], ["production", "Live"]], { value: "sandbox", wrap: "short" })}</div></li>`;
      };
      return [
        state.partners.length ? html`<p>${mark("ok", "Already added")} ${state.partners.map((p) => p.name).join(", ")}. <a href="/admin/edi/partners">Manage suppliers</a></p>` : html``,
        html`<fieldset id="f-partners" tabindex="-1" aria-describedby="${partnersDescribedBy}"${form.errors.partners ? raw(' aria-invalid="true"') : ""}><legend>Suppliers to add</legend>
<p class="hint" id="f-partners-hint">Tick the ones you order from. Start in practice mode; switch to live once they confirm your SANs.</p>
${form.errors.partners ? html`<p class="field-error" id="f-partners-error">${form.errors.partners}</p>` : ""}
<ul class="suppliers">${fresh.map((d, n) => row(n, d.id, d.name, d.san, true))}${row(fresh.length, "", "", "", false)}</ul></fieldset>`,
      ];
    }
    case "accounting": {
      const a = state.accounting;
      return [
        radios(form, "export", "Bookkeeping export", [
          ["none", "No export", "Keep records here only. You can turn this on later."],
          ["borealbooks", "BorealBooks", "Send sales and purchase entries to your BorealBooks ledger."],
        ], a?.export ?? "none"),
        html`<div class="export-fields">${[
          textField(form, "source_tenant", "Store identifier in BorealBooks", { value: a?.source_tenant ?? "", hint: "Your bookkeeper gives you this." }),
          textField(form, "legal_entity_ref", "Legal entity reference", { value: a?.legal_entity_ref ?? "" }),
          textField(form, "start_date", "Export from this date", { value: a?.start_date ?? "", type: "date" }),
        ]}</div>`,
      ];
    }
    case "pins":
      return [
        html`<p>On a trusted till, each person taps their name. With PINs on, the till asks for that person's PIN when the person changes, not on every sale.</p>`,
        textField(form, "pin", "Your own PIN", {
          type: "password", inputmode: "numeric",
          hint: `6 digits recommended; 4 to 8 are accepted.${state.pins.owner_has_pin ? " Leave blank to keep the one you have." : ""}`,
        }),
        html`<p>Staff who only use the till choose their own PIN the first time they tap their name.</p>`,
        checkbox("pin_to_pick", "Ask for a PIN when the person at the till changes", state.pins.pin_to_pick),
      ];
    case "publish":
      return html``;
  }
}

function publishStep(state: SetupState, form: FormState): SafeHtml {
  const steps = state.steps.filter((s) => s.step !== "publish");
  const missing = steps.filter((s) => s.required && !s.complete);
  // Saved details for a service with no adapter do not make it work.
  const unconnected = Object.values(state.providers ?? {}).some((p) => !CONNECTED_PROVIDERS.has(p.kind));
  const taxDone = steps.some((s) => s.step === "tax" && s.complete);
  return html`<ul class="checklist">${steps.map(
    (s) => html`<li>${s.step === "providers" && unconnected ? mark("warn", "Not connected yet") : s.complete ? mark("ok", "Done") : s.required ? mark("warn", "Still needed") : mark("off", "Skipped")}<a href="${url`/admin/setup/${s.step}`}">${s.title}</a>${s.required ? "" : html`<span class="muted">optional</span>`}</li>`,
  )}</ul>
${state.tax && !taxDone ? html`<p class="banner">Say whether your store is registered for GST/HST. Until then the till will not open and the online store takes no orders.</p>` : ""}
${state.published_at
    ? taxDone ? html`<p>${mark("ok", "Published")} Your online store is open.</p>` : html`<p>${mark("warn", "Closed")} Your online store is closed until the <a href="/admin/setup/tax">Sales tax step</a> is saved.</p>`
    : missing.length
      ? html`<p>Finish the steps marked "Still needed" to publish.</p>`
      : formBlock(form, "/admin/setup/publish", html`<p>Publishing opens your online store to the public.</p><button class="primary">Publish my store</button>`)}`;
}

export function setupPage(shell: Shell, state: SetupState, step: SetupStep, form: FormState): string {
  const index = SETUP_STEPS.indexOf(step);
  const info = state.steps.find((s) => s.step === step);
  const title = info?.title ?? step;
  const previous = SETUP_STEPS[index - 1];
  const next = SETUP_STEPS[index + 1];
  const optional = info ? !info.required : false;

  return layout(shell, title, [
    html`<nav class="steps" aria-label="Setup steps"><p>Step ${index + 1} of ${SETUP_STEPS.length}</p><ol>${state.steps.map(
      (s) => html`<li class="${s.complete ? "done" : ""}"><a href="${url`/admin/setup/${s.step}`}"${s.step === step ? raw(' aria-current="step"') : ""}><span aria-hidden="true">${s.complete ? "✓" : SETUP_STEPS.indexOf(s.step) + 1}</span> ${s.title}${s.complete ? html`<span class="sr"> (done)</span>` : ""}</a></li>`,
    )}</ol></nav>`,
    pageHead(html`${title}${optional ? html` <span class="optional">optional</span>` : ""}`, INTRO[step]),
    step === "publish"
      ? html`${publishStep(state, form)}${previous ? html`<p>${linkButton(url`/admin/setup/${previous}`, "Back")}</p>` : ""}`
      : formBlock(form, url`/admin/setup/${step}`, [
          stepBody(state, step, form),
          html`<div class="actions wizard">${previous ? linkButton(url`/admin/setup/${previous}`, "Back") : ""}<button class="primary">Save and continue</button>${
            optional && next ? html`<a href="${url`/admin/setup/${next}`}">Skip for now</a>` : ""
          }</div>`,
        ], { guard: true, validate: step === "tax", className: step === "suppliers" || step === "tax" ? "form wide" : "form" }),
  ]);
}
