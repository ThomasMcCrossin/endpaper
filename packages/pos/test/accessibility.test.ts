import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { start } from "../src/app/main.ts";
import { createRefundScreen } from "../src/app/refund.ts";
import { refundableState, type RefundDocument } from "../src/refund.ts";
import * as sale from "../src/sale.ts";
import { openStore } from "../src/store.ts";
import { fakeIsbn, syntheticCatalogue } from "./support/catalogue.ts";

const APP_DIR = fileURLToPath(new URL("../src/app/", import.meta.url));
const INDEX_HTML = readFileSync(path.join(APP_DIR, "index.html"), "utf8");
const STYLES_CSS = readFileSync(path.join(APP_DIR, "styles.css"), "utf8");

/** Minimal DOM implementation for driving `src/app/main.ts` and `src/app/refund.ts` in Node. */
class FakeNode {
  parentNode: FakeElement | null = null;
  _text = "";
  get textContent(): string { return this._text; }
  set textContent(v: string) { this._text = v; }
}

class FakeText extends FakeNode {
  constructor(text: string) {
    super();
    this._text = text;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  doc: FakeDocument;
  attrs = new Map<string, string>();
  children: FakeNode[] = [];
  dataset: Record<string, string> = {};
  value = "";
  type = "";
  href = "";
  disabled = false;
  hidden = false;
  tabIndex = 0;
  scrollTop = 0;
  scrollHeight = 0;
  offsetHeight = 16;
  innerHTML = "";
  onclick: ((event: FakeEvent) => void) | null = null;
  onsubmit: ((event: FakeEvent) => void) | null = null;
  oninput: ((event: FakeEvent) => void) | null = null;
  onchange: ((event: FakeEvent) => void) | null = null;
  listeners = new Map<string, { fn: (event: FakeEvent) => void; once: boolean }[]>();
  textWrites: string[] = [];

  constructor(tagName: string, doc: FakeDocument) {
    super();
    this.tagName = tagName.toUpperCase();
    this.doc = doc;
  }

  get id(): string { return this.attrs.get("id") ?? ""; }
  set id(v: string) { this.attrs.set("id", v); }

  get className(): string { return this.attrs.get("class") ?? ""; }
  set className(v: string) { this.attrs.set("class", v); }

  get classList() {
    const classes = () => new Set((this.attrs.get("class") ?? "").split(/\s+/).filter(Boolean));
    const save = (set: Set<string>) => this.attrs.set("class", [...set].join(" "));
    return {
      contains: (c: string) => classes().has(c),
      toggle: (c: string, force?: boolean) => {
        const set = classes();
        const add = force ?? !set.has(c);
        if (add) set.add(c);
        else set.delete(c);
        save(set);
      },
    };
  }

  override get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this.children.map((c) => c.textContent).join("");
  }
  override set textContent(v: string) {
    this.textWrites.push(v);
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._text = v;
  }

  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  setAttribute(name: string, value: string): void { this.attrs.set(name, String(value)); }
  removeAttribute(name: string): void { this.attrs.delete(name); }

  append(...nodes: (FakeNode | string)[]): void {
    for (const n of nodes) {
      const child = typeof n === "string" ? new FakeText(n) : n;
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
    }
  }

  removeChild(child: FakeNode): void {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentNode = null;
  }

  replaceChildren(...nodes: (FakeNode | string)[]): void {
    const hadFocus = this.doc.activeElement !== null && this.contains(this.doc.activeElement);
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._text = "";
    this.append(...nodes);
    if (hadFocus && !this.contains(this.doc.activeElement!)) this.doc.activeElement = this.doc.body;
  }

  contains(node: FakeNode | null): boolean {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  closest(sel: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (matches(cur, sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  focus(): void {
    if (this.disabled) return;
    this.doc.activeElement = this;
  }

  scrollTo(): void {}

  addEventListener(type: string, fn: (event: FakeEvent) => void, opts?: boolean | { once?: boolean }): void {
    const once = typeof opts === "object" && Boolean(opts?.once);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, once });
    this.listeners.set(type, list);
  }

  dispatchEvent(event: FakeEvent): boolean {
    const list = [...(this.listeners.get(event.type) ?? [])];
    for (const entry of list) {
      if (entry.once) {
        const cur = this.listeners.get(event.type) ?? [];
        this.listeners.set(event.type, cur.filter((e) => e !== entry));
      }
      entry.fn(event);
    }
    if (event.type === "input") this.oninput?.(event);
    if (event.type === "change") this.onchange?.(event);
    return !event.defaultPrevented;
  }

  click(): void {
    if (this.disabled) return;
    this.focus();
    const ev = new FakeEvent("click");
    this.onclick?.(ev);
    if (this.tagName === "BUTTON" && this.type === "submit") {
      this.closest("form")?.submit();
    }
  }

  submit(): void {
    const ev = new FakeEvent("submit");
    this.onsubmit?.(ev);
  }

  querySelectorAll(sel: string): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      for (const child of node.children) {
        if (child instanceof FakeElement) {
          if (matches(child, sel)) out.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }

  querySelector(sel: string): FakeElement | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
}

class FakeEvent {
  type: string;
  defaultPrevented = false;
  target: unknown = null;
  key = "";
  ctrlKey = false;
  altKey = false;
  metaKey = false;
  constructor(type: string, init: Record<string, unknown> = {}) {
    this.type = type;
    Object.assign(this, init);
  }
  preventDefault(): void { this.defaultPrevented = true; }
}

function matches(el: FakeElement, sel: string): boolean {
  if (sel.startsWith("#")) return el.id === sel.slice(1);
  if (sel.startsWith(".")) return el.classList.contains(sel.slice(1));
  const dataKey = /^\[data-key="([^"]+)"\]$/.exec(sel);
  if (dataKey) return el.dataset.key === dataKey[1];
  const ariaLabel = /^button\[aria-label="([^"]+)"\]$/.exec(sel);
  if (ariaLabel) return el.tagName === "BUTTON" && el.getAttribute("aria-label") === ariaLabel[1];
  return el.tagName === sel.toUpperCase();
}

class FakeDocument {
  body: FakeElement;
  activeElement: FakeElement | null;
  visibilityState = "visible";
  listeners = new Map<string, ((event: FakeEvent) => void)[]>();

  constructor() {
    this.body = new FakeElement("body", this);
    this.activeElement = this.body;
    // Build the real shell ids from index.html.
    const el = (tag: string, id?: string, attrs: Record<string, string> = {}) => {
      const node = new FakeElement(tag, this);
      if (id) node.id = id;
      for (const [k, v] of Object.entries(attrs)) {
        if (k === "hidden") node.hidden = true;
        else node.setAttribute(k, v);
      }
      return node;
    };
    const app = el("div", "app", { hidden: "" });
    const header = el("header", undefined, { class: "bar" });
    header.append(el("h1", "store-name"), el("p", "status", { role: "status" }));
    const actions = el("div", undefined, { class: "bar-actions" });
    const staffInfo = el("span", "staff-info", { class: "staff-info", hidden: "" });
    staffInfo.append(
      el("span", "staff-name"),
      el("button", "change-pin-button", { hidden: "" }),
      el("button", "lock-button", { hidden: "" }),
    );
    actions.append(
      staffInfo,
      el("a", "sign-in", { href: "/admin/login?next=till", hidden: "" }),
      el("button", "update", { hidden: "" }),
      el("button", "refund-button"),
      el("button", "sales-button"),
    );
    header.append(actions);
    const main = el("main");
    const side = el("section", "side", { class: "side scroll", "aria-label": "Find items" });
    const find = el("div", "find");
    const scanForm = el("form", "scan-form");
    scanForm.append(el("input", "scan"));
    find.append(el("h2", undefined, { class: "sr-only" }), scanForm);
    const more = el("div", "more");
    more.append(el("ul", "results"), el("div", "manual"), el("button", "manual-button"), el("button", "refresh"), el("p", "prices"));
    side.append(find, el("p", "announce", { "aria-live": "polite" }), more, el("div", "panel", { hidden: "" }));
    const saleSection = el("section", undefined, { class: "sale" });
    const total = el("output", "total", { "aria-labelledby": "total-label", "aria-live": "polite", "aria-atomic": "true" });
    total.textContent = "$0.00";
    saleSection.append(el("h2", "sale-heading"), el("ol", "lines"), el("dl", "sums"), total, el("button", "clear"), el("button", "pay"));
    main.append(side, saleSection);
    app.append(header, el("p", "alert", { role: "alert" }), el("p", "clock", { role: "alert" }), main);
    this.body.append(
      app,
      el("section", "pin-screen", { class: "pin-screen", role: "dialog", "aria-modal": "true", "aria-labelledby": "pin-heading", hidden: "" }),
      el("div", "print"),
    );
  }

  createElement(tag: string): FakeElement { return new FakeElement(tag, this); }
  getElementById(id: string): FakeElement | null { return this.body.querySelector(`#${id}`); }
  addEventListener(type: string, fn: (event: FakeEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatchKey(init: { key: string; target?: FakeElement }): FakeEvent {
    const ev = new FakeEvent("keydown", { key: init.key, target: init.target ?? this.activeElement ?? this.body });
    for (const fn of this.listeners.get("keydown") ?? []) fn(ev);
    return ev;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const flush = () => new Promise<void>((r) => setTimeout(r, 100));

afterEach(async () => {
  await flush();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mountApp(options: { salesStatus?: number; permissions?: unknown; lookup?: unknown; refundReply?: unknown } = {}) {
  const doc = new FakeDocument();
  const catalogue = { ...syntheticCatalogue(), generated_at: new Date().toISOString() };
  const idb = new IDBFactory();

  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const reply = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (url.startsWith("/api/pos/catalogue")) return reply(200, catalogue);
    if (url.startsWith("/api/pos/sales/lookup")) return reply(200, options.lookup ?? {});
    if (url.startsWith("/api/pos/sales")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { sale_id: string };
      if (options.salesStatus === 422) return reply(422, { error: "bad_sale", message: "Synthetic parked error." });
      return reply(201, { sale_id: body.sale_id, status: "accepted" });
    }
    if (url.startsWith("/api/pos/permissions")) {
      return reply(200, options.permissions ?? { may_refund: true, may_approve: false, areas: { refunds: { needs_approval: false } } });
    }
    if (url.startsWith("/api/pos/refunds") && init?.method === "POST") {
      return reply(201, options.refundReply ?? {});
    }
    return reply(404, { error: "not_found" });
  });

  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { addEventListener: () => {}, scrollTo: () => {}, print: () => {} });
  vi.stubGlobal("navigator", { onLine: true, storage: undefined });
  vi.stubGlobal("indexedDB", idb);
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("confirm", () => true);
  vi.stubGlobal("HTMLInputElement", FakeElement);
  vi.stubGlobal("HTMLTextAreaElement", class FakeTextArea {});
  vi.stubGlobal("Event", FakeEvent);

  // Prevent background 15s interval from leaking between tests.
  const origSetInterval = globalThis.setInterval;
  vi.stubGlobal("setInterval", () => 0);
  try {
    await start();
    await waitFor(() => doc.getElementById("store-name")?.textContent === catalogue.store.name);
  } finally {
    vi.stubGlobal("setInterval", origSetInterval);
  }
  return { doc, catalogue, idb };
}

function makeMixedSale(): sale.SaleDocument {
  let cart = sale.addItem(sale.emptyCart(), {
    sku: "NL-1001", isbn: fakeIsbn(1), barcode: null, title: "The Lantern Keeper's Almanac", unit_cents: 2499, tax_class: "book",
  }, 2);
  cart = sale.addStoredValueTender(cart, {
    account_id: "sv_1", account_number: "GC-1001", stored_value_kind: "gift_card", code_last4: "4242", customer_name: null, amount_cents: 1500,
  });
  cart = sale.addStandaloneCardTender(cart, 2000, "AUTH-991");
  cart = sale.addCashTender(cart, 1750);
  const built = sale.buildSale(cart, {
    sale_id: "00000000-0000-4000-8000-000000000001",
    register_id: "ABCD",
    receipt_number: "ABCD-000101",
    sold_at: new Date("2026-01-15T17:00:00Z"),
    store: syntheticCatalogue().store,
  });
  if (!built.ok) throw new Error(built.error.kind);
  return built.sale;
}

describe("till accessibility rules", () => {
  it("never places prohibited aria-label on generic span elements in sale or refund lines", async () => {
    const mixed = makeMixedSale();
    const { doc } = await mountApp({
      lookup: {
        sale: mixed,
        sale_meta: { received_at: mixed.sold_at, actor_id: "s", actor_name: "Casey", flag: null },
        refunds: [],
        refundable: refundableState(mixed, []),
      },
    });
    const scan = doc.getElementById("scan")!;
    scan.value = "NL-1001";
    doc.getElementById("scan-form")!.submit();
    await flush();

    const saleQty = doc.getElementById("lines")!.querySelector(".qty")!;
    expect(saleQty.getAttribute("aria-label")).toBeNull();
    expect(saleQty.querySelector(".sr-only")?.textContent).toBe("Quantity ");

    doc.getElementById("refund-button")!.click();
    await flush();
    const receipt = doc.getElementById("panel")!.querySelector("input")!;
    receipt.value = mixed.receipt_number;
    receipt.oninput?.(new FakeEvent("input"));
    doc.getElementById("panel")!.querySelector("form")!.submit();
    await flush();
    doc.getElementById("panel")!.querySelector('[data-key="L1-more"]')!.click();
    await flush();

    const refundSpans = doc.getElementById("panel")!.querySelectorAll("span");
    expect(refundSpans.filter((s) => s.getAttribute("aria-label") !== null)).toEqual([]);
  });

  it("keeps #alert and #clock in the accessibility tree while empty and re-announces repeated errors", async () => {
    expect(INDEX_HTML).toContain('<p id="alert" role="alert"></p>');
    expect(INDEX_HTML).toContain('<p id="clock" role="alert"></p>');
    expect(STYLES_CSS).toMatch(/#alert:empty,\s*#clock:empty\s*\{[^}]*padding:\s*0;[^}]*border:\s*0;/);

    const { doc } = await mountApp();
    const alert = doc.getElementById("alert")!;
    expect(alert.hidden).toBe(false);

    doc.getElementById("manual-button")!.click();
    const form = doc.getElementById("manual")!.querySelector("form")!;
    form.submit();
    expect(alert.hidden).toBe(false);
    expect(alert.textContent).toContain("Enter a description");
    const writesBefore = alert.textWrites.length;

    // Submitting the same invalid form a second time clears and re-sets so AT announces it again.
    form.submit();
    expect(alert.textWrites.slice(writesBefore)).toEqual(["", alert.textContent]);
  });

  it("labels total and refund outputs as polite live regions, skips redundant total writes, and announces recorded refunds", async () => {
    expect(INDEX_HTML).toContain('<span id="total-label">Total</span> <output id="total" aria-labelledby="total-label" aria-live="polite" aria-atomic="true">$0.00</output>');

    const mixed = makeMixedSale();
    const recorded: RefundDocument = {
      schema: "endpaper.pos_refund/1",
      refund_id: "ref-1",
      refund_number: "REF-0001",
      sale_id: mixed.sale_id,
      receipt_number: mixed.receipt_number,
      register_id: "ABCD",
      refunded_at: "2026-01-16T15:00:00Z",
      business_date: "2026-01-16",
      sale_business_date: mixed.business_date,
      currency: "CAD",
      store: mixed.store,
      reason: "Changed mind",
      actor_id: "s",
      actor_name: "Casey",
      card_money_as_cash_cents: 0,
      lines: [{ line_id: "L1", sku: "NL-1001", isbn: fakeIsbn(1), barcode: null, title: mixed.lines[0]!.title, quantity: 1, restock_quantity: 1, unit_cents: 2499, net_cents: -2499, tax_class: "book", tax_cents: -125 }],
      totals: { subtotal_cents: -2499, tax_cents: -125, total_cents: -2624, cash_rounding_cents: -1, tax_components: [], tax_breakdown: [] },
      tenders: [{ kind: "cash", amount_cents: 2625 }],
    };

    const { doc } = await mountApp({
      lookup: {
        sale: mixed,
        sale_meta: { received_at: mixed.sold_at, actor_id: "s", actor_name: "Casey", flag: null },
        refunds: [],
        refundable: refundableState(mixed, []),
      },
    });
    const scan = doc.getElementById("scan")!;
    scan.value = "NL-1001";
    doc.getElementById("scan-form")!.submit();
    await waitFor(() => doc.getElementById("lines")!.querySelector('[data-key="L1-edit"]') !== null);

    // Toggling the line editor does not change the total and must not rewrite the live <output>.
    const total = doc.getElementById("total")!;
    const writesAfterAdd = total.textWrites.length;
    doc.getElementById("lines")!.querySelector('[data-key="L1-edit"]')!.click();
    expect(total.textWrites.length).toBe(writesAfterAdd);

    // Refund Pick output is labelled and live, and Refund Done announces the cash to give.
    const store = await openStore({ factory: new IDBFactory() });
    await store.replaceCatalogue({ ...syntheticCatalogue(), generated_at: new Date().toISOString() });
    const announced: string[] = [];
    const screen = createRefundScreen({
      store,
      money: (c) => `$${(c / 100).toFixed(2)}`,
      alertUser: () => {},
      announce: (m) => announced.push(m),
      onSaved: () => {},
      draw: () => {},
      close: () => {},
      locale: () => "en-CA",
      printControls: () => doc.createElement("div") as unknown as HTMLElement,
    });
    // Override fetch to echo the submitted refund_id so desk.record() accepts it.
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.startsWith("/api/pos/permissions")) return reply({ may_refund: true, may_approve: false, areas: { refunds: { needs_approval: false } } });
      if (url.startsWith("/api/pos/sales/lookup")) return reply({ sale: mixed, sale_meta: { received_at: mixed.sold_at, actor_id: "s", actor_name: "Casey", flag: null }, refunds: [], refundable: refundableState(mixed, []) });
      if (url.startsWith("/api/pos/refunds") && init?.method === "POST") {
        const req = JSON.parse(String(init.body)) as { refund_id: string };
        return new Response(JSON.stringify({ refund_id: req.refund_id, status: "accepted", refund: { ...recorded, refund_id: req.refund_id } }), { status: 201, headers: { "Content-Type": "application/json" } });
      }
      return reply({});
    }));

    const box = doc.getElementById("panel")!;
    await screen.desk.start();
    await screen.desk.find(mixed.receipt_number);
    await screen.desk.choose(mixed.lines[0] ? refundableState(mixed, []).lines[0]! : null as never, 1, 0);
    await screen.render(box as unknown as HTMLElement, () => true);

    const refundOut = box.querySelector("output")!;
    expect(refundOut.getAttribute("aria-labelledby")).toBe("refund-total-label");
    expect(refundOut.getAttribute("aria-live")).toBe("polite");
    expect(refundOut.getAttribute("aria-atomic")).toBe("true");
    expect(box.querySelector("#refund-total-label")?.textContent).toBe("Refund");

    await screen.desk.toPay("Changed mind");
    await screen.desk.record();
    await screen.render(box as unknown as HTMLElement, () => true);
    expect(announced.at(-1)).toBe("Refund recorded. Give $26.25 cash.");
  });

  it("moves focus to the manual entry heading, not a text field, when a barcode is unknown", async () => {
    const { doc } = await mountApp();
    const scan = doc.getElementById("scan")!;
    scan.value = fakeIsbn(99);
    doc.getElementById("scan-form")!.submit();
    await waitFor(() => doc.getElementById("manual")!.querySelector("h2") !== null);
    expect(doc.activeElement).toBe(doc.getElementById("manual")!.querySelector("h2"));
    expect(doc.getElementById("announce")!.textContent).toBe("Not in the catalogue. Enter it by hand.");
  });

  it("keeps focus on meaningful controls instead of dropping to body across sale, payment and refund updates", async () => {
    const mixed = makeMixedSale();
    const { doc } = await mountApp({
      lookup: {
        sale: mixed,
        sale_meta: { received_at: mixed.sold_at, actor_id: "s", actor_name: "Casey", flag: null },
        refunds: [],
        refundable: refundableState(mixed, []),
      },
    });

    const scan = doc.getElementById("scan")!;

    // 1. Line editor Apply returns focus to the line's Edit button, and Remove moves focus to remaining line.
    scan.value = "NL-1001";
    doc.getElementById("scan-form")!.submit();
    await waitFor(() => doc.getElementById("lines")!.querySelector('[data-key="L1-edit"]') !== null);
    scan.value = "NL-2001";
    doc.getElementById("scan-form")!.submit();
    await waitFor(() => doc.getElementById("lines")!.querySelector('[data-key="L2-remove"]') !== null);

    doc.getElementById("lines")!.querySelector('[data-key="L1-edit"]')!.click();
    doc.getElementById("lines")!.querySelector(".line-edit")!.submit();
    await waitFor(() => doc.getElementById("lines")!.querySelector(".line-edit") === null);
    expect(doc.activeElement?.dataset.key).toBe("L1-edit");

    doc.getElementById("lines")!.querySelector('[data-key="L2-remove"]')!.click();
    await waitFor(() => doc.getElementById("lines")!.querySelector('[data-key="L2-remove"]') === null);
    expect(doc.activeElement?.dataset.key).toBe("L1-remove");

    // 2. Partial cash tender in Payment keeps focus on #panel h2 instead of dropping to body.
    doc.getElementById("pay")!.click();
    const panel = doc.getElementById("panel")!;
    await waitFor(() => panel.querySelector("form") !== null);
    const cashForm = panel.querySelector("form")!;
    const cashInput = cashForm.querySelector("input")!;
    cashInput.focus();
    cashInput.value = "10.00";
    cashForm.submit();
    await waitFor(() => panel.querySelector(".rows") !== null);
    expect(doc.activeElement).toBe(panel.querySelector("h2"));

    // 3. Refund Pick disabled stepper moves focus to sibling stepper, and Refund Pay tender update focuses h2.
    doc.getElementById("refund-button")!.click();
    await waitFor(() => panel.querySelector(".refund-find") !== null);
    const rcpt = panel.querySelector("input")!;
    rcpt.value = mixed.receipt_number;
    rcpt.oninput?.(new FakeEvent("input"));
    panel.querySelector("form")!.submit();
    await waitFor(() => panel.querySelector('[data-key="L1-more"]') !== null);

    panel.querySelector('[data-key="L1-more"]')!.click();
    await waitFor(() => panel.querySelector('[data-key="L1-less"]')?.disabled === false);
    panel.querySelector('[data-key="L1-less"]')!.click();
    await waitFor(() => panel.querySelector('[data-key="L1-less"]')?.disabled === true);
    expect(doc.activeElement?.dataset.key).toBe("L1-more");

    panel.querySelector('[data-key="L1-more"]')!.click();
    await waitFor(() => panel.querySelector(".qty")?.textContent === "1");
    panel.querySelector('[data-key="L1-more"]')!.click();
    await waitFor(() => panel.querySelector('[data-key="L1-more"]')?.disabled === true);
    // Now at max quantity (2/2), L1-more is disabled so focus falls back to L1-less.
    expect(doc.activeElement?.dataset.key).toBe("L1-less");

    const reasonBtn = panel.querySelectorAll("button").find((b) => b.textContent === "Changed mind")!;
    reasonBtn.click();
    panel.querySelector('[data-key="next"]')!.click();
    await waitFor(() => panel.querySelectorAll("button").some((b) => b.textContent.startsWith("Put ")));
    const svBtn = panel.querySelectorAll("button").find((b) => b.textContent.startsWith("Put "))!;
    svBtn.click();
    await waitFor(() => panel.querySelector(".rows") !== null);
    expect(doc.activeElement).toBe(panel.querySelector("h2"));
  });

  it("adds phone scroll padding above the sticky total bar and tablet/laptop padding around the scrolling line list", () => {
    const phoneBlock = /@media\s*\(width\s*<\s*48rem\)\s*\{[\s\S]*?\n\}/.exec(STYLES_CSS)?.[0] ?? "";
    expect(phoneBlock).toMatch(/scroll-padding-block-end:\s*16rem/);
    const wideBlock = /@media\s*\(width\s*>=\s*48rem\)\s*\{[\s\S]*?\n\}/.exec(STYLES_CSS)?.[0] ?? "";
    expect(wideBlock).toMatch(/\.sale\s+\.scroll\s*\{[^}]*padding:\s*0\.375rem/);
  });

  it("wraps header actions and sales/tender rows to prevent horizontal overflow on narrow phones", () => {
    expect(STYLES_CSS).toMatch(/\.bar-actions\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(STYLES_CSS).toMatch(/\.rows\s*>\s*li\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(STYLES_CSS).toMatch(/\.rows\s+\.grow\s*\{[^}]*flex:\s*1\s+1\s+12rem/);
  });

  it("gives the Find screen an h2 heading and updates the side landmark label per screen", async () => {
    expect(INDEX_HTML).toContain('<h2 class="sr-only">Find items</h2>');

    const { doc } = await mountApp();
    const side = doc.getElementById("side")!;
    expect(side.getAttribute("aria-label")).toBe("Find items");

    const scan = doc.getElementById("scan")!;
    scan.value = "NL-1001";
    doc.getElementById("scan-form")!.submit();
    await waitFor(() => !doc.getElementById("pay")!.disabled);

    doc.getElementById("pay")!.click();
    expect(side.getAttribute("aria-label")).toBe("Payment");

    doc.getElementById("panel")!.querySelectorAll("button").find((b) => b.textContent.startsWith("Exact"))!.click();
    await waitFor(() => doc.getElementById("panel")!.dataset.kind === "done");
    expect(side.getAttribute("aria-label")).toBe("Sale saved");

    doc.getElementById("sales-button")!.click();
    await waitFor(() => doc.getElementById("panel")!.dataset.kind === "sales");
    expect(side.getAttribute("aria-label")).toBe("Sales on this till");

    doc.getElementById("refund-button")!.click();
    await waitFor(() => doc.getElementById("panel")!.dataset.kind === "refund");
    expect(side.getAttribute("aria-label")).toBe("Refund");
  });

  it("gives repeated action buttons distinct accessible names that preserve the visible label", async () => {
    const mixed = makeMixedSale();
    const { doc } = await mountApp({
      salesStatus: 422,
      lookup: {
        sale: mixed,
        sale_meta: { received_at: mixed.sold_at, actor_id: "s", actor_name: "Casey", flag: null },
        refunds: [],
        refundable: refundableState(mixed, []),
      },
    });
    const scan = doc.getElementById("scan")!;
    scan.value = "NL-1001";
    doc.getElementById("scan-form")!.submit();
    await waitFor(() => !doc.getElementById("pay")!.disabled);

    // Payment partial tender Remove button
    doc.getElementById("pay")!.click();
    const panel = doc.getElementById("panel")!;
    await waitFor(() => panel.querySelector("form") !== null);
    const cashForm = panel.querySelector("form")!;
    cashForm.querySelector("input")!.value = "10.00";
    cashForm.submit();
    await waitFor(() => panel.querySelector(".rows") !== null);
    const payRemove = panel.querySelectorAll("button").find((b) => b.textContent === "Remove")!;
    expect(payRemove.getAttribute("aria-label")).toBe("Remove cash payment, $10.00");

    // Finish sale (parked by 422) and check Sales panel button labels
    panel.querySelectorAll("button").find((b) => b.textContent.startsWith("Exact"))!.click();
    await waitFor(() => panel.dataset.kind === "done");
    await flush();
    doc.getElementById("sales-button")!.click();
    await waitFor(() => panel.querySelectorAll("button").some((b) => b.textContent === "Send again"));
    const sendAgain = panel.querySelectorAll("button").find((b) => b.textContent === "Send again")!;
    const saveCopy = panel.querySelectorAll("button").find((b) => b.textContent === "Save a copy")!;
    const printBtn = panel.querySelectorAll("button").find((b) => b.textContent === "Print")!;
    expect(sendAgain.getAttribute("aria-label")).toMatch(/^Send again, receipt /);
    expect(saveCopy.getAttribute("aria-label")).toMatch(/^Save a copy, receipt /);
    expect(printBtn.getAttribute("aria-label")).toMatch(/^Print receipt /);

    // Refund Pay tender Remove button
    doc.getElementById("refund-button")!.click();
    await waitFor(() => panel.querySelector(".refund-find") !== null);
    const rcpt = panel.querySelector("input")!;
    rcpt.value = mixed.receipt_number;
    rcpt.oninput?.(new FakeEvent("input"));
    panel.querySelector("form")!.submit();
    await waitFor(() => panel.querySelector('[data-key="L1-more"]') !== null);
    panel.querySelector('[data-key="L1-more"]')!.click();
    await waitFor(() => panel.querySelector(".qty")?.textContent === "1");
    panel.querySelectorAll("button").find((b) => b.textContent === "Changed mind")!.click();
    panel.querySelector('[data-key="next"]')!.click();
    await waitFor(() => panel.querySelectorAll("button").some((b) => b.textContent.startsWith("Put ")));
    panel.querySelectorAll("button").find((b) => b.textContent.startsWith("Put "))!.click();
    await waitFor(() => panel.querySelector(".rows") !== null);
    const refundRemove = panel.querySelectorAll("button").find((b) => b.textContent === "Remove")!;
    expect(refundRemove.getAttribute("aria-label")).toBe("Remove gift card ending 4242 refund, $15.00");
  });

  it("marks invalid form inputs with aria-invalid, focuses the first invalid input, clears it on edit, and links Edit via aria-controls", async () => {
    const { doc } = await mountApp();

    // Manual entry validation
    doc.getElementById("manual-button")!.click();
    const manualForm = doc.getElementById("manual")!.querySelector("form")!;
    const [descInput, priceInput] = manualForm.querySelectorAll("input");
    manualForm.submit();
    expect(descInput!.getAttribute("aria-invalid")).toBe("true");
    expect(priceInput!.getAttribute("aria-invalid")).toBe("true");
    expect(doc.activeElement).toBe(descInput);
    descInput!.dispatchEvent(new FakeEvent("input"));
    expect(descInput!.getAttribute("aria-invalid")).toBeNull();

    // Line editor aria-controls and validation
    const scan = doc.getElementById("scan")!;
    scan.value = "NL-1001";
    doc.getElementById("scan-form")!.submit();
    await flush();
    const editBtn = doc.getElementById("lines")!.querySelector('[data-key="L1-edit"]')!;
    expect(editBtn.getAttribute("aria-controls")).toBeNull();
    editBtn.click();
    const editAfter = doc.getElementById("lines")!.querySelector('[data-key="L1-edit"]')!;
    const lineForm = doc.getElementById("lines")!.querySelector(".line-edit")!;
    expect(editAfter.getAttribute("aria-controls")).toBe(lineForm.id);
    const discountInput = lineForm.querySelector("input")!;
    discountInput.value = "999";
    lineForm.submit();
    expect(discountInput.getAttribute("aria-invalid")).toBe("true");
    expect(doc.activeElement).toBe(discountInput);

    // Payment cash & card validation
    doc.getElementById("pay")!.click();
    const panel = doc.getElementById("panel")!;
    const [cashForm, cardForm] = panel.querySelectorAll("form");
    const cashInput = cashForm!.querySelector("input")!;
    cashInput.value = "abc";
    cashForm!.submit();
    expect(cashInput.getAttribute("aria-invalid")).toBe("true");
    expect(doc.activeElement).toBe(cashInput);

    const approvalInput = cardForm!.querySelectorAll("input")[1];
    approvalInput!.value = "";
    cardForm!.submit();
    expect(approvalInput!.getAttribute("aria-invalid")).toBe("true");
    expect(doc.activeElement).toBe(approvalInput);
  });

  it("exposes an accessible PIN pad dialog with large targets, no name picker, open-sale notice, and no 320px overflow", async () => {
    expect(INDEX_HTML).toContain('id="pin-screen"');
    expect(INDEX_HTML).toContain('role="dialog"');
    expect(INDEX_HTML).toContain('aria-modal="true"');
    expect(STYLES_CSS).toMatch(/\.pin-key\s*\{[^}]*min-block-size:\s*4\.5rem;[^}]*min-inline-size:\s*4\.5rem;/);
    expect(STYLES_CSS).toMatch(/\.pin-grid\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(4\.5rem,\s*1fr\)\)/);

    const doc = new FakeDocument();
    const catalogue = { ...syntheticCatalogue(), generated_at: new Date().toISOString() };
    const idb = new IDBFactory();
    let signedIn: { id: string; name: string; may_approve: boolean } | null = null;
    let unlockCalls = 0;

    const tillReply = () => ({
      till: "Front counter",
      pins: true,
      pin_length: 4 as const,
      lock_minutes: 15,
      signed_in: signedIn,
      offline: [],
      iterations: 1000,
    });

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const reply = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
      if (url === "/api/till/state") return reply(200, tillReply());
      if (url === "/api/till/unlock") {
        unlockCalls += 1;
        const { pin } = JSON.parse(String(init?.body ?? "{}")) as { pin: string };
        if (pin === "1234") {
          signedIn = { id: "s_1", name: "Casey", may_approve: true };
          return reply(200, tillReply());
        }
        return reply(409, { error: { code: "pin_wrong", message: "That PIN is not right.", fields: {} } });
      }
      if (url === "/api/till/lock") {
        signedIn = null;
        return reply(200, tillReply());
      }
      if (url.startsWith("/api/pos/catalogue")) return reply(200, catalogue);
      return reply(404, { error: "not_found" });
    });

    vi.stubGlobal("BroadcastChannel", undefined);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", { addEventListener: () => {}, scrollTo: () => {}, print: () => {} });
    vi.stubGlobal("navigator", { onLine: true, storage: undefined });
    vi.stubGlobal("indexedDB", idb);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("confirm", () => true);
    vi.stubGlobal("HTMLInputElement", FakeElement);
    vi.stubGlobal("HTMLTextAreaElement", class FakeTextArea {});
    vi.stubGlobal("Event", FakeEvent);

    const origSetInterval = globalThis.setInterval;
    vi.stubGlobal("setInterval", () => 0);
    try {
      await start();
      await waitFor(() => !doc.getElementById("pin-screen")!.hidden);
    } finally {
      vi.stubGlobal("setInterval", origSetInterval);
    }

    const screen = doc.getElementById("pin-screen")!;
    expect(doc.getElementById("app")!.hidden).toBe(true);
    expect(screen.querySelectorAll("select")).toHaveLength(0);
    expect(screen.querySelectorAll("input")).toHaveLength(0);
    expect(doc.activeElement?.id).toBe("pin-heading");
    expect(screen.querySelector('button[aria-label="Backspace"]')).not.toBeNull();
    expect(screen.querySelectorAll("button").some((b) => /enter/i.test(b.textContent))).toBe(false);

    // Wrong PIN shows server message and stays on the pad with dots cleared.
    const tap = (label: string) => screen.querySelectorAll("button").find((b) => b.textContent === label)!.click();
    tap("9");
    tap("9");
    tap("9");
    tap("9");
    await waitFor(() => screen.querySelector("#pin-error")?.textContent === "That PIN is not right.");
    expect(screen.querySelector("#pin-dot-count")?.textContent).toBe("Enter 4 digits");

    // Right PIN unlocks and shows who is signed in with a Lock button.
    tap("1");
    tap("2");
    tap("3");
    tap("4");
    await waitFor(() => screen.hidden);
    expect(unlockCalls).toBe(2);
    expect(doc.getElementById("app")!.hidden).toBe(false);
    expect(doc.getElementById("staff-name")?.textContent).toBe("Casey");
    expect(doc.getElementById("lock-button")?.hidden).toBe(false);
    expect(doc.getElementById("announce")?.textContent).toBe("Signed in as Casey.");

    // Open a sale, lock, and confirm the pad says the next PIN carries it on.
    const scan = doc.getElementById("scan")!;
    scan.value = "NL-1001";
    doc.getElementById("scan-form")!.submit();
    await waitFor(() => !doc.getElementById("pay")!.disabled);
    doc.getElementById("lock-button")!.click();
    await waitFor(() => !screen.hidden);
    expect(screen.querySelector("#pin-note")?.textContent).toContain("A sale is open. The next PIN carries it on.");

    // Unlocking again keeps the open sale line intact.
    tap("1");
    tap("2");
    tap("3");
    tap("4");
    await waitFor(() => screen.hidden);
    expect(doc.getElementById("lines")!.querySelector('[data-key="L1-edit"]')).not.toBeNull();
  });

  it("handles pin_wait countdown, change PIN, barcode scans at the pad, pins:false, and auto-lock on reload", async () => {
    // 1. pins: false shows no pad and no Lock button.
    {
      const doc = new FakeDocument();
      const catalogue = { ...syntheticCatalogue(), generated_at: new Date().toISOString() };
      const idb = new IDBFactory();
      const fetchMock = vi.fn(async (input: string | URL) => {
        const url = String(input);
        const reply = (status: number, body: unknown) =>
          new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
        if (url === "/api/till/state") {
          return reply(200, {
            till: "Front counter",
            pins: false,
            pin_length: 4,
            lock_minutes: 15,
            signed_in: null,
            offline: [],
            iterations: 1000,
          });
        }
        if (url.startsWith("/api/pos/catalogue")) return reply(200, catalogue);
        return reply(404, { error: "not_found" });
      });
      vi.stubGlobal("BroadcastChannel", undefined);
      vi.stubGlobal("document", doc);
      vi.stubGlobal("window", { addEventListener: () => {}, scrollTo: () => {}, print: () => {} });
      vi.stubGlobal("navigator", { onLine: true, storage: undefined });
      vi.stubGlobal("indexedDB", idb);
      vi.stubGlobal("IDBKeyRange", IDBKeyRange);
      vi.stubGlobal("fetch", fetchMock);
      vi.stubGlobal("confirm", () => true);
      vi.stubGlobal("HTMLInputElement", FakeElement);
      vi.stubGlobal("HTMLTextAreaElement", class FakeTextArea {});
      vi.stubGlobal("Event", FakeEvent);
      const origSetInterval = globalThis.setInterval;
      vi.stubGlobal("setInterval", () => 0);
      try {
        await start();
        await flush();
      } finally {
        vi.stubGlobal("setInterval", origSetInterval);
      }
      expect(doc.getElementById("pin-screen")!.hidden).toBe(true);
      expect(doc.getElementById("lock-button")!.hidden).toBe(true);
      expect(doc.getElementById("staff-info")!.hidden).toBe(true);
      expect(doc.getElementById("app")!.hidden).toBe(false);
    }

    // 2. Reloading a timed-out session locks immediately even if the server still reports signed_in.
    {
      const doc = new FakeDocument();
      const catalogue = { ...syntheticCatalogue(), generated_at: new Date().toISOString() };
      const idb = new IDBFactory();
      const seed = await openStore({ factory: idb });
      await seed.saveLastActivity(Date.now() - 20 * 60_000);
      seed.close();

      let lockPosted = 0;
      const fetchMock = vi.fn(async (input: string | URL) => {
        const url = String(input);
        const reply = (status: number, body: unknown) =>
          new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
        if (url === "/api/till/state") {
          return reply(200, {
            till: "Front counter",
            pins: true,
            pin_length: 4,
            lock_minutes: 15,
            signed_in: { id: "s_1", name: "Casey", may_approve: false },
            offline: [],
            iterations: 1000,
          });
        }
        if (url === "/api/till/lock") {
          lockPosted += 1;
          return reply(200, {
            till: "Front counter",
            pins: true,
            pin_length: 4,
            lock_minutes: 15,
            signed_in: null,
            offline: [],
            iterations: 1000,
          });
        }
        if (url.startsWith("/api/pos/catalogue")) return reply(200, catalogue);
        return reply(404, { error: "not_found" });
      });

      vi.stubGlobal("BroadcastChannel", undefined);
      vi.stubGlobal("document", doc);
      vi.stubGlobal("window", { addEventListener: () => {}, scrollTo: () => {}, print: () => {} });
      vi.stubGlobal("navigator", { onLine: true, storage: undefined });
      vi.stubGlobal("indexedDB", idb);
      vi.stubGlobal("IDBKeyRange", IDBKeyRange);
      vi.stubGlobal("fetch", fetchMock);
      vi.stubGlobal("confirm", () => true);
      vi.stubGlobal("HTMLInputElement", FakeElement);
      vi.stubGlobal("HTMLTextAreaElement", class FakeTextArea {});
      vi.stubGlobal("Event", FakeEvent);
      const origSetInterval = globalThis.setInterval;
      vi.stubGlobal("setInterval", () => 0);
      try {
        await start();
        await waitFor(() => !doc.getElementById("pin-screen")!.hidden);
      } finally {
        vi.stubGlobal("setInterval", origSetInterval);
      }
      expect(lockPosted).toBe(1);
    }

    // 3. Barcode scanned at the pad is rejected and does not unlock or add to the sale; pin_wait disables keys; change PIN posts old_pin + pin.
    {
      const doc = new FakeDocument();
      const catalogue = { ...syntheticCatalogue(), generated_at: new Date().toISOString() };
      const idb = new IDBFactory();
      let signedIn: { id: string; name: string; may_approve: boolean } | null = null;
      let unlockCount = 0;
      let pinChangePayload: { old_pin: string; pin: string } | null = null;
      const tillReply = () => ({
        till: "Front counter",
        pins: true,
        pin_length: 4 as const,
        lock_minutes: 15,
        signed_in: signedIn,
        offline: [],
        iterations: 1000,
      });
      const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const reply = (status: number, body: unknown) =>
          new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
        if (url === "/api/till/state") return reply(200, tillReply());
        if (url === "/api/till/unlock") {
          unlockCount += 1;
          const { pin } = JSON.parse(String(init?.body ?? "{}")) as { pin: string };
          if (pin === "0000") {
            return reply(429, {
              error: { code: "pin_wait", message: "Too many wrong PINs. Wait 1 second.", fields: { seconds: "1" } },
            });
          }
          if (pin === "1234") {
            signedIn = { id: "s_1", name: "Casey", may_approve: false };
            return reply(200, tillReply());
          }
          return reply(409, { error: { code: "pin_wrong", message: "That PIN is not right.", fields: {} } });
        }
        if (url === "/api/till/pin") {
          pinChangePayload = JSON.parse(String(init?.body ?? "{}")) as { old_pin: string; pin: string };
          return reply(200, { ok: true });
        }
        if (url.startsWith("/api/pos/catalogue")) return reply(200, catalogue);
        return reply(404, { error: "not_found" });
      });

      vi.stubGlobal("BroadcastChannel", undefined);
      vi.stubGlobal("document", doc);
      vi.stubGlobal("window", { addEventListener: () => {}, scrollTo: () => {}, print: () => {} });
      vi.stubGlobal("navigator", { onLine: true, storage: undefined });
      vi.stubGlobal("indexedDB", idb);
      vi.stubGlobal("IDBKeyRange", IDBKeyRange);
      vi.stubGlobal("fetch", fetchMock);
      vi.stubGlobal("confirm", () => true);
      vi.stubGlobal("HTMLInputElement", FakeElement);
      vi.stubGlobal("HTMLTextAreaElement", class FakeTextArea {});
      vi.stubGlobal("Event", FakeEvent);
      await start();
      await waitFor(() => !doc.getElementById("pin-screen")!.hidden);

      const screen = doc.getElementById("pin-screen")!;
      // Fast barcode burst of digits + Enter must not unlock or add to the sale.
      for (const ch of "9780000000019") {
        doc.dispatchKey({ key: ch, target: screen });
      }
      doc.dispatchKey({ key: "Enter", target: screen });
      await flush();
      expect(unlockCount).toBe(0);
      expect(doc.getElementById("lines")!.querySelector('[data-key="L1-edit"]')).toBeNull();

      // pin_wait disables all pad buttons and re-enables after countdown.
      const tap = (label: string) => screen.querySelectorAll("button").find((b) => b.textContent === label)!.click();
      tap("0"); tap("0"); tap("0"); tap("0");
      await waitFor(() => screen.querySelector("#pin-wait")?.textContent === "Too many wrong PINs. Wait 1 second.");
      expect(screen.querySelectorAll(".pin-key").every((b) => b.disabled)).toBe(true);
      await waitFor(() => screen.querySelectorAll(".pin-key").every((b) => !b.disabled), 2500);

      // Unlock and change PIN: old PIN, new PIN twice (mismatch rejected first, then matching).
      tap("1"); tap("2"); tap("3"); tap("4");
      await waitFor(() => screen.hidden);
      doc.getElementById("change-pin-button")!.click();
      await waitFor(() => !screen.hidden);
      expect(screen.querySelector("#pin-heading")?.textContent).toBe("Change PIN");
      tap("1"); tap("2"); tap("3"); tap("4");
      await waitFor(() => screen.querySelector("#pin-note")?.textContent === "Enter your new PIN.");
      tap("5"); tap("6"); tap("7"); tap("8");
      await waitFor(() => screen.querySelector("#pin-note")?.textContent === "Enter your new PIN again.");
      tap("5"); tap("6"); tap("7"); tap("9");
      await waitFor(() => screen.querySelector("#pin-error")?.textContent === "Those were different. Choose your new PIN again.");
      expect(screen.querySelector("#pin-note")?.textContent).toBe("Enter your new PIN.");
      expect(pinChangePayload).toBeNull();
      tap("5"); tap("6"); tap("7"); tap("8");
      await waitFor(() => screen.querySelector("#pin-note")?.textContent === "Enter your new PIN again.");
      tap("5"); tap("6"); tap("7"); tap("8");
      await waitFor(() => screen.hidden);
      expect(pinChangePayload).toEqual({ old_pin: "1234", pin: "5678" });
      expect(doc.getElementById("announce")?.textContent).toBe("Your PIN is changed.");
    }
  });

  it("handles boot visibility, complete() lock guard, 403 not_a_till cleanup, print clearing, and pin_length changes", async () => {
    expect(INDEX_HTML).toContain('<div id="app" hidden>');
    const bootSrc = readFileSync(path.join(APP_DIR, "boot.ts"), "utf8");
    expect(bootSrc).toContain("app.hidden = false");

    // 1a. No saved state: #app becomes visible immediately without waiting for /api/till/state.
    {
      const doc = new FakeDocument();
      const idb = new IDBFactory();
      const never = new Promise<Response>(() => {});
      const fetchMock = vi.fn((input: string | URL) => {
        if (String(input) === "/api/till/state") return never;
        return Promise.resolve(new Response(JSON.stringify({ ...syntheticCatalogue(), generated_at: new Date().toISOString() }), { status: 200 }));
      });
      vi.stubGlobal("BroadcastChannel", undefined);
      vi.stubGlobal("document", doc);
      vi.stubGlobal("window", { addEventListener: () => {}, scrollTo: () => {}, print: () => {} });
      vi.stubGlobal("navigator", { onLine: true, storage: undefined });
      vi.stubGlobal("indexedDB", idb);
      vi.stubGlobal("IDBKeyRange", IDBKeyRange);
      vi.stubGlobal("fetch", fetchMock);
      vi.stubGlobal("HTMLInputElement", FakeElement);
      vi.stubGlobal("HTMLTextAreaElement", class FakeTextArea {});
      vi.stubGlobal("Event", FakeEvent);
      const origSetInterval = globalThis.setInterval;
      vi.stubGlobal("setInterval", () => 0);
      try {
        await start();
      } finally {
        vi.stubGlobal("setInterval", origSetInterval);
      }
      expect(doc.getElementById("app")!.hidden).toBe(false);
      expect(doc.getElementById("pin-screen")!.hidden).toBe(true);
    }

    // 1b. Saved pins:true opens lock pad immediately before network answers; 1c. server unlocks once answered.
    {
      const doc = new FakeDocument();
      const idb = new IDBFactory();
      const seed = await openStore({ factory: idb });
      await seed.saveTillState({
        till: "Front counter",
        pins: true,
        pin_length: 4,
        lock_minutes: 15,
        signed_in: null,
        offline: [],
        iterations: 1000,
      });
      await seed.saveLastActivity(Date.now());
      seed.close();

      let resolveState!: (res: Response) => void;
      const statePromise = new Promise<Response>((r) => { resolveState = r; });
      const fetchMock = vi.fn((input: string | URL) => {
        if (String(input) === "/api/till/state") return statePromise;
        return Promise.resolve(new Response(JSON.stringify({ ...syntheticCatalogue(), generated_at: new Date().toISOString() }), { status: 200 }));
      });
      vi.stubGlobal("BroadcastChannel", undefined);
      vi.stubGlobal("document", doc);
      vi.stubGlobal("window", { addEventListener: () => {}, scrollTo: () => {}, print: () => {} });
      vi.stubGlobal("navigator", { onLine: true, storage: undefined });
      vi.stubGlobal("indexedDB", idb);
      vi.stubGlobal("IDBKeyRange", IDBKeyRange);
      vi.stubGlobal("fetch", fetchMock);
      vi.stubGlobal("HTMLInputElement", FakeElement);
      vi.stubGlobal("HTMLTextAreaElement", class FakeTextArea {});
      vi.stubGlobal("Event", FakeEvent);
      const origSetInterval = globalThis.setInterval;
      vi.stubGlobal("setInterval", () => 0);
      let bootDone = false;
      try {
        const startPromise = start().then(() => { bootDone = true; });
        await waitFor(() => !doc.getElementById("pin-screen")!.hidden);
        expect(doc.getElementById("app")!.hidden).toBe(true);
        expect(bootDone).toBe(false);
        resolveState(new Response(JSON.stringify({
          till: "Front counter",
          pins: true,
          pin_length: 4,
          lock_minutes: 15,
          signed_in: { id: "s_1", name: "Casey", may_approve: false },
          offline: [],
          iterations: 1000,
        }), { status: 200 }));
        await startPromise;
      } finally {
        vi.stubGlobal("setInterval", origSetInterval);
      }
      expect(doc.getElementById("pin-screen")!.hidden).toBe(true);
      expect(doc.getElementById("app")!.hidden).toBe(false);
    }

    // 1d. 403 not_a_till with saved state deletes saved state and PIN hashes and reveals #app.
    {
      const doc = new FakeDocument();
      const idb = new IDBFactory();
      const seed = await openStore({ factory: idb });
      await seed.saveTillState({
        till: "Old till",
        pins: true,
        pin_length: 4,
        lock_minutes: 15,
        signed_in: null,
        offline: [{ staff_id: "s_1", name: "Casey", may_approve: false, salt: "s", hash: "ab" }],
        iterations: 1000,
      });
      await seed.saveOfflinePinTries({ fails: 2, wait_until: null, recent: [] });
      await seed.saveLastActivity(Date.now());
      seed.close();

      const fetchMock = vi.fn(async (input: string | URL) => {
        if (String(input) === "/api/till/state") {
          return new Response(JSON.stringify({ error: { code: "not_a_till", message: "Not a till." } }), { status: 403 });
        }
        return new Response(JSON.stringify({ ...syntheticCatalogue(), generated_at: new Date().toISOString() }), { status: 200 });
      });
      vi.stubGlobal("BroadcastChannel", undefined);
      vi.stubGlobal("document", doc);
      vi.stubGlobal("window", { addEventListener: () => {}, scrollTo: () => {}, print: () => {} });
      vi.stubGlobal("navigator", { onLine: true, storage: undefined });
      vi.stubGlobal("indexedDB", idb);
      vi.stubGlobal("IDBKeyRange", IDBKeyRange);
      vi.stubGlobal("fetch", fetchMock);
      vi.stubGlobal("HTMLInputElement", FakeElement);
      vi.stubGlobal("HTMLTextAreaElement", class FakeTextArea {});
      vi.stubGlobal("Event", FakeEvent);
      const origSetInterval = globalThis.setInterval;
      vi.stubGlobal("setInterval", () => 0);
      try {
        await start();
      } finally {
        vi.stubGlobal("setInterval", origSetInterval);
      }
      expect(doc.getElementById("app")!.hidden).toBe(false);
      expect(doc.getElementById("pin-screen")!.hidden).toBe(true);
      const check = await openStore({ factory: idb });
      expect(await check.loadTillState()).toBeUndefined();
      expect(await check.loadOfflinePinTries()).toBeUndefined();
      expect(await check.loadLastActivity()).toBeUndefined();
      check.close();
    }

    // 3. pin_length change 6->4 and 4->6 while sitting on the pad resets the key buffer.
    // 7. Locking empties #print and blocks printing while locked.
    {
      const doc = new FakeDocument();
      const idb = new IDBFactory();
      const catalogue = { ...syntheticCatalogue(), generated_at: new Date().toISOString() };
      let pinLength: 4 | 6 = 6;
      let signedIn: { id: string; name: string; may_approve: boolean } | null = null;
      const unlockPins: string[] = [];
      let printCalls = 0;
      const tillReply = () => ({
        till: "Front counter",
        pins: true,
        pin_length: pinLength,
        lock_minutes: 15,
        signed_in: signedIn,
        offline: [],
        iterations: 1000,
      });
      const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/till/state") return new Response(JSON.stringify(tillReply()), { status: 200 });
        if (url === "/api/till/unlock") {
          const { pin } = JSON.parse(String(init?.body ?? "{}")) as { pin: string };
          unlockPins.push(pin);
          if (pin === "1234" || pin === "123456") {
            signedIn = { id: "s_1", name: "Casey", may_approve: false };
            return new Response(JSON.stringify(tillReply()), { status: 200 });
          }
          return new Response(JSON.stringify({ error: { code: "pin_wrong", message: "Wrong." } }), { status: 409 });
        }
        if (url === "/api/till/lock") {
          signedIn = null;
          return new Response(JSON.stringify(tillReply()), { status: 200 });
        }
        if (url.startsWith("/api/pos/catalogue")) return new Response(JSON.stringify(catalogue), { status: 200 });
        if (url.startsWith("/api/pos/sales")) return new Response(JSON.stringify({ sale_id: "x", status: "accepted" }), { status: 201 });
        return new Response("{}", { status: 404 });
      });

      const docListeners = new Map<string, ((ev: FakeEvent) => void)[]>();
      const origAdd = doc.addEventListener.bind(doc);
      doc.addEventListener = (type: string, fn: (ev: FakeEvent) => void) => {
        docListeners.set(type, [...(docListeners.get(type) ?? []), fn]);
        origAdd(type, fn);
      };

      vi.stubGlobal("BroadcastChannel", undefined);
      vi.stubGlobal("document", doc);
      vi.stubGlobal("window", { addEventListener: () => {}, scrollTo: () => {}, print: () => { printCalls += 1; } });
      vi.stubGlobal("navigator", { onLine: true, storage: undefined });
      vi.stubGlobal("indexedDB", idb);
      vi.stubGlobal("IDBKeyRange", IDBKeyRange);
      vi.stubGlobal("fetch", fetchMock);
      vi.stubGlobal("confirm", () => true);
      vi.stubGlobal("HTMLInputElement", FakeElement);
      vi.stubGlobal("HTMLTextAreaElement", class FakeTextArea {});
      vi.stubGlobal("Event", FakeEvent);
      const origSetInterval = globalThis.setInterval;
      vi.stubGlobal("setInterval", () => 0);
      try {
        await start();
        const screen = doc.getElementById("pin-screen")!;
        await waitFor(() => !screen.hidden);
        expect(screen.querySelector("#pin-dot-count")?.textContent).toBe("Enter 6 digits");

        // Switch 6 -> 4 while sitting on the pad with partial digits typed.
        const tap = (label: string) => screen.querySelectorAll("button").find((b) => b.textContent === label)!.click();
        tap("9"); tap("9");
        pinLength = 4;
        for (const fn of docListeners.get("visibilitychange") ?? []) fn(new FakeEvent("visibilitychange"));
        await waitFor(() => screen.querySelector("#pin-dot-count")?.textContent === "Enter 4 digits");
        tap("1"); tap("2"); tap("3"); tap("4");
        await waitFor(() => screen.hidden);
        expect(unlockPins).toEqual(["1234"]);

        // Make a sale and print it so #print is populated, then lock and verify #print is emptied.
        const scan = doc.getElementById("scan")!;
        scan.value = "NL-1001";
        doc.getElementById("scan-form")!.submit();
        await waitFor(() => !doc.getElementById("pay")!.disabled);
        doc.getElementById("pay")!.click();
        await waitFor(() => doc.getElementById("panel")!.querySelectorAll("button").some((b) => b.textContent.startsWith("Exact")));
        doc.getElementById("panel")!.querySelectorAll("button").find((b) => b.textContent.startsWith("Exact"))!.click();
        await waitFor(() => doc.getElementById("panel")!.dataset.kind === "done");
        await waitFor(() => doc.getElementById("panel")!.querySelectorAll("button").some((b) => b.textContent === "Print receipt"));
        const printBtn = doc.getElementById("panel")!.querySelectorAll("button").find((b) => b.textContent === "Print receipt")!;
        printBtn.click();
        await waitFor(() => printCalls === 1);
        expect(doc.getElementById("print")!.innerHTML.length).toBeGreaterThan(0);

        // Lock: #print must be empty, and triggering printBtn while locked does nothing.
        doc.getElementById("lock-button")!.click();
        await waitFor(() => !screen.hidden);
        expect(doc.getElementById("print")!.innerHTML).toBe("");
        expect(doc.getElementById("print")!.children).toHaveLength(0);
        printBtn.click();
        await flush();
        expect(printCalls).toBe(1);
        expect(doc.getElementById("print")!.innerHTML).toBe("");

        // Verify complete() does nothing while locked (cart is not turned into a sale).
        const sCheck = await openStore({ factory: idb });
        const salesBefore = (await sCheck.recentSales(20)).length;
        sCheck.close();
        tap("1"); tap("2"); tap("3"); tap("4");
        await waitFor(() => screen.hidden);
        scan.value = "NL-1001";
        doc.getElementById("scan-form")!.submit();
        await waitFor(() => !doc.getElementById("pay")!.disabled);
        doc.getElementById("pay")!.click();
        await waitFor(() => doc.getElementById("panel")!.querySelectorAll("button").some((b) => b.textContent.startsWith("Exact")));
        const exactBtn = doc.getElementById("panel")!.querySelectorAll("button").find((b) => b.textContent.startsWith("Exact"))!;
        doc.getElementById("lock-button")!.click();
        await waitFor(() => !screen.hidden);
        exactBtn.click();
        await flush();
        const sAfter = await openStore({ factory: idb });
        expect((await sAfter.recentSales(20)).length).toBe(salesBefore);
        sAfter.close();

        // Switch 4 -> 6 while sitting on the pad: 4 digits must NOT submit; 6 digits submit.
        const pinsBeforeSwitch = [...unlockPins];
        pinLength = 6;
        for (const fn of docListeners.get("visibilitychange") ?? []) fn(new FakeEvent("visibilitychange"));
        await waitFor(() => screen.querySelector("#pin-dot-count")?.textContent === "Enter 6 digits");
        tap("1"); tap("2"); tap("3"); tap("4");
        expect(unlockPins).toEqual(pinsBeforeSwitch);
        tap("5"); tap("6");
        await waitFor(() => screen.hidden);
        expect(unlockPins).toEqual([...pinsBeforeSwitch, "123456"]);
      } finally {
        vi.stubGlobal("setInterval", origSetInterval);
      }
    }
  });

  it("syncs lock/sign-in across tabs without echoing or posting lock, rereads activity before auto-lock, validates offline sessions on reconnect, and leaves refund panel on lock", async () => {
    // Shared fake BroadcastChannel bus.
    const channels = new Set<FakeBC>();
    class FakeBC {
      name: string;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      sent: unknown[] = [];
      constructor(name: string) {
        this.name = name;
        channels.add(this);
      }
      postMessage(data: unknown): void {
        this.sent.push(data);
        for (const other of channels) {
          if (other !== this && other.name === this.name) {
            queueMicrotask(() => other.onmessage?.({ data }));
          }
        }
      }
      close(): void { channels.delete(this); }
    }

    const doc = new FakeDocument();
    const idb = new IDBFactory();
    const catalogue = { ...syntheticCatalogue(), generated_at: new Date().toISOString() };
    const { derivePinHash } = await import("../src/pin-pad.ts");
    const hashA = await derivePinHash("1234", "salt-a", 100);
    let serverSignedIn: { id: string; name: string; may_approve: boolean } | null = { id: "s_1", name: "Casey", may_approve: false };
    let offlineRows = [{ staff_id: "s_1", name: "Casey", may_approve: false, salt: "salt-a", hash: hashA }];
    let online = true;
    let lockPosts = 0;
    let permissionsCalls = 0;
    let mayRefund = true;

    const tillReply = () => ({
      till: "Front counter",
      pins: true,
      pin_length: 4 as const,
      lock_minutes: 15,
      signed_in: serverSignedIn,
      offline: offlineRows,
      iterations: 100,
    });

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const reply = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
      if (url === "/api/till/state") return reply(200, tillReply());
      if (url === "/api/till/lock") {
        lockPosts += 1;
        serverSignedIn = null;
        return reply(200, tillReply());
      }
      if (url === "/api/till/unlock") {
        const { pin } = JSON.parse(String(init?.body ?? "{}")) as { pin: string };
        if (pin === "1234") {
          serverSignedIn = { id: "s_1", name: "Casey", may_approve: false };
          return reply(200, tillReply());
        }
        if (pin === "5678") {
          serverSignedIn = { id: "s_2", name: "Robin", may_approve: true };
          return reply(200, tillReply());
        }
        return reply(409, { error: { code: "pin_wrong", message: "Wrong." } });
      }
      if (url.startsWith("/api/pos/permissions")) {
        permissionsCalls += 1;
        return reply(200, { may_refund: mayRefund, may_approve: false, areas: { refunds: { needs_approval: false } } });
      }
      if (url.startsWith("/api/pos/catalogue")) return reply(200, catalogue);
      return reply(404, {});
    });

    const seed = await openStore({ factory: idb });
    await seed.saveTillState(tillReply());
    await seed.saveLastActivity(Date.now());
    seed.close();

    const winListeners = new Map<string, (() => void)[]>();
    const docListeners = new Map<string, (() => void)[]>();
    const origAdd = doc.addEventListener.bind(doc);
    doc.addEventListener = (type: string, fn: (ev: FakeEvent) => void) => {
      docListeners.set(type, [...(docListeners.get(type) ?? []), () => fn(new FakeEvent(type))]);
      origAdd(type, fn);
    };

    vi.stubGlobal("BroadcastChannel", FakeBC);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", {
      addEventListener: (type: string, fn: () => void) => {
        winListeners.set(type, [...(winListeners.get(type) ?? []), fn]);
      },
      scrollTo: () => {},
      print: () => {},
    });
    vi.stubGlobal("navigator", { get onLine() { return online; }, storage: undefined });
    vi.stubGlobal("indexedDB", idb);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("confirm", () => true);
    vi.stubGlobal("HTMLInputElement", FakeElement);
    vi.stubGlobal("HTMLTextAreaElement", class FakeTextArea {});
    vi.stubGlobal("Event", FakeEvent);

    const origSetInterval = globalThis.setInterval;
    const intervals: (() => void)[] = [];
    vi.stubGlobal("setInterval", (fn: () => void) => {
      intervals.push(fn);
      return 0;
    });
    try {
      await start();
      const screen = doc.getElementById("pin-screen")!;
      await waitFor(() => screen.hidden);
      expect(doc.getElementById("staff-name")?.textContent).toBe("Casey");

      // Open the refund panel as Casey (mayRefund = true).
      doc.getElementById("refund-button")!.click();
      await waitFor(() => doc.getElementById("panel")!.dataset.kind === "refund");
      await waitFor(() => permissionsCalls === 1);

      // Tab B broadcasts till_lock -> Tab A locks WITHOUT posting /api/till/lock or echoing, and leaves refund panel.
      const peer = new FakeBC("endpaper-pos");
      peer.sent.length = 0;
      const appChannel = [...channels].find((c) => c !== peer)!;
      const sentBefore = appChannel.sent.length;
      serverSignedIn = null;
      peer.postMessage({ type: "till_lock" });
      await waitFor(() => !screen.hidden);
      expect(lockPosts).toBe(0);
      expect(appChannel.sent.slice(sentBefore)).toEqual([]);
      expect(doc.getElementById("panel")!.dataset.kind).toBe("find");

      // Unlock as Robin (mayRefund = false) and re-open refund panel -> re-asks permissions and shows refusal.
      mayRefund = false;
      const tap = (label: string) => screen.querySelectorAll("button").find((b) => b.textContent === label)!.click();
      tap("5"); tap("6"); tap("7"); tap("8");
      await waitFor(() => screen.hidden);
      expect(doc.getElementById("staff-name")?.textContent).toBe("Robin");
      doc.getElementById("refund-button")!.click();
      await waitFor(() => doc.getElementById("panel")!.textContent.includes("You may not make refunds."));
      expect(permissionsCalls).toBe(2);

      // Another tab sends till_sign_in for s_1 -> Tab A (Robin) locks without posting /api/till/lock or echoing.
      const sentBeforeSignIn = appChannel.sent.length;
      serverSignedIn = null; // keep server locked so refreshState keeps Tab A locked.
      peer.postMessage({ type: "till_sign_in", staff_id: "s_1" });
      await waitFor(() => !screen.hidden);
      expect(lockPosts).toBe(0);
      expect(appChannel.sent.slice(sentBeforeSignIn)).toEqual([]);

      // Offline unlock -> reconnect with same hash & null signed_in stays unlocked; changed hash locks.
      online = false;
      tap("1"); tap("2"); tap("3"); tap("4");
      await waitFor(() => screen.hidden);
      expect(doc.getElementById("staff-name")?.textContent).toBe("Casey (offline)");

      online = true;
      for (const fn of winListeners.get("online") ?? []) fn();
      await flush();
      expect(screen.hidden).toBe(true);

      // Server now shows changed hash for s_1 -> locks on refresh and tells the server.
      offlineRows = [{ staff_id: "s_1", name: "Casey", may_approve: false, salt: "salt-new", hash: await derivePinHash("9999", "salt-new", 100) }];
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();
      await waitFor(() => !screen.hidden && lockPosts === 1);

      // Offline unlock -> reconnect with someone else signed in -> good offline person stays unlocked.
      offlineRows = [{ staff_id: "s_1", name: "Casey", may_approve: false, salt: "salt-a", hash: hashA }];
      serverSignedIn = null;
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();
      await flush();
      online = false;
      tap("1"); tap("2"); tap("3"); tap("4");
      await waitFor(() => screen.hidden);
      online = true;
      serverSignedIn = { id: "s_2", name: "Robin", may_approve: true };
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();
      await flush();
      expect(screen.hidden).toBe(true);
      expect(doc.getElementById("staff-name")?.textContent).toBe("Casey (offline)");
      expect(lockPosts).toBe(1);

      // (a) Deactivated while a part payment is on the sale -> waits until cleared, then locks and tells the server.
      const scan = doc.getElementById("scan")!;
      scan.value = "NL-1001";
      doc.getElementById("scan-form")!.submit();
      await waitFor(() => !doc.getElementById("pay")!.disabled);
      doc.getElementById("pay")!.click();
      const panel = doc.getElementById("panel")!;
      await waitFor(() => panel.querySelector("form") !== null);
      const cashForm = panel.querySelector("form")!;
      cashForm.querySelector("input")!.value = "10.00";
      cashForm.submit();
      await waitFor(() => panel.querySelector(".rows") !== null);

      offlineRows = [];
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();
      await flush();
      expect(screen.hidden).toBe(true);
      expect(lockPosts).toBe(1);

      doc.getElementById("clear")!.click();
      await waitFor(() => !screen.hidden && lockPosts === 2);
      expect(serverSignedIn).toBeNull();

      // Offline unlock -> reconnect when removed from offline (deactivated) -> locks on refresh and tells the server.
      serverSignedIn = null;
      offlineRows = [{ staff_id: "s_1", name: "Casey", may_approve: false, salt: "salt-a", hash: hashA }];
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();
      await flush();
      online = false;
      tap("1"); tap("2"); tap("3"); tap("4");
      await waitFor(() => screen.hidden);
      online = true;
      offlineRows = [];
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();
      await waitFor(() => !screen.hidden && lockPosts === 3);

      // (b) Lock while offline, reconnect with server still saying signed in -> stays locked and posts /api/till/lock.
      offlineRows = [{ staff_id: "s_1", name: "Casey", may_approve: false, salt: "salt-a", hash: hashA }];
      tap("1"); tap("2"); tap("3"); tap("4");
      await waitFor(() => screen.hidden);
      expect(serverSignedIn).toMatchObject({ id: "s_1" });
      online = false;
      doc.getElementById("lock-button")!.click();
      await waitFor(() => !screen.hidden);
      expect(lockPosts).toBe(3);
      online = true;
      for (const fn of winListeners.get("online") ?? []) fn();
      await waitFor(() => lockPosts === 4);
      await flush();
      expect(screen.hidden).toBe(false);
      expect(serverSignedIn).toBeNull();

      // Auto-lock rereads saved last_activity_at: stale in-memory timestamp must NOT lock when IDB has recent activity.
      offlineRows = [{ staff_id: "s_1", name: "Casey", may_approve: false, salt: "salt-a", hash: hashA }];
      tap("1"); tap("2"); tap("3"); tap("4");
      await waitFor(() => screen.hidden);
      const now = Date.now();
      const s = await openStore({ factory: idb });
      // Another tab recorded activity 10 minutes after this tab unlocked.
      await s.saveLastActivity(now + 10 * 60_000);
      s.close();
      const origNow = Date.now;
      // This tab's in-memory lastActivityAt is 16m old (due), while IDB is only 6m old (not due).
      Date.now = () => now + 16 * 60_000;
      try {
        for (const fn of intervals) fn();
        await flush();
        expect(screen.hidden).toBe(true);
      } finally {
        Date.now = origNow;
      }

      // Now verify when IDB truly IS expired (16m ago), auto-lock fires.
      const s2 = await openStore({ factory: idb });
      await s2.saveLastActivity(now);
      s2.close();
      Date.now = () => now + 30 * 60_000;
      try {
        for (const fn of intervals) fn();
        await waitFor(() => !screen.hidden);
      } finally {
        Date.now = origNow;
      }
      expect(lockPosts).toBe(5);
    } finally {
      vi.stubGlobal("setInterval", origSetInterval);
      for (const c of channels) c.close();
    }
  });
});

describe("till PIN stale answers", () => {
  type Person = { id: string; name: string; may_approve: boolean };
  const casey: Person = { id: "s_1", name: "Casey", may_approve: true };
  const robin: Person = { id: "s_2", name: "Robin", may_approve: true };
  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const tillReply = (
    signedIn: Person | null,
    offline: { staff_id: string; name: string; may_approve: boolean; salt: string; hash: string }[] = [],
  ) => ({
    till: "Front counter",
    pins: true,
    pin_length: 4 as const,
    lock_minutes: 15,
    signed_in: signedIn,
    offline,
    iterations: 100,
  });

  function tap(doc: FakeDocument, label: string): void {
    const screen = doc.getElementById("pin-screen")!;
    const button = screen.querySelectorAll("button").find((b) => b.textContent === label);
    if (!button) throw new Error(`No button labelled ${label}`);
    button.click();
  }

  async function mountTill(options: {
    fetch: (url: string, init?: RequestInit) => Promise<Response>;
    idb?: IDBFactory;
    broadcast?: unknown;
    seed?: (store: Awaited<ReturnType<typeof openStore>>) => Promise<void>;
    onPrint?: () => void;
    online?: () => boolean;
  }) {
    const doc = new FakeDocument();
    const idb = options.idb ?? new IDBFactory();
    const catalogue = { ...syntheticCatalogue(), generated_at: new Date().toISOString() };
    if (options.seed) {
      const seedStore = await openStore({ factory: idb });
      await options.seed(seedStore);
      seedStore.close();
    }
    const docListeners = new Map<string, ((event: FakeEvent) => void)[]>();
    const origAdd = doc.addEventListener.bind(doc);
    doc.addEventListener = (type: string, fn: (event: FakeEvent) => void) => {
      docListeners.set(type, [...(docListeners.get(type) ?? []), fn]);
      origAdd(type, fn);
    };
    const winListeners = new Map<string, (() => void)[]>();
    vi.stubGlobal("BroadcastChannel", options.broadcast);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", {
      addEventListener: (type: string, fn: () => void) => {
        winListeners.set(type, [...(winListeners.get(type) ?? []), fn]);
      },
      scrollTo: () => {},
      print: () => options.onPrint?.(),
    });
    const nav = { storage: undefined };
    Object.defineProperty(nav, "onLine", { get: () => (options.online ? options.online() : true), configurable: true });
    vi.stubGlobal("navigator", nav);
    vi.stubGlobal("indexedDB", idb);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/pos/catalogue")) return reply(200, catalogue);
      return options.fetch(url, init);
    }));
    vi.stubGlobal("confirm", () => true);
    vi.stubGlobal("HTMLInputElement", FakeElement);
    vi.stubGlobal("HTMLTextAreaElement", class FakeTextArea {});
    vi.stubGlobal("Event", FakeEvent);
    const origSetInterval = globalThis.setInterval;
    vi.stubGlobal("setInterval", () => 0);
    try {
      await start();
    } finally {
      vi.stubGlobal("setInterval", origSetInterval);
    }
    return {
      doc,
      idb,
      fireVisibility: () => {
        for (const fn of docListeners.get("visibilitychange") ?? []) fn(new FakeEvent("visibilitychange"));
      },
      fireOnline: () => {
        for (const fn of winListeners.get("online") ?? []) fn();
      },
    };
  }

  function deferred<T = void>() {
    let resolve!: (value: T) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((r) => { markStarted = r; });
    const promise = new Promise<T>((r) => { resolve = r; });
    return { promise, started, start: () => markStarted(), resolve };
  }

  function makeChannelClass() {
    const channels = new Set<FakeBC>();
    class FakeBC {
      name: string;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      sent: unknown[] = [];
      constructor(name: string) {
        this.name = name;
        channels.add(this);
      }
      postMessage(data: unknown): void {
        this.sent.push(data);
        for (const other of channels) {
          if (other !== this && other.name === this.name) {
            queueMicrotask(() => other.onmessage?.({ data }));
          }
        }
      }
      close(): void { channels.delete(this); }
    }
    return {
      FakeBC,
      channels,
      closeAll: () => {
        for (const channel of channels) channel.close();
      },
    };
  }

  function makeRefundFixture() {
    const mixed = makeMixedSale();
    const recorded: RefundDocument = {
      schema: "endpaper.pos_refund/1",
      refund_id: "ref-late",
      refund_number: "REF-0099",
      sale_id: mixed.sale_id,
      receipt_number: mixed.receipt_number,
      register_id: "ABCD",
      refunded_at: "2026-01-16T15:00:00Z",
      business_date: "2026-01-16",
      sale_business_date: mixed.business_date,
      currency: "CAD",
      store: mixed.store,
      reason: "Changed mind",
      actor_id: "s_1",
      actor_name: "Casey",
      card_money_as_cash_cents: 0,
      lines: [
        {
          line_id: "L1",
          sku: "NL-1001",
          isbn: fakeIsbn(1),
          barcode: null,
          title: mixed.lines[0]!.title,
          quantity: 1,
          restock_quantity: 1,
          unit_cents: 2499,
          net_cents: -2499,
          tax_class: "book",
          tax_cents: -125,
        },
      ],
      totals: {
        subtotal_cents: -2499,
        tax_cents: -125,
        total_cents: -2624,
        cash_rounding_cents: -1,
        tax_components: [],
        tax_breakdown: [],
      },
      tenders: [{ kind: "cash", amount_cents: 2625 }],
    };
    const lookup = {
      sale: mixed,
      sale_meta: { received_at: mixed.sold_at, actor_id: "s_1", actor_name: "Casey", flag: null },
      refunds: [],
      refundable: refundableState(mixed, []),
    };
    return { mixed, recorded, lookup };
  }

  async function startRefundToPay(doc: FakeDocument, receiptNumber: string): Promise<FakeElement> {
    const panel = doc.getElementById("panel")!;
    doc.getElementById("refund-button")!.click();
    await waitFor(() => panel.querySelector('[data-key="receipt"]') !== null);
    const receipt = panel.querySelector('[data-key="receipt"]')!;
    receipt.value = receiptNumber;
    receipt.oninput?.(new FakeEvent("input"));
    panel.querySelector("form")!.submit();
    await waitFor(() => panel.querySelector('[data-key="L1-more"]') !== null);
    panel.querySelector('[data-key="L1-more"]')!.click();
    await waitFor(() => panel.querySelector('[data-key="next"]')?.disabled === false);
    const reason = panel.querySelector('[data-key="reason"]')!;
    reason.value = "Changed mind";
    reason.oninput?.(new FakeEvent("input"));
    panel.querySelector('[data-key="next"]')!.click();
    await waitFor(() => panel.querySelectorAll("button").some((b) => b.textContent.startsWith("Record refund")));
    return panel.querySelectorAll("button").find((b) => b.textContent.startsWith("Record refund"))!;
  }

  it("drops a state answer that was requested before Lock and arrives after the lock post", async () => {
    let signedIn: Person | null = casey;
    let stateCalls = 0;
    let lockPosts = 0;
    let releaseHeld: (() => void) | null = null;
    let markHeld: (() => void) | null = null;
    const heldStarted = new Promise<void>((resolve) => { markHeld = resolve; });

    const { doc, fireVisibility } = await mountTill({
      fetch: (url, init) => {
        if (url === "/api/till/state") {
          stateCalls += 1;
          if (stateCalls === 1) return Promise.resolve(reply(200, tillReply(signedIn)));
          const stale = tillReply(casey);
          return new Promise<Response>((resolve) => {
            releaseHeld = () => resolve(reply(200, stale));
            markHeld?.();
          });
        }
        if (url === "/api/till/lock" && init?.method === "POST") {
          lockPosts += 1;
          signedIn = null;
          return Promise.resolve(reply(200, tillReply(null)));
        }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    const screen = doc.getElementById("pin-screen")!;
    await waitFor(() => doc.getElementById("staff-name")?.textContent === "Casey");

    fireVisibility();
    await heldStarted;
    doc.getElementById("lock-button")!.click();
    await waitFor(() => lockPosts === 1 && !screen.hidden);
    await flush();
    releaseHeld!();
    await flush();

    expect(screen.hidden).toBe(false);
    expect(doc.getElementById("staff-info")!.hidden).toBe(true);
  });

  it("keeps a new person signed in when an old-person state answer arrives after their unlock", async () => {
    let signedIn: Person | null = casey;
    let stateCalls = 0;
    let lockPosts = 0;
    let releaseHeld: (() => void) | null = null;
    let markHeld: (() => void) | null = null;
    const heldStarted = new Promise<void>((resolve) => { markHeld = resolve; });

    const { doc, fireVisibility } = await mountTill({
      fetch: (url, init) => {
        if (url === "/api/till/state") {
          stateCalls += 1;
          if (stateCalls === 1) return Promise.resolve(reply(200, tillReply(signedIn)));
          if (stateCalls === 2) {
            const stale = tillReply(casey);
            return new Promise<Response>((resolve) => {
              releaseHeld = () => resolve(reply(200, stale));
              markHeld?.();
            });
          }
          return Promise.resolve(reply(200, tillReply(signedIn)));
        }
        if (url === "/api/till/lock" && init?.method === "POST") {
          lockPosts += 1;
          signedIn = null;
          return Promise.resolve(reply(200, tillReply(null)));
        }
        if (url === "/api/till/unlock" && init?.method === "POST") {
          const { pin } = JSON.parse(String(init.body ?? "{}")) as { pin: string };
          if (pin === "5678") {
            signedIn = robin;
            return Promise.resolve(reply(200, tillReply(robin)));
          }
          return Promise.resolve(reply(409, { error: { code: "pin_wrong", message: "Wrong." } }));
        }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    const screen = doc.getElementById("pin-screen")!;
    await waitFor(() => doc.getElementById("staff-name")?.textContent === "Casey");

    doc.getElementById("lock-button")!.click();
    await waitFor(() => lockPosts === 1 && !screen.hidden);
    await flush();

    fireVisibility();
    await heldStarted;
    tap(doc, "5"); tap(doc, "6"); tap(doc, "7"); tap(doc, "8");
    await waitFor(() => screen.hidden && doc.getElementById("staff-name")?.textContent === "Robin");
    await flush();
    releaseHeld!();
    await flush();

    expect(screen.hidden).toBe(true);
    expect(doc.getElementById("staff-name")?.textContent).toBe("Robin");
  });

  it("keeps the other tab locked when a state answer predates a lock in another tab", async () => {
    const channels = new Set<FakeBC>();
    class FakeBC {
      name: string;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      sent: unknown[] = [];
      constructor(name: string) {
        this.name = name;
        channels.add(this);
      }
      postMessage(data: unknown): void {
        this.sent.push(data);
        for (const other of channels) {
          if (other !== this && other.name === this.name) {
            queueMicrotask(() => other.onmessage?.({ data }));
          }
        }
      }
      close(): void { channels.delete(this); }
    }

    let signedIn: Person | null = casey;
    let stateCalls = 0;
    let releaseHeld: (() => void) | null = null;
    let markHeld: (() => void) | null = null;
    const heldStarted = new Promise<void>((resolve) => { markHeld = resolve; });

    const { doc, idb, fireVisibility } = await mountTill({
      broadcast: FakeBC,
      fetch: (url) => {
        if (url === "/api/till/state") {
          stateCalls += 1;
          if (stateCalls === 1) return Promise.resolve(reply(200, tillReply(signedIn)));
          if (stateCalls === 2) {
            const stale = tillReply(casey);
            return new Promise<Response>((resolve) => {
              releaseHeld = () => resolve(reply(200, stale));
              markHeld?.();
            });
          }
          return Promise.resolve(reply(200, tillReply(signedIn)));
        }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    try {
      const screen = doc.getElementById("pin-screen")!;
      await waitFor(() => doc.getElementById("staff-name")?.textContent === "Casey");

      fireVisibility();
      await heldStarted;

      // The other tab locks: shared meta gets lock_unsent and a new epoch, and it tells this tab.
      const peerStore = await openStore({ factory: idb });
      await peerStore.saveLockUnsent(true);
      peerStore.close();
      signedIn = null;
      const peer = new FakeBC("endpaper-pos");
      peer.postMessage({ type: "till_lock" });
      await waitFor(() => !screen.hidden);
      await flush();
      expect(stateCalls).toBe(2);

      releaseHeld!();
      await flush();
      expect(screen.hidden).toBe(false);
      expect(doc.getElementById("staff-info")!.hidden).toBe(true);
    } finally {
      for (const channel of channels) channel.close();
    }
  });

  it("removes saved till state and PIN hashes when unlock answers 403 not_a_till", async () => {
    let stateCalls = 0;
    const offlineRow = { staff_id: "s_1", name: "Casey", may_approve: false, salt: "s", hash: "ab" };

    const { doc, idb } = await mountTill({
      seed: async (store) => {
        await store.saveTillState(tillReply(null, [offlineRow]));
        await store.saveOfflinePinTries({ fails: 1, wait_until: null, recent: [] });
        await store.saveLastActivity(Date.now());
      },
      fetch: (url, init) => {
        if (url === "/api/till/state") {
          stateCalls += 1;
          if (stateCalls === 1) return Promise.resolve(reply(200, tillReply(null, [offlineRow])));
          return Promise.resolve(reply(403, { error: { code: "not_a_till", message: "Not a till." } }));
        }
        if (url === "/api/till/unlock" && init?.method === "POST") {
          return Promise.resolve(reply(403, { error: { code: "not_a_till", message: "Not a till." } }));
        }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    const screen = doc.getElementById("pin-screen")!;
    await waitFor(() => !screen.hidden);

    tap(doc, "1"); tap(doc, "2"); tap(doc, "3"); tap(doc, "4");
    await waitFor(() => screen.hidden);

    const check = await openStore({ factory: idb });
    expect(await check.loadTillState()).toBeUndefined();
    expect(await check.loadOfflinePinTries()).toBeUndefined();
    expect(await check.loadLastActivity()).toBeUndefined();
    expect(await check.loadLockEpoch()).toBeGreaterThan(0);
    check.close();
    expect(doc.getElementById("app")!.hidden).toBe(false);
  });

  it("bumps the counter on settings changes and drops a stale state reply after postLock clears lock_unsent", async () => {
    let signedIn: Person | null = casey;
    let pinLength: 4 | 6 = 4;
    let lockMinutes = 15;
    let pinsOn = true;
    let stateCalls = 0;
    const heldState = deferred<Response>();
    const heldLock = deferred<Response>();

    const { doc, idb, fireVisibility } = await mountTill({
      fetch: (url, init) => {
        if (url === "/api/till/state") {
          stateCalls += 1;
          if (stateCalls === 3) {
            heldState.start();
            return heldState.promise;
          }
          return Promise.resolve(reply(200, { ...tillReply(signedIn), pins: pinsOn, pin_length: pinLength, lock_minutes: lockMinutes }));
        }
        if (url === "/api/till/lock" && init?.method === "POST") {
          signedIn = null;
          heldLock.start();
          return heldLock.promise;
        }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    const check = await openStore({ factory: idb });
    try {
      await waitFor(() => doc.getElementById("staff-name")?.textContent === "Casey");
      const epoch0 = await check.loadLockEpoch();

      // Settings change (pin_length, then lock_minutes) must bump the counter.
      pinLength = 6;
      fireVisibility();
      await waitFor(() => doc.getElementById("pin-screen")!.hidden);
      await flush();
      const epoch1 = await check.loadLockEpoch();
      expect(epoch1).toBeGreaterThan(epoch0);

      // Lock, start a state fetch while lock_unsent is true, let postLock clear lock_unsent, then release stale signed-in state.
      doc.getElementById("lock-button")!.click();
      await heldLock.started;
      expect(await check.loadLockUnsent()).toBe(true);
      fireVisibility();
      await heldState.started;
      heldLock.resolve(reply(200, { ...tillReply(null), pin_length: pinLength, lock_minutes: lockMinutes }));
      await waitFor(() => !doc.getElementById("pin-screen")!.hidden);
      await flush();
      expect(await check.loadLockUnsent()).toBe(false);

      heldState.resolve(reply(200, { ...tillReply(casey), pin_length: pinLength, lock_minutes: lockMinutes }));
      await flush();
      expect(doc.getElementById("pin-screen")!.hidden).toBe(false);
      expect(doc.getElementById("staff-info")!.hidden).toBe(true);

      // Confirm pins_off also bumps.
      pinsOn = false;
      lockMinutes = 10;
      const epoch2 = await check.loadLockEpoch();
      fireVisibility();
      await waitFor(() => doc.getElementById("pin-screen")!.hidden);
      await flush();
      expect(await check.loadLockEpoch()).toBeGreaterThan(epoch2);
    } finally {
      check.close();
    }
  });

  for (const twoTabs of [false, true]) {
    const mode = twoTabs ? "in two tabs" : "in one tab";

    it(`drops a late unlock answer and locks the server back ${mode}`, async () => {
      const bc = twoTabs ? makeChannelClass() : null;
      const heldUnlock = deferred<Response>();
      let lockPosts = 0;

      const { doc, idb } = await mountTill({
        broadcast: bc?.FakeBC,
        fetch: (url, init) => {
          if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(null)));
          if (url === "/api/till/unlock" && init?.method === "POST") {
            heldUnlock.start();
            return heldUnlock.promise;
          }
          if (url === "/api/till/lock" && init?.method === "POST") {
            lockPosts += 1;
            return Promise.resolve(reply(200, tillReply(null)));
          }
          return Promise.resolve(reply(404, { error: "not_found" }));
        },
      });
      const check = await openStore({ factory: idb });
      try {
        const screen = doc.getElementById("pin-screen")!;
        await waitFor(() => !screen.hidden);

        tap(doc, "1"); tap(doc, "2"); tap(doc, "3"); tap(doc, "4");
        await heldUnlock.started;

        // While unlock is in flight, a lock bumps the shared counter.
        await check.saveLockUnsent(true);
        if (twoTabs && bc) {
          new bc.FakeBC("endpaper-pos").postMessage({ type: "till_lock" });
        }
        await flush();

        heldUnlock.resolve(reply(200, tillReply(casey)));
        await waitFor(() => lockPosts === 1);
        await flush();

        expect(screen.hidden).toBe(false);
        expect(doc.getElementById("staff-info")!.hidden).toBe(true);
        expect((await check.loadTillState())?.signed_in).toBeNull();
      } finally {
        check.close();
        bc?.closeAll();
      }
    });

    it(`drops a late offline unlock hash check ${mode}`, async () => {
      const bc = twoTabs ? makeChannelClass() : null;
      const offlineRow = { staff_id: "s_1", name: "Casey", may_approve: false, salt: "s", hash: "00".repeat(32) };
      const heldDerive = deferred<ArrayBuffer>();
      const deriveSpy = vi.spyOn(crypto.subtle, "deriveBits").mockImplementation(() => {
        heldDerive.start();
        return heldDerive.promise;
      });
      try {
        const { doc, idb } = await mountTill({
          broadcast: bc?.FakeBC,
          online: () => false,
          seed: async (store) => {
            await store.saveTillState(tillReply(null, [offlineRow]));
          },
          fetch: () => Promise.reject(new Error("offline")),
        });
        const check = await openStore({ factory: idb });
        try {
          const screen = doc.getElementById("pin-screen")!;
          await waitFor(() => !screen.hidden);

          tap(doc, "1"); tap(doc, "2"); tap(doc, "3"); tap(doc, "4");
          await heldDerive.started;

          await check.saveLockUnsent(true);
          if (twoTabs && bc) new bc.FakeBC("endpaper-pos").postMessage({ type: "till_lock" });
          await flush();

          heldDerive.resolve(new Uint8Array(32).buffer);
          await flush();

          expect(screen.hidden).toBe(false);
          expect(doc.getElementById("staff-info")!.hidden).toBe(true);
        } finally {
          check.close();
        }
      } finally {
        deriveSpy.mockRestore();
        bc?.closeAll();
      }
    });

    it(`drops a late lock reply without overwriting saved state or clearing a newer lock_unsent ${mode}`, async () => {
      const bc = twoTabs ? makeChannelClass() : null;
      let signedIn: Person | null = casey;
      const heldLock = deferred<Response>();
      let lockCalls = 0;

      const { doc, idb } = await mountTill({
        broadcast: bc?.FakeBC,
        fetch: (url, init) => {
          if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(signedIn)));
          if (url === "/api/till/lock" && init?.method === "POST") {
            lockCalls += 1;
            if (lockCalls === 1) {
              heldLock.start();
              return heldLock.promise;
            }
            return Promise.reject(new Error("offline"));
          }
          if (url === "/api/till/unlock" && init?.method === "POST") {
            signedIn = robin;
            return Promise.resolve(reply(200, tillReply(robin)));
          }
          return Promise.resolve(reply(404, { error: "not_found" }));
        },
      });
      const check = await openStore({ factory: idb });
      try {
        const screen = doc.getElementById("pin-screen")!;
        await waitFor(() => doc.getElementById("staff-name")?.textContent === "Casey");

        doc.getElementById("lock-button")!.click();
        await heldLock.started;
        await waitFor(() => !screen.hidden);

        if (twoTabs && bc) {
          // Another tab unlocks as Robin and locks again with lock_unsent = true.
          await check.bumpLockEpoch();
          await check.saveTillState(tillReply(robin));
          await check.saveLockUnsent(true);
          new bc.FakeBC("endpaper-pos").postMessage({ type: "till_lock" });
        } else {
          // Same tab unlocks as Robin, then locks again with lock_unsent = true (2nd lock fails).
          tap(doc, "5"); tap(doc, "6"); tap(doc, "7"); tap(doc, "8");
          await waitFor(() => screen.hidden && doc.getElementById("staff-name")?.textContent === "Robin");
          doc.getElementById("lock-button")!.click();
          await waitFor(() => !screen.hidden && lockCalls === 2);
        }
        await flush();

        heldLock.resolve(reply(200, { ...tillReply(null), pin_length: 6 }));
        await flush();

        expect(await check.loadLockUnsent()).toBe(true);
        const saved = await check.loadTillState();
        expect(saved?.pin_length).toBe(4);
        expect(saved?.signed_in?.id).toBe("s_2");
      } finally {
        check.close();
        bc?.closeAll();
      }
    });

    it(`ignores a late change-PIN success so the lock pad is untouched ${mode}`, async () => {
      const bc = twoTabs ? makeChannelClass() : null;
      let signedIn: Person | null = casey;
      let stateCalls = 0;
      const heldPin = deferred<Response>();

      const { doc, idb, fireVisibility } = await mountTill({
        broadcast: bc?.FakeBC,
        fetch: (url, init) => {
          if (url === "/api/till/state") {
            stateCalls += 1;
            return Promise.resolve(reply(200, tillReply(signedIn)));
          }
          if (url === "/api/till/pin" && init?.method === "POST") {
            heldPin.start();
            return heldPin.promise;
          }
          return Promise.resolve(reply(404, { error: "not_found" }));
        },
      });
      const check = await openStore({ factory: idb });
      try {
        const screen = doc.getElementById("pin-screen")!;
        await waitFor(() => doc.getElementById("staff-name")?.textContent === "Casey");

        doc.getElementById("change-pin-button")!.click();
        tap(doc, "1"); tap(doc, "2"); tap(doc, "3"); tap(doc, "4");
        tap(doc, "5"); tap(doc, "6"); tap(doc, "7"); tap(doc, "8");
        tap(doc, "5"); tap(doc, "6"); tap(doc, "7"); tap(doc, "8");
        await heldPin.started;

        signedIn = null;
        if (twoTabs && bc) {
          await check.saveLockUnsent(true);
          new bc.FakeBC("endpaper-pos").postMessage({ type: "till_lock" });
        } else {
          fireVisibility();
        }
        await waitFor(() => screen.querySelector("#pin-heading")?.textContent === "Enter your PIN");
        tap(doc, "9");
        expect(screen.querySelector("#pin-dot-count")?.textContent).toBe("1 of 4 digits entered");

        heldPin.resolve(reply(200, { ok: true }));
        await flush();

        expect(screen.hidden).toBe(false);
        expect(screen.querySelector("#pin-heading")?.textContent).toBe("Enter your PIN");
        expect(screen.querySelector("#pin-dot-count")?.textContent).toBe("1 of 4 digits entered");
        expect(doc.getElementById("announce")?.textContent).not.toBe("Your PIN is changed.");
        expect(doc.getElementById("staff-info")!.hidden).toBe(true);
        expect(stateCalls).toBeGreaterThanOrEqual(1);
      } finally {
        check.close();
        bc?.closeAll();
      }
    });

    it(`records a late approved refund without closing the lock pad or printing ${mode}`, async () => {
      const bc = twoTabs ? makeChannelClass() : null;
      const { recorded, lookup } = makeRefundFixture();
      let signedIn: Person | null = casey;
      let printCalls = 0;
      const heldRefund = deferred<Response>();
      let sentRefundId = "";

      const { doc, idb, fireVisibility } = await mountTill({
        broadcast: bc?.FakeBC,
        onPrint: () => { printCalls += 1; },
        fetch: (url, init) => {
          if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(signedIn)));
          if (url.startsWith("/api/pos/permissions")) {
            return Promise.resolve(reply(200, { may_refund: true, may_approve: false, areas: { refunds: { needs_approval: true } } }));
          }
          if (url.startsWith("/api/pos/sales/lookup")) return Promise.resolve(reply(200, lookup));
          if (url.startsWith("/api/pos/refunds") && init?.method === "POST") {
            const req = JSON.parse(String(init.body)) as { refund_id: string };
            sentRefundId = req.refund_id;
            heldRefund.start();
            return heldRefund.promise;
          }
          return Promise.resolve(reply(404, { error: "not_found" }));
        },
      });
      const check = await openStore({ factory: idb });
      try {
        const screen = doc.getElementById("pin-screen")!;
        await waitFor(() => doc.getElementById("staff-name")?.textContent === "Casey");

        const recordBtn = await startRefundToPay(doc, lookup.sale.receipt_number);
        recordBtn.click();
        await waitFor(() => screen.querySelector("#pin-heading")?.textContent === "Approver PIN");
        tap(doc, "9"); tap(doc, "9"); tap(doc, "9"); tap(doc, "9");
        await heldRefund.started;
        expect(await check.loadRefund()).toBeDefined();

        signedIn = null;
        if (twoTabs && bc) {
          await check.saveLockUnsent(true);
          new bc.FakeBC("endpaper-pos").postMessage({ type: "till_lock" });
        } else {
          fireVisibility();
        }
        await waitFor(() => screen.querySelector("#pin-heading")?.textContent === "Enter your PIN");
        tap(doc, "7");
        expect(screen.querySelector("#pin-dot-count")?.textContent).toBe("1 of 4 digits entered");

        heldRefund.resolve(reply(201, { refund_id: sentRefundId, status: "accepted", refund: { ...recorded, refund_id: sentRefundId } }));
        await waitFor(() => doc.getElementById("refund-button")?.textContent === "Refund");
        await flush();

        expect(await check.loadRefund()).toBeUndefined();
        expect(screen.hidden).toBe(false);
        expect(screen.querySelector("#pin-heading")?.textContent).toBe("Enter your PIN");
        expect(screen.querySelector("#pin-dot-count")?.textContent).toBe("1 of 4 digits entered");
        expect(doc.getElementById("staff-info")!.hidden).toBe(true);
        expect(printCalls).toBe(0);
      } finally {
        check.close();
        bc?.closeAll();
      }
    });

    it(`records a late refund answer without unlocking or printing ${mode}`, async () => {
      const bc = twoTabs ? makeChannelClass() : null;
      const { recorded, lookup } = makeRefundFixture();
      let signedIn: Person | null = casey;
      let printCalls = 0;
      const heldRefund = deferred<Response>();
      let sentRefundId = "";

      const { doc, idb, fireVisibility } = await mountTill({
        broadcast: bc?.FakeBC,
        onPrint: () => { printCalls += 1; },
        fetch: (url, init) => {
          if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(signedIn)));
          if (url.startsWith("/api/pos/permissions")) {
            return Promise.resolve(reply(200, { may_refund: true, may_approve: false, areas: { refunds: { needs_approval: false } } }));
          }
          if (url.startsWith("/api/pos/sales/lookup")) return Promise.resolve(reply(200, lookup));
          if (url.startsWith("/api/pos/refunds") && init?.method === "POST") {
            const req = JSON.parse(String(init.body)) as { refund_id: string };
            sentRefundId = req.refund_id;
            heldRefund.start();
            return heldRefund.promise;
          }
          return Promise.resolve(reply(404, { error: "not_found" }));
        },
      });
      const check = await openStore({ factory: idb });
      try {
        const screen = doc.getElementById("pin-screen")!;
        await waitFor(() => doc.getElementById("staff-name")?.textContent === "Casey");

        const recordBtn = await startRefundToPay(doc, lookup.sale.receipt_number);
        recordBtn.click();
        await heldRefund.started;
        expect(await check.loadRefund()).toBeDefined();

        signedIn = null;
        if (twoTabs && bc) {
          await check.saveLockUnsent(true);
          new bc.FakeBC("endpaper-pos").postMessage({ type: "till_lock" });
        } else {
          fireVisibility();
        }
        await waitFor(() => !screen.hidden && screen.querySelector("#pin-heading")?.textContent === "Enter your PIN");

        heldRefund.resolve(reply(201, { refund_id: sentRefundId, status: "accepted", refund: { ...recorded, refund_id: sentRefundId } }));
        await waitFor(() => doc.getElementById("refund-button")?.textContent === "Refund");
        await flush();

        expect(await check.loadRefund()).toBeUndefined();
        expect(screen.hidden).toBe(false);
        expect(doc.getElementById("staff-info")!.hidden).toBe(true);
        expect(printCalls).toBe(0);
      } finally {
        check.close();
        bc?.closeAll();
      }
    });

    it(`ignores a late refund 409 locked and 409 approval_needed after someone else unlocks ${mode}`, async () => {
      for (const errCode of ["locked", "approval_needed"] as const) {
        const bc = twoTabs ? makeChannelClass() : null;
        const { lookup } = makeRefundFixture();
        let signedIn: Person | null = casey;
        const heldRefund = deferred<Response>();

        const { doc, idb, fireVisibility } = await mountTill({
          broadcast: bc?.FakeBC,
          fetch: (url, init) => {
            if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(signedIn)));
            if (url === "/api/till/unlock" && init?.method === "POST") {
              signedIn = robin;
              return Promise.resolve(reply(200, tillReply(robin)));
            }
            if (url.startsWith("/api/pos/permissions")) {
              return Promise.resolve(reply(200, { may_refund: true, may_approve: false, areas: { refunds: { needs_approval: false } } }));
            }
            if (url.startsWith("/api/pos/sales/lookup")) return Promise.resolve(reply(200, lookup));
            if (url.startsWith("/api/pos/refunds") && init?.method === "POST") {
              heldRefund.start();
              return heldRefund.promise;
            }
            return Promise.resolve(reply(404, { error: "not_found" }));
          },
        });
        const check = await openStore({ factory: idb });
        try {
          const screen = doc.getElementById("pin-screen")!;
          await waitFor(() => doc.getElementById("staff-name")?.textContent === "Casey");

          const recordBtn = await startRefundToPay(doc, lookup.sale.receipt_number);
          recordBtn.click();
          await heldRefund.started;

          signedIn = null;
          if (twoTabs && bc) {
            await check.saveLockUnsent(true);
            new bc.FakeBC("endpaper-pos").postMessage({ type: "till_lock" });
          } else {
            fireVisibility();
          }
          await waitFor(() => !screen.hidden);
          tap(doc, "5"); tap(doc, "6"); tap(doc, "7"); tap(doc, "8");
          await waitFor(() => screen.hidden && doc.getElementById("staff-name")?.textContent === "Robin");
          await flush();

          heldRefund.resolve(reply(409, { error: errCode, message: `Late ${errCode}.` }));
          await flush();

          expect(screen.hidden).toBe(true);
          expect(doc.getElementById("staff-name")?.textContent).toBe("Robin");
        } finally {
          check.close();
          bc?.closeAll();
        }
      }
    });
  }

  it("keeps the original person on a sale even if someone else signs in before sync sends it", async () => {
    let signedIn: Person | null = casey;
    const sentStaff: (string | null)[] = [];
    const heldSale = deferred<Response>();

    const { doc, idb } = await mountTill({
      fetch: (url, init) => {
        if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(signedIn)));
        if (url === "/api/till/lock" && init?.method === "POST") {
          signedIn = null;
          return Promise.resolve(reply(200, tillReply(null)));
        }
        if (url === "/api/till/unlock" && init?.method === "POST") {
          signedIn = robin;
          return Promise.resolve(reply(200, tillReply(robin)));
        }
        if (url.startsWith("/api/pos/sales") && init?.method === "POST") {
          const headers = new Headers(init.headers);
          sentStaff.push(headers.get("X-Till-Staff"));
          const body = JSON.parse(String(init.body)) as { sale_id: string };
          heldSale.start();
          return heldSale.promise.then(() => reply(201, { sale_id: body.sale_id, status: "accepted" }));
        }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    const check = await openStore({ factory: idb });
    try {
      const screen = doc.getElementById("pin-screen")!;
      await waitFor(() => doc.getElementById("staff-name")?.textContent === "Casey");

      const scan = doc.getElementById("scan")!;
      scan.value = "NL-1001";
      doc.getElementById("scan-form")!.submit();
      await waitFor(() => !doc.getElementById("pay")!.disabled);
      doc.getElementById("pay")!.click();
      await waitFor(() => doc.getElementById("panel")!.querySelector(".quick")?.querySelector("button") !== null);
      doc.getElementById("panel")!.querySelector(".quick")!.querySelector("button")!.click();
      await heldSale.started;

      doc.getElementById("lock-button")!.click();
      await waitFor(() => !screen.hidden);
      tap(doc, "5"); tap(doc, "6"); tap(doc, "7"); tap(doc, "8");
      await waitFor(() => screen.hidden && doc.getElementById("staff-name")?.textContent === "Robin");

      heldSale.resolve(new Response());
      await waitFor(() => sentStaff.length === 1);
      await flush();

      expect(sentStaff).toEqual(["s_1"]);
      const [recent] = await check.recentSales(1);
      expect(recent?.staff_id).toBe("s_1");
    } finally {
      check.close();
    }
  });
});
