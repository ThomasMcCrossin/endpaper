import { html, type SafeHtml } from "./html.ts";
import type { DocumentType, Environment } from "./models.ts";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatDate(value: string | null): string {
  if (!value) return "Not given";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  const month = match ? MONTHS[Number(match[2]) - 1] : undefined;
  return match && month ? `${Number(match[3])} ${month} ${match[1]}` : value;
}

/** Shown in UTC; the optional script rewrites it in the reader's own time zone. */
export function when(value: string | null, missing = "Never"): SafeHtml {
  if (!value) return html`<span class="muted">${missing}</span>`;
  const clock = /T(\d{2}:\d{2})/.exec(value)?.[1];
  return html`<time datetime="${value}" data-local>${formatDate(value)}${clock ? `, ${clock} UTC` : ""}</time>`;
}

/** Integer cents to text, without floating point. */
export function dollars(cents: number): string {
  const abs = Math.abs(cents);
  const whole = String(Math.trunc(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${cents < 0 ? "-" : ""}${whole}.${String(abs % 100).padStart(2, "0")}`;
}

export const money = (cents: number | null, currency?: string | null): string =>
  cents === null ? "Not stated" : `${cents < 0 ? "-" : ""}$${dollars(Math.abs(cents))}${currency ? ` ${currency}` : ""}`;

export const byteSize = (bytes: number): string => (
  bytes < 1024 ? `${bytes} bytes`
    : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MB`
);

export const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

export const DOCUMENT_NAMES: Record<DocumentType, string> = {
  "850": "Purchase order",
  "855": "Order reply",
  "856": "Shipping notice",
  "810": "Invoice",
  "997": "Receipt",
};

export const documentName = (code: string): string => `${(DOCUMENT_NAMES as Record<string, string>)[code] ?? "Document"} (${code})`;

export const environmentName = (environment: Environment): string => (environment === "production" ? "Live" : "Practice");

export const poLabel = (po: string): string => {
  const trimmed = po.trim();
  return /^PO\b/i.test(trimmed) ? trimmed : `PO ${trimmed}`;
};
