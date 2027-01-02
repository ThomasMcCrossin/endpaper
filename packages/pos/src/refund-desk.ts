/** What the refund screen decides and remembers, kept apart from the screen so it can be tested. */
import type { PosPermissions } from "./approvals.ts";
import {
  addStandaloneCardRefundTender,
  buildRefundRequest,
  cardRefundLimit,
  computeRefund,
  createRefundClient,
  emptyRefundDraft,
  OFFLINE_REFUND_MESSAGE,
  refundableState,
  refundCashDue,
  removeRefundTender,
  saleCash,
  selectAllRemaining,
  type AmbiguousSaleCandidate,
  type BuildRefundRequestError,
  type ComputedRefund,
  type RefundableCard,
  type RefundableLine,
  type RefundableState,
  type RefundableStoredValue,
  type RefundDocument,
  type RefundDraft,
  type RefundLineSelection,
  type RefundRequest,
  type RefundSubmitOutcome,
  type RefundTender,
  type SaleLookupResult,
} from "./refund.ts";
import { OFFLINE_REAUTH_MESSAGE, parseTillError, parseTillHeaders, type TillApiError, type TillHeaders } from "./pin-pad.ts";
import { parseScan } from "./scan.ts";

/** The refund being worked on, kept on the device so a reload or a lost answer cannot lose or repeat it. */
export interface OpenRefund {
  refund_id: string;
  /** Goes up with every save, so a stale window cannot overwrite a newer one. */
  rev: number;
  draft: RefundDraft;
  /** The exact request, from just before it is sent until the server answers for certain. */
  sent: RefundRequest | null;
  /** Set once anything was sent. A refused repeat does not prove the first try never lands, so cancel still asks. */
  was_sent?: boolean;
}

export interface RefundPlan {
  total_cents: number;
  /** Exact cents not yet given back by card or stored value. */
  left_cents: number;
  /** Above zero when what was already given back is more than the refund. */
  over_cents: number;
  stored_values: { stored_value: RefundableStoredValue; limit_cents: number }[];
  cards: { card: RefundableCard; limit_cents: number }[];
  /** What is left, as cash. Null when nothing is left. */
  cash: { due_cents: number; rounding_cents: number } | null;
}

/** What is left to give back, and where the rules let it go. */
export function refundPlan(state: RefundableState, draft: RefundDraft, total_cents: number): RefundPlan {
  const used = (kind: "card" | "stored_value", index?: number) =>
    draft.tenders.reduce(
      (sum, t) =>
        t.kind === kind && (index === undefined || t.original_tender_index === index) ? sum + t.amount_cents : sum,
      0,
    );
  const cardUsed = used("card");
  const storedUsed = used("stored_value");
  const nonCash = cardUsed + storedUsed;
  const left_cents = Math.max(total_cents - nonCash, 0);
  const storedLeft = Math.max(state.remaining_stored_value_cents - storedUsed, 0);
  // Stored value goes back to stored value first, so a card can only take what is beyond it.
  const cardRoom = Math.max(total_cents - Math.min(total_cents, state.remaining_stored_value_cents) - cardUsed, 0);

  let cash: RefundPlan["cash"] = null;
  if (left_cents > 0) {
    const due = refundCashDue(total_cents, nonCash, saleCash(state));
    cash = { due_cents: due.cash_due_cents, rounding_cents: due.cash_rounding_cents };
  }
  return {
    total_cents,
    left_cents,
    over_cents: Math.max(nonCash - total_cents, 0),
    stored_values: state.stored_values.map((stored_value) => ({
      stored_value,
      limit_cents: Math.max(
        Math.min(stored_value.remaining_cents - used("stored_value", stored_value.tender_index), storedLeft, left_cents),
        0,
      ),
    })),
    cards: state.cards.map((card) => ({
      card,
      limit_cents: Math.min(cardRefundLimit(state, draft, total_cents, card.tender_index), cardRoom, left_cents),
    })),
    cash,
  };
}

/** Sets how many copies of one line come back, in the order the receipt lists them. */
export function withLine(draft: RefundDraft, state: RefundableState, chosen: RefundLineSelection): RefundDraft {
  const lines = draft.lines.filter((l) => l.line_id !== chosen.line_id);
  if (chosen.quantity > 0) lines.push(chosen);
  const order = new Map(state.lines.map((l, i) => [l.line_id, i]));
  return { ...draft, lines: lines.sort((a, b) => order.get(a.line_id)! - order.get(b.line_id)!) };
}

/** The same choice, less any copies another till has refunded since. */
export function stillRefundable(lines: readonly RefundLineSelection[], state: RefundableState): RefundLineSelection[] {
  return lines.flatMap((line) => {
    const left = state.lines.find((l) => l.line_id === line.line_id)?.remaining_quantity ?? 0;
    const quantity = Math.min(line.quantity, left);
    return quantity > 0 ? [{ ...line, quantity, restock_quantity: Math.min(line.restock_quantity, quantity) }] : [];
  });
}

export function refundProblem(error: BuildRefundRequestError, money: (cents: number) => string): string {
  switch (error.kind) {
    case "missing_reason":
      return "Choose or type a reason for the refund.";
    case "empty":
      return "Choose at least one item that is coming back.";
    case "exceeds_remaining":
      return `Only ${error.remaining} of "${error.title}" can still be refunded.`;
    case "insufficient":
      return `${money(error.remaining_cents)} is still to be refunded.`;
    case "card_exceeds_total":
    case "stored_value_exceeds_total":
      return `What was already given back is ${money(error.excess_cents)} more than this refund.`;
    case "card_exceeds_paid":
      return "That is more than the card paid on this sale.";
    case "card_ambiguous":
      return "Choose which card to refund.";
    case "card_unresolved":
      return "Resolve the card refund first.";
    case "cash_exceeds_due":
      return `That is ${money(error.excess_cents)} too much cash.`;
    case "bad_cash":
    case "bad_card":
    case "bad_stored_value":
    case "stored_value_first":
    case "tenders_mismatch":
      return error.message;
    default:
      return "Check the items that are coming back.";
  }
}

/** What the cashier hands over once the refund is recorded. */
export function cashToGive(refund: RefundDocument): number {
  return refund.tenders.reduce((sum, t) => (t.kind === "cash" ? sum + t.amount_cents : sum), 0);
}

export type RefundStep = "find" | "resume" | "pick" | "pay" | "unanswered" | "done";

interface LoadedSale {
  lookup: SaleLookupResult;
  prior: RefundDocument[];
}

/** What the refund screen needs of the till's storage. */
export interface RefundStore {
  loadRefund(): Promise<OpenRefund | undefined>;
  saveRefund(next: OpenRefund): Promise<OpenRefund>;
  clearRefund(refund_id: string, rememberForSaleId?: string): Promise<void>;
  finishRefund(refund_id: string, sale_id?: string): Promise<void>;
  cancelledRefundId(sale_id: string): Promise<string | undefined>;
  cancelledRefunds(): Promise<{ sale_id: string; refund_id: string }[]>;
  registerId(): Promise<string>;
  outbox(state: "pending" | "parked"): Promise<{ receipt_number: string }[]>;
}

export interface RefundDeskOptions {
  store: RefundStore;
  money: (cents: number) => string;
  online: () => boolean;
  fetch?: typeof fetch;
  newId?: () => string;
  timeoutMs?: number;
  /** The person this desk is bound to, sent as `X-Till-Staff`. Never re-read after construction. */
  staffId?: string | null | (() => string | null);
  /** True on a trusted till, the only place an approver PIN counts. */
  isTrustedTill?: () => boolean;
  /** True when the current person unlocked using an offline PIN. */
  isOfflinePin?: () => boolean;
  /** Called on 401 so a trusted till confirms with `/api/till/state` before clearing saved state. */
  onUnauthorized?: () => void;
  /** Called on `409 locked` with response headers and the request's `X-Till-Staff`. */
  onLocked?: (message: string, info?: { headers: TillHeaders; requestStaffId: string | null }) => void;
  /** Called with `x-till-id` and `x-till-seq` on every response. */
  onTillHeaders?: (headers: TillHeaders) => void;
  /** Called when an offline-unlocked till comes online and tries a refund or approval. */
  onNeedsReauth?: () => void;
  /** True once the page is dead; no later response or save may touch the device. */
  isDead?: () => boolean;
}

const NO_SERVER = "The server could not be reached. Refunds need a connection to the server.";
const SIGN_IN = "Sign in to look up sales and process refunds.";
export const NOT_ALLOWED = "You may not make refunds. Ask someone who may.";
export const NEEDS_APPROVAL = "Approving refunds needs a trusted till.";
/** The server's answers that turn the person away, and what the till says for each. */
const REFUSALS: Record<string, string> = { refund_not_allowed: NOT_ALLOWED, approval_needed: NEEDS_APPROVAL };
/** Answers that mean the sale changed since it was looked up. */
const SALE_CHANGED = new Set(["exceeds_remaining", "totals_changed", "card_exceeds_paid", "stored_value_first"]);

/**
 * One refund from receipt to recorded. Every action resolves to null, or to what the cashier should be told.
 * An action that arrives while another is running does nothing, so a double tap cannot record twice.
 */
export function createRefundDesk(options: RefundDeskOptions) {
  const { store, money, online } = options;
  const send = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const newId = options.newId ?? (() => crypto.randomUUID());
  const timeoutMs = options.timeoutMs ?? 20_000;
  // Bound once at creation so this desk never reads the live signed-in person.
  const boundStaffId = typeof options.staffId === "function" ? options.staffId() : (options.staffId ?? null);
  const stopped = () => replaced || options.isDead?.() === true;

  let step: RefundStep = "find";
  let open: OpenRefund | null = null;
  let sale: LoadedSale | null = null;
  let candidates: AmbiguousSaleCandidate[] = [];
  let refusal: string | null = null;
  let needsApproval = false;
  let lastPinError: TillApiError | null = null;
  let approvalNeededNow = false;
  let recorded: RefundDocument | null = null;
  let recordedQueue: RefundDocument[] = [];
  let busy = false;
  let replaced = false;
  let signedOut = false;
  let version = 0;

  const client = createRefundClient({
    online,
    timeoutMs,
    fetch: send,
    staffId: () => boundStaffId,
    ...(options.onUnauthorized ? { onUnauthorized: () => { if (!stopped()) options.onUnauthorized!(); } } : {}),
    ...(options.onLocked ? { onLocked: (msg, info) => { if (!stopped()) options.onLocked!(msg, info); } } : {}),
    ...(options.onTillHeaders ? { onTillHeaders: (headers) => { if (!stopped()) options.onTillHeaders!(headers); } } : {}),
  });

  /** Refunds and approvals cannot use an offline PIN; prompt to re-enter once online. */
  function offlinePinGate(): string | null {
    if (!options.isOfflinePin?.()) return null;
    if (!stopped() && online()) options.onNeedsReauth?.();
    return OFFLINE_REAUTH_MESSAGE;
  }

  async function read(
    path: string,
    withStaff = true,
  ): Promise<{ status: number; body: unknown; headers: TillHeaders; requestStaffId: string | null }> {
    const staff = withStaff ? boundStaffId : null;
    try {
      const response = await send(path, {
        ...(staff ? { headers: { "X-Till-Staff": staff } } : {}),
        redirect: "manual",
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (stopped()) return { status: 0, body: null, headers: { till_id: null, seq: null }, requestStaffId: staff };
      const headers = parseTillHeaders(response.headers);
      return { status: response.status, body: await response.json().catch(() => null), headers, requestStaffId: staff };
    } catch {
      return { status: 0, body: null, headers: { till_id: null, seq: null }, requestStaffId: staff };
    }
  }

  async function readRefund(id: string): Promise<{ status: number; refund: RefundDocument | null; lockedMessage?: string }> {
    const { status, body, headers, requestStaffId } = await read(`/api/pos/refunds/${encodeURIComponent(id)}`, true);
    if (stopped()) return { status, refund: null };
    if (status === 409) {
      const err = parseTillError(status, body);
      if (err.code === "locked") {
        options.onLocked?.(err.message, { headers, requestStaffId });
        return { status, refund: null, lockedMessage: err.message };
      }
    }
    if (status !== 0) options.onTillHeaders?.(headers);
    if (stopped()) return { status, refund: null };
    const refund = body as RefundDocument | null;
    return { status, refund: status === 200 && typeof refund?.refund_number === "string" ? refund : null };
  }

  function unread(status: number, lockedMessage?: string): string {
    if (lockedMessage) return lockedMessage;
    if (status === 401 && !stopped()) options.onUnauthorized?.();
    signedOut = status === 401 || status === 403;
    return signedOut ? SIGN_IN : NO_SERVER;
  }

  const same = (a: RefundableState, b: RefundableState) =>
    a.remaining_total_cents === b.remaining_total_cents &&
    a.lines.every((line, i) => line.remaining_quantity === b.lines[i]?.remaining_quantity);

  /** The sale with each earlier refund in full, which the exact amounts of the next one depend on. */
  async function load(receipt: string, sale_id?: string): Promise<LoadedSale | string> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (stopped()) return "";
      const outcome = await client.lookup(receipt, sale_id);
      if (stopped()) return "";
      if (outcome.kind === "ambiguous") {
        candidates = outcome.sales;
        return outcome.message;
      }
      signedOut = outcome.kind === "sign_in";
      if (outcome.kind !== "found") return outcome.message;
      const { lookup } = outcome;
      const prior = await Promise.all(lookup.refunds.map(({ id }) => readRefund(id)));
      if (stopped()) return "";
      const refused = prior.find((p) => p.refund === null);
      if (refused) return unread(refused.status, refused.lockedMessage);
      const loaded = { lookup, prior: prior.map((p) => p.refund!) };
      if (same(refundableState(lookup.sale, loaded.prior), lookup.refundable)) return loaded;
    }
    return "Another refund is being recorded on this sale. Look it up again.";
  }

  async function save(next: OpenRefund): Promise<void> {
    if (stopped()) return;
    const saved = await store.saveRefund(next);
    if (stopped()) return;
    open = saved;
  }

  const editDraft = (change: (draft: RefundDraft) => RefundDraft) => save({ ...open!, draft: change(open!.draft) });

  const drawn = (): unknown[] => [step, open, sale, candidates, refusal, needsApproval, recorded];

  /** Runs one action at a time and turns a failed save into words. */
  async function act(work: () => Promise<string | null>): Promise<string | null> {
    if (stopped() || busy) return null;
    busy = true;
    const before = drawn();
    try {
      return await work();
    } catch (error) {
      if (stopped()) return null;
      // Another window may have moved this refund on. Show what is really saved.
      const saved = await store.loadRefund().catch(() => undefined);
      if (stopped()) return null;
      if (moved(saved)) adopt(saved);
      return error instanceof DOMException ? "Not saved on this device. Keep this screen open and try again." : (error as Error).message;
    } finally {
      busy = false;
      // A refused step leaves the screen alone, so what the cashier typed stays.
      if (!stopped() && drawn().some((part, i) => part !== before[i])) version += 1;
    }
  }

  const moved = (saved: OpenRefund | undefined) =>
    saved ? saved.refund_id !== open?.refund_id || saved.rev !== open.rev : open !== null && open.rev > 0;

  function adopt(saved: OpenRefund | undefined): void {
    open = saved ?? null;
    sale = null;
    step = saved ? (saved.sent || saved.was_sent ? "unanswered" : "resume") : "find";
  }

  function setRecorded(refund: RefundDocument): void {
    recorded = refund;
    recordedQueue = [];
    step = "done";
  }

  function showRecorded(refunds: RefundDocument[]): void {
    recorded = refunds[0]!;
    recordedQueue = refunds.slice(1);
    step = "done";
  }

  const computed = (): ComputedRefund | null => {
    if (!open || !sale) return null;
    const calc = computeRefund(sale.lookup.sale, sale.prior, open.draft.lines);
    return calc.ok ? calc.computed : null;
  };

  function plan(): RefundPlan | null {
    const now = computed();
    return now && refundPlan(sale!.lookup.refundable, open!.draft, now.total_cents);
  }

  /** Asks the server, as it is now, whether this person may record a refund. Null when they may. */
  async function allowed(): Promise<string | null> {
    // Permissions is excluded from X-Till-Staff (allowed while locked).
    const { status, body, headers } = await read("/api/pos/permissions", false);
    if (stopped()) return null;
    if (status !== 0) options.onTillHeaders?.(headers);
    if (stopped()) return null;
    const may = body as PosPermissions | null;
    if (status !== 200 || typeof may?.may_refund !== "boolean") return unread(status);
    signedOut = false;
    if (!may.may_refund && !may.may_approve) {
      needsApproval = false;
      refusal = NOT_ALLOWED;
      return refusal;
    }
    if (may.areas.refunds.needs_approval) {
      if (options.isTrustedTill?.()) {
        needsApproval = true;
        refusal = null;
        return null;
      }
      needsApproval = false;
      refusal = NEEDS_APPROVAL;
      return refusal;
    }
    needsApproval = false;
    refusal = null;
    return null;
  }

  const nothingRecorded = () =>
    open!.draft.tenders.some((t) => t.kind === "card")
      ? " Nothing was recorded. The card was already refunded on the terminal, so do not refund it again."
      : " Nothing was recorded.";

  /** Reads every remembered cancelled id with GET only, keeping each id until Finish on its recorded screen. */
  async function checkCancelled(): Promise<{ recorded: RefundDocument[]; message: string | null }> {
    const entries = await store.cancelledRefunds().catch(() => []);
    if (stopped()) return { recorded: [], message: null };
    const found: RefundDocument[] = [];
    let message: string | null = null;
    for (const { refund_id } of entries) {
      const { status, refund, lockedMessage } = await readRefund(refund_id);
      if (stopped()) return { recorded: [], message: null };
      if (status === 200 && refund) found.push(refund);
      else if (status !== 404 && message === null) message = unread(status, lockedMessage);
    }
    return { recorded: found, message };
  }

  async function toPay(): Promise<string | null> {
    if (stopped()) return null;
    const receipt = open!.draft.receipt_number;
    const loaded = await load(receipt, open!.draft.sale_id);
    if (stopped()) return null;
    if (typeof loaded === "string") return loaded;
    sale = loaded;
    const lines = stillRefundable(open!.draft.lines, loaded.lookup.refundable);
    if (JSON.stringify(lines) !== JSON.stringify(open!.draft.lines)) {
      await editDraft((draft) => ({ ...draft, lines }));
      if (stopped()) return null;
      step = "pick";
      return "Another refund was recorded on this sale. Check what is coming back.";
    }
    // Last, so the card step only follows an answer just given.
    const refused = await allowed();
    if (stopped()) return null;
    if (refused) return refused;
    step = "pay";
    return null;
  }

  async function answer(outcome: RefundSubmitOutcome, sentBefore: boolean): Promise<string | null> {
    if (options.isDead?.()) return null;
    if (replaced) return null;
    lastPinError = null;
    approvalNeededNow = false;
    if (outcome.kind === "accepted" || outcome.kind === "already_accepted") {
      // Keep the saved refund until Finish on the recorded screen, even though the answer arrived.
      setRecorded(outcome.refund);
      return null;
    }
    if (outcome.kind === "offline" || outcome.kind === "error") {
      step = "unanswered";
      return outcome.kind === "error" ? outcome.message : null;
    }
    if (outcome.kind === "pin_error") {
      // Server rejected X-Approver-PIN before inserting this try, but an earlier try may still land.
      if (!sentBefore) {
        await save({ ...open!, sent: null });
        if (stopped()) return null;
        step = sale ? "pay" : "resume";
      } else {
        step = "unanswered";
      }
      lastPinError = {
        code: outcome.code,
        message: outcome.message,
        ...(outcome.waitSeconds !== undefined ? { waitSeconds: outcome.waitSeconds } : {}),
      };
      return outcome.message;
    }
    if (outcome.kind === "sign_in") {
      signedOut = true;
      // This try was turned away, but an earlier one may have been recorded.
      if (sentBefore) step = "unanswered";
      else {
        await save({ ...open!, sent: null });
        if (stopped()) return null;
        step = "pay";
      }
      return outcome.message;
    }
    // The server looks for an earlier copy before anything else, so a refusal means it holds none so far.
    if (outcome.kind === "conflict" && outcome.code === "idempotency_conflict") {
      const { refund } = await readRefund(open!.refund_id);
      if (stopped()) return null;
      if (!refund) {
        step = "unanswered";
        return outcome.message;
      }
      setRecorded(refund);
      return "This refund was already recorded. Check the details shown.";
    }
    if (outcome.kind === "conflict" && outcome.code === "locked" && sentBefore) {
      step = "unanswered";
      return outcome.message;
    }
    await save({ ...open!, sent: null });
    if (stopped()) return null;
    if (outcome.kind === "conflict" && outcome.code === "locked") {
      step = sale ? "pay" : "resume";
      return outcome.message;
    }
    if (outcome.kind === "conflict" && outcome.code === "approval_needed" && options.isTrustedTill?.()) {
      needsApproval = true;
      approvalNeededNow = true;
      refusal = null;
      step = sale ? "pay" : "resume";
      return outcome.message;
    }
    const given = nothingRecorded();
    const turnedAway = outcome.kind === "conflict" ? REFUSALS[outcome.code] : undefined;
    if (turnedAway) {
      refusal = turnedAway;
      step = sale ? "pay" : "resume";
      return `${turnedAway}${given}`;
    }
    step = "pay";
    if (outcome.kind === "conflict" && SALE_CHANGED.has(outcome.code)) {
      const again = await toPay();
      if (stopped()) return null;
      if (sale === null) step = "resume";
      return `${outcome.message}${given}${again && (step as RefundStep) !== "pick" ? ` ${again}` : ""}`;
    }
    // Reloaded since it was sent: the amounts are not at hand to show.
    if (sale === null) {
      const again = await toPay();
      if (stopped()) return null;
      if (sale === null) step = "resume";
      if (again) return `${outcome.message}${given} ${again}`;
    }
    return `${outcome.message}${given}`;
  }
  return {
    get step() {
      return step;
    },
    /** Changes whenever there is something new to draw. */
    get version() {
      return version;
    },
    get busy() {
      return busy;
    },
    get replaced() {
      return replaced;
    },
    get staffId() {
      return boundStaffId;
    },
    /** Marks this desk as replaced by a lock or person change so it starts no new write or request. */
    replace(): void {
      replaced = true;
    },
    /** The server wants a sign-in before it will do anything more. */
    get signedOut() {
      return signedOut;
    },
    get open() {
      return open;
    },
    get sale() {
      return sale;
    },
    get candidates() {
      return candidates;
    },
    get recorded() {
      return recorded;
    },
    /** Why this person may not record a refund, as the server last said. */
    get refusal() {
      return refusal;
    },
    /** True when the server requires an approver's PIN before recording this refund. */
    get needsApproval() {
      return needsApproval;
    },
    /** Set when the last submit failed on `X-Approver-PIN` (`pin_wrong` or `pin_wait`). */
    get lastPinError() {
      return lastPinError;
    },
    /** True when the last submit returned `409 approval_needed` on a trusted till with PINs. */
    get approvalNeededNow() {
      return approvalNeededNow;
    },
    nothingRecorded: () => (open && (open.was_sent || open.draft.tenders.some((t) => t.kind === "card")) ? nothingRecorded().trim() : ""),
    computed,
    plan,

    /** On unlock or start with PINs off: opens at once for a sent kept refund or a remembered recorded one. */
    async attention(): Promise<boolean> {
      if (stopped() || busy || options.isOfflinePin?.()) return false;
      const saved = await store.loadRefund().catch(() => undefined);
      if (stopped() || busy) return false;
      const found = online() ? (await checkCancelled()).recorded : [];
      if (stopped() || busy) return false;
      if (found.length > 0) {
        open = saved ?? null;
        sale = null;
        showRecorded(found);
        return true;
      }
      if (saved && (saved.sent || saved.was_sent)) {
        open = saved;
        sale = null;
        step = "unanswered";
        return true;
      }
      return false;
    },

    /** Opens the screen where it was left, or with a refund this device still holds. */
    start: () =>
      act(async () => {
        if (step === "done") return null;
        refusal = null;
        needsApproval = false;
        lastPinError = null;
        approvalNeededNow = false;
        const gated = offlinePinGate();
        if (gated) return gated;
        let warning: string | null = null;
        if (online()) {
          const checked = await checkCancelled();
          if (stopped()) return null;
          warning = checked.message;
          if (checked.recorded.length > 0) {
            if (!open) {
              open = (await store.loadRefund().catch(() => undefined)) ?? null;
              if (stopped()) return null;
            }
            sale = null;
            showRecorded(checked.recorded);
            return warning;
          }
        }
        if (!open) {
          const saved = await store.loadRefund();
          if (stopped()) return null;
          adopt(saved);
        }
        if (step === "unanswered") return warning;
        if (!online()) return warning;
        // Another till may have refunded this sale while the panel was closed.
        if (step === "pay") {
          const said = await toPay();
          if (stopped()) return null;
          return said === refusal ? null : said;
        }
        // A refusal is on the screen itself; only a failure to ask is worth saying.
        const said = await allowed();
        if (stopped()) return null;
        if (warning) return warning;
        return said === refusal ? null : said;
      }),

    /** Finish on the recorded ("Give cash") screen; then the next recorded copy or kept refund resumes. */
    finish: () =>
      act(async () => {
        if (!recorded) return null;
        const done = recorded;
        await store.finishRefund(done.refund_id, done.sale_id);
        if (stopped()) return null;
        recorded = null;
        if (recordedQueue.length > 0) {
          recorded = recordedQueue.shift()!;
          step = "done";
          return null;
        }
        const saved = await store.loadRefund().catch(() => undefined);
        if (stopped()) return null;
        if (saved) {
          open = saved;
          sale = null;
          step = saved.sent || saved.was_sent ? "unanswered" : "resume";
        } else {
          open = null;
          sale = null;
          step = "find";
        }
        return null;
      }),

    /** Another window saved something. */
    async changedElsewhere(): Promise<void> {
      if (stopped() || busy || step === "done") return;
      const saved = await store.loadRefund();
      if (stopped() || busy || !moved(saved)) return;
      adopt(saved);
      version += 1;
    },

    find: (receipt: string, sale_id?: string) =>
      act(async () => {
        if (candidates.length > 0) candidates = [];
        const typed = receipt.trim();
        if (typed === "") return "Enter the receipt number.";
        const gated = offlinePinGate();
        if (gated) return gated;
        if (!online()) return OFFLINE_REFUND_MESSAGE;
        const refused = await allowed();
        if (stopped()) return null;
        if (refused) return refused;
        const upper = typed.toUpperCase();
        let loaded = await load(typed, sale_id);
        if (stopped()) return null;
        if (typeof loaded === "string" && candidates.length === 0 && upper !== typed) {
          loaded = await load(upper, sale_id);
          if (stopped()) return null;
        }
        if (typeof loaded === "string") {
          const unsent = [...(await store.outbox("pending")), ...(await store.outbox("parked"))];
          if (stopped()) return null;
          return unsent.some((entry) => entry.receipt_number === upper)
            ? "That sale has not reached the server yet. Press Sales, then Send now, and look it up again."
            : loaded;
        }
        const saleId = loaded.lookup.sale.sale_id;
        let reusedId = await store.cancelledRefundId(saleId);
        if (stopped()) return null;
        if (reusedId && loaded.lookup.refunds.some((r) => r.id === reusedId)) {
          const got = await readRefund(reusedId);
          if (stopped()) return null;
          if (got.status === 200 && got.refund) {
            showRecorded([got.refund]);
            return null;
          }
          return unread(got.status, got.lockedMessage);
        }
        sale = loaded;
        candidates = [];
        open = {
          refund_id: reusedId ?? newId(),
          rev: 0,
          draft: emptyRefundDraft(loaded.lookup.sale),
          sent: null,
          ...(reusedId ? { was_sent: true } : {}),
        };
        step = "pick";
        return null;
      }),

    resume: () =>
      act(async () => {
        if (!open) return null;
        const gated = offlinePinGate();
        if (gated) return gated;
        if (!online()) return OFFLINE_REFUND_MESSAGE;
        if (open.draft.tenders.length > 0) return toPay();
        const refused = await allowed();
        if (stopped()) return null;
        if (refused) return refused;
        const loaded = await load(open.draft.receipt_number, open.draft.sale_id);
        if (stopped()) return null;
        if (typeof loaded === "string") return loaded;
        sale = loaded;
        await editDraft((draft) => ({ ...draft, lines: stillRefundable(draft.lines, loaded.lookup.refundable) }));
        if (stopped()) return null;
        step = "pick";
        return null;
      }),

    /** `damaged` copies come back but stay off the shelf. */
    choose: (line: RefundableLine, quantity: number, damaged = 0) =>
      act(async () => {
        const count = Math.max(Math.min(quantity, line.remaining_quantity), 0);
        const restock_quantity = count - Math.max(Math.min(damaged, count), 0);
        await editDraft((draft) => withLine(draft, sale!.lookup.refundable, { line_id: line.line_id, quantity: count, restock_quantity }));
        return null;
      }),

    chooseAll: () =>
      act(async () => {
        await editDraft((draft) => ({ ...draft, lines: selectAllRemaining(sale!.lookup.refundable) }));
        return null;
      }),

    /** One more copy of whatever was scanned. */
    scan: (raw: string) =>
      act(async () => {
        const code = parseScan(raw);
        const chosen = new Map(open!.draft.lines.map((l) => [l.line_id, l]));
        const lines = sale!.lookup.refundable.lines.filter(
          (l) =>
            (code.kind === "isbn" && l.isbn === code.isbn) ||
            (code.kind === "ean" && l.barcode === code.ean) ||
            (code.kind === "sku" && l.sku === code.sku),
        );
        if (lines.length === 0) return "That item is not on this receipt.";
        const line = lines.find((l) => (chosen.get(l.line_id)?.quantity ?? 0) < l.remaining_quantity);
        if (!line) return `No more copies of "${lines[0]!.title}" can be refunded.`;
        const { quantity, restock_quantity } = chosen.get(line.line_id) ?? { quantity: 0, restock_quantity: 0 };
        await editDraft((draft) =>
          withLine(draft, sale!.lookup.refundable, { line_id: line.line_id, quantity: quantity + 1, restock_quantity: restock_quantity + 1 }),
        );
        return null;
      }),

    /** Looks the sale up again first: a card refund on the terminal cannot be taken back by the server saying no. */
    toPay: (reason: string) =>
      act(async () => {
        if (open!.draft.lines.length === 0) return refundProblem({ kind: "empty" }, money);
        // The server takes no control characters.
        const words = reason.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
        if (words === "") return refundProblem({ kind: "missing_reason" }, money);
        await editDraft((draft) => ({ ...draft, reason: words }));
        const gated = offlinePinGate();
        if (gated) return gated;
        if (!online()) return OFFLINE_REFUND_MESSAGE;
        return toPay();
      }),

    toPick: () =>
      act(async () => {
        step = "pick";
        return null;
      }),

    /** After the cashier has refunded the card on the terminal. */
    addCard: (tender_index: number, amount_cents: number | null, approval_ref: string) =>
      act(async () => {
        const limit = plan()?.cards.find((c) => c.card.tender_index === tender_index)?.limit_cents ?? 0;
        if (amount_cents === null || amount_cents <= 0 || amount_cents > limit) return `Enter a card amount up to ${money(limit)}.`;
        await editDraft((draft) => addStandaloneCardRefundTender(draft, amount_cents, approval_ref, tender_index));
        return null;
      }),

    addStoredValue: (tender_index: number) =>
      act(async () => {
        const row = plan()?.stored_values.find((s) => s.stored_value.tender_index === tender_index);
        if (!row || row.limit_cents <= 0) return null;
        // The card step may come next, so ask again first.
        const gated = offlinePinGate();
        if (gated) return gated;
        if (!online()) return OFFLINE_REFUND_MESSAGE;
        const refused = await allowed();
        if (stopped()) return null;
        if (refused) return refused;
        const { account_id, account_number, stored_value_kind, code_last4, customer_name } = row.stored_value;
        const tender: RefundTender = {
          kind: "stored_value",
          amount_cents: row.limit_cents,
          account_id,
          account_number,
          stored_value_kind,
          code_last4,
          customer_name,
          original_tender_index: tender_index,
        };
        await editDraft((draft) => ({ ...draft, tenders: [...draft.tenders, tender] }));
        return null;
      }),

    removeTender: (index: number) =>
      act(async () => {
        await editDraft((draft) => removeRefundTender(draft, index));
        return null;
      }),

    /** Sends the refund. Anything not yet given back by card or stored value is cash. */
    record: (approverPin?: string) =>
      act(async () => {
        lastPinError = null;
        approvalNeededNow = false;
        const gated = offlinePinGate();
        if (gated) return gated;
        // Nothing has been sent yet, so there is nothing to be unsure of.
        if (!online()) return OFFLINE_REFUND_MESSAGE;
        if (needsApproval && !approverPin) {
          approvalNeededNow = true;
          return "Ask someone who may approve to enter their PIN.";
        }
        const { draft, refund_id } = open!;
        const cash = plan()?.cash;
        const tenders: RefundTender[] = cash ? [...draft.tenders, { kind: "cash", amount_cents: cash.due_cents }] : draft.tenders;
        const registerId = await store.registerId();
        if (stopped()) return null;
        const built = buildRefundRequest({ ...draft, tenders }, sale!.lookup.sale, sale!.prior, refund_id, registerId);
        if (!built.ok) return refundProblem(built.error, money);
        const sentBefore = Boolean(open!.sent || open!.was_sent);
        // Never persist approverPin inside `open.sent`.
        await save({ ...open!, sent: built.request, was_sent: true });
        if (stopped()) return null;
        const outcome = await client.submit(built.request, approverPin ? { approverPin } : undefined);
        return await answer(outcome, sentBefore);
      }),

    /** Checks the server with GET only (never POST): 200 shows the refund, 404 returns to review with the same id. */
    checkAgain: () =>
      act(async () => {
        if (!open?.sent && !open?.was_sent) return null;
        const gated = offlinePinGate();
        if (gated) return gated;
        if (!online()) return OFFLINE_REFUND_MESSAGE;
        const currentOpen = open!;
        const { status, refund, lockedMessage } = await readRefund(currentOpen.refund_id);
        if (stopped()) return null;
        if (status === 200 && refund) {
          setRecorded(refund);
          return null;
        }
        if (status === 404) {
          await save({ ...currentOpen, sent: null, was_sent: true });
          if (stopped()) return null;
          step = sale ? "pay" : "resume";
          const said = await toPay();
          if (stopped()) return null;
          if (said && said !== refusal && sale === null) step = "resume";
          return said;
        }
        step = "unanswered";
        return unread(status, lockedMessage);
      }),

    /** Forgets the refund. One that was ever sent is forgotten only once the server says it does not have it. */
    cancel: () =>
      act(async () => {
        const wasSent = Boolean(open?.sent || open?.was_sent);
        if (wasSent) {
          const gated = offlinePinGate();
          if (gated) return gated;
          if (!online()) return OFFLINE_REFUND_MESSAGE;
          const currentOpen = open!;
          const { status, refund, lockedMessage } = await readRefund(currentOpen.refund_id);
          if (stopped()) return null;
          if (refund) {
            setRecorded(refund);
            return "This refund was already recorded, so it cannot be cancelled.";
          }
          if (status !== 404) return unread(status, lockedMessage);
        }
        if (open) {
          await store.clearRefund(open.refund_id, wasSent ? open.draft.sale_id : undefined);
          if (stopped()) return null;
        }
        adopt(undefined);
        return null;
      }),

    /** The panel was closed. What is saved stays. */
    leave(): void {
      if (stopped()) return;
      if (step === "done" || (step === "pick" && open?.rev === 0)) {
        recorded = null;
        recordedQueue = [];
        adopt(undefined);
      }
      candidates = [];
      refusal = null;
      needsApproval = false;
      lastPinError = null;
      approvalNeededNow = false;
      version += 1;
    },
  };
}

export type RefundDesk = ReturnType<typeof createRefundDesk>;
