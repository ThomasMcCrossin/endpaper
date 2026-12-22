import { fmtCad, type MoneyLocale, type TaxClass } from "@endpaper/domain";
import { cancelCard, chargeCard, checkCard, type CardTerminal } from "../card.ts";
import { parseCatalogue, type CatalogueItem } from "../catalogue.ts";
import { receiptHtml, receiptModel } from "../receipt.ts";
import * as sale from "../sale.ts";
import { createScanCollector, parseScan, type UnreadableReason } from "../scan.ts";
import { statusLine } from "../status.ts";
import { openStore, requestPersistence, type OpenCart, type PosStore } from "../store.ts";
import { createSync, httpTransport } from "../sync.ts";
import { byId, h } from "./dom.ts";

/** No terminal adapter ships yet. A host that has one passes it to `start`. */
export interface AppOptions {
  terminal?: CardTerminal;
}

type Panel = { kind: "find" } | { kind: "pay" } | { kind: "done"; sale_id: string } | { kind: "sales" };

const UNREADABLE: Record<UnreadableReason, string> = {
  empty: "Nothing was read.",
  bad_check_digit: "Misread barcode: the check digit is wrong. Scan it again.",
  bad_length: "Incomplete barcode. Scan it again.",
  bad_characters: "Not a barcode or SKU.",
};

export async function start(options: AppOptions = {}): Promise<void> {
  const store: PosStore = await openStore();
  const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("endpaper-pos") : null;
  let open: OpenCart = await store.loadCart();
  let profile = await store.profile();
  let panel: Panel = { kind: "find" };
  let editing: string | null = null;
  // Kept across re-renders so a scan does not wipe what the cashier is typing.
  let editor: { id: string; form: HTMLElement } | null = null;
  let lineCount = 0;
  let locale: MoneyLocale = "en-CA";
  let saving = false;
  let tendering = false;
  let waiting: ServiceWorker | null = null;
  // What the last catalogue request said: the server wants a sign-in, or explained why it has none to give.
  let signedOut = false;
  let catalogueRefused = false;

  const money = (cents: number) => fmtCad(cents);
  const today = () => sale.storeDate(new Date(), profile!.time_zone);
  const totals = () => sale.cartTotals(open.cart, profile!.province, today());

  const scanInput = byId<HTMLInputElement>("scan");
  const announce = (message: string) => (byId("announce").textContent = message);

  function alertUser(message: string): void {
    const box = byId("alert");
    box.textContent = message;
    box.hidden = message === "";
  }

  const sync = createSync({
    store,
    transport: httpTransport(),
    locks: navigator.locks as never,
    onChange: () => void renderStatus(),
  });
  const drain = (ignoreBackoff = false) =>
    sync.drain({ ignoreBackoff }).catch(() => alertUser("Could not read the unsent sales on this device. Reload the till."));

  /** Saves a cart change, then shows what was saved. */
  async function change(fn: (cart: sale.Cart) => sale.Cart): Promise<{ cart: sale.Cart }> {
    try {
      open = await store.updateCart(fn);
    } catch (error) {
      alertUser(
        error instanceof DOMException
          ? "Not saved on this device. Free some storage, then try again."
          : (error as Error).message,
      );
      throw error;
    }
    alertUser("");
    channel?.postMessage("changed");
    render();
    return open;
  }
  const act = (fn: (cart: sale.Cart) => sale.Cart) => void change(fn).catch(() => {});

  function focusScan(): void {
    const active = document.activeElement;
    // Never take focus from another control.
    if (panel.kind === "find" && (!active || active === document.body)) scanInput.focus({ preventScroll: true });
  }

  function show(next: Panel): void {
    panel = next;
    render();
    // Stacked on a phone, the panel is above the sale.
    window.scrollTo(0, 0);
    if (next.kind === "find") scanInput.focus({ preventScroll: true });
    else byId("panel").querySelector<HTMLElement>("h2")?.focus();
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
      byId("results").replaceChildren();
      byId("manual").replaceChildren();
      scanInput.value = "";
      announce(`Added ${item.title}, ${money(item.price_cents)}.`);
      focusScan();
    }, () => announce("Not added."));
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
      h("h3", { className: "wide" }, code ? `Manual entry for ${code}` : "Manual entry"),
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
      const cents = sale.parseCents(price.value);
      if (title.value.trim() === "" || cents === null) {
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
        byId("manual").replaceChildren();
        announce(`Added ${title.value.trim()}.`);
        scanInput.focus();
      }, () => announce("Not added."));
    };
    byId("manual").replaceChildren(form);
  }

  async function lookUp(raw: string, scanned: boolean): Promise<void> {
    if (!profile) return alertUser("No catalogue yet. Connect and press Refresh catalogue.");
    if (panel.kind !== "find") show({ kind: "find" });
    byId("results").replaceChildren();
    byId("manual").replaceChildren();
    const scan = parseScan(raw);
    // Typed text with a digit may be a SKU; anything else typed is a title search.
    const looksLikeCode = scanned || /^[\d\s-]{6,}[\dXx]$/.test(raw.trim()) || /^\S*\d\S*$/.test(raw.trim());
    const found = looksLikeCode ? await store.findByCode(scan) : [];
    if (found.length === 1) return addCatalogueItem(found[0]!);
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
      return;
    }
    const matches = await store.search(raw);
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
      { className: "form line-edit", noValidate: true },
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
          return alertUser("Enter a whole percent up to 100, or dollars such as 2.50.");
        }
        discount = kind.value === "percent" ? { kind: "percent", percent: amount } : { kind: "cents", cents: amount };
      }
      editing = null;
      editor = null;
      act((cart) => sale.setLineNote(sale.setDiscount(cart, line.id, discount), line.id, note.value.trim()));
    };
    return form;
  }

  function renderSale(): void {
    const list = byId("lines");
    const sums = byId("sums");
    const t = profile ? totals() : null;
    const active = document.activeElement as HTMLElement | null;
    const focused = active?.dataset.key;
    const typing = active && editor?.form.contains(active) ? active : null;
    const qtyButton = (line: sale.CartLine, key: string, label: string, text: string, quantity: number) => {
      const button = h("button", {
        type: "button",
        disabled: quantity > sale.MAX_QUANTITY,
        aria: { label },
        onclick: () => act((cart) => sale.setQuantity(cart, line.id, quantity)),
      }, text);
      button.dataset.key = `${line.id}-${key}`;
      return button;
    };
    list.replaceChildren(
      ...(open.cart.lines.length === 0
        ? [h("li", { className: "empty" }, profile ? "Scan an item to start a sale." : "Connect once to download the catalogue.")]
        : open.cart.lines.map((line, i) => {
            const amounts = t!.lines[i]!;
            const edit = h("button", {
              type: "button",
              aria: { expanded: String(editing === line.id), label: `Edit discount or note for ${line.title}` },
              onclick: () => {
                editing = editing === line.id ? null : line.id;
                editor = null;
                renderSale();
              },
            }, "Edit");
            edit.dataset.key = `${line.id}-edit`;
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
                qtyButton(line, "less", `One fewer ${line.title}`, "−", line.quantity - 1),
                h("span", { className: "qty", aria: { label: "Quantity" } }, String(line.quantity)),
                qtyButton(line, "more", `One more ${line.title}`, "+", line.quantity + 1),
                edit,
                h("button", { type: "button", aria: { label: `Remove ${line.title}` }, onclick: () => act((c) => sale.removeLine(c, line.id)) }, "Remove"),
              ),
              editing === line.id && (editor?.id === line.id ? editor : (editor = { id: line.id, form: lineEditor(line) })).form,
            );
          })),
    );
    if (focused) list.querySelector<HTMLElement>(`[data-key="${focused}"]`)?.focus();
    typing?.focus();
    // New lines go at the bottom; keep the latest one in sight.
    if (open.cart.lines.length > lineCount) list.scrollTop = list.scrollHeight;
    lineCount = open.cart.lines.length;
    const rows: [string, number][] = t
      ? [["Subtotal", t.subtotal_cents], ...t.tax.components.map((c): [string, number] => [c.kind, c.collected_cents])]
      : [];
    sums.replaceChildren(...rows.flatMap(([label, cents]) => [h("dt", {}, label), h("dd", {}, money(cents))]));
    byId("total").textContent = money(t?.total_cents ?? 0);
    byId<HTMLButtonElement>("pay").disabled = panel.kind === "pay" || sale.isEmptyCart(open.cart);
    byId<HTMLButtonElement>("clear").disabled = sale.isEmptyCart(open.cart);
    offerUpdate();
  }

  async function complete(): Promise<void> {
    if (saving) return;
    saving = true;
    const result = await store.completeSale({ rev: open.rev, sale_id: crypto.randomUUID(), sold_at: new Date() });
    saving = false;
    open = await store.loadCart();
    if (result.ok) {
      alertUser("");
      channel?.postMessage("changed");
      show({ kind: "done", sale_id: result.sale.sale_id });
      announce(`Sale saved. Change ${money(result.sale.change_cents)}.`);
      void drain();
      return;
    }
    const error = result.error;
    alertUser(
      error.kind === "not_saved"
        ? `Sale not saved. ${error.reason} Keep this screen open, free some storage, and try again.`
        : error.kind === "insufficient"
          ? `${money(error.remaining_cents)} is still owed.`
          : error.kind === "card_exceeds_total"
            ? `Card payments exceed the total by ${money(error.excess_cents)}. Refund on the terminal and remove that payment.`
            : error.kind === "card_unresolved"
              ? "Resolve the card payment first."
              : error.kind === "cart_changed"
                ? "The sale changed in another window. Check it and try again."
                : error.kind === "no_catalogue"
                  ? "No catalogue yet. Connect and press Refresh catalogue."
                  : "Add an item first.",
    );
    render();
  }

  /** Records a tender and finishes the sale when nothing is left to pay. */
  async function tender(fn: (cart: sale.Cart) => sale.Cart): Promise<void> {
    // A double tap must not record the money twice.
    if (tendering) return;
    tendering = true;
    try {
      await change(fn);
      const paid = sale.settle(totals().total_cents, open.cart.tenders);
      if (paid.remaining_cents === 0 && open.cart.card === null) await complete();
    } catch {
      // `change` has already said why.
    } finally {
      tendering = false;
    }
  }

  const heading = (text: string) => h("h2", { tabIndex: -1 }, text);
  const back = () => h("button", { type: "button", onclick: () => show({ kind: "find" }) }, "Back to scanning");

  function payPanel(): Node[] {
    const total = totals().total_cents;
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
              onclick: () => {
                if (t.kind === "card" && !confirm("This card was charged. Refund it on the terminal before removing it. Remove?")) return;
                act((c) => sale.removeTender(c, i));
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
      if (cents === null) return alertUser("Enter the cash received, such as 20.00.");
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
            if (cents === null) return;
            void chargeCard(change, options.terminal!, crypto.randomUUID(), cents)
              .then(() => sale.settle(totals().total_cents, open.cart.tenders).remaining_cents === 0 && !open.cart.card ? complete() : undefined)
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
        return alertUser((error as Error).message);
      }
      void tender((c) => sale.addStandaloneCardTender(c, cents, approval.value));
    };

    nodes.push(
      h("p", { className: "due" }, `Cash due ${money(cashDue)}`),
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
    const stored = await store.getSale(sale_id);
    if (!stored) return alertUser("That sale is no longer on this device.");
    byId("print").innerHTML = receiptHtml(receiptModel(JSON.parse(stored.body), stored.state === "synced", locale));
    window.print();
  }

  const printControls = (sale_id: string) => {
    const language = h("select", { aria: { label: "Receipt language" } },
      h("option", { value: "en-CA" }, "English"),
      h("option", { value: "fr-CA" }, "Français"));
    language.value = locale;
    language.onchange = () => (locale = language.value as MoneyLocale);
    return h("div", { className: "actions" },
      h("button", { type: "button", onclick: () => void printReceipt(sale_id) }, "Print receipt"),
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
      printControls(sale_id),
      h("button", { type: "button", className: "primary", onclick: () => show({ kind: "find" }) }, "Next sale"),
    ];
  }

  async function salesPanel(): Promise<Node[]> {
    const rows = await store.recentSales(20);
    const attention = await store.outbox("parked");
    const seen = new Set(attention.map((e) => e.sale_id));
    const state = { pending: "Waiting to send", parked: "Needs attention", synced: "Sent" };
    return [
      heading("Sales on this till"),
      h("div", { className: "actions" },
        h("button", { type: "button", onclick: () => void drain(true).then(render) }, "Send now"),
        back()),
      h("ul", { className: "rows" }, ...[...attention, ...rows.filter((r) => !seen.has(r.sale_id))].map((entry) =>
        h("li", {},
          h("span", { className: "grow" },
            h("strong", {}, entry.receipt_number), ` ${state[entry.state]}`,
            entry.problem ? h("div", { className: "line-meta" }, entry.problem) : null),
          entry.state === "parked"
            ? h("button", { type: "button", onclick: () => void store.requeue(entry.sale_id).then(() => drain(true)).then(render) }, "Send again")
            : null,
          h("button", { type: "button", onclick: () => void printReceipt(entry.sale_id) }, "Print"),
        ))),
      rows.length === 0 ? h("p", {}, "No sales yet.") : h("p", { className: "line-meta" }, "A sale that needs attention stays here. Ask a manager to check the server before sending it again."),
    ];
  }

  let drawn = 0;
  let payDrawn = "";
  function renderPanel(): void {
    const box = byId("panel");
    byId("find").hidden = panel.kind !== "find";
    box.hidden = panel.kind === "find";
    const turn = ++drawn;
    // A background refresh must not wipe an amount or approval code being typed.
    const payKey = panel.kind === "pay" ? `${open.rev}/${totals().total_cents}` : "";
    if (payKey !== "" && payKey === payDrawn) return;
    payDrawn = payKey;
    if (panel.kind === "find") return box.replaceChildren();
    if (panel.kind === "pay") return box.replaceChildren(...payPanel());
    const work = panel.kind === "done" ? donePanel(panel.sale_id) : salesPanel();
    void work.then((nodes) => {
      if (turn !== drawn) return;
      box.replaceChildren(...nodes);
      box.querySelector<HTMLElement>("h2")?.focus();
    });
  }

  function render(): void {
    if (panel.kind === "pay" && sale.isEmptyCart(open.cart)) panel = { kind: "find" };
    byId("store-name").textContent = profile?.name ?? "Endpaper till";
    renderSale();
    renderPanel();
    void renderStatus();
  }

  async function renderStatus(): Promise<void> {
    const [pending, parked, state] = await Promise.all([store.outbox("pending"), store.outbox("parked"), store.syncState()]);
    byId("sign-in").hidden = !(signedOut || state.blocked === "sign_in");
    byId("status").textContent = statusLine({
      online: navigator.onLine,
      blocked: state.blocked,
      pending: pending.length,
      parked: parked.length,
    });
  }

  async function refreshCatalogue(asked: boolean): Promise<void> {
    try {
      const response = await fetch("/api/pos/catalogue", { cache: "no-store" });
      if (response.status === 401 || response.status === 403) {
        signedOut = catalogueRefused = true;
        void renderStatus();
        return alertUser("Sign in to download the catalogue.");
      }
      if (response.status === 409) {
        const reply = (await response.json().catch(() => null)) as { message?: unknown } | null;
        if (typeof reply?.message === "string") {
          signedOut = false;
          catalogueRefused = true;
          void renderStatus();
          return alertUser(reply.message);
        }
      }
      if (!response.ok) throw new Error();
      await store.replaceCatalogue(parseCatalogue(await response.json()));
      profile = await store.profile();
      if (catalogueRefused) alertUser("");
      signedOut = catalogueRefused = false;
      // Sales held for a sign-in can go now, whatever wait an earlier failure left them with.
      void drain((await store.syncState()).blocked === "sign_in");
      if (asked) announce("Catalogue updated.");
      render();
    } catch {
      if (asked || !profile) alertUser("Catalogue not downloaded. The previous one is still in use. Try again when online.");
    }
  }

  function offerUpdate(): void {
    byId("update").hidden = !(waiting && sale.isEmptyCart(open.cart));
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
    // Another tab may have started a sale since the button appeared.
    open = await store.loadCart();
    if (!waiting || !sale.isEmptyCart(open.cart)) return render();
    navigator.serviceWorker.addEventListener("controllerchange", () => location.reload(), { once: true });
    waiting.postMessage("activate");
  };
  byId<HTMLAnchorElement>("sign-in").href = "/admin/login?next=till";
  byId("pay").onclick = () => show({ kind: "pay" });
  byId("clear").onclick = () => {
    if (open.cart.card) return alertUser("Resolve the card payment before clearing the sale.");
    const charged = open.cart.tenders.some((t) => t.kind === "card");
    const question = charged ? "A card was charged. Refund it on the terminal first. Clear the sale?" : "Clear the whole sale?";
    if (!confirm(question)) return;
    act(() => sale.emptyCart());
    show({ kind: "find" });
  };
  byId("sales-button").onclick = () => show({ kind: "sales" });
  byId("manual-button").onclick = () => {
    manualForm({ isbn: null, barcode: null });
    byId("manual").querySelector("input")?.focus();
  };
  byId("refresh").onclick = () => void refreshCatalogue(true);
  byId<HTMLFormElement>("scan-form").onsubmit = (event) => {
    event.preventDefault();
    if (scanInput.value.trim() !== "") void lookUp(scanInput.value, false);
  };

  const collect = createScanCollector({ now: () => performance.now() });
  let before: { field: HTMLInputElement; value: string } | null = null;
  document.addEventListener("keydown", (event) => {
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
    if (typedIntoField && before?.field === target) before.field.value = before.value;
    void lookUp(code, true);
  }, true);

  document.addEventListener("focusout", () => setTimeout(focusScan, 0));
  window.addEventListener("online", () => {
    void renderStatus();
    void drain(true);
    if (!profile) void refreshCatalogue(false);
  });
  window.addEventListener("offline", () => void renderStatus());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void drain();
  });
  if (channel) {
    channel.onmessage = async () => {
      open = await store.loadCart();
      render();
    };
  }

  render();
  focusScan();
  void registerWorker().catch(() => alertUser("Offline use is not available in this browser window."));
  void requestPersistence(navigator.storage);
  void drain();
  if (navigator.onLine) void refreshCatalogue(false);
}
