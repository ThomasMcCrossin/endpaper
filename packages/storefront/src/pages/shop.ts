import { PROVINCES, type Province } from "@endpaper/domain";
import type { CheckoutValues, Errors, FieldName } from "../form.ts";
import { html, type Renderable, type SafeHtml } from "../html.ts";
import { cartSnapshot, isSpecialOrder, maxQuantity, type PricedLine, type Totals } from "../pricing.ts";
import type { Page } from "./context.ts";
import type { Document } from "./layout.ts";

function lineName(page: Page, line: PricedLine): string {
  return line.kind === "book" ? line.title.title : page.t.giftCardAmount(page.money(line.denomination_cents));
}

function percent(page: Page, tenthsBp: number): string {
  const number = new Intl.NumberFormat(page.locale, { maximumFractionDigits: 3 }).format(tenthsBp / 1000);
  return page.locale === "fr-CA" ? `${number}\u00a0%` : `${number}%`;
}

export function totalsList(page: Page, totals: Totals): SafeHtml {
  const { t } = page;
  const { tax } = totals;
  return html`<dl class="totals">
<dt>${t.subtotal}</dt><dd>${page.money(tax.goods_cents)}</dd>
${tax.shipping_cents > 0 ? html`<dt>${t.shippingCost}</dt><dd>${page.money(tax.shipping_cents)}</dd>` : null}
${totals.rows.map(
    (row) => html`<dt>${t.taxNames[row.kind]} ${percent(page, row.rate_tenths_bp)}${row.rebate ? html`<small>${t.rebateNote(percent(page, row.rebate.full_tenths_bp), percent(page, row.rebate.rebate_tenths_bp))}</small>` : null}</dt><dd>${page.money(row.cents)}</dd>`,
  )}
<dt class="grand">${t.total}</dt><dd class="grand">${page.money(tax.total_cents)}</dd>
</dl>`;
}

function provinceOptions(page: Page, selected: Province): SafeHtml[] {
  return PROVINCES.map(
    (code) => html`<option value="${code}"${code === selected ? html` selected` : null}>${page.t.provinces[code]}</option>`,
  );
}

function fulfilmentRadios(page: Page, selected: "pickup" | "shipping"): SafeHtml {
  const radio = (value: "pickup" | "shipping", label: string) =>
    html`<label class="choice"><input type="radio" id="${value}" name="fulfilment" value="${value}"${value === selected ? html` checked` : null}>${label}</label>`;
  return html`${radio("pickup", page.t.pickup)}${radio("shipping", page.t.shipping)}`;
}

export interface CartView {
  lines: readonly PricedLine[];
  totals: Totals | null;
  notices: readonly string[];
  fulfilment: "pickup" | "shipping";
  province: Province;
}

export function cartPage(page: Page, view: CartView): Document {
  const { t, store } = page;
  const action = page.href("/cart");
  const checkout = new URLSearchParams();
  if (view.fulfilment === "shipping") {
    checkout.set("fulfilment", "shipping");
    checkout.set("province", view.province);
  }
  const query = checkout.size > 0 ? `?${checkout}` : "";

  const estimate = view.fulfilment === "shipping"
    ? html`<input type="hidden" name="fulfilment" value="shipping"><input type="hidden" name="province" value="${view.province}">`
    : null;
  const line = (item: PricedLine) => {
    const name = lineName(page, item);
    const max = item.kind === "book" ? maxQuantity(item.title) : 99;
    return html`<li class="line">
<div class="what">${item.kind === "book" ? html`<a class="tap" href="${page.href(`/books/${item.key}`)}"${item.title.language ? html` lang="${item.title.language}"` : null}>${name}</a>` : html`<span>${name}</span>`}</div>
<form method="post" action="${action}"><input type="hidden" name="action" value="update">${estimate}<input type="hidden" name="item" value="${item.key}">
<label class="field">${t.quantity}<input type="number" name="quantity" value="${item.quantity}" min="0" max="${max}" aria-label="${t.quantityFor(name)}"></label>
<button class="secondary" type="submit" aria-label="${t.updateItem(name)}">${t.update}</button></form>
<form method="post" action="${action}"><input type="hidden" name="action" value="remove">${estimate}<input type="hidden" name="item" value="${item.key}">
<button class="secondary" type="submit" aria-label="${t.removeItem(name)}">${t.remove}</button></form>
<p class="price">${page.money(item.amount_cents)}</p></li>`;
  };

  return {
    title: `${t.cart} — ${store.name}`,
    description: page.text(store.description),
    noindex: true,
    path: "/cart",
    switchPath: `/cart${query}`,
    body: html`<h1>${t.cart}</h1>
${view.notices.map((notice) => html`<p class="notice" role="status">${notice}</p>`)}
${view.totals === null ? html`<p>${t.emptyCart}</p><p><a class="tap" href="${page.href("/search")}">${t.seeAll}</a></p>` : html`<div class="columns">
<div class="primary stack"><ul class="lines">${view.lines.map(line)}</ul></div>
<div class="aside stack">
${store.features.shipping ? html`<form class="flow" method="get" action="${action}">
<fieldset><legend>${t.delivery}</legend>${fulfilmentRadios(page, view.fulfilment)}
<label class="field address">${t.province}<select name="province">${provinceOptions(page, view.province)}</select></label></fieldset>
<button class="secondary start" type="submit">${t.updateEstimate}</button></form>` : null}
<section class="flow" aria-labelledby="summary"><h2 id="summary">${t.summary}</h2>${totalsList(page, view.totals)}
<a class="button" href="${page.href(`/checkout${query}`)}">${t.goToCheckout}</a></section>
</div></div>`}`,
  };
}

export interface CheckoutView {
  values: CheckoutValues;
  errors: Errors;
  totals: Totals;
  lines: readonly PricedLine[];
  idempotency_key: string;
  notices: readonly string[];
}

export function checkoutPage(page: Page, view: CheckoutView): Document {
  const { t, store } = page;
  const { values, errors } = view;
  const errorFields = Object.keys(errors) as FieldName[];

  const describe = (name: FieldName): Renderable =>
    errors[name] ? html` aria-invalid="true" aria-describedby="${name}-error"` : null;
  const message = (name: FieldName): Renderable => {
    const key = errors[name];
    return key ? html`<span class="error" id="${name}-error">${t[key]}</span>` : null;
  };
  const input = (name: FieldName, label: string, type: string, autocomplete: string, required: boolean) =>
    html`<div class="field"><label for="${name}">${label}</label>
<input id="${name}" name="${name}" type="${type}" autocomplete="${autocomplete}" value="${values[name]}"${required ? html` required` : null}${describe(name)}>${message(name)}</div>`;

  const baseTitle = `${t.checkout} — ${store.name}`;
  return {
    title: errorFields.length > 0 ? t.titleWithError(baseTitle) : baseTitle,
    description: page.text(store.description),
    noindex: true,
    path: "/checkout",
    switchPath:
      values.fulfilment === "shipping" ? `/checkout?fulfilment=shipping&province=${values.province}` : "/checkout",
    body: html`<h1>${t.checkout}</h1>
${errorFields.length > 0 ? html`<div class="errors" role="alert" aria-labelledby="error-heading" tabindex="-1" autofocus><h2 id="error-heading">${t.errorHeading}</h2><ul>${errorFields.map(
      (name) => html`<li><a href="#${name}">${t[errors[name]!]}</a></li>`,
    )}</ul></div>` : null}
${view.notices.map((notice) => html`<p class="notice" role="alert">${notice}</p>`)}
${store.features.shipping ? null : html`<p class="prose">${t.pickupUnpaid}</p>`}
<div class="columns summary-first">
<form class="primary stack" method="post" action="${page.href("/checkout")}" novalidate>
<input type="hidden" name="key" value="${view.idempotency_key}">
<input type="hidden" name="cart" value="${cartSnapshot(view.lines)}">
<input type="hidden" name="total" value="${view.totals.tax.total_cents}">
<fieldset><legend>${t.yourDetails}</legend>
${input("name", t.name, "text", "name", true)}
${input("email", t.email, "email", "email", true)}
${input("phone", t.phone, "tel", "tel", false)}
</fieldset>
${store.features.shipping ? html`<fieldset><legend>${t.delivery}</legend>${fulfilmentRadios(page, values.fulfilment)}</fieldset>
<fieldset class="address"><legend>${t.address}</legend>
${input("street", t.street, "text", "street-address", false)}
${input("city", t.city, "text", "address-level2", false)}
<div class="field"><label for="province">${t.province}</label>
<select id="province" name="province" autocomplete="address-level1"${describe("province")}>${provinceOptions(page, values.province)}</select>${message("province")}</div>
${input("postal_code", t.postalCode, "text", "postal-code", false)}
</fieldset>
` : null}
<div class="actions"><button type="submit" name="intent" value="order">${t.placeOrder}</button>
${store.features.shipping ? html`<button class="secondary" type="submit" name="intent" value="update" formnovalidate>${t.updateEstimate}</button>` : null}</div>
</form>
<section class="aside flow" aria-labelledby="summary"><h2 id="summary">${t.summary}</h2>
<ul class="lines">${view.lines.map(
      (line) => html`<li class="line"><span class="what">${line.quantity} × ${line.kind === "book" && line.title.language ? html`<span lang="${line.title.language}">${line.title.title}</span>` : lineName(page, line)}${isSpecialOrder(line) ? html` <small>${t.specialOrder}</small>` : null}</span><span class="price">${page.money(line.amount_cents)}</span></li>`,
    )}</ul>
${totalsList(page, view.totals)}</section>
</div>`,
  };
}

export function paymentPage(page: Page, url: string): Document {
  const { t, store } = page;
  return {
    title: `${t.payHeading} — ${store.name}`,
    description: t.payText,
    noindex: true,
    body: html`<div class="flow prose"><h1>${t.payHeading}</h1><p>${t.payText}</p><p><a class="button" href="${url}" rel="noreferrer">${t.payLink}</a></p></div>`,
  };
}

/** `earlier`: this order was already in, so what the shopper sent this time was not added. */
export function receivedPage(page: Page, reference: string | null, earlier: boolean): Document {
  const { t, store } = page;
  return {
    title: `${t.receivedHeading} — ${store.name}`,
    description: earlier ? t.placedEarlier : t.receivedText,
    noindex: true,
    path: "/order-received",
    switchPath: reference ? `/order-received?ref=${encodeURIComponent(reference)}${earlier ? "&earlier=1" : ""}` : "/order-received",
    body: html`<div class="flow prose"><h1>${t.receivedHeading}</h1><p>${earlier ? t.placedEarlier : t.receivedText}</p>
${store.features.shipping ? null : html`<p>${t.pickupUnpaid}</p>`}
${reference ? html`<p>${t.reference}${t.colon}<strong>${reference}</strong></p>` : null}
<p><a class="tap" href="${page.href("/")}">${t.home}</a></p></div>`,
  };
}
