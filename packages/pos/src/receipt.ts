import { fmtCad, type MoneyLocale, type TaxComponentAmount } from "@endpaper/domain";
import type { SaleDocument } from "./sale.ts";

const WORDS = {
  "en-CA": {
    receipt: "Receipt", registration: "GST/HST No.", qstRegistration: "QST No.", subtotal: "Subtotal", discount: "Discount",
    rebate: "Book rebate", total: "Total", rounding: "Cash rounding", cash: "Cash",
    card: "Card", giftCard: "Gift card", storeCredit: "Store credit", approval: "approval", change: "Change", thanks: "Thank you",
    offline: "Offline copy: this sale has not been sent to the server yet.",
    tax: { GST: "GST", HST: "HST", PST: "PST", RST: "RST", QST: "QST" },
  },
  "fr-CA": {
    receipt: "Reçu", registration: "N° TPS/TVH", qstRegistration: "N° TVQ", subtotal: "Sous-total", discount: "Rabais",
    rebate: "Remboursement sur les livres", total: "Total", rounding: "Arrondissement comptant",
    cash: "Comptant", card: "Carte", giftCard: "Carte-cadeau", storeCredit: "Crédit magasin", approval: "autorisation", change: "Monnaie", thanks: "Merci",
    offline: "Copie hors ligne : cette vente n’a pas encore été transmise au serveur.",
    tax: { GST: "TPS", HST: "TVH", PST: "TVP", RST: "TVD", QST: "TVQ" },
  },
} as const;

export interface ReceiptRow {
  label: string;
  amount: string;
}

export interface Receipt {
  locale: MoneyLocale;
  header: string[];
  number: string;
  date: string;
  lines: { title: string; detail: string; amount: string; discount: ReceiptRow | null; note: string }[];
  subtotal: ReceiptRow;
  taxes: ReceiptRow[];
  total: ReceiptRow;
  rounding: ReceiptRow | null;
  tenders: ReceiptRow[];
  change: ReceiptRow;
  offline: string | null;
  thanks: string;
}

function percent(component: TaxComponentAmount, locale: MoneyLocale): string {
  return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 3 }).format(
    component.rate_tenths_bp / 100_000,
  );
}

export function receiptModel(sale: SaleDocument, synced: boolean, locale: MoneyLocale = "en-CA"): Receipt {
  const words = WORDS[locale];
  const money = (cents: number) => fmtCad(cents, locale);
  const row = (label: string, cents: number): ReceiptRow => ({ label, amount: money(cents) });
  const taxes: ReceiptRow[] = [];
  for (const component of sale.totals.tax_components) {
    const name = `${words.tax[component.kind]} ${percent(component, locale)}`;
    taxes.push(row(name, component.gross_cents));
    if (component.rebate_cents !== 0) {
      taxes.push(row(`${words.rebate} (${words.tax[component.kind]})`, -component.rebate_cents));
    }
  }
  const { cash_rounding_cents: rounding } = sale.totals;
  const { province, qst_number } = sale.store;
  const { gst_hst_number } = sale.store;
  const header = [sale.store.name, ...sale.store.address];
  if (gst_hst_number !== null) header.push(`${words.registration} ${gst_hst_number}`);
  // QST is Quebec's own tax, so its number never belongs on another province's receipt.
  if (province === "QC" && qst_number) header.push(`${words.qstRegistration} ${qst_number}`);
  return {
    locale,
    header,
    number: `${words.receipt} ${sale.receipt_number}`,
    date: new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: sale.store.time_zone,
    }).format(new Date(sale.sold_at)),
    lines: sale.lines.map((line) => ({
      title: line.title,
      detail: `${line.quantity} × ${money(line.unit_cents)}`,
      amount: money(line.unit_cents * line.quantity),
      discount:
        line.discount_cents === 0
          ? null
          : row(
              line.discount?.kind === "percent" ? `${words.discount} ${line.discount.percent} %` : words.discount,
              -line.discount_cents,
            ),
      note: line.note,
    })),
    subtotal: row(words.subtotal, sale.totals.subtotal_cents),
    taxes,
    total: row(words.total, sale.totals.total_cents),
    rounding: rounding === 0 ? null : row(words.rounding, rounding),
    tenders: sale.tenders.map((t) => {
      if (t.kind === "cash") return row(words.cash, t.tendered_cents);
      if (t.kind === "stored_value") {
        const label =
          t.stored_value_kind === "gift_card"
            ? `${words.giftCard}${t.code_last4 ? ` (••••-${t.code_last4})` : ""}`
            : `${words.storeCredit}${t.customer_name ? ` (${t.customer_name})` : ""}`;
        return row(label, t.amount_cents);
      }
      return row(`${words.card}, ${words.approval} ${t.approval_ref}`, t.amount_cents);
    }),
    change: row(words.change, sale.change_cents),
    offline: synced ? null : words.offline,
    thanks: words.thanks,
  };
}

const escape = (value: string) =>
  value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function receiptHtml(receipt: Receipt): string {
  const row = (r: ReceiptRow, cls = "") =>
    `<div class="r-row ${cls}"><span>${escape(r.label)}</span><span>${escape(r.amount)}</span></div>`;
  return [
    `<div class="receipt" lang="${escape(receipt.locale)}">`,
    `<header>${receipt.header.map((l) => `<div>${escape(l)}</div>`).join("")}</header>`,
    `<div>${escape(receipt.number)}</div><div>${escape(receipt.date)}</div><hr>`,
    ...receipt.lines.map(
      (line) =>
        `<div>${escape(line.title)}</div>${row({ label: line.detail, amount: line.amount })}` +
        (line.discount ? row(line.discount) : "") +
        (line.note ? `<div>${escape(line.note)}</div>` : ""),
    ),
    "<hr>",
    row(receipt.subtotal),
    ...receipt.taxes.map((t) => row(t)),
    row(receipt.total, "r-total"),
    receipt.rounding ? row(receipt.rounding) : "",
    ...receipt.tenders.map((t) => row(t)),
    row(receipt.change),
    receipt.offline ? `<p class="r-offline">${escape(receipt.offline)}</p>` : "",
    `<p>${escape(receipt.thanks)}</p>`,
    "</div>",
  ].join("");
}
