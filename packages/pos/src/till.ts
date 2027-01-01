/** What the till app decides, kept apart from the screen so it can be tested. */
import type { MoneyLocale } from "@endpaper/domain";
import type { NeedsReviewItem } from "./catalogue.ts";
import { clockProblem } from "./clock.ts";
import { cartTotals, storeDate, type Cart, type CartTotals, type StoreProfile } from "./sale.ts";
import type { CompleteResult, NotSaved, StoredSale } from "./store.ts";

const HOUR_MS = 60 * 60 * 1000;

/** The device's database did not open or could not be read. */
export class StorageFailure extends Error {}

export function bootMessage(error: unknown): string {
  return error instanceof StorageFailure
    ? "The till could not open its storage on this device. Do not take sales here."
    : "The till could not start. Reload it. Do not take sales here until it does.";
}

/** Null when there is no catalogue, or the clock is behind and could pick an old tax rate. */
export function tillTotals(
  cart: Cart,
  profile: StoreProfile | undefined,
  catalogueAt: string | undefined,
  now: Date,
): CartTotals | null {
  if (!profile || clockProblem(now, catalogueAt)) return null;
  return cartTotals(cart, profile.province, storeDate(now, profile.time_zone), profile.gst_hst_number, profile.qst_number);
}

function dateAndTime(instant: Date, timeZone: string | undefined): string {
  return new Intl.DateTimeFormat("en-CA", { dateStyle: "long", timeStyle: "short", timeZone }).format(instant);
}

/** Receipts follow the cashier's pick; with none, a Quebec store prints in French and any other in English. */
export function receiptLocale(profile: StoreProfile | undefined, picked: MoneyLocale | null): MoneyLocale {
  return picked ?? (profile?.province === "QC" ? "fr-CA" : "en-CA");
}

/** True when a catalogue just downloaded is well older than the device thinks. */
export function clockAhead(now: Date, generatedAt: string): boolean {
  return now.getTime() - Date.parse(generatedAt) > HOUR_MS;
}

export function clockMessage(problem: "behind" | "ahead", now: Date, timeZone: string | undefined): string {
  const says = `This device says it is ${dateAndTime(now, timeZone)}`;
  return problem === "behind"
    ? `${says}, which is too early. Correct its date and time to take payment. The open sale is kept.`
    : `${says}, more than an hour ahead of the server. Correct its date and time.`;
}

export function pricesFrom(catalogueAt: string | undefined, timeZone: string | undefined): string {
  return catalogueAt === undefined ? "" : `Prices from ${dateAndTime(new Date(catalogueAt), timeZone)}`;
}

export type RefreshReason = "online" | "visible" | "tick";

export function refreshDue(
  reason: RefreshReason,
  at: { now: number; catalogueAt: string | undefined; triedAt: number; ahead?: boolean },
): boolean {
  if (reason === "online") return true;
  // Another download confirms a corrected clock: one now earlier than the last try has been set back.
  if (at.ahead && (reason === "visible" || at.now < at.triedAt)) return true;
  if (reason === "visible") return at.catalogueAt === undefined || at.now - Date.parse(at.catalogueAt) > HOUR_MS;
  // Either direction, so a moved clock cannot put the next try off.
  return Math.abs(at.now - at.triedAt) >= 4 * HOUR_MS;
}

/** Joins a call to the run already going. `asked` is true once any caller was a person. */
export function oneAtATime(run: (asked: () => boolean) => Promise<void>): (byHand: boolean) => Promise<void> {
  let running: Promise<void> | null = null;
  let asked = false;
  return (byHand) => {
    asked ||= byHand;
    running ??= run(() => asked).finally(() => {
      running = null;
      asked = false;
    });
    return running;
  };
}

export type CartSource = "this_tab" | "completed" | "cleared" | "other_tab";

/** Line ids restart with each sale, so an open editor must not outlive its cart. */
export function editingAfter(editing: string | null, cart: Cart, source: CartSource): string | null {
  return source === "this_tab" && cart.lines.some((line) => line.id === editing) ? editing : null;
}

export function heldMessage(item: NeedsReviewItem): string {
  return `Tax class not set: ${item.title || item.sku}. A manager must set it before it can be sold.`;
}

/** Explains 5-cent Canadian cash rounding when cash due differs from the exact balance owed. */
export function cashRoundingNote(
  cashDue: number,
  owing: number,
  money: (cents: number) => string,
): string | null {
  const diff = cashDue - owing;
  if (diff === 0) return null;
  const delta = diff > 0 ? `+${money(diff)}` : `−${money(-diff)}`;
  return `Includes ${delta} cash rounding (card pays ${money(owing)}).`;
}

const ADVICE: Record<NotSaved["advice"], string> = {
  free_storage: "Keep this screen open, free some storage, and try again.",
  reload: "Reload the till, then try again. The open sale is kept.",
  retry: "Keep this screen open and try again.",
};

/** A cart change that threw. Other errors carry their own plain message. */
export function changeFailed(error: unknown): string {
  if (!(error instanceof DOMException)) return (error as Error).message;
  const advice = error.name === "QuotaExceededError" ? "free_storage" : error.name === "VersionError" ? "reload" : "retry";
  return `Not saved on this device. ${ADVICE[advice]}`;
}

export function saleFailed(
  error: Extract<CompleteResult, { ok: false }>["error"],
  money: (cents: number) => string,
): string {
  switch (error.kind) {
    case "not_saved":
      return `Sale not saved. ${error.reason} ${ADVICE[error.advice]}`;
    case "insufficient":
      return `${money(error.remaining_cents)} is still owed.`;
    case "card_exceeds_total":
      return `Card payments exceed the total by ${money(error.excess_cents)}. Refund on the terminal and remove that payment.`;
    case "card_unresolved":
      return "Resolve the card payment first.";
    case "cart_changed":
      return "The sale changed in another window. Check it and try again.";
    case "no_catalogue":
      return "No catalogue yet. Connect and press Refresh catalogue.";
    case "clock_behind":
      return "Sale not saved. Correct this device's date and time, then try again.";
    default:
      return "Add an item first.";
  }
}

export interface SavedFile {
  name: string;
  text: string;
}

/** The stored bytes unchanged, as the server was sent them. */
export function saleCopy(sale: StoredSale): SavedFile {
  return { name: `${sale.receipt_number}.json`, text: sale.body };
}

/** A JSON array of the stored bytes; joined as text so that none of them is rewritten. */
export function saleCopies(sales: readonly StoredSale[]): SavedFile {
  return { name: "unsent-sales.json", text: `[${sales.map((sale) => sale.body).join(",\n")}]\n` };
}
