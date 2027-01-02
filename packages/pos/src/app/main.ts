import { fmtCad, type MoneyLocale, type TaxClass } from "@endpaper/domain";
import { cancelCard, chargeCard, checkCard, type CardTerminal } from "../card.ts";
import { parseCatalogue, type CatalogueItem } from "../catalogue.ts";
import { receiptHtml, receiptModel } from "../receipt.ts";
import * as sale from "../sale.ts";
import { createScanCollector, parseScan, type UnreadableReason } from "../scan.ts";
import { clockProblem } from "../clock.ts";
import { OFFLINE_REAUTH_MESSAGE, parseTillHeaders } from "../pin-pad.ts";
import { statusLine } from "../status.ts";
import { openStore, requestPersistence, type OpenCart, type PosStore, type StoredSale } from "../store.ts";
import { createSync, httpTransport } from "../sync.ts";
import * as till from "../till.ts";
import { byId, h } from "./dom.ts";
import { createPinScreen } from "./pins.ts";
import { createRefundScreen } from "./refund.ts";

/** No terminal adapter ships yet. A host that has one passes it to `start`. */
export interface AppOptions {
  terminal?: CardTerminal;
}

type Panel = { kind: "find" } | { kind: "pay" } | { kind: "done"; sale_id: string } | { kind: "sales" } | { kind: "refund" };

const PANEL_LABEL: Record<Panel["kind"], string> = {
  find: "Find items",
  pay: "Payment",
  done: "Sale saved",
  sales: "Sales on this till",
  refund: "Refund",
};

const UNREADABLE: Record<UnreadableReason, string> = {
  empty: "Nothing was read.",
  bad_check_digit: "Misread barcode: the check digit is wrong. Scan it again.",
  bad_length: "Incomplete barcode. Scan it again.",
  bad_characters: "Not a barcode or SKU.",
};

export async function start(options: AppOptions = {}): Promise<void> {
  // Only a failure here is blamed on storage.
  const device = async () => {
    const store: PosStore = await openStore();
    return { store, cart: await store.loadCart(), profile: await store.profile(), catalogueAt: await store.catalogueAt() };
  };
  const loaded = await device().catch((cause: unknown) => {
    throw new till.StorageFailure("storage", { cause });
  });
  const { store } = loaded;
  const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("endpaper-pos") : null;
  let open: OpenCart = loaded.cart;
  let { profile, catalogueAt } = loaded;
  let behind = false;
  // Set by the last download.
  let ahead = false;
  let triedAt = 0;
  let panel: Panel = { kind: "find" };
  let editing: string | null = null;
  // Kept across re-renders so a scan does not wipe what the cashier is typing.
  let editor: { id: string; form: HTMLElement } | null = null;
  let pendingSaleFocus: string | null = null;
  let lineCount = 0;
  let pickedLocale: MoneyLocale | null = null;
  let saving = false;
  let tendering = false;
  let waiting: ServiceWorker | null = null;
  // What the last catalogue request said: the server wants a sign-in, or explained why it has none to give.
  let signedOut = false;
  let catalogueRefused = false;
  // A refund was started on this device and is neither recorded nor cancelled.
  let refundOpen = false;

  const money = (cents: number) => fmtCad(cents);
  // Null while the clock is behind; callers that need a figure check `clockOk` first.
  const totals = () => till.tillTotals(open.cart, profile, catalogueAt, new Date());

  const scanInput = byId<HTMLInputElement>("scan");
  function setLive(id: string, message: string): void {
    const box = byId(id);
    if (message !== "" && box.textContent === message) {
      box.textContent = "";
      void box.offsetHeight;
    }
    box.textContent = message;
  }
  const announce = (message: string) => setLive("announce", message);
  const alertUser = (message: string) => setLive("alert", message);

  function markInvalid(field: HTMLInputElement | HTMLSelectElement): void {
    field.setAttribute("aria-invalid", "true");
    field.addEventListener("input", () => field.removeAttribute("aria-invalid"), { once: true });
  }

  function showClock(): void {
    behind = clockProblem(new Date(), catalogueAt) !== null;
    const problem = behind ? "behind" : ahead ? "ahead" : null;
    const message = problem ? till.clockMessage(problem, new Date(), profile?.time_zone) : "";
    const box = byId("clock");
    // Rewriting an alert announces it again.
    if (box.textContent !== message) box.textContent = message;
    if (behind && panel.kind === "pay") panel = { kind: "find" };
  }

  /** False, with the reason on screen, when the clock rules out taking money. */
  function clockOk(): boolean {
    if (clockProblem(new Date(), catalogueAt) === null) return true;
    render();
    return false;
  }

  function resetEditing(source: till.CartSource): void {
    editing = till.editingAfter(editing, open.cart, source);
    if (editing === null) editor = null;
  }

  let lastTurn: string | null = null;
  const pins = createPinScreen({
    store,
    hasOpenSale: () => !sale.isEmptyCart(open.cart),
    hasOpenRefund: () => refundOpen,
    canLockNow: () => ({
      cardOpen: open.cart.card !== null,
      hasPartPayment: open.cart.tenders.length > 0 || (open.cart.stored_value_tenders?.length ?? 0) > 0,
      unfinishedRefundOnScreen:
        panel.kind === "refund" && refunds.desk.step !== "find" && refunds.desk.step !== "done",
    }),
    announce,
    alertUser,
    onChange: () => {
      if (pins.dead) return;
      const nextStaffId = pins.requestStaffId();
      const nextTurn = pins.locked ? "locked" : (nextStaffId ?? `open:${pins.mode}`);
      if (pins.locked) {
        const printEl = byId("print");
        printEl.innerHTML = "";
        printEl.replaceChildren();
      }
      if (lastTurn !== nextTurn) {
        refunds.reset(nextStaffId);
        if (panel.kind === "refund") show({ kind: "find" });
        const turn = nextTurn;
        if (!pins.locked && !pins.isOfflinePin()) {
          void refunds.attention().then((needed) => {
            if (!needed || pins.dead || lastTurn !== turn || panel.kind === "refund") return;
            show({ kind: "refund" });
          }).catch(() => {});
        }
      }
      lastTurn = nextTurn;
      void renderStatus().catch(() => {});
      offerUpdate();
    },
    onTillRemoved: () => {
      signedOut = true;
      void renderStatus().catch(() => {});
    },
    onClosePad: () => {
      if (pins.dead) return;
      if (panel.kind === "find") scanInput.focus({ preventScroll: true });
      else byId("panel").querySelector<HTMLElement>("h2")?.focus();
    },
    onReload: () => { waiting?.postMessage("activate"); },
  });

  const sync = createSync({
    store,
    transport: httpTransport({
      onUnauthorized: () => void pins.confirmUnauthorized(),
      onTillHeaders: (headers) => pins.observeHeaders(headers),
    }),
    locks: navigator.locks as never,
    onChange: () => void renderStatus().catch(() => {}),
  });
  const drain = (ignoreBackoff = false) =>
    sync.drain({ ignoreBackoff }).catch(() => {
      try {
        alertUser("Could not read the unsent sales on this device. Reload the till.");
      } catch {
        // The page was torn down while a background check was still running.
      }
    });

  /** Saves a cart change, then shows what was saved. */
  async function change(fn: (cart: sale.Cart) => sale.Cart): Promise<{ cart: sale.Cart }> {
    if (pins.dead || !pins.ready) return open;
    try {
      open = await store.updateCart(fn);
    } catch (error) {
      if (!pins.dead) alertUser(till.changeFailed(error));
      throw error;
    }
    if (pins.dead) return open;
    resetEditing("this_tab");
    alertUser("");
    channel?.postMessage("changed");
    render();
    return open;
  }
  const act = (fn: (cart: sale.Cart) => sale.Cart) => void change(fn).catch(() => {});

  function focusScan(): void {
    if (pins.dead || pins.padOpen) return;
    const active = document.activeElement;
    // Never take focus from another control.
    if (panel.kind === "find" && (!active || active === document.body)) scanInput.focus({ preventScroll: true });
  }

  function show(next: Panel): void {
    if (panel.kind === "refund" && next.kind !== "refund") refunds.leave();
    panel = next;
    render();
    // Stacked on a phone, the panel is above the sale.
    window.scrollTo(0, 0);
    if (next.kind === "find") {
      if (!pins.padOpen) scanInput.focus({ preventScroll: true });
    } else byId("panel").querySelector<HTMLElement>("h2")?.focus();
  }

  function addCatalogueItem(item: CatalogueItem): void {
    const saved = change((cart) =>
      sale.addItem(cart, {
        sku: item.sku,
        isbn: item.isbn ?? null,
        barcode: item.barcode ?? null,
        title: item.title,
        unit_cents: item.price_cents,
        tax_class: item.tax_class,
      }),
    );
    void saved.then(() => {
      if (pins.dead) return;
      byId("results").replaceChildren();
      byId("manual").replaceChildren();
      scanInput.value = "";
      announce(`Added ${item.title}, ${money(item.price_cents)}.`);
      focusScan();
    }, () => { if (!pins.dead) announce("Not added."); });
  }

  function resultList(items: CatalogueItem[]): void {
    byId("results").replaceChildren(
      ...items.map((item) =>
        h(
          "li",
          {},
          h(
            "button",
            { type: "button", onclick: () => addCatalogueItem(item) },
            h("span", {}, item.title, h("span", { className: "line-meta" }, ` ${item.author ?? item.sku}`)),
            h("span", { className: "amount" }, money(item.price_cents)),
          ),
        ),
      ),
    );
  }

  function manualForm(codes: { isbn: string | null; barcode: string | null }): void {
    const title = h("input", { required: true, maxLength: 120 });
    const price = h("input", { required: true, inputMode: "decimal" });
    const tax = h(
      "select",
      {},
      h("option", { value: "book" }, "Printed book"),
      h("option", { value: "standard" }, "Standard taxable"),
      h("option", { value: "zero" }, "Zero-rated"),
      h("option", { value: "exempt" }, "Exempt"),
    );
    tax.value = codes.isbn ? "book" : "standard";
    const code = codes.isbn ?? codes.barcode;
    const form = h(
      "form",
      { className: "form", noValidate: true },
      h("h2", { className: "wide", tabIndex: -1 }, code ? `Manual entry for ${code}` : "Manual entry"),
      h("label", { className: "wide" }, "Description", title),
      h("label", {}, "Price", price),
      h("label", {}, "Tax class", tax),
      h(
        "div",
        { className: "actions" },
        h("button", { type: "submit", className: "primary" }, "Add to sale"),
        h("button", { type: "button", onclick: () => { byId("manual").replaceChildren(); scanInput.focus(); } }, "Cancel"),
      ),
    );
    form.onsubmit = (event) => {
      event.preventDefault();
      const titleBlank = title.value.trim() === "";
      const cents = sale.parseCents(price.value);
      if (titleBlank || cents === null) {
        if (titleBlank) markInvalid(title);
        if (cents === null) markInvalid(price);
        (titleBlank ? title : price).focus();
        alertUser("Enter a description and a price such as 12.99.");
        return;
      }
      const saved = change((cart) =>
        sale.addItem(cart, {
          sku: null,
          ...codes,
          title: title.value.trim(),
          unit_cents: cents,
          tax_class: tax.value as TaxClass,
        }),
      );
      void saved.then(() => {
        if (pins.dead) return;
        byId("manual").replaceChildren();
        announce(`Added ${title.value.trim()}.`);
        scanInput.focus();
      }, () => { if (!pins.dead) announce("Not added."); });
    };
    byId("manual").replaceChildren(form);
  }

  async function lookUp(raw: string, scanned: boolean): Promise<void> {
    if (pins.dead || !pins.ready) return;
    if (!profile) return alertUser("No catalogue yet. Connect and press Refresh catalogue.");
    if (panel.kind !== "find") show({ kind: "find" });
    byId("results").replaceChildren();
    byId("manual").replaceChildren();
    const scan = parseScan(raw);
    // Typed text with a digit may be a SKU; anything else typed is a title search.
    const looksLikeCode = scanned || /^[\d\s-]{6,}[\dXx]$/.test(raw.trim()) || /^\S*\d\S*$/.test(raw.trim());
    const found = looksLikeCode ? await store.findByCode(scan) : [];
    if (pins.dead) return;
    if (found.length === 1) return addCatalogueItem(found[0]!);
    const held = found.length === 0 ? await store.findHeld(scan) : undefined;
    if (pins.dead) return;
    if (held) {
      scanInput.value = "";
      return void announce(till.heldMessage(held));
    }
    if (found.length > 1) {
      resultList(found);
      return void announce(`${found.length} items share that code. Choose one.`);
    }
    if (looksLikeCode && scan.kind === "unreadable") return void announce(UNREADABLE[scan.reason]);
    if (scan.kind === "isbn" || scan.kind === "ean") {
      announce("Not in the catalogue. Enter it by hand.");
      scanInput.value = "";
      manualForm({
        isbn: scan.kind === "isbn" ? scan.isbn : null,
        barcode: scan.kind === "ean" ? scan.ean : null,
      });
      // The heading, not a field: a field would open a touch till's keyboard and take the next scan as text.
      byId("manual").querySelector<HTMLElement>("h2")?.focus();
      return;
    }
    const matches = await store.search(raw);
    if (pins.dead) return;
    resultList(matches);
    announce(
      matches.length === 0
        ? "Nothing found. Check the spelling or enter it by hand."
        : `${matches.length} found. Choose one.`,
    );
  }

  function lineEditor(line: sale.CartLine): HTMLElement {
    const kind = h(
      "select",
      {},
      h("option", { value: "percent" }, "Percent off"),
      h("option", { value: "cents" }, "Dollars off"),
    );
    kind.value = line.discount?.kind ?? "percent";
    const value = h("input", {
      inputMode: "decimal",
      value:
        line.discount === null
          ? ""
          : line.discount.kind === "percent"
            ? String(line.discount.percent)
            : (line.discount.cents / 100).toFixed(2),
    });
    const note = h("input", { value: line.note, maxLength: 200 });
    const form = h(
      "form",
      { id: `line-edit-${line.id}`, className: "form line-edit", noValidate: true },
      h("label", {}, "Discount type", kind),
      h("label", {}, "Discount", value),
      h("label", { className: "wide" }, "Note", note),
      h("div", { className: "actions" }, h("button", { type: "submit", className: "primary" }, "Apply")),
    );
    form.onsubmit = (event) => {
      event.preventDefault();
      const text = value.value.trim();
      let discount: sale.Discount | null = null;
      if (text !== "") {
        const amount = kind.value === "percent" ? (/^\d{1,3}$/.test(text) ? Number(text) : null) : sale.parseCents(text);
        if (amount === null || (kind.value === "percent" && amount > 100)) {
          markInvalid(value);
          value.focus();
          return alertUser("Enter a whole percent up to 100, or dollars such as 2.50.");
        }
        discount = kind.value === "percent" ? { kind: "percent", percent: amount } : { kind: "cents", cents: amount };
      }
      editing = null;
      editor = null;
      pendingSaleFocus = `${line.id}-edit`;
      void change((cart) => sale.setLineNote(sale.setDiscount(cart, line.id, discount), line.id, note.value.trim()))
        .then(() => { if (!pins.dead) announce(`Updated ${line.title}.`); }, () => {});
    };
    return form;
  }

  function renderSale(): void {
    const list = byId("lines");
    const sums = byId("sums");
    const t = totals();
    const active = document.activeElement as HTMLElement | null;
    const focused = pendingSaleFocus ?? active?.dataset.key;
    pendingSaleFocus = null;
    const typing = active && editor?.form.contains(active) ? active : null;
    const focusAfterRemoval = (index: number, suffix: string) => {
      const next = open.cart.lines[index + 1] ?? open.cart.lines[index - 1];
      pendingSaleFocus = next ? `${next.id}-${suffix}` : "";
    };
    const qtyButton = (line: sale.CartLine, index: number, key: string, label: string, text: string, quantity: number) => {
      const button = h("button", {
        type: "button",
        disabled: quantity > sale.MAX_QUANTITY,
        aria: { label },
        onclick: () => {
          if (quantity === 0) focusAfterRemoval(index, "less");
          void change((cart) => sale.setQuantity(cart, line.id, quantity))
            .then(() => {
              if (!pins.dead && quantity === 0) announce(`Removed ${line.title}.`);
            }, () => {});
        },
      }, text);
      button.dataset.key = `${line.id}-${key}`;
      return button;
    };
    list.replaceChildren(
      ...(open.cart.lines.length === 0
        ? [h("li", { className: "empty" }, profile ? "Scan an item to start a sale." : "Connect once to download the catalogue.")]
        : open.cart.lines.map((line, i) => {
            const amounts = t?.lines[i] ?? sale.lineAmounts(line);
            const expanded = editing === line.id;
            const edit = h("button", {
              type: "button",
              aria: {
                expanded: String(expanded),
                ...(expanded ? { controls: `line-edit-${line.id}` } : {}),
                label: `Edit discount or note for ${line.title}`,
              },
              onclick: () => {
                editing = editing === line.id ? null : line.id;
                editor = null;
                renderSale();
              },
            }, "Edit");
            edit.dataset.key = `${line.id}-edit`;
            const remove = h("button", {
              type: "button",
              aria: { label: `Remove ${line.title}` },
              onclick: () => {
                focusAfterRemoval(i, "remove");
                void change((c) => sale.removeLine(c, line.id))
                  .then(() => { if (!pins.dead) announce(`Removed ${line.title}.`); }, () => {});
              },
            }, "Remove");
            remove.dataset.key = `${line.id}-remove`;
            return h(
              "li",
              {},
              h("div", {},
                h("div", { className: "line-title" }, line.title),
                h("div", { className: "line-meta" },
                  `${money(line.unit_cents)} each`,
                  amounts.discount_cents > 0 ? `, ${money(amounts.discount_cents)} off` : "",
                  line.note ? `. ${line.note}` : ""),
              ),
              h("div", { className: "amount" }, money(amounts.net_cents)),
              h("div", { className: "line-controls" },
                qtyButton(line, i, "less", `One fewer ${line.title}`, "−", line.quantity - 1),
                h("span", { className: "qty" }, h("span", { className: "sr-only" }, "Quantity "), String(line.quantity)),
                qtyButton(line, i, "more", `One more ${line.title}`, "+", line.quantity + 1),
                edit,
                remove,
              ),
              expanded && (editor?.id === line.id ? editor : (editor = { id: line.id, form: lineEditor(line) })).form,
            );
          })),
    );
    if (focused !== undefined) {
      if (focused === "") {
        if (panel.kind === "find") scanInput.focus({ preventScroll: true });
      } else {
        const target = list.querySelector<HTMLButtonElement>(`[data-key="${focused}"]`);
        if (target && !target.disabled) target.focus();
        else if (focused.endsWith("-more")) list.querySelector<HTMLElement>(`[data-key="${focused.slice(0, -5)}-less"]`)?.focus();
      }
    }
    typing?.focus();
    // New lines go at the bottom; keep the latest one in sight.
    if (open.cart.lines.length > lineCount) list.scrollTop = list.scrollHeight;
    lineCount = open.cart.lines.length;
    const rows: [string, number][] = t
      ? [["Subtotal", t.subtotal_cents], ...t.tax.components.map((c): [string, number] => [c.kind, c.collected_cents])]
      : [];
    sums.replaceChildren(...rows.flatMap(([label, cents]) => [h("dt", {}, label), h("dd", {}, money(cents))]));
    const totalEl = byId("total");
    const nextTotal = behind ? "—" : money(t?.total_cents ?? 0);
    if (totalEl.textContent !== nextTotal) totalEl.textContent = nextTotal;
    byId<HTMLButtonElement>("pay").disabled = behind || panel.kind === "pay" || sale.isEmptyCart(open.cart);
    byId<HTMLButtonElement>("clear").disabled = sale.isEmptyCart(open.cart);
    offerUpdate();
  }

  async function complete(): Promise<void> {
    if (saving || pins.locked || pins.dead || !pins.ready) return;
    saving = true;
    const result = await store.completeSale({
      rev: open.rev,
      sale_id: crypto.randomUUID(),
      sold_at: new Date(),
      staff_id: pins.staffId(),
    });
    saving = false;
    if (pins.dead) return;
    // After an upgrade by a newer till the reload also fails; the message below must still show.
    open = await store.loadCart().catch(() => open);
    if (pins.dead) return;
    if (result.ok) {
      resetEditing("completed");
      alertUser("");
      channel?.postMessage("changed");
      show({ kind: "done", sale_id: result.sale.sale_id });
      announce(`Sale saved. Change ${money(result.sale.change_cents)}.`);
      void drain();
      return;
    }
    const error = result.error;
    if (error.kind === "cart_changed") resetEditing("other_tab");
    // Another tab may have downloaded the catalogue the clock is behind.
    if (error.kind === "clock_behind") catalogueAt = await store.catalogueAt();
    alertUser(till.saleFailed(error, money));
    render();
  }

  /** Records a tender and finishes the sale when nothing is left to pay. */
  async function tender(fn: (cart: sale.Cart) => sale.Cart): Promise<void> {
    // A double tap must not record the money twice.
    if (tendering || !clockOk()) return;
    tendering = true;
    try {
      await change(fn);
      if (pins.dead || !clockOk()) return;
      const total = totals()!.total_cents;
      const paid = sale.settle(total, open.cart.tenders);
      if (paid.remaining_cents === 0 && open.cart.card === null) await complete();
      else {
        const nextCashDue = sale.settle(total, [...open.cart.tenders, { kind: "cash", tendered_cents: 0 }]).remaining_cents;
        announce(`Payment added. Cash due ${money(nextCashDue)}.`);
      }
    } catch {
      // `change` has already said why.
    } finally {
      tendering = false;
    }
  }

  const heading = (text: string) => h("h2", { tabIndex: -1 }, text);
  const back = () => h("button", { type: "button", onclick: () => show({ kind: "find" }) }, "Back to scanning");

  function payPanel(): Node[] {
    const total = totals()!.total_cents;
    const paid = sale.settle(total, open.cart.tenders);
    const owing = Math.max(total - paid.card_cents - paid.cash_tendered_cents, 0);
    const nodes: Node[] = [heading("Payment")];

    if (open.cart.tenders.length > 0) {
      nodes.push(
        h("ul", { className: "rows" }, ...open.cart.tenders.map((t, i) =>
          h("li", {},
            h("span", { className: "grow" }, t.kind === "cash" ? "Cash" : `Card, approval ${t.approval_ref}`),
            h("span", { className: "amount" }, money(t.kind === "cash" ? t.tendered_cents : t.amount_cents)),
            h("button", {
              type: "button",
              aria: {
                label: t.kind === "cash"
                  ? `Remove cash payment, ${money(t.tendered_cents)}`
                  : `Remove card payment, approval ${t.approval_ref}, ${money(t.amount_cents)}`,
              },
              onclick: () => {
                if (t.kind === "card" && !confirm("This card was charged. Refund it on the terminal before removing it. Remove?")) return;
                void change((c) => sale.removeTender(c, i)).then(() => { if (!pins.dead) announce("Payment removed."); }, () => {});
              },
            }, "Remove"),
          ))),
      );
    }

    const attempt = open.cart.card;
    if (attempt) {
      const terminal = options.terminal;
      const ref = h("input", { maxLength: 40 });
      const run = (work: Promise<unknown>) => void work.catch(() => {});
      nodes.push(
        h("p", { className: "notice" },
          `Card payment of ${money(attempt.amount_cents)}: ${attempt.status === "unknown" ? "outcome unknown" : "waiting"}. Do not charge again. Check the terminal.`),
        h("div", { className: "actions" },
          terminal ? h("button", { type: "button", className: "primary", onclick: () => run(checkCard(change, terminal, attempt.attempt_id)) }, "Check again") : null,
          terminal ? h("button", { type: "button", onclick: () => run(cancelCard(change, terminal, attempt.attempt_id)) }, "Cancel on terminal") : null,
        ),
        h("label", {}, "Approval code on the terminal", ref),
        h("div", { className: "actions" },
          h("button", { type: "button", onclick: () => act((c) => sale.resolveCardByHand(c, attempt.attempt_id, { approved: true, approval_ref: ref.value })) }, "It was approved"),
          h("button", { type: "button", onclick: () => confirm("Confirm the terminal shows no charge.") && act((c) => sale.resolveCardByHand(c, attempt.attempt_id, { approved: false })) }, "It was not charged"),
        ),
        back(),
      );
      return nodes;
    }

    if (owing === 0 || paid.remaining_cents === 0) {
      nodes.push(h("button", { type: "button", className: "primary", onclick: () => void complete() }, "Finish sale"), back());
      return nodes;
    }

    // What cash would have to cover, rounded.
    const cashDue = sale.settle(total, [...open.cart.tenders, { kind: "cash", tendered_cents: 0 }]).remaining_cents;
    const cash = h("input", { inputMode: "decimal" });
    const cardAmount = h("input", { inputMode: "decimal", value: (owing / 100).toFixed(2) });
    const approval = h("input", { maxLength: 40, autocomplete: "off" });
    const cardCents = () => {
      const cents = sale.parseCents(cardAmount.value);
      if (cents !== null && cents > 0 && cents <= owing) return cents;
      markInvalid(cardAmount);
      cardAmount.focus();
      alertUser(`Enter a card amount up to ${money(owing)}.`);
      return null;
    };

    const cashForm = h("form", { className: "form", noValidate: true },
      h("label", {}, "Other cash amount", cash),
      h("div", {}, h("button", { type: "submit" }, "Take cash")),
    );
    cashForm.onsubmit = (event) => {
      event.preventDefault();
      const cents = sale.parseCents(cash.value);
      if (cents === null) {
        markInvalid(cash);
        cash.focus();
        return alertUser("Enter the cash received, such as 20.00.");
      }
      void tender((c) => sale.addCashTender(c, cents));
    };

    const cardForm = h("form", { className: "form", noValidate: true },
      h("label", {}, "Card amount", cardAmount),
      h("label", {}, "Approval code", approval),
      h("div", { className: "actions" },
        h("button", { type: "submit" }, "Card approved on terminal"),
        options.terminal ? h("button", {
          type: "button",
          onclick: () => {
            const cents = cardCents();
            if (cents === null || !clockOk()) return;
            void chargeCard(change, options.terminal!, crypto.randomUUID(), cents)
              .then(() => !pins.dead && clockOk() && sale.settle(totals()!.total_cents, open.cart.tenders).remaining_cents === 0 && !open.cart.card ? complete() : undefined)
              .catch(() => {});
          },
        }, "Send to terminal") : null,
      ),
    );
    cardForm.onsubmit = (event) => {
      event.preventDefault();
      const cents = cardCents();
      if (cents === null) return;
      try {
        sale.assertApprovalRef(approval.value);
      } catch (error) {
        markInvalid(approval);
        approval.focus();
        return alertUser((error as Error).message);
      }
      void tender((c) => sale.addStandaloneCardTender(c, cents, approval.value));
    };

    const roundingNote = till.cashRoundingNote(cashDue, owing, money);
    nodes.push(h("p", { className: "due" }, `Cash due ${money(cashDue)}`));
    if (roundingNote) nodes.push(h("p", { className: "line-meta" }, roundingNote));
    nodes.push(
      h("div", { className: "quick" }, ...sale.quickCashAmounts(cashDue).map((cents, i) =>
        h("button", { type: "button", className: i === 0 ? "primary" : "", onclick: () => void tender((c) => sale.addCashTender(c, cents)) },
          i === 0 ? `Exact ${money(cents)}` : money(cents)),
      )),
      cashForm,
      h("h3", {}, "Card"),
      cardForm,
      back(),
    );
    return nodes;
  }

  async function printReceipt(sale_id: string): Promise<void> {
    if (pins.locked) return;
    const stored = await store.getSale(sale_id);
    if (pins.locked) return;
    if (!stored) return alertUser("That sale is no longer on this device.");
    byId("print").innerHTML = receiptHtml(receiptModel(JSON.parse(stored.body), stored.state === "synced", till.receiptLocale(profile, pickedLocale)));
    window.print();
  }

  const printControls = (print: () => void, onLanguage?: () => void) => {
    const language = h("select", { aria: { label: "Receipt language" } },
      h("option", { value: "en-CA" }, "English"),
      h("option", { value: "fr-CA" }, "Français"));
    language.value = till.receiptLocale(profile, pickedLocale);
    language.onchange = () => {
      pickedLocale = language.value as MoneyLocale;
      onLanguage?.();
    };
    return h("div", { className: "actions" },
      h("button", { type: "button", onclick: print }, "Print receipt"),
      h("div", {}, language));
  };

  async function donePanel(sale_id: string): Promise<Node[]> {
    const stored = await store.getSale(sale_id);
    if (!stored) return [heading("Sale saved"), back()];
    const doc = JSON.parse(stored.body) as sale.SaleDocument;
    return [
      heading("Sale saved"),
      h("p", {}, `Receipt ${doc.receipt_number}`),
      h("p", { className: "due" }, `Change ${money(doc.change_cents)}`),
      printControls(() => void printReceipt(sale_id)),
      h("button", { type: "button", className: "primary", onclick: () => show({ kind: "find" }) }, "Next sale"),
    ];
  }

  function download({ name, text }: till.SavedFile): void {
    const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    h("a", { href: url, download: name }).click();
    // Revoking at once can cancel the download.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  async function saveCopies(ids: string[], file: (sales: StoredSale[]) => till.SavedFile): Promise<void> {
    try {
      const sales = (await Promise.all(ids.map((id) => store.getSale(id)))).filter((s) => s !== undefined);
      if (pins.dead) return;
      if (sales.length < ids.length) return alertUser("That sale is no longer on this device.");
      download(file(sales));
    } catch {
      if (!pins.dead) alertUser("Could not read the sale on this device. Reload the till.");
    }
  }

  async function salesPanel(): Promise<Node[]> {
    const rows = await store.recentSales(20);
    const attention = await store.outbox("parked");
    const seen = new Set(attention.map((e) => e.sale_id));
    const state = { pending: "Waiting to send", parked: "Needs attention", synced: "Sent" };
    return [
      heading("Sales on this till"),
      h("div", { className: "actions" },
        h("button", { type: "button", onclick: () => void drain(true).then(render, () => {}) }, "Send now"),
        attention.length > 0
          ? h("button", { type: "button", onclick: () => void saveCopies(attention.map((e) => e.sale_id), till.saleCopies) }, "Save all that need attention")
          : null,
        back()),
      h("ul", { className: "rows" }, ...[...attention, ...rows.filter((r) => !seen.has(r.sale_id))].map((entry) =>
        h("li", {},
          h("span", { className: "grow" },
            h("strong", {}, entry.receipt_number), ` ${state[entry.state]}`,
            entry.problem ? h("div", { className: "line-meta" }, entry.problem) : null),
          entry.state === "parked"
            ? h("button", { type: "button", aria: { label: `Send again, receipt ${entry.receipt_number}` }, onclick: () => void store.requeue(entry.sale_id).then(() => drain(true)).then(render, () => {}) }, "Send again")
            : null,
          entry.state === "parked"
            ? h("button", { type: "button", aria: { label: `Save a copy, receipt ${entry.receipt_number}` }, onclick: () => void saveCopies([entry.sale_id], ([s]) => till.saleCopy(s!)) }, "Save a copy")
            : null,
          h("button", { type: "button", aria: { label: `Print receipt ${entry.receipt_number}` }, onclick: () => void printReceipt(entry.sale_id) }, "Print"),
        ))),
      rows.length === 0 ? h("p", {}, "No sales yet.") : h("p", { className: "line-meta" }, "A sale that needs attention stays here. Save a copy to give a manager or bookkeeper the sale exactly as recorded; it also stays on the till. Ask a manager to check the server before sending it again."),
    ];
  }

  const refunds = createRefundScreen({
    store,
    money,
    alertUser,
    announce,
    printControls,
    locale: () => till.receiptLocale(profile, pickedLocale),
    staffId: () => pins.requestStaffId(),
    isTrustedTill: () => pins.isTrustedTill(),
    isOfflinePin: () => pins.isOfflinePin(),
    onUnauthorized: () => void pins.confirmUnauthorized(),
    onLocked: (_msg, info) => pins.onServerLocked(info),
    onTillHeaders: (headers) => pins.observeHeaders(headers),
    onNeedsReauth: () => pins.onNeedsReauth(),
    isLocked: () => pins.locked,
    requestApproval: (submit) => pins.requestApproval(submit),
    onSaved: () => {
      channel?.postMessage("changed");
      void renderRefundButton().catch(() => {});
      if (!refunds.desk.signedOut) return;
      signedOut = true;
      void renderStatus().catch(() => {});
    },
    draw: () => {
      if (panel.kind === "refund") renderPanel();
    },
    close: () => show({ kind: "find" }),
  });

  async function renderRefundButton(): Promise<void> {
    if (pins.dead) return;
    refundOpen = (await store.loadRefund()) !== undefined;
    if (pins.dead) return;
    const button = byId("refund-button");
    button.textContent = refundOpen ? "Finish refund" : "Refund";
    button.classList.toggle("primary", refundOpen);
    offerUpdate();
  }

  let drawn = 0;
  let kept = "";
  function renderPanel(): void {
    if (pins.dead) return;
    pins.onSaleStateChanged();
    const box = byId("panel");
    byId("side").setAttribute("aria-label", PANEL_LABEL[panel.kind]);
    byId("find").hidden = byId("more").hidden = panel.kind !== "find";
    box.hidden = panel.kind === "find";
    box.dataset.kind = panel.kind;
    // A background refresh must not wipe an amount, approval code or reason being typed.
    const key =
      panel.kind === "pay" ? `pay/${open.rev}/${totals()!.total_cents}` : panel.kind === "refund" ? `refund/${refunds.desk.version}` : "";
    if (key !== "" && key === kept) return;
    kept = key;
    const turn = ++drawn;
    if (panel.kind === "find") return box.replaceChildren();
    if (panel.kind === "refund") return void refunds.render(box, () => !pins.dead && turn === drawn);
    if (panel.kind === "pay") {
      const hadFocus = document.activeElement !== null && box.contains(document.activeElement);
      box.replaceChildren(...payPanel());
      if (hadFocus) box.querySelector<HTMLElement>("h2")?.focus();
      return;
    }
    const work = panel.kind === "done" ? donePanel(panel.sale_id) : salesPanel();
    void work.then((nodes) => {
      if (pins.dead || turn !== drawn) return;
      box.replaceChildren(...nodes);
      box.querySelector<HTMLElement>("h2")?.focus();
    }).catch(() => {});
  }

  function renderAllButPanel(): void {
    if (pins.dead) return;
    showClock();
    byId("store-name").textContent = profile?.name ?? "Endpaper till";
    byId("prices").textContent = till.pricesFrom(catalogueAt, profile?.time_zone);
    renderSale();
    pins.onSaleStateChanged();
    void renderStatus().catch(() => {});
  }

  function render(): void {
    if (pins.dead) return;
    if (panel.kind === "pay" && sale.isEmptyCart(open.cart)) panel = { kind: "find" };
    renderAllButPanel();
    renderPanel();
  }

  async function renderStatus(): Promise<void> {
    if (pins.dead) return;
    const [pending, parked, state] = await Promise.all([store.outbox("pending"), store.outbox("parked"), store.syncState()]);
    if (pins.dead) return;
    const showSignIn = pins.mode === "legacy" && (signedOut || state.blocked === "sign_in");
    byId("sign-in").hidden = !showSignIn;
    byId("status").textContent = statusLine({
      online: navigator.onLine,
      blocked: pins.mode === "legacy" ? state.blocked : state.blocked === "unreachable" ? "unreachable" : null,
      pending: pending.length,
      parked: parked.length,
    });
  }

  // A background try says nothing when it fails, unless there are no prices at all.
  const refreshCatalogue = till.oneAtATime(async (asked) => {
    const loud = () => asked() || !profile;
    triedAt = Date.now();
    try {
      const response = await fetch("/api/pos/catalogue", { cache: "no-store" });
      if (pins.dead) return;
      pins.observeHeaders(parseTillHeaders(response.headers));
      if (pins.dead) return;
      if (response.status === 401) {
        await pins.confirmUnauthorized();
        if (pins.dead) return;
        signedOut = catalogueRefused = true;
        void renderStatus().catch(() => {});
        if (loud() && pins.mode === "legacy") alertUser("Sign in to download the catalogue.");
        return;
      }
      if (response.status === 403) {
        if (pins.dead) return;
        signedOut = catalogueRefused = true;
        void renderStatus().catch(() => {});
        if (loud()) alertUser("Sign in to download the catalogue.");
        return;
      }
      if (response.status === 409) {
        const reply = (await response.json().catch(() => null)) as { message?: unknown } | null;
        if (pins.dead) return;
        if (typeof reply?.message === "string") {
          signedOut = false;
          catalogueRefused = true;
          void renderStatus().catch(() => {});
          if (loud()) alertUser(reply.message);
          return;
        }
      }
      if (!response.ok) throw new Error();
      const snapshot = parseCatalogue(await response.json());
      if (pins.dead) return;
      // New prices must not move an open payment; a later try brings them.
      if (!asked() && panel.kind === "pay") {
        triedAt = 0;
        return;
      }
      await store.replaceCatalogue(snapshot);
      if (pins.dead) return;
      profile = await store.profile();
      catalogueAt = await store.catalogueAt();
      if (pins.dead) return;
      ahead = till.clockAhead(new Date(), snapshot.generated_at);
      if (catalogueRefused) alertUser("");
      signedOut = catalogueRefused = false;
      // Sales held for a sign-in can go now, whatever wait an earlier failure left them with.
      void drain((await store.syncState()).blocked === "sign_in");
      if (asked()) announce("Catalogue updated.");
      // The panel is left alone, so focus stays where it is.
      renderAllButPanel();
    } catch {
      if (pins.dead) return;
      if (loud()) alertUser("Catalogue not downloaded. The previous one is still in use. Try again when online.");
    }
  });

  function refreshIfDue(reason: till.RefreshReason): void {
    if (!navigator.onLine) return;
    // Wait out an open payment, then try on the next tick.
    if (panel.kind === "pay") {
      triedAt = 0;
      return;
    }
    if (till.refreshDue(reason, { now: Date.now(), catalogueAt, triedAt, ahead })) {
      void refreshCatalogue(false).catch(() => {});
    }
  }

  /** Notices the clock going wrong or coming right without a reload. */
  function checkClock(): void {
    if ((clockProblem(new Date(), catalogueAt) !== null) !== behind) render();
  }

  function offerUpdate(): void {
    if (pins.dead) return;
    byId("update").hidden = !(waiting && pins.staffId() === null);
  }

  async function registerWorker(): Promise<void> {
    if (!("serviceWorker" in navigator)) return;
    const registration = await navigator.serviceWorker.register("sw.js");
    const ready = (worker: ServiceWorker | null) => {
      if (worker && navigator.serviceWorker.controller) {
        waiting = worker;
        offerUpdate();
      }
    };
    ready(registration.waiting);
    registration.onupdatefound = () => {
      const next = registration.installing;
      next?.addEventListener("statechange", () => next.state === "installed" && ready(next));
    };
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && navigator.onLine) void registration.update().catch(() => {});
    });
  }

  byId("update").onclick = async () => {
    if (pins.dead) return;
    // Another tab may have started a sale since the button appeared.
    open = await store.loadCart();
    if (pins.dead) return;
    if (!waiting || pins.staffId() !== null || pins.dead) return;
    navigator.serviceWorker.addEventListener("controllerchange", () => location.reload(), { once: true });
    waiting.postMessage("activate");
  };
  byId<HTMLAnchorElement>("sign-in").href = "/admin/login?next=till";
  byId("pay").onclick = () => {
    if (pins.dead || !pins.ready) return;
    if (clockOk()) show({ kind: "pay" });
  };
  byId("clear").onclick = () => {
    if (pins.dead) return;
    if (open.cart.card) return alertUser("Resolve the card payment before clearing the sale.");
    const charged = open.cart.tenders.some((t) => t.kind === "card");
    const question = charged ? "A card was charged. Refund it on the terminal first. Clear the sale?" : "Clear the whole sale?";
    if (!confirm(question)) return;
    void change(() => sale.emptyCart()).then(() => {
      if (pins.dead) return;
      resetEditing("cleared");
      renderSale();
      announce("Sale cleared.");
    }, () => {});
    show({ kind: "find" });
  };
  byId("sales-button").onclick = () => show({ kind: "sales" });
  byId("refund-button").onclick = () => {
    if (panel.kind === "refund") return;
    if (pins.isOfflinePin()) {
      alertUser(OFFLINE_REAUTH_MESSAGE);
      if (navigator.onLine) pins.onNeedsReauth();
      return;
    }
    alertUser("");
    show({ kind: "refund" });
    refunds.open();
  };
  byId("manual-button").onclick = () => {
    manualForm({ isbn: null, barcode: null });
    byId("manual").querySelector("input")?.focus();
  };
  byId("refresh").onclick = () => void refreshCatalogue(true).catch(() => {});
  byId<HTMLFormElement>("scan-form").onsubmit = (event) => {
    event.preventDefault();
    if (pins.dead || !pins.ready) return;
    if (scanInput.value.trim() !== "") void lookUp(scanInput.value, false);
  };

  const collect = createScanCollector({ now: () => performance.now() });
  let before: { field: HTMLInputElement; value: string } | null = null;
  let booted = false;
  document.addEventListener("pointerdown", () => pins.recordActivity(), true);
  document.addEventListener("touchstart", () => pins.recordActivity(), true);
  document.addEventListener("keydown", (event) => {
    if (pins.dead) {
      event.preventDefault();
      return;
    }
    if (!booted || !pins.ready) {
      event.preventDefault();
      return;
    }
    if (pins.handleKeydown(event)) return;
    const target = event.target as HTMLElement;
    const field = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
    const outcome = collect({
      key: event.key,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
      target: field ? "text-field" : "other",
    });
    if (outcome.starts) before = target instanceof HTMLInputElement ? { field: target, value: target.value } : null;
    if (outcome.consume) event.preventDefault();
    if (!outcome.scan) return;
    const { code, typedIntoField } = outcome.scan;
    // The scanner typed into whatever had focus; take its text back out.
    if (typedIntoField && before?.field === target) {
      before.field.value = before.value;
      // What the screen remembers of the field goes back too, or a redraw would bring the scan back.
      before.field.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (panel.kind === "refund" && refunds.scanned(code)) return;
    void lookUp(code, true);
  }, true);

  document.addEventListener("focusout", () => setTimeout(focusScan, 0));
  window.addEventListener("online", () => {
    if (pins.dead) return;
    void renderStatus().catch(() => {});
    pins.setOnline(true);
    void drain(true);
    refreshIfDue("online");
  });
  window.addEventListener("offline", () => {
    if (pins.dead) return;
    pins.setOnline(false);
    void renderStatus().catch(() => {});
  });
  document.addEventListener("visibilitychange", () => {
    if (pins.dead || document.visibilityState !== "visible") return;
    checkClock();
    void pins.checkAutoLock();
    void pins.refreshState();
    void drain();
    refreshIfDue("visible");
  });
  setInterval(() => {
    if (pins.dead) return;
    checkClock();
    void pins.checkAutoLock();
    refreshIfDue("tick");
  }, 15_000);
  if (channel) {
    channel.onmessage = async (event: MessageEvent) => {
      if (event.data !== "changed" || pins.dead) return;
      open = await store.loadCart();
      if (pins.dead) return;
      profile = await store.profile();
      catalogueAt = await store.catalogueAt();
      if (pins.dead) return;
      resetEditing("other_tab");
      await refunds.desk.changedElsewhere();
      if (pins.dead) return;
      void renderRefundButton().catch(() => {});
      render();
    };
  }

  render();
  void renderRefundButton().catch(() => {});
  await pins.boot();
  if (pins.dead) return;
  booted = true;
  if (!pins.padOpen) focusScan();
  void registerWorker().catch(() => {
    try {
      alertUser("Offline use is not available in this browser window.");
    } catch {
      // The page was torn down while a background check was still running.
    }
  });
  void requestPersistence(navigator.storage);
  void drain();
  if (navigator.onLine) void refreshCatalogue(false).catch(() => {});
}
