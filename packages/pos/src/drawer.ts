// The money rules for counting a till's cash drawer. Pure, in whole cents. Card money never counts.
import type { RefundDocument } from "./refund.ts";
import { MAX_UNIT_CENTS, type SaleDocument } from "./sale.ts";

export const MAX_DRAWER_REASON = 500;

/** Cash is counted in 5-cent steps, as there are no pennies. */
export function isCashAmount(cents: number): boolean {
  return Number.isSafeInteger(cents) && cents >= 0 && cents <= MAX_UNIT_CENTS && cents % 5 === 0;
}

/** The cash a sale left in the drawer: what was handed over less the change, so already 5-cent rounded. */
export function saleCashKept(sale: Pick<SaleDocument, "tenders" | "change_cents">): number {
  let kept = -sale.change_cents;
  for (const tender of sale.tenders) if (tender.kind === "cash") kept += tender.tendered_cents;
  return kept;
}

/** The cash a refund took out of the drawer. */
export function refundCashPaid(refund: Pick<RefundDocument, "tenders">): number {
  let paid = 0;
  for (const tender of refund.tenders) if (tender.kind === "cash") paid += tender.amount_cents;
  return paid;
}

export interface DrawerCash {
  opening_cents: number;
  sales_cash_cents: number;
  refunds_cash_cents: number;
  cash_in_cents: number;
  cash_out_cents: number;
}

export function expectedCash(cash: DrawerCash): number {
  return cash.opening_cents + cash.sales_cash_cents - cash.refunds_cash_cents + cash.cash_in_cents - cash.cash_out_cents;
}

export interface DrawerActor {
  actor_id: string | null;
  actor_name: string | null;
  /** The server's clock when the record arrived. */
  received_at: string;
}

export interface DrawerMovement extends DrawerActor {
  kind: "in" | "out";
  amount_cents: number;
  reason: string;
}

/** A closing count, or a correction of one. The first stays on record; the last one counts. */
export interface DrawerCount extends DrawerActor {
  kind: "close" | "correct";
  counted_cents: number;
  left_cents: number;
  /** Set on a correction that changed the starting cash. */
  opening_cents: number | null;
  reason: string;
  /** Present on a correction that needed approval: who gave it. */
  approved_by?: { id: string; name: string };
}

/**
 * Why a manager should look. `late_sales`: a cash sale reached the server after the count. `opening_difference`: the
 * starting cash is not what was left at the last close. `clock_off`: the till's clock disagreed with the server's.
 * `refund_of_uncounted_sale`: cash was refunded here on a sale that is in no drawer. `corrected`: a count was corrected.
 */
export type DrawerFlag = "difference" | "late_sales" | "opening_difference" | "clock_off" | "refund_of_uncounted_sale" | "corrected";

export interface Drawer {
  id: string;
  drawer_number: string;
  register_id: string;
  status: "open" | "closed";
  /**
   * Times by the till's clock. A sale rung from `opened_at` up to `closed_at` belongs here, unless the server
   * received it before the drawer was opened.
   */
  opened_at: string;
  closed_at: string | null;
  opened_by: DrawerActor;
  note: string;
  opening_cents: number;
  movements: DrawerMovement[];
  counts: DrawerCount[];
  counted_cents: number | null;
  left_cents: number | null;
  previous: { drawer_number: string; left_cents: number } | null;
  /** Starting cash less what the previous close left; 0 for a till's first drawer. */
  opening_difference_cents: number;
  flags: DrawerFlag[];
  /** The rest is left out while the drawer is open, for someone who is not a manager or the owner. */
  sales_cash_cents?: number;
  refunds_cash_cents?: number;
  expected_cents?: number;
  /** Counted less expected: above zero is over, below is short. Closed drawers only. */
  difference_cents?: number;
}

/** Cash that moved while no drawer could take it, so no count covers it. */
export interface UncountedCash {
  kind: "sale" | "refund";
  id: string;
  receipt_number: string;
  /** Null on refunds recorded before tills were named on them. */
  register_id: string | null;
  at: string;
  /** Above zero came in, below went out. */
  cash_cents: number;
  why: "no_open_drawer" | "till_not_recorded";
}
