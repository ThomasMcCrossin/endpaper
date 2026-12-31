import {
  applyRateBp,
  assertCents,
  cashRound,
  cashRoundingDelta,
  computeCartTax,
  type CartTax,
  type Province,
  type TaxClass,
  type TaxKind,
  type TaxComponentAmount,
} from "@endpaper/domain";

export const SALE_SCHEMA = "endpaper.pos_sale/1";
export const MAX_QUANTITY = 999;
/** Keeps every line and total well inside safe integers. */
export const MAX_UNIT_CENTS = 100_000_000;

export interface StoreProfile {
  name: string;
  address: string[];
  /** Null when the store is not registered for GST/HST. */
  gst_hst_number: string | null;
  /** Quebec stores only: printed on receipts beside the GST/HST number. Without either number, no QST is charged. */
  qst_number?: string;
  province: Province;
  /** IANA zone, such as America/Vancouver. */
  time_zone: string;
}

export type Discount = { kind: "percent"; percent: number } | { kind: "cents"; cents: number };

export interface StoredValueSaleLine {
  action: "issue" | "top_up";
  /** Required for `top_up`; omitted on `issue` until the server mints the card. */
  account_id?: string;
  /** Optional display metadata for receipts (masked last 4 only, never the full code). */
  account_number?: string;
  code_last4?: string;
}

export interface LineInput {
  sku: string | null;
  isbn: string | null;
  barcode: string | null;
  title: string;
  unit_cents: number;
  tax_class: TaxClass;
  /** Present when this line sells or tops up a gift card (not revenue, always zero-taxed). */
  stored_value?: StoredValueSaleLine;
}

export interface CartLine extends LineInput {
  id: string;
  quantity: number;
  discount: Discount | null;
  note: string;
}

export type Tender =
  | { kind: "cash"; tendered_cents: number }
  | { kind: "card"; amount_cents: number; approval_ref: string; terminal: "standalone" | "integrated" };

/** Payment from a gift card or customer store credit. Exact cents; online only. Never carries the full card code. */
export interface StoredValueTender {
  kind: "stored_value";
  account_id: string;
  account_number: string;
  stored_value_kind: "gift_card" | "store_credit";
  code_last4: string | null;
  customer_name: string | null;
  amount_cents: number;
  /** Short-lived server token proving the gift card code was verified via lookup (required for gift_card spends). */
  code_token?: string;
}

export type SaleTender = Tender | StoredValueTender;

/** Same values as PaymentCallStatus in @endpaper/contracts. */
export type CardStatus = "succeeded" | "failed" | "pending" | "requires_action" | "unknown";

export interface CardResult {
  status: CardStatus;
  provider_ref?: string;
}

/** An integrated charge whose outcome is not yet final. It blocks completion. */
export interface CardAttempt {
  attempt_id: string;
  amount_cents: number;
  status: "pending" | "requires_action" | "unknown";
}

export interface Cart {
  lines: CartLine[];
  note: string;
  tenders: Tender[];
  /** Online-only stored-value payments applied to this cart. */
  stored_value_tenders?: StoredValueTender[];
  card: CardAttempt | null;
  next_line: number;
}

export function emptyCart(): Cart {
  return { lines: [], note: "", tenders: [], card: null, next_line: 1 };
}

export function isEmptyCart(cart: Cart): boolean {
  return (
    cart.lines.length === 0 &&
    cart.tenders.length === 0 &&
    (cart.stored_value_tenders?.length ?? 0) === 0 &&
    cart.card === null
  );
}

function assertQuantity(quantity: number): number {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
    throw new RangeError(`quantity must be a whole number from 1 to ${MAX_QUANTITY}`);
  }
  return quantity;
}

function assertPrice(cents: number, label: string): number {
  assertCents(cents, label);
  if (cents < 0 || cents > MAX_UNIT_CENTS) throw new RangeError(`${label} is out of range`);
  return cents;
}

export function addItem(cart: Cart, item: LineInput, quantity = 1): Cart {
  assertQuantity(quantity);
  assertPrice(item.unit_cents, "price");
  if (item.stored_value) {
    if (quantity !== 1) throw new RangeError("Gift card lines always have a quantity of 1.");
    if (item.tax_class !== "zero") throw new RangeError("Gift cards carry no sales tax (use tax_class 'zero').");
    if (item.unit_cents < 100) throw new RangeError("Gift card amount must be at least $1.00.");
    if (item.stored_value.action === "top_up" && !item.stored_value.account_id) {
      throw new RangeError("Gift card top-up must name the card account.");
    }
  }
  const same = item.stored_value
    ? undefined
    : cart.lines.find(
        (line) =>
          !line.stored_value &&
          item.sku !== null &&
          line.sku === item.sku &&
          line.unit_cents === item.unit_cents &&
          line.tax_class === item.tax_class &&
          line.discount === null &&
          line.note === "",
      );
  if (same) return setQuantity(cart, same.id, same.quantity + quantity);
  const { sku, isbn, barcode, title, unit_cents, tax_class, stored_value } = item;
  const line: CartLine = {
    id: `L${cart.next_line}`,
    sku,
    isbn,
    barcode,
    title,
    unit_cents,
    tax_class,
    ...(stored_value ? { stored_value: { ...stored_value } } : {}),
    quantity,
    discount: null,
    note: "",
  };
  return { ...cart, lines: [...cart.lines, line], next_line: cart.next_line + 1 };
}

/** Adds a gift card sale or top-up line to the cart (zero tax, quantity 1, no discount). */
export function addGiftCardLine(
  cart: Cart,
  amount_cents: number,
  options?: { account_id?: string; account_number?: string; code_last4?: string; title?: string },
): Cart {
  const isTopUp = Boolean(options?.account_id);
  const label = options?.title ?? (isTopUp ? "Gift card top-up" : "Gift card");
  const stored_value: StoredValueSaleLine = isTopUp
    ? {
        action: "top_up",
        account_id: options!.account_id!,
        ...(options?.account_number ? { account_number: options.account_number } : {}),
        ...(options?.code_last4 ? { code_last4: options.code_last4 } : {}),
      }
    : { action: "issue" };
  return addItem(cart, {
    sku: null,
    isbn: null,
    barcode: null,
    title: label,
    unit_cents: amount_cents,
    tax_class: "zero",
    stored_value,
  });
}

function mapLine(cart: Cart, id: string, change: (line: CartLine) => CartLine): Cart {
  return { ...cart, lines: cart.lines.map((line) => (line.id === id ? change(line) : line)) };
}

export function setQuantity(cart: Cart, id: string, quantity: number): Cart {
  if (quantity === 0) return removeLine(cart, id);
  assertQuantity(quantity);
  return mapLine(cart, id, (line) => {
    if (line.stored_value && quantity !== 1) throw new RangeError("Gift card lines always have a quantity of 1.");
    return { ...line, quantity };
  });
}

export function removeLine(cart: Cart, id: string): Cart {
  return { ...cart, lines: cart.lines.filter((line) => line.id !== id) };
}

export function setDiscount(cart: Cart, id: string, discount: Discount | null): Cart {
  if (discount?.kind === "percent") {
    if (!Number.isInteger(discount.percent) || discount.percent < 0 || discount.percent > 100) {
      throw new RangeError("percent discount must be a whole number from 0 to 100");
    }
  } else if (discount) {
    assertPrice(discount.cents, "discount");
  }
  return mapLine(cart, id, (line) => {
    if (line.stored_value && discount !== null) throw new RangeError("Gift cards cannot be discounted.");
    return { ...line, discount };
  });
}

export function setLineNote(cart: Cart, id: string, note: string): Cart {
  return mapLine(cart, id, (line) => ({ ...line, note: note.slice(0, 200) }));
}

export interface LineAmounts {
  id: string;
  gross_cents: number;
  discount_cents: number;
  net_cents: number;
}

export function lineAmounts(line: CartLine): LineAmounts {
  const gross = assertCents(line.unit_cents * line.quantity, "line");
  const asked =
    line.discount === null
      ? 0
      : line.discount.kind === "percent"
        ? applyRateBp(gross, line.discount.percent * 100)
        : line.discount.cents;
  const discount = Math.min(asked, gross);
  return { id: line.id, gross_cents: gross, discount_cents: discount, net_cents: gross - discount };
}

/** The calendar date at the store, which is what tax rules apply to. */
export function storeDate(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export interface CartTotals {
  lines: LineAmounts[];
  subtotal_cents: number;
  discount_cents: number;
  tax: CartTax;
  total_cents: number;
}

/**
 * What a store that is not registered for GST/HST does not charge. In Quebec one registration goes with the
 * other, so without a number for QST either, it charges no QST.
 */
export function notCollected(store: Pick<StoreProfile, "gst_hst_number" | "qst_number" | "province">): TaxKind[] {
  if (store.gst_hst_number !== null) return [];
  return store.province === "QC" && !store.qst_number ? ["GST", "HST", "QST"] : ["GST", "HST"];
}

/**
 * What `sale`'s own store did not collect, for working its tax out again. A till from before QST followed
 * registration charged it, and the books and refunds say what was charged.
 */
export function notCollectedOn(sale: { store: StoreProfile; totals: { tax_components: readonly { kind: TaxKind }[] } }): TaxKind[] {
  const charged = sale.totals.tax_components.some((c) => c.kind === "QST");
  return notCollected(sale.store).filter((kind) => kind !== "QST" || !charged);
}

/** The numbers are the store's: a null `gst_hst_number` means it does not collect GST/HST. */
export function cartTotals(
  cart: Cart,
  province: Province,
  date: string,
  gst_hst_number?: string | null,
  qst_number?: string,
): CartTotals {
  const lines = cart.lines.map(lineAmounts);
  const tax = computeCartTax({
    destination: { province },
    date,
    ...(gst_hst_number === null && { not_collected: notCollected({ gst_hst_number, province, ...(qst_number ? { qst_number } : {}) }) }),
    lines: cart.lines.map((line, i) => ({
      id: line.id,
      amount_cents: lines[i]!.net_cents,
      tax_class: line.tax_class,
    })),
  });
  return {
    lines,
    subtotal_cents: tax.goods_cents,
    discount_cents: lines.reduce((sum, line) => sum + line.discount_cents, 0),
    tax,
    total_cents: tax.total_cents,
  };
}

export interface Settlement {
  card_cents: number;
  stored_value_cents: number;
  /** Still owed after card and stored-value tenders and before cash, rounded when cash is offered. */
  cash_due_cents: number;
  cash_tendered_cents: number;
  cash_rounding_cents: number;
  change_cents: number;
  remaining_cents: number;
}

/** Cash rounding applies only to what is left for cash after card and stored-value tenders, and only when cash is offered. */
export function settle(total_cents: number, tenders: readonly SaleTender[]): Settlement {
  let card = 0;
  let storedValue = 0;
  let cash = 0;
  let hasCash = false;
  for (const tender of tenders) {
    if (tender.kind === "card") card = assertCents(card + tender.amount_cents, "card total");
    else if (tender.kind === "stored_value") storedValue = assertCents(storedValue + tender.amount_cents, "stored value total");
    else {
      cash = assertCents(cash + tender.tendered_cents, "cash total");
      hasCash = true;
    }
  }
  const rest = assertCents(total_cents - card - storedValue, "amount due");
  const rounds = hasCash && rest > 0;
  const due = rounds ? cashRound(rest) : rest;
  return {
    card_cents: card,
    stored_value_cents: storedValue,
    cash_due_cents: Math.max(due, 0),
    cash_tendered_cents: cash,
    cash_rounding_cents: rounds ? cashRoundingDelta(rest) : 0,
    change_cents: Math.max(cash - Math.max(due, 0), 0),
    remaining_cents: Math.max(due - cash, 0),
  };
}

export function addStoredValueTender(cart: Cart, tender: Omit<StoredValueTender, "kind">): Cart {
  assertPrice(tender.amount_cents, "stored value amount");
  if (tender.amount_cents === 0) throw new RangeError("stored value amount must be more than zero");
  const next: StoredValueTender = { kind: "stored_value", ...tender };
  return { ...cart, stored_value_tenders: [...(cart.stored_value_tenders ?? []), next] };
}

export function removeStoredValueTender(cart: Cart, index: number): Cart {
  const { stored_value_tenders: current, ...rest } = cart;
  const list = (current ?? []).filter((_, i) => i !== index);
  return list.length > 0 ? { ...rest, stored_value_tenders: list } : rest;
}

export function addCashTender(cart: Cart, tendered_cents: number): Cart {
  assertPrice(tendered_cents, "cash");
  // No pennies: any other amount leaves a balance or change that coins cannot settle.
  if (tendered_cents % 5 !== 0) throw new RangeError("Cash must be a multiple of 5 cents.");
  return { ...cart, tenders: [...cart.tenders, { kind: "cash", tendered_cents }] };
}

/** Accepts a terminal's approval code and refuses anything long enough to be a card number. */
export function assertApprovalRef(ref: string): string {
  const value = ref.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/.test(value)) {
    throw new RangeError("Enter the approval code printed by the terminal.");
  }
  if (/\d(?:[ ._-]*\d){11,}/.test(value)) {
    throw new RangeError("That looks like a card number. Enter only the approval code.");
  }
  return value;
}

export function addStandaloneCardTender(cart: Cart, amount_cents: number, approval_ref: string): Cart {
  assertPrice(amount_cents, "card amount");
  if (amount_cents === 0) throw new RangeError("card amount must be more than zero");
  const tender: Tender = {
    kind: "card",
    amount_cents,
    approval_ref: assertApprovalRef(approval_ref),
    terminal: "standalone",
  };
  return { ...cart, tenders: [...cart.tenders, tender] };
}

export function removeTender(cart: Cart, index: number): Cart {
  return { ...cart, tenders: cart.tenders.filter((_, i) => i !== index) };
}

export function beginCardAttempt(cart: Cart, attempt_id: string, amount_cents: number): Cart {
  if (cart.card !== null) {
    throw new Error("A card payment is still unresolved. Check it before starting another.");
  }
  assertPrice(amount_cents, "card amount");
  if (amount_cents === 0) throw new RangeError("card amount must be more than zero");
  return { ...cart, card: { attempt_id, amount_cents, status: "pending" } };
}

function approve(cart: Cart, attempt: CardAttempt, approval_ref: string): Cart {
  const tender: Tender = {
    kind: "card",
    amount_cents: attempt.amount_cents,
    approval_ref,
    terminal: "integrated",
  };
  return { ...cart, card: null, tenders: [...cart.tenders, tender] };
}

/** Applies a start or status result. A result for an attempt no longer open changes nothing. */
export function applyCardResult(cart: Cart, attempt_id: string, result: CardResult): Cart {
  const attempt = cart.card;
  if (attempt === null || attempt.attempt_id !== attempt_id) return cart;
  if (result.status === "succeeded") return approve(cart, attempt, result.provider_ref ?? attempt_id);
  if (result.status === "failed") return { ...cart, card: null };
  return { ...cart, card: { ...attempt, status: result.status } };
}

/** A successful cancel means no charge. Any other answer leaves the outcome unknown. */
export function applyCancelResult(cart: Cart, attempt_id: string, result: CardResult): Cart {
  const attempt = cart.card;
  if (attempt === null || attempt.attempt_id !== attempt_id) return cart;
  if (result.status === "succeeded") return { ...cart, card: null };
  return { ...cart, card: { ...attempt, status: "unknown" } };
}

/** For when the terminal cannot answer and the cashier has read its screen or slip. */
export function resolveCardByHand(
  cart: Cart,
  attempt_id: string,
  seen: { approved: true; approval_ref: string } | { approved: false },
): Cart {
  const attempt = cart.card;
  if (attempt === null || attempt.attempt_id !== attempt_id) return cart;
  if (!seen.approved) return { ...cart, card: null };
  return approve(cart, attempt, assertApprovalRef(seen.approval_ref));
}

export interface SaleLine extends LineInput {
  line_id: string;
  quantity: number;
  discount: Discount | null;
  discount_cents: number;
  net_cents: number;
  tax_cents: number;
  note: string;
}

export interface SaleDocument {
  schema: typeof SALE_SCHEMA;
  sale_id: string;
  register_id: string;
  receipt_number: string;
  sold_at: string;
  business_date: string;
  currency: "CAD";
  store: StoreProfile;
  lines: SaleLine[];
  totals: {
    subtotal_cents: number;
    discount_cents: number;
    tax_cents: number;
    total_cents: number;
    cash_rounding_cents: number;
    tax_components: TaxComponentAmount[];
  };
  tenders: SaleTender[];
  change_cents: number;
  note: string;
}

export type SaleError =
  | { kind: "empty" }
  | { kind: "card_unresolved" }
  | { kind: "insufficient"; remaining_cents: number }
  | { kind: "card_exceeds_total"; excess_cents: number }
  | { kind: "stored_value_exceeds_total"; excess_cents: number }
  | { kind: "stored_value_cannot_buy_gift_card" }
  | { kind: "bad_stored_value_line"; line_id: string };

export interface SaleContext {
  sale_id: string;
  register_id: string;
  receipt_number: string;
  sold_at: Date;
  store: StoreProfile;
}

export function buildSale(
  cart: Cart,
  context: SaleContext,
): { ok: true; sale: SaleDocument } | { ok: false; error: SaleError } {
  if (cart.lines.length === 0) return { ok: false, error: { kind: "empty" } };
  if (cart.card !== null) return { ok: false, error: { kind: "card_unresolved" } };
  let hasStoredValueLine = false;
  for (const line of cart.lines) {
    if (!line.stored_value) continue;
    hasStoredValueLine = true;
    if (
      line.tax_class !== "zero" ||
      line.quantity !== 1 ||
      line.discount !== null ||
      line.unit_cents < 100 ||
      (line.stored_value.action === "top_up" && !line.stored_value.account_id)
    ) {
      return { ok: false, error: { kind: "bad_stored_value_line", line_id: line.id } };
    }
  }
  const allTenders: SaleTender[] = [...cart.tenders, ...(cart.stored_value_tenders ?? [])];
  if (hasStoredValueLine && allTenders.some((t) => t.kind === "stored_value")) {
    return { ok: false, error: { kind: "stored_value_cannot_buy_gift_card" } };
  }
  const date = storeDate(context.sold_at, context.store.time_zone);
  const totals = cartTotals(cart, context.store.province, date, context.store.gst_hst_number, context.store.qst_number);
  const paid = settle(totals.total_cents, allTenders);
  if (paid.card_cents > totals.total_cents) {
    return {
      ok: false,
      error: { kind: "card_exceeds_total", excess_cents: paid.card_cents - totals.total_cents },
    };
  }
  if (paid.card_cents + paid.stored_value_cents > totals.total_cents) {
    return {
      ok: false,
      error: {
        kind: "stored_value_exceeds_total",
        excess_cents: paid.card_cents + paid.stored_value_cents - totals.total_cents,
      },
    };
  }
  if (paid.remaining_cents > 0) {
    return { ok: false, error: { kind: "insufficient", remaining_cents: paid.remaining_cents } };
  }
  const lines = cart.lines.map((line, i): SaleLine => {
    const { id, ...rest } = line;
    return {
      line_id: id,
      ...rest,
      discount_cents: totals.lines[i]!.discount_cents,
      net_cents: totals.lines[i]!.net_cents,
      tax_cents: totals.tax.lines[i]!.collected_cents,
    };
  });
  return {
    ok: true,
    sale: {
      schema: SALE_SCHEMA,
      sale_id: context.sale_id,
      register_id: context.register_id,
      receipt_number: context.receipt_number,
      sold_at: context.sold_at.toISOString(),
      business_date: date,
      currency: "CAD",
      store: context.store,
      lines,
      totals: {
        subtotal_cents: totals.subtotal_cents,
        discount_cents: totals.discount_cents,
        tax_cents: totals.tax.tax_cents,
        total_cents: totals.total_cents,
        cash_rounding_cents: paid.cash_rounding_cents,
        tax_components: totals.tax.components,
      },
      tenders: allTenders,
      change_cents: paid.change_cents,
      note: cart.note,
    },
  };
}

/** Reads typed money such as "12", "12.5" or "12,50" without floating point. */
export function parseCents(text: string): number | null {
  const match = /^\$?\s*(\d{1,7})?(?:[.,](\d{1,2}))?\s*\$?$/.exec(text.trim());
  if (!match || (match[1] === undefined && match[2] === undefined)) return null;
  const cents = Number(match[1] ?? "0") * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return cents <= MAX_UNIT_CENTS ? cents : null;
}

/** Quick-tender amounts: exact, then the next multiple of 5, 10, 20 and 50 dollars. */
export function quickCashAmounts(due_cents: number): number[] {
  const exact = cashRound(due_cents);
  const next = [500, 1000, 2000, 5000].map((step) => Math.ceil(exact / step) * step);
  return [...new Set([exact, ...next])];
}
