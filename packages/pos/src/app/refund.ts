import type { MoneyLocale } from "@endpaper/domain";
import type { TillHeaders } from "../pin-pad.ts";
import { cashToGive, createRefundDesk, type RefundDesk, type RefundPlan } from "../refund-desk.ts";
import { MAX_REFUND_REASON, refundReceiptHtml, refundReceiptModel, type RefundDocument } from "../refund.ts";
import { parseCents, type SaleDocument, type SaleTender } from "../sale.ts";
import type { PosStore } from "../store.ts";
import { cashRoundingNote } from "../till.ts";
import { byId, h } from "./dom.ts";
import type { ApprovalSubmitResult } from "./pins.ts";

export interface RefundScreenOptions {
  store: PosStore;
  money: (cents: number) => string;
  alertUser: (message: string) => void;
  announce: (message: string) => void;
  /** Tells the till's other windows, and its own header, that something was saved. */
  onSaved: () => void;
  /** Shows the refund panel's current step. */
  draw: () => void;
  close: () => void;
  locale: () => MoneyLocale;
  printControls: (print: () => void, onLanguage?: () => void) => HTMLElement;
  staffId?: () => string | null;
  isTrustedTill?: () => boolean;
  isOfflinePin?: () => boolean;
  onUnauthorized?: () => void;
  onLocked?: (message: string, info?: { headers: TillHeaders; requestStaffId: string | null }) => void;
  onTillHeaders?: (headers: TillHeaders) => void;
  onNeedsReauth?: () => void;
  isLocked?: () => boolean;
  requestApproval?: (submit: (pin: string) => Promise<ApprovalSubmitResult>) => Promise<boolean>;
}

const REASONS = ["Changed mind", "Damaged", "Wrong item", "Rung up by mistake"];
const RECENT = 8;

/** The refund panel. The rules and the server conversation are in `../refund-desk.ts`. */
export function createRefundScreen(options: RefundScreenOptions) {
  const { store, money, alertUser, announce, draw } = options;

  function makeDesk(boundStaffId: string | null): RefundDesk {
    return createRefundDesk({
      store,
      money,
      online: () => navigator.onLine,
      staffId: boundStaffId,
      ...(options.isTrustedTill ? { isTrustedTill: options.isTrustedTill } : {}),
      ...(options.isOfflinePin ? { isOfflinePin: options.isOfflinePin } : {}),
      ...(options.onUnauthorized ? { onUnauthorized: options.onUnauthorized } : {}),
      ...(options.onLocked ? { onLocked: options.onLocked } : {}),
      ...(options.onTillHeaders ? { onTillHeaders: options.onTillHeaders } : {}),
      ...(options.onNeedsReauth ? { onNeedsReauth: options.onNeedsReauth } : {}),
      ...(options.isLocked ? { isDead: options.isLocked } : {}),
    });
  }

  let desk = makeDesk(options.staffId?.() ?? null);

  const isCurrent = (activeDesk: RefundDesk) =>
    activeDesk === desk && !activeDesk.replaced && !options.isLocked?.();

  async function recordWithApproval(): Promise<void> {
    const activeDesk = desk;
    if (activeDesk.needsApproval && options.requestApproval) {
      await options.requestApproval(async (pin) => {
        const said = await activeDesk.record(pin);
        options.onSaved();
        const current = isCurrent(activeDesk);
        if (current) draw();
        // A late refund answer is already saved in the desk and cleared from storage; do not touch the pad or screen.
        if (!current) return { ok: false, close: true };
        if (activeDesk.lastPinError) return { ok: false, pinError: activeDesk.lastPinError };
        if (said === null) {
          alertUser("");
          return { ok: true };
        }
        alertUser(said);
        return { ok: false, close: true };
      });
      return;
    }
    await run(activeDesk.record());
    if (activeDesk.approvalNeededNow && options.requestApproval && isCurrent(activeDesk)) {
      await recordWithApproval();
    }
  }
  // Kept across redraws so a tap on a quantity does not wipe what the cashier is typing.
  let typedReason: { refund_id: string; text: string } | null = null;
  let typedReceipt = "";

  const heading = (text: string) => h("h2", { tabIndex: -1 }, text);
  const button = (text: string, onclick: () => void, className = "", label?: string) =>
    h("button", { type: "button", className, onclick, ...(label !== undefined && { aria: { label } }) }, text);
  const keyed = <T extends HTMLElement>(element: T, key: string): T => {
    element.dataset.key = key;
    return element;
  };
  const when = (iso: string, timeZone?: string) =>
    new Intl.DateTimeFormat("en-CA", { dateStyle: "medium", timeStyle: "short", timeZone }).format(new Date(iso));

  /** Runs a step, then shows where it led and anything the cashier should know. */
  async function run(work: Promise<string | null>, done?: () => void): Promise<void> {
    const activeDesk = desk;
    const box = byId("panel");
    box.setAttribute("aria-busy", "true");
    const said = await work;
    const current = isCurrent(activeDesk);
    if (current) box.removeAttribute("aria-busy");
    if (current) alertUser(said ?? "");
    options.onSaved();
    if (current && said === null) done?.();
    if (current) draw();
  }

  /** Finish on the recorded ("Give cash") screen; keeps going if more recorded refunds or a kept one follow. */
  async function finishRecorded(): Promise<void> {
    const activeDesk = desk;
    const box = byId("panel");
    box.setAttribute("aria-busy", "true");
    const said = await activeDesk.finish();
    const current = isCurrent(activeDesk);
    if (current) box.removeAttribute("aria-busy");
    options.onSaved();
    if (!current) return;
    alertUser(said ?? "");
    if (activeDesk.step === "find") {
      options.close();
      return;
    }
    draw();
  }

  const leave = () => button(desk.step === "find" || desk.step === "done" ? "Back to scanning" : "Back to scanning, keep this refund", options.close);

  function cancelButton(): HTMLElement {
    return button("Cancel refund", () => {
      const question = desk.open?.draft.tenders.some((t) => t.kind === "card")
        ? "The card was refunded on the terminal. Reverse that on the terminal first. Cancel this refund?"
        : desk.open?.sent || desk.open?.was_sent
          ? "Cancel this refund? The server is asked first, and a refund it already has is kept."
          : "Cancel this refund? Nothing will be refunded.";
      if (confirm(question)) void run(desk.cancel());
    });
  }

  const paidWith = (t: SaleTender): string => {
    if (t.kind === "cash") return "cash";
    if (t.kind === "card") return `card, approval ${t.approval_ref}, ${money(t.amount_cents)}`;
    return `${storedName(t)}, ${money(t.amount_cents)}`;
  };
  const storedName = (t: { stored_value_kind: "gift_card" | "store_credit"; code_last4: string | null; customer_name: string | null }) =>
    t.stored_value_kind === "gift_card"
      ? `gift card${t.code_last4 ? ` ending ${t.code_last4}` : ""}`
      : `store credit${t.customer_name ? ` of ${t.customer_name}` : ""}`;

  const sums = (rows: [string, number][], total: number) =>
    h("div", { className: "refund-sum" },
      h("dl", { className: "sums" }, ...rows.flatMap(([label, cents]) => [h("dt", {}, label), h("dd", {}, money(cents))])),
      h("p", { className: "due refund-total" },
        h("span", { id: "refund-total-label" }, "Refund"),
        h("output", { aria: { labelledby: "refund-total-label", live: "polite", atomic: "true" } }, money(total))));

  /** Why this person may not refund, and what that means for money already given back. */
  const refused = () =>
    h("p", { className: "notice" }, [desk.refusal, desk.nothingRecorded()].filter(Boolean).join(" "));

  async function findStep(): Promise<Node[]> {
    if (desk.refusal) return [heading("Refund"), refused(), leave()];
    const receipt = h("input", { value: typedReceipt, autocomplete: "off", spellcheck: false, autocapitalize: "characters", enterKeyHint: "search", maxLength: 64 });
    receipt.oninput = () => (typedReceipt = receipt.value);
    const form = h("form", { className: "refund-find", noValidate: true },
      h("label", {}, "Receipt number", keyed(receipt, "receipt")),
      h("button", { type: "submit", className: "primary" }, "Find sale"));
    form.onsubmit = (event) => {
      event.preventDefault();
      void run(desk.find(receipt.value), () => (typedReceipt = ""));
    };
    if (desk.candidates.length > 0) {
      return [
        heading("Which sale?"),
        h("p", {}, "Two tills printed this receipt number. Match the date and total on the receipt."),
        h("ul", { className: "picks" }, ...desk.candidates.map((c) =>
          h("li", {}, h("button", { type: "button", onclick: () => void run(desk.find(c.receipt_number, c.sale_id), () => (typedReceipt = "")) },
            h("span", { className: "grow" }, when(c.sold_at, timeZone), h("span", { className: "line-meta" }, ` Till ${c.register_id}`)),
            h("span", { className: "amount" }, money(c.total_cents)))))),
        form,
        leave(),
      ];
    }
    const recent = (await Promise.all((await store.recentSales(RECENT)).map(({ sale_id }) => store.getSale(sale_id)))).filter((s) => s !== undefined);
    return [
      heading("Refund"),
      h("p", {}, "The receipt number is near the top of the customer's receipt."),
      form,
      recent.length > 0 && h("h3", {}, "Latest sales on this till"),
      recent.length > 0 && h("ul", { className: "picks" }, ...recent.map((stored) => {
        const doc = JSON.parse(stored.body) as SaleDocument;
        return h("li", {}, h("button", { type: "button", onclick: () => void run(desk.find(doc.receipt_number, doc.sale_id)) },
          h("span", { className: "grow" }, doc.receipt_number, h("span", { className: "line-meta" }, ` ${when(doc.sold_at, doc.store.time_zone)}`)),
          h("span", { className: "amount" }, money(doc.totals.total_cents))));
      })),
      leave(),
    ].filter((node) => node !== false);
  }

  function resumeStep(): Node[] {
    return [
      heading("Refund not finished"),
      h("p", {}, `A refund for receipt ${desk.open!.draft.receipt_number} is still open. Nothing is recorded yet.`),
      ...(desk.refusal ? [refused()] : []),
      h("div", { className: "actions" }, button("Continue refund", () => void run(desk.resume()), "primary"), cancelButton()),
      leave(),
    ];
  }

  function earlierRefunds(): Node[] {
    const { prior, lookup } = desk.sale!;
    if (prior.length === 0) return [];
    return [
      h("h3", {}, "Already refunded on this receipt"),
      h("ul", { className: "rows" }, ...prior.map((r) =>
        h("li", {},
          h("span", { className: "grow" }, h("strong", {}, r.refund_number), ` ${when(r.refunded_at, lookup.sale.store.time_zone)}`,
            h("div", { className: "line-meta" },
              [r.reason, [r.actor_name, r.approved_by_name && `approved by ${r.approved_by_name}`].filter(Boolean).join(", ")].filter(Boolean).join(". "))),
          h("span", { className: "amount" }, money(r.totals.total_cents)),
          button("Print", () => print(r), "", `Print refund ${r.refund_number}`)))),
    ];
  }

  function pickStep(): Node[] {
    const { sale, refundable } = desk.sale!.lookup;
    const { draft, refund_id } = desk.open!;
    const nodes: Node[] = [
      heading(`Receipt ${sale.receipt_number}`),
      h("p", { className: "line-meta" },
        `${when(sale.sold_at, sale.store.time_zone)}, total ${money(sale.totals.total_cents)}. Paid by ${sale.tenders.map(paidWith).join(" and ") || "nothing"}.`),
    ];
    if (refundable.lines.every((line) => line.remaining_quantity === 0)) {
      return [
        ...nodes,
        h("p", { className: "notice" }, "Everything on this receipt has already been refunded."),
        ...earlierRefunds(),
        h("div", { className: "actions" },
          button("Find another receipt", () => void run(desk.cancel()), "primary"),
          // Nothing is left to keep, so leaving also closes the refund.
          button("Back to scanning", () => void run(desk.cancel(), options.close))),
      ];
    }

    const now = desk.computed();
    const giftCards = new Set(sale.lines.filter((l) => l.stored_value).map((l) => l.line_id));
    const rows = refundable.lines.map((line) => {
      const chosen = draft.lines.find((l) => l.line_id === line.line_id);
      const quantity = chosen?.quantity ?? 0;
      const damaged = quantity - (chosen?.restock_quantity ?? 0);
      const amount = now?.lines.find((l) => l.line_id === line.line_id);
      const stepper = (key: string, label: string, text: string, next: [number, number], disabled: boolean) => {
        const b = keyed(button(text, () => void run(desk.choose(line, ...next)), "", label), `${line.line_id}-${key}`);
        b.disabled = disabled;
        return b;
      };
      return h("li", { className: line.remaining_quantity === 0 ? "spent" : "" },
        h("div", {},
          h("div", { className: "line-title" }, line.title),
          h("div", { className: "line-meta" },
            line.refunded_quantity === 0
              ? `Sold ${line.sold_quantity} at ${money(line.unit_cents)}`
              : `Sold ${line.sold_quantity} at ${money(line.unit_cents)}, ${line.refunded_quantity} already refunded`)),
        h("div", { className: "amount" }, amount ? money(amount.net_cents) : ""),
        line.remaining_quantity > 0 && h("div", { className: "line-controls" },
          stepper("less", `One fewer ${line.title} coming back`, "−", [quantity - 1, damaged], quantity === 0),
          h("span", { className: "qty" }, String(quantity)),
          stepper("more", `One more ${line.title} coming back`, "+", [quantity + 1, damaged], quantity >= line.remaining_quantity),
          h("span", { className: "line-meta" }, `of ${line.remaining_quantity} coming back`)),
        quantity > 0 && !giftCards.has(line.line_id) && h("div", { className: "line-controls" },
          stepper("sound", `One fewer damaged ${line.title}`, "−", [quantity, damaged - 1], damaged === 0),
          h("span", { className: "qty" }, String(damaged)),
          stepper("damaged", `One more damaged ${line.title}`, "+", [quantity, damaged + 1], damaged >= quantity),
          h("span", { className: "line-meta" }, "damaged")));
    });

    const reason = h("input", { value: typedReason?.refund_id === refund_id ? typedReason.text : draft.reason, maxLength: MAX_REFUND_REASON, autocomplete: "off" });
    const keep = () => (typedReason = { refund_id, text: reason.value });
    reason.oninput = keep;
    nodes.push(
      h("p", {}, "Choose what is coming back, or scan it. Damaged copies do not go back on the shelf."),
      h("ol", { className: "refund-lines" }, ...rows),
      keyed(button("Everything left on this receipt", () => void run(desk.chooseAll())), "all"),
      h("label", { className: "stack" }, "Reason", keyed(reason, "reason")),
      h("div", { className: "actions" }, ...REASONS.map((text) =>
        button(text, () => {
          reason.value = text;
          keep();
          announce(`Reason set to ${text}.`);
        }))),
    );
    if (now) nodes.push(sums([["Subtotal", now.subtotal_cents], ...now.tax_components.map((c): [string, number] => [c.kind, c.collected_cents])], now.total_cents));
    const next = keyed(button(now ? `Continue, refund ${money(now.total_cents)}` : "Continue", () => void run(desk.toPay(reason.value)), "primary big"), "next");
    next.disabled = now === null;
    nodes.push(desk.refusal ? refused() : next, ...earlierRefunds(), h("div", { className: "actions" }, cancelButton(), leave()));
    return nodes;
  }

  function payStep(): Node[] {
    const plan = desk.plan();
    const now = desk.computed();
    const { draft } = desk.open!;
    const back = button("Change what is coming back", () => void run(desk.toPick()));
    if (!plan || !now) return [heading("Refund"), back, cancelButton(), leave()];
    // Nothing that moves money or records is offered.
    if (desk.refusal) return [heading("Refund"), refused(), h("div", { className: "actions" }, cancelButton(), leave())];

    const nodes: Node[] = [
      heading(`Refund ${money(plan.total_cents)}`),
      h("p", { className: "line-meta" }, `Receipt ${draft.receipt_number}. ${[`Subtotal ${money(now.subtotal_cents)}`, ...now.tax_components.map((c) => `${c.kind} ${money(c.collected_cents)}`)].join(", ")}.`),
      h("p", { className: "line-meta" }, `Reason: ${draft.reason || "None"}.`),
      h("ul", { className: "refund-items" }, ...now.lines.map((line) => {
        const damaged = line.quantity - line.restock_quantity;
        return h("li", {},
          h("span", { className: "grow" }, `${line.quantity} × ${line.title}${damaged > 0 ? ` (${damaged} damaged)` : ""}`),
          h("span", { className: "amount" }, money(line.net_cents)));
      })),
    ];
    if (draft.tenders.length > 0) {
      nodes.push(h("ul", { className: "rows" }, ...draft.tenders.map((t, i) =>
        h("li", {},
          h("span", { className: "grow" }, t.kind === "card" ? `Refunded to card, approval ${t.approval_ref}` : t.kind === "stored_value" ? `Back to ${storedName(t)}` : "Cash"),
          h("span", { className: "amount" }, money(t.amount_cents)),
          button("Remove", () => {
            if (t.kind === "card" && !confirm("This card was refunded on the terminal. Reverse it there before removing it. Remove?")) return;
            void run(desk.removeTender(i));
          }, "", t.kind === "card"
            ? `Remove card refund, approval ${t.approval_ref}, ${money(t.amount_cents)}`
            : t.kind === "stored_value"
              ? `Remove ${storedName(t)} refund, ${money(t.amount_cents)}`
              : `Remove cash refund, ${money(t.amount_cents)}`)))));
    }
    if (plan.over_cents > 0) {
      nodes.push(
        h("p", { className: "notice" }, `${money(plan.over_cents)} more than this refund was already given back. Reverse a card refund on the terminal and remove it, or change what is coming back.`),
        back, h("div", { className: "actions" }, cancelButton(), leave()));
      return nodes;
    }
    if (!plan.cash) {
      nodes.push(
        h("p", {}, plan.total_cents === 0 ? "There is no money to give back." : "All of it is given back. Record the refund to finish."),
        ...(desk.needsApproval ? [h("p", { className: "line-meta" }, "This refund needs an approver's PIN.")] : []),
        button("Record refund", () => void recordWithApproval(), "primary big"),
        h("div", { className: "actions" }, back, cancelButton(), leave()));
      return nodes;
    }
    if (draft.tenders.length > 0) nodes.push(h("p", { className: "due" }, `Left ${money(plan.left_cents)}`));

    for (const { stored_value, limit_cents } of plan.stored_values) {
      if (limit_cents <= 0) continue;
      const name = storedName(stored_value);
      nodes.push(
        h("h3", {}, name[0]!.toUpperCase() + name.slice(1)),
        h("p", { className: "line-meta" }, "What was paid this way usually goes back first."),
        button(`Put ${money(limit_cents)} back on the ${name}`, () => void run(desk.addStoredValue(stored_value.tender_index)), "primary big"));
    }

    const elsewhere = [...plan.stored_values, ...plan.cards].filter((way) => way.limit_cents > 0);
    for (const { card, limit_cents } of plan.cards) {
      if (limit_cents <= 0) continue;
      const amount = h("input", { inputMode: "decimal", value: (limit_cents / 100).toFixed(2) });
      const approval = h("input", { maxLength: 40, autocomplete: "off" });
      const form = h("form", { className: "form", noValidate: true },
        h("h3", { className: "wide" }, `Card, approval ${card.approval_ref}`),
        h("p", { className: "line-meta wide" }, `Refund the card on the terminal first, up to ${money(limit_cents)}. Then enter the approval code it shows.${elsewhere.length === 1 && plan.left_cents > limit_cents ? ` The other ${money(plan.left_cents - limit_cents)} is cash.` : ""}`),
        h("label", {}, "Card amount", amount),
        h("label", {}, "Approval code", approval),
        h("div", { className: "actions" }, h("button", { type: "submit", className: "primary" }, "Card refunded on terminal")));
      form.onsubmit = (event) => {
        event.preventDefault();
        void run(desk.addCard(card.tender_index, parseCents(amount.value), approval.value));
      };
      nodes.push(form);
    }

    nodes.push(h("h3", {}, elsewhere.length > 0 ? "All in cash instead" : "Cash"));
    if (plan.cards.some((c) => c.limit_cents > 0)) {
      nodes.push(h("p", { className: "line-meta" }, "What was paid by card usually goes back to the card."));
    }
    nodes.push(...cashPart(plan.cash, plan.left_cents));
    nodes.push(h("div", { className: "actions" }, back, cancelButton(), leave()));
    return nodes;
  }

  function cashPart(cash: NonNullable<RefundPlan["cash"]>, left: number): Node[] {
    const nodes: Node[] = [];
    const note = cashRoundingNote(cash.due_cents, left, money)?.replace(" (card pays", " (exact amount");
    if (note) nodes.push(h("p", { className: "line-meta" }, note));
    const label = cash.due_cents === 0 ? "Record refund, no cash to give" : `Record refund, ${money(cash.due_cents)} cash`;
    nodes.push(
      ...(desk.needsApproval ? [h("p", { className: "line-meta" }, "This refund needs an approver's PIN.")] : []),
      // Above the button, so it is read before the tap.
      ...(cash.due_cents === 0 ? [] : [h("p", { className: "cash-warning" }, "Give the cash only after the screen says the refund is recorded.")]),
      button(label, () => void recordWithApproval(), "primary big"));
    return nodes;
  }

  function unansweredStep(): Node[] {
    return [
      heading("Not confirmed yet"),
      h("p", { className: "notice" }, `The refund for receipt ${desk.open!.draft.receipt_number} was sent, but no answer came back. It may already be recorded.`),
      h("p", {}, "Do not give cash or refund the card again. Checking is safe: the server records this refund only once."),
      button("Check again", () => void run(desk.checkAgain()), "primary big"),
      h("div", { className: "actions" }, cancelButton(), leave()),
    ];
  }

  function print(refund: RefundDocument): void {
    if (options.isLocked?.()) return;
    byId("print").innerHTML = refundReceiptHtml(refundReceiptModel(refund, options.locale()));
    window.print();
  }

  function doneStep(): Node[] {
    const refund = desk.recorded!;
    const cash = cashToGive(refund);
    const paper = h("div", { className: "paper" });
    const show = () => (paper.innerHTML = refundReceiptHtml(refundReceiptModel(refund, options.locale())));
    show();
    return [
      heading("Refund recorded"),
      h("p", { className: "due give" }, cash > 0 ? `Give ${money(cash)} cash` : "No cash to give"),
      options.printControls(() => print(refund), show),
      paper,
      h("div", { className: "actions" }, button("Finish", () => void finishRecorded(), "primary big")),
    ];
  }

  // For sales this screen has not loaded yet; the device's own when there is no catalogue.
  let timeZone: string | undefined;
  let shown: string | null = null;
  const steps = { find: findStep, resume: resumeStep, pick: pickStep, pay: payStep, unanswered: unansweredStep, done: doneStep };

  function reset(staffId: string | null): void {
    desk.replace();
    desk = makeDesk(staffId);
    typedReason = null;
    typedReceipt = "";
    shown = null;
  }

  return {
    get desk() {
      return desk;
    },
    reset,
    /** Draws the current step, unless `current` says that something else was drawn meanwhile. */
    async render(box: HTMLElement, current: () => boolean): Promise<void> {
      timeZone = (await store.profile())?.time_zone;
      const step = desk.step;
      const nodes = await steps[step]();
      if (!current()) return;
      const active = document.activeElement as HTMLElement | null;
      const hadFocus = active !== null && box.contains(active);
      const key = active?.dataset.key;
      box.replaceChildren(...nodes);
      const view = `${step}/${desk.candidates.length}`;
      if (view === shown) {
        const restore = key ? box.querySelector<HTMLButtonElement>(`[data-key="${key}"]`) : null;
        if (restore && !restore.disabled) restore.focus();
        else if (key) {
          const fallback = key.endsWith("-less")
            ? `${key.slice(0, -5)}-more`
            : key.endsWith("-more")
              ? `${key.slice(0, -5)}-less`
              : key.endsWith("-sound")
                ? `${key.slice(0, -6)}-damaged`
                : key.endsWith("-damaged")
                  ? `${key.slice(0, -8)}-sound`
                  : null;
          const sibling = fallback ? box.querySelector<HTMLButtonElement>(`[data-key="${fallback}"]`) : null;
          if (sibling && !sibling.disabled) sibling.focus();
          else if (hadFocus) box.querySelector<HTMLElement>("h2")?.focus();
        } else if (hadFocus) {
          box.querySelector<HTMLElement>("h2")?.focus();
        }
        return;
      }
      shown = view;
      if (step === "done" && desk.recorded) {
        const cash = cashToGive(desk.recorded);
        announce(cash > 0 ? `Refund recorded. Give ${money(cash)} cash.` : "Refund recorded. No cash to give.");
      }
      box.closest(".side")?.scrollTo(0, 0);
      window.scrollTo(0, 0);
      box.querySelector<HTMLElement>("h2")?.focus();
    },
    leave(): void {
      desk.leave();
    },
    open(): void {
      shown = null;
      void run(desk.start());
    },
    async attention(): Promise<boolean> {
      const activeDesk = desk;
      return (await activeDesk.attention()) && isCurrent(activeDesk);
    },
    /** True when the scan was for this screen, so it must not add to the sale. */
    scanned(code: string): boolean {
      if (desk.step === "done") return false;
      if (desk.step === "find") void run(desk.find(code));
      else if (desk.step === "pick") void run(desk.scan(code), () => announce("Added to the refund."));
      else alertUser("Finish this refund, or go back to scanning, before scanning an item.");
      return true;
    },
  };
}

export type RefundScreen = ReturnType<typeof createRefundScreen>;
