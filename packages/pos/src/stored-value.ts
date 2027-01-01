// Pure stored-value rules (gift cards and store credit): unguessable codes, provincial small-balance
// cash-out rules, bilingual card slips, and online-only client transport.
import { fmtCad, type MoneyLocale, type Province } from "@endpaper/domain";
import type { Cart, SaleDocument, StoreProfile, StoredValueTender } from "./sale.ts";

export const STORED_VALUE_KIND = ["gift_card", "store_credit"] as const;
export type StoredValueKind = (typeof STORED_VALUE_KIND)[number];

export const STORED_VALUE_STATUS = ["active", "replaced"] as const;
export type StoredValueStatus = (typeof STORED_VALUE_STATUS)[number];

export const STORED_VALUE_ENTRY_TYPES = [
  "issue",
  "top_up",
  "redeem",
  "refund_credit",
  "refund_clawback",
  "adjustment",
  "replacement_out",
  "replacement_in",
  "cash_out",
  "import",
] as const;
export type StoredValueEntryType = (typeof STORED_VALUE_ENTRY_TYPES)[number];

export const MAX_STORED_VALUE_REASON = 500;
export const MAX_STORED_VALUE_CENTS = 10_000_000;
export const OFFLINE_STORED_VALUE_MESSAGE =
  "Gift cards and store credit need a connection to the server. Reconnect and try again.";

// Crockford Base32: 32 unambiguous symbols, 16 characters = 80 bits of entropy.
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 16;

/**
 * Generates an unguessable 16-character Crockford Base32 gift card code (80 bits of entropy),
 * formatted in 4-character groups: `XXXX-XXXX-XXXX-XXXX`.
 */
export function generateCardCode(randomBytes?: Uint8Array): string {
  const bytes = randomBytes ?? crypto.getRandomValues(new Uint8Array(10));
  if (bytes.length < 10) throw new RangeError("Need at least 10 random bytes (80 bits) for a card code.");
  let bits = 0n;
  for (let i = 0; i < 10; i += 1) bits = (bits << 8n) | BigInt(bytes[i]!);
  const chars: string[] = [];
  for (let i = CODE_LENGTH - 1; i >= 0; i -= 1) {
    const index = Number((bits >> BigInt(i * 5)) & 31n);
    chars.push(CODE_ALPHABET[index]!);
  }
  return formatCardCode(chars.join(""));
}

/** Strips spaces/hyphens, uppercases, and maps Crockford look-alike letters (I/L -> 1, O -> 0). */
export function normalizeCardCode(input: string): string | null {
  const cleaned = input.trim().toUpperCase().replace(/[\s-]+/g, "")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
  if (cleaned.length !== CODE_LENGTH) return null;
  for (let i = 0; i < cleaned.length; i += 1) {
    if (!CODE_ALPHABET.includes(cleaned[i]!)) return null;
  }
  return cleaned;
}

export function isValidCardCode(input: string): boolean {
  return normalizeCardCode(input) !== null;
}

export function formatCardCode(normalized: string): string {
  return `${normalized.slice(0, 4)}-${normalized.slice(4, 8)}-${normalized.slice(8, 12)}-${normalized.slice(12, 16)}`;
}

export function codeLast4(codeOrNormalized: string): string {
  const norm = normalizeCardCode(codeOrNormalized);
  if (!norm) throw new RangeError("Not a valid card code.");
  return norm.slice(-4);
}

/** Masked gift card label safe for lists, logs, errors and receipts (never contains the full code). */
export function maskCardCode(last4: string): string {
  return `••••-${last4}`;
}

/**
 * Statutory maximum remaining gift-card balance (in cents) that a merchant must refund in cash
 * upon customer request.
 *
 * Confirmed from official provincial legislation:
 * - QC: 500 cents ($5.00) under Quebec Consumer Protection Act (CQLR c P-40.1, s. 187.5) and
 *   Regulation respecting the application of the Consumer Protection Act (CQLR c P-40.1, r. 3, s. 79.5).
 * - Other Canadian provinces and territories: 0 (no statutory small-balance cash-out requirement).
 */
export function smallBalanceCashOutLimitCents(province: Province): number {
  return province === "QC" ? 500 : 0;
}

/** True when a cart issues, tops up, or spends stored value and therefore must be completed online. */
export function cartRequiresOnline(cart: Pick<Cart, "lines" | "stored_value_tenders">): boolean {
  return (cart.stored_value_tenders?.length ?? 0) > 0 || cart.lines.some((line) => line.stored_value !== undefined);
}

/** Total cents paid by stored-value tenders on a sale. */
export function saleStoredValuePaid(sale: Pick<SaleDocument, "tenders">): number {
  let total = 0;
  for (const tender of sale.tenders) {
    if (tender.kind === "stored_value") total += tender.amount_cents;
  }
  return total;
}

/** Total cents of gift cards issued or topped up on a sale. */
export function saleStoredValueIssued(sale: Pick<SaleDocument, "lines">): number {
  let total = 0;
  for (const line of sale.lines) {
    if (line.stored_value) total += line.net_cents;
  }
  return total;
}

// --- Shared wire models ------------------------------------------------------------------------

export interface StoredValueAccount {
  id: string;
  account_number: string;
  kind: StoredValueKind;
  status: StoredValueStatus;
  customer_id: string | null;
  customer_name: string | null;
  /** Last 4 characters for a gift card; null for store credit. Never the full code. */
  code_last4: string | null;
  balance_cents: number;
  replaced_by: string | null;
  replaces_id: string | null;
  restore_flagged: boolean;
  created_at: string;
  updated_at: string;
}

export interface StoredValueLedgerEntry {
  id: string;
  seq: number;
  command_id: string;
  account_id: string;
  account_number: string;
  kind: StoredValueKind;
  entry_type: StoredValueEntryType;
  delta_cents: number;
  balance_after_cents: number;
  business_date: string;
  created_at: string;
  actor_id: string | null;
  actor_name: string | null;
  reason: string;
  sale_id: string | null;
  refund_id: string | null;
  register_id: string | null;
  related_account_id: string | null;
  flagged: boolean;
  cash_paid_cents: number | null;
  cash_rounding_cents: number | null;
  /** Present when the entry needed approval: who gave it. */
  approved_by?: { id: string; name: string };
}

export interface StoredValueAccountDetail extends StoredValueAccount {
  entries: StoredValueLedgerEntry[];
}

export interface GiftCardSlipData {
  line_id?: string;
  account_id: string;
  account_number: string;
  /** Full code: shown ONLY on the card's own slip at issuance or replacement; omitted on replays. */
  code?: string;
  code_last4: string;
  balance_cents: number;
}

export interface StoredValueRevivedAccount {
  account_id: string;
  account_number: string;
  kind: StoredValueKind;
  balance_before_restore_cents: number;
  balance_after_restore_cents: number;
  revived_cents: number;
  replaced_before_restore: boolean;
}

export interface StoredValueMissingAccount {
  account_id: string;
  account_number: string;
  kind: StoredValueKind;
  balance_before_restore_cents: number;
}

export interface StoredValueRestoreWarning {
  restored_at: string;
  backup_sha256: string;
  message: string;
  revived_accounts: StoredValueRevivedAccount[];
  missing_accounts: StoredValueMissingAccount[];
  total_revived_cents: number;
  total_missing_cents: number;
}

export interface StoredValueSummary {
  gift_cards: { active_count: number; open_count: number; balance_cents: number };
  store_credit: { active_count: number; open_count: number; balance_cents: number };
  total_owed_cents: number;
  flagged_count: number;
  restore_flagged_count: number;
  restore_warning: StoredValueRestoreWarning | null;
}

export interface CustomerSummary {
  source_id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  card_code: string | null;
  store_credit_account_id: string | null;
  store_credit_cents: number;
}

/** Builds a `StoredValueTender` from an active looked-up account, spend amount (exact cents), and optional gift-card lookup token. */
export function makeStoredValueTender(
  account: StoredValueAccount,
  amount_cents: number,
  code_token?: string,
): StoredValueTender {
  if (account.status !== "active") throw new RangeError("This gift card has been replaced and cannot be spent.");
  if (account.restore_flagged) {
    throw new RangeError("This balance was flagged after a backup restore and needs a manager to check it.");
  }
  if (!Number.isSafeInteger(amount_cents) || amount_cents <= 0) {
    throw new RangeError("Amount must be a positive number of cents.");
  }
  if (amount_cents > account.balance_cents) {
    throw new RangeError("Amount exceeds the available balance.");
  }
  return {
    kind: "stored_value",
    account_id: account.id,
    account_number: account.account_number,
    stored_value_kind: account.kind,
    code_last4: account.code_last4,
    customer_name: account.customer_name,
    amount_cents,
    ...(code_token ? { code_token } : {}),
  };
}

// --- Gift card slip (bilingual EN/FR, 80 mm) ---------------------------------------------------
// The ONLY printed surface that carries a full gift card code.

const SLIP_WORDS = {
  "en-CA": {
    title: "Gift Card",
    number: "Card",
    code: "Code",
    balance: "Balance",
    terms: "No expiry date. No fees.",
    quebecCashOut: "Balances of $5.00 or less may be refunded in cash upon request.",
  },
  "fr-CA": {
    title: "Carte-cadeau",
    number: "Carte",
    code: "Code",
    balance: "Solde",
    terms: "Aucune date d’expiration. Aucuns frais.",
    quebecCashOut: "Un solde de 5,00 $ ou moins peut être remboursé en argent sur demande.",
  },
} as const;

export interface GiftCardSlip {
  locale: MoneyLocale;
  header: string[];
  title: string;
  number: string;
  date: string;
  code_label: string;
  code: string;
  balance_label: string;
  balance: string;
  terms: string;
  cash_out_notice: string | null;
}

export function giftCardSlipModel(
  slip: Required<Pick<GiftCardSlipData, "account_number" | "code" | "balance_cents">>,
  store: Pick<StoreProfile, "name" | "address" | "province" | "time_zone">,
  issuedAt: Date | string,
  locale: MoneyLocale = store.province === "QC" ? "fr-CA" : "en-CA",
): GiftCardSlip {
  const words = SLIP_WORDS[locale];
  const date = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: store.time_zone,
  }).format(typeof issuedAt === "string" ? new Date(issuedAt) : issuedAt);
  return {
    locale,
    header: [store.name, ...store.address],
    title: words.title,
    number: `${words.number} ${slip.account_number}`,
    date,
    code_label: words.code,
    code: slip.code,
    balance_label: words.balance,
    balance: fmtCad(slip.balance_cents, locale),
    terms: words.terms,
    cash_out_notice: smallBalanceCashOutLimitCents(store.province) > 0 ? words.quebecCashOut : null,
  };
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function giftCardSlipHtml(slip: GiftCardSlip): string {
  return [
    `<div class="receipt receipt-gift-card" lang="${escapeHtml(slip.locale)}">`,
    `<header>${slip.header.map((l) => `<div>${escapeHtml(l)}</div>`).join("")}</header>`,
    `<div><strong>${escapeHtml(slip.title)}</strong></div>`,
    `<div>${escapeHtml(slip.number)}</div>`,
    `<div>${escapeHtml(slip.date)}</div><hr>`,
    `<div class="r-row"><span>${escapeHtml(slip.code_label)}</span><strong>${escapeHtml(slip.code)}</strong></div>`,
    `<div class="r-row r-total"><span>${escapeHtml(slip.balance_label)}</span><span>${escapeHtml(slip.balance)}</span></div>`,
    `<hr><p>${escapeHtml(slip.terms)}</p>`,
    slip.cash_out_notice ? `<p>${escapeHtml(slip.cash_out_notice)}</p>` : "",
    "</div>",
  ].join("");
}

// --- Online-only till client -------------------------------------------------------------------

export type StoredValueLookupOutcome =
  | { kind: "found"; account: StoredValueAccount; code_token?: string }
  | { kind: "not_found"; message: string }
  | { kind: "rate_limited"; retry_after_seconds: number | null; message: string }
  | { kind: "conflict"; code: string; message: string }
  | { kind: "offline"; message: string }
  | { kind: "sign_in"; message: string }
  | { kind: "error"; message: string };

export type StoredValueSaleSubmitOutcome =
  | { kind: "accepted"; sale_id: string; issued_cards: GiftCardSlipData[] }
  | { kind: "already_accepted"; sale_id: string; issued_cards: GiftCardSlipData[] }
  | { kind: "offline"; retry_same_id: boolean; message: string }
  | { kind: "sign_in"; message: string }
  | { kind: "conflict"; code: string; message: string }
  | { kind: "rejected"; code: string; message: string }
  | { kind: "error"; retry_same_id: boolean; message: string };

export interface StoredValueClientOptions {
  fetch?: typeof fetch;
  online?: () => boolean;
  baseUrl?: string;
  timeoutMs?: number;
}

export interface StoredValueClient {
  lookupCard(code: string): Promise<StoredValueLookupOutcome>;
  lookupCustomerCredit(customerId: string): Promise<StoredValueLookupOutcome>;
  submitOnlineSale(sale: SaleDocument): Promise<StoredValueSaleSubmitOutcome>;
}

const defaultOnline = (): boolean =>
  typeof navigator === "undefined" ? true : (navigator as { onLine?: boolean }).onLine !== false;

/**
 * Online-only client for stored-value lookups and sales that spend or issue stored value.
 * Never queues stored-value sales offline, because only the server knows the current balance
 * and mints gift card codes.
 */
export function createStoredValueClient(options: StoredValueClientOptions = {}): StoredValueClient {
  const send = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const isOnline = options.online ?? defaultOnline;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const base = (options.baseUrl ?? "/api/pos").replace(/\/$/, "");

  async function lookup(body: Record<string, unknown>): Promise<StoredValueLookupOutcome> {
    if (!isOnline()) return { kind: "offline", message: OFFLINE_STORED_VALUE_MESSAGE };
    let response: Response;
    let reply: Record<string, unknown> = {};
    try {
      response = await send(`${base}/stored-value/lookup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const parsed: unknown = await response.json().catch(() => null);
      if (typeof parsed === "object" && parsed !== null) reply = parsed as Record<string, unknown>;
    } catch {
      return { kind: "offline", message: OFFLINE_STORED_VALUE_MESSAGE };
    }
    const { status } = response;
    if ((response.type as string) === "opaqueredirect" || (status >= 300 && status < 400) || status === 401 || status === 403) {
      return { kind: "sign_in", message: "Sign in to look up gift cards and store credit." };
    }
    const said = typeof reply.message === "string" ? reply.message : `The server answered ${status}.`;
    const code = typeof reply.error === "string" ? reply.error : `http_${status}`;
    if (status === 200 && typeof reply.account === "object" && reply.account !== null) {
      return {
        kind: "found",
        account: reply.account as StoredValueAccount,
        ...(typeof reply.code_token === "string" ? { code_token: reply.code_token } : {}),
      };
    }
    if (status === 404) return { kind: "not_found", message: said };
    if (status === 429) {
      const raw = response.headers.get("retry-after");
      const retry = raw && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : null;
      return { kind: "rate_limited", retry_after_seconds: retry, message: said };
    }
    if (status === 409) return { kind: "conflict", code, message: said };
    return { kind: "error", message: said };
  }

  return {
    lookupCard(code) {
      return lookup({ code });
    },
    lookupCustomerCredit(customerId) {
      return lookup({ customer_id: customerId });
    },
    async submitOnlineSale(sale) {
      if (!isOnline()) {
        return { kind: "offline", retry_same_id: true, message: OFFLINE_STORED_VALUE_MESSAGE };
      }
      let response: Response;
      let reply: Record<string, unknown> = {};
      try {
        response = await send(`${base}/sales`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": sale.sale_id,
          },
          body: JSON.stringify(sale),
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
        const parsed: unknown = await response.json().catch(() => null);
        if (typeof parsed === "object" && parsed !== null) reply = parsed as Record<string, unknown>;
      } catch {
        return {
          kind: "offline",
          retry_same_id: true,
          message:
            "The server could not be reached. Retry with the same sale ID once connected so the balance is not charged twice.",
        };
      }
      const { status } = response;
      if ((response.type as string) === "opaqueredirect" || (status >= 300 && status < 400) || status === 401 || status === 403) {
        return { kind: "sign_in", message: "Sign in to complete this sale." };
      }
      const said = typeof reply.message === "string" ? reply.message : `The server answered ${status}.`;
      const code = typeof reply.error === "string" ? reply.error : `http_${status}`;
      if (status >= 200 && status < 300 && reply.sale_id === sale.sale_id) {
        const cards = Array.isArray(reply.issued_cards) ? (reply.issued_cards as GiftCardSlipData[]) : [];
        if (reply.status === "accepted") return { kind: "accepted", sale_id: sale.sale_id, issued_cards: cards };
        if (reply.status === "already_accepted") {
          return { kind: "already_accepted", sale_id: sale.sale_id, issued_cards: cards };
        }
      }
      if (status === 409) return { kind: "conflict", code, message: said };
      if (status === 408 || status === 425 || status === 429) return { kind: "error", retry_same_id: true, message: said };
      if (status >= 400 && status < 500) return { kind: "rejected", code, message: said };
      return { kind: "error", retry_same_id: true, message: said };
    },
  };
}
