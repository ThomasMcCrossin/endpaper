import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { start } from "../src/app/main.ts";
import { bootTill, NO_LOCKS_MESSAGE, OTHER_WINDOW_MESSAGE, TILL_WINDOW_LOCK } from "../src/app/window-lock.ts";
import { createRefundScreen } from "../src/app/refund.ts";
import { emptyRefundDraft, refundableState, type RefundDocument } from "../src/refund.ts";
import { derivePinHash } from "../src/pin-pad.ts";
import { createPinScreen } from "../src/app/pins.ts";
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
    app.append(
      header,
      el("p", "alert", { role: "alert" }),
      el("p", "clock", { role: "alert" }),
      main,
    );
    this.body.append(
      app,
      el("section", "pin-screen", { class: "pin-screen", role: "dialog", "aria-modal": "true", "aria-labelledby": "pin-heading", hidden: "" }),
      el("p", "window-lock", { class: "window-lock", role: "alert", hidden: "" }),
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

function makeCashSale(): sale.SaleDocument {
  let cart = sale.addItem(sale.emptyCart(), {
    sku: "NL-1001", isbn: fakeIsbn(1), barcode: null, title: "The Lantern Keeper's Almanac", unit_cents: 1000, tax_class: "book",
  }, 1);
  cart = sale.addCashTender(cart, 10000);
  const built = sale.buildSale(cart, {
    sale_id: "00000000-0000-4000-8000-000000000002",
    register_id: "ABCD",
    receipt_number: "ABCD-000102",
    sold_at: new Date("2026-01-15T17:00:00Z"),
    store: syntheticCatalogue().store,
  });
  if (!built.ok) throw new Error(built.error.kind);
  return built.sale;
}

function makeRecordedRefund(sold: sale.SaleDocument, refund_id: string, refund_number: string): RefundDocument {
  const line = sold.lines[0]!;
  const net = -line.unit_cents;
  const tax = Math.round(net * 0.05);
  const total = net + tax;
  return {
    schema: "endpaper.pos_refund/1",
    refund_id,
    refund_number,
    sale_id: sold.sale_id,
    receipt_number: sold.receipt_number,
    register_id: sold.register_id,
    refunded_at: "2026-01-15T18:00:00.000Z",
    business_date: "2026-01-15",
    sale_business_date: sold.business_date,
    currency: "CAD",
    store: sold.store,
    reason: "Changed mind",
    actor_id: "s_1",
    actor_name: "Casey",
    card_money_as_cash_cents: 0,
    lines: [{
      line_id: line.line_id, sku: line.sku, isbn: line.isbn, barcode: line.barcode, title: line.title,
      quantity: 1, restock_quantity: 1, unit_cents: line.unit_cents, net_cents: net,
      tax_class: line.tax_class, tax_cents: tax,
    }],
    totals: {
      subtotal_cents: net, tax_cents: tax, total_cents: total, cash_rounding_cents: 0,
      tax_components: [], tax_breakdown: [],
    },
    tenders: [{ kind: "cash", amount_cents: Math.abs(total) }],
  };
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





});

describe("till window lock", () => {
  function createFakeLocks() {
    let held = false;
    const waiters: (() => void)[] = [];
    const seenOptions: { mode?: string; ifAvailable?: boolean; steal?: boolean }[] = [];

    const locks = {
      async request<T>(
        name: string,
        options: { mode: "exclusive"; ifAvailable?: boolean; steal?: boolean },
        callback: (lock: unknown) => Promise<T> | T,
      ): Promise<T> {
        expect(name).toBe(TILL_WINDOW_LOCK);
        expect(options.steal).toBeUndefined();
        seenOptions.push(options);
        if (options.ifAvailable) {
          if (held) return await callback(null);
          held = true;
          try {
            return await callback({ name, mode: options.mode });
          } finally {
            held = false;
            waiters.shift()?.();
          }
        }
        if (held) {
          await new Promise<void>((resolve) => {
            waiters.push(resolve);
          });
        }
        held = true;
        try {
          return await callback({ name, mode: options.mode });
        } finally {
          held = false;
          waiters.shift()?.();
        }
      },
    };
    return { locks, seenOptions };
  }

  it("refuses to start without navigator.locks and shows only the plain message", async () => {
    const doc = new FakeDocument();
    const shown: string[] = [];
    let started = false;
    const result = await bootTill(
      async () => { started = true; },
      {
        locks: undefined,
        showMessage: (msg) => {
          shown.push(msg);
          doc.getElementById("app")!.hidden = true;
          doc.getElementById("pin-screen")!.hidden = true;
        },
        hideMessage: () => {},
        onError: () => {},
      },
    );
    expect(result).toBe("no_locks");
    expect(started).toBe(false);
    expect(shown).toEqual([NO_LOCKS_MESSAGE]);
    expect(doc.getElementById("app")!.hidden).toBe(true);
    expect(doc.getElementById("pin-screen")!.hidden).toBe(true);
  });

  it("keeps a second window out without loading state or fetching, and starts it when the first closes", async () => {
    const { locks, seenOptions } = createFakeLocks();
    let releaseFirst!: () => void;
    const firstOpen = new Promise<void>((r) => { releaseFirst = r; });
    let releaseSecond!: () => void;
    const secondOpen = new Promise<void>((r) => { releaseSecond = r; });

    let firstStarted = false;
    let secondStarted = false;
    const secondMessages: string[] = [];
    let secondHidden = false;

    const first = bootTill(
      async () => { firstStarted = true; },
      {
        locks,
        until: firstOpen,
        showMessage: () => {},
        hideMessage: () => {},
      },
    );
    await waitFor(() => firstStarted);

    const second = bootTill(
      async () => { secondStarted = true; },
      {
        locks,
        until: secondOpen,
        showMessage: (msg) => { secondMessages.push(msg); },
        hideMessage: () => { secondHidden = true; },
      },
    );
    await flush();

    // Second window is blocked and shows the message without starting.
    expect(secondStarted).toBe(false);
    expect(secondMessages).toEqual([OTHER_WINDOW_MESSAGE]);
    expect(seenOptions.every((opt) => opt.steal === undefined)).toBe(true);

    // First window closes -> second window acquires the lock and starts automatically.
    releaseFirst();
    await first;
    await waitFor(() => secondStarted);
    expect(secondHidden).toBe(true);

    releaseSecond();
    await second;
  });
});


describe("till: one page load, one person", () => {
  type Person = { id: string; name: string; may_approve: boolean };
  type OfflineRow = { staff_id: string; name: string; may_approve: boolean; salt: string; hash: string };
  const casey: Person = { id: "s_1", name: "Casey", may_approve: true };
  const robin: Person = { id: "s_2", name: "Robin", may_approve: true };
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
  const tillReply = (
    signedIn: Person | null,
    offline: OfflineRow[] = [],
    overrides: { till_id?: string; seq?: number; pins?: boolean; pin_length?: 4 | 6; lock_minutes?: number; iterations?: number } = {},
  ) => ({
    till_id: overrides.till_id ?? "t_1",
    seq: overrides.seq ?? 1,
    till: "Front counter",
    pins: overrides.pins ?? true,
    pin_length: overrides.pin_length ?? 4,
    lock_minutes: overrides.lock_minutes ?? 15,
    signed_in: signedIn,
    offline,
    iterations: overrides.iterations ?? 100,
  });
  const tap = (doc: FakeDocument, label: string): void => {
    const button = doc.getElementById("pin-screen")!.querySelectorAll("button").find((b) => b.textContent === label);
    if (!button) throw new Error(`No button labelled ${label}`);
    button.click();
  };
  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    let started!: () => void;
    const began = new Promise<void>((r) => { started = r; });
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, began, start: () => started(), resolve, reject };
  };
  async function mountTill(options: {
    fetch: (url: string, init?: RequestInit) => Promise<Response>;
    idb?: IDBFactory;
    seed?: (store: Awaited<ReturnType<typeof openStore>>) => Promise<void>;
    online?: () => boolean;
    serviceWorker?: unknown;
    awaitStart?: boolean;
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
    const winListeners = new Map<string, ((event?: FakeEvent) => void)[]>();
    let reloads = 0;
    const intervals: (() => void)[] = [];
    vi.stubGlobal("location", { reload: () => { reloads += 1; } });
    vi.stubGlobal("BroadcastChannel", undefined);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", {
      addEventListener: (type: string, fn: (event?: FakeEvent) => void) => {
        winListeners.set(type, [...(winListeners.get(type) ?? []), fn]);
      },
      scrollTo: () => {},
      print: () => {},
    });
    const nav: Record<string, unknown> = { storage: undefined };
    Object.defineProperty(nav, "onLine", { get: () => (options.online ? options.online() : true), configurable: true });
    if (options.serviceWorker !== undefined) nav.serviceWorker = options.serviceWorker;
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
    doc.addEventListener("keydown", () => {});
    const origSetInterval = globalThis.setInterval;
    vi.stubGlobal("setInterval", (fn: () => void) => {
      intervals.push(fn);
      return 0;
    });
    let starting: Promise<void> | null = null;
    try {
      starting = start();
      if (options.awaitStart !== false) await starting;
    } finally {
      vi.stubGlobal("setInterval", origSetInterval);
    }
    return {
      doc, idb, intervals,
      starting: starting!,
      reloads: () => reloads,
      fireVisibility: () => { for (const fn of docListeners.get("visibilitychange") ?? []) fn(new FakeEvent("visibilitychange")); },
      fireOnline: () => { for (const fn of winListeners.get("online") ?? []) fn(); },
    };
  }

  it("starts locked with no saved or server person, and a locked page posts Lock for a server person", async () => {
    const lockBodies: unknown[] = [];
    const { doc, reloads } = await mountTill({
      seed: async (store) => { await store.saveTillState(tillReply(casey, [], { seq: 2 })); },
      fetch: (url, init) => {
        if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(casey, [], { seq: 3 })));
        if (url === "/api/till/lock" && init?.method === "POST") {
          lockBodies.push(JSON.parse(String(init.body ?? "{}")));
          return Promise.resolve(reply(200, tillReply(null, [], { seq: 4 })));
        }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    await waitFor(() => lockBodies.length === 1);
    expect(doc.getElementById("pin-screen")!.hidden).toBe(false);
    expect(doc.getElementById("app")!.hidden).toBe(true);
    expect(doc.getElementById("staff-info")!.hidden).toBe(true);
    expect(doc.getElementById("staff-name")!.textContent).toBe("");
    expect(lockBodies[0]).toEqual({ seq: 3 });
    expect(reloads()).toBe(0);
  });

  it("keeps the person a right PIN set, and a later answer does not set someone else on the page", async () => {
    let signedIn: Person | null = null;
    let seq = 1;
    const lockBodies: unknown[] = [];
    const { doc, reloads, fireVisibility } = await mountTill({
      fetch: (url, init) => {
        if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(signedIn, [], { seq })));
        if (url === "/api/till/unlock" && init?.method === "POST") {
          seq += 1;
          signedIn = casey;
          return Promise.resolve(reply(200, tillReply(signedIn, [], { seq })));
        }
        if (url === "/api/till/lock" && init?.method === "POST") {
          lockBodies.push(JSON.parse(String(init.body ?? "{}")));
          return Promise.resolve(reply(200, tillReply(null, [], { seq: seq + 1 })));
        }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    await waitFor(() => !doc.getElementById("pin-screen")!.hidden);
    tap(doc, "1"); tap(doc, "2"); tap(doc, "3"); tap(doc, "4");
    await waitFor(() => doc.getElementById("pin-screen")!.hidden && doc.getElementById("staff-name")!.textContent === "Casey");
    seq += 1;
    signedIn = robin;
    fireVisibility();
    await waitFor(() => reloads() === 1);
    expect(lockBodies[0]).toEqual({ seq: 3 });
    expect(doc.getElementById("app")!.hidden).toBe(true);
    expect(doc.getElementById("pin-screen")!.hidden).toBe(true);
    expect(doc.getElementById("app")!.children).toHaveLength(0);
    expect(doc.body.textContent).not.toContain("Robin");
  });

  it("locks and reloads at once with a keepalive Lock, and a late answer does nothing", async () => {
    let seq = 1;
    const lockCalls: { body: unknown; keepalive: unknown }[] = [];
    const heldState = deferred<Response>();
    let stateCalls = 0;
    const { doc, reloads, fireVisibility } = await mountTill({
      fetch: (url, init) => {
        if (url === "/api/till/state") {
          stateCalls += 1;
          if (stateCalls === 1) return Promise.resolve(reply(200, tillReply(null, [], { seq })));
          heldState.start();
          return heldState.promise;
        }
        if (url === "/api/till/unlock" && init?.method === "POST") {
          seq += 1;
          return Promise.resolve(reply(200, tillReply(casey, [], { seq })));
        }
        if (url === "/api/till/lock" && init?.method === "POST") {
          lockCalls.push({ body: JSON.parse(String(init.body ?? "{}")), keepalive: init.keepalive });
          return Promise.resolve(reply(200, tillReply(null, [], { seq: seq + 1 })));
        }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    tap(doc, "1"); tap(doc, "2"); tap(doc, "3"); tap(doc, "4");
    await waitFor(() => doc.getElementById("staff-name")!.textContent === "Casey");
    const print = doc.getElementById("print")!;
    print.append(doc.createElement("span"));
    fireVisibility();
    await heldState.began;
    doc.getElementById("lock-button")!.click();
    await waitFor(() => reloads() === 1);
    expect(lockCalls).toEqual([{ body: { seq: 2 }, keepalive: true }]);
    expect(doc.getElementById("app")!.hidden).toBe(true);
    expect(doc.getElementById("app")!.children).toHaveLength(0);
    expect(print.children).toHaveLength(0);
    expect(doc.getElementById("pin-screen")!.hidden).toBe(true);
    heldState.resolve(reply(200, tillReply(robin, [], { seq: 9 })));
    await flush();
    expect(reloads()).toBe(1);
    expect(lockCalls).toHaveLength(1);
    expect(doc.body.textContent).not.toContain("Robin");
  });

  it("quiet time and server changes use the same lock and reload", async () => {
    let seq = 1;
    const lockBodies: unknown[] = [];
    const first = await mountTill({
      fetch: (url, init) => {
        if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(null, [], { seq })));
        if (url === "/api/till/unlock" && init?.method === "POST") { seq += 1; return Promise.resolve(reply(200, tillReply(casey, [], { seq }))); }
        if (url === "/api/till/lock" && init?.method === "POST") { lockBodies.push(JSON.parse(String(init.body ?? "{}"))); return Promise.resolve(reply(200, tillReply(null, [], { seq: seq + 1 }))); }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    tap(first.doc, "1"); tap(first.doc, "2"); tap(first.doc, "3"); tap(first.doc, "4");
    await waitFor(() => first.doc.getElementById("staff-name")!.textContent === "Casey");
    let now = Date.now();
    const spy = vi.spyOn(Date, "now").mockImplementation(() => now);
    now += 16 * 60_000;
    for (const fn of first.intervals) fn();
    spy.mockRestore();
    await waitFor(() => first.reloads() === 1);
    expect(lockBodies[0]).toEqual({ seq: 2 });
    expect(first.doc.getElementById("app")!.hidden).toBe(true);
    // Server state change and settings-only change both reload through the same function.
    let seq2 = 1;
    let pinLength: 4 | 6 = 4;
    let person: Person | null = null;
    const lockBodies2: unknown[] = [];
    let stateCalls = 0;
    const second = await mountTill({
      fetch: (url, init) => {
        if (url === "/api/till/state") {
          stateCalls += 1;
          if (stateCalls === 1) return Promise.resolve(reply(200, tillReply(person, [], { seq: seq2, pin_length: pinLength })));
          seq2 += 1;
          return Promise.resolve(reply(200, tillReply(person, [], { seq: seq2, pin_length: pinLength })));
        }
        if (url === "/api/till/unlock" && init?.method === "POST") { seq2 += 1; person = casey; return Promise.resolve(reply(200, tillReply(person, [], { seq: seq2, pin_length: pinLength }))); }
        if (url === "/api/till/lock" && init?.method === "POST") { lockBodies2.push(JSON.parse(String(init.body ?? "{}"))); return Promise.resolve(reply(200, tillReply(null, [], { seq: seq2 + 1 }))); }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    tap(second.doc, "1"); tap(second.doc, "2"); tap(second.doc, "3"); tap(second.doc, "4");
    await waitFor(() => second.doc.getElementById("staff-name")!.textContent === "Casey");
    second.fireVisibility();
    await waitFor(() => second.reloads() === 1);
    expect(lockBodies2[0]).toEqual({ seq: 3 });

    // A settings-only change (same seq, changed pin_length) also locks and reloads.
    let settingsCalls = 0;
    let settingsPerson: Person | null = null;
    const lockBodiesSettings: unknown[] = [];
    const settingsOnly = await mountTill({
      fetch: (url, init) => {
        if (url === "/api/till/state") {
          settingsCalls += 1;
          return Promise.resolve(reply(200, tillReply(settingsPerson, [], { seq: settingsCalls === 1 ? 1 : 2, pin_length: settingsCalls === 1 ? 4 : 6 })));
        }
        if (url === "/api/till/unlock" && init?.method === "POST") { settingsPerson = casey; return Promise.resolve(reply(200, tillReply(settingsPerson, [], { seq: 2, pin_length: 4 }))); }
        if (url === "/api/till/lock" && init?.method === "POST") { lockBodiesSettings.push(JSON.parse(String(init.body ?? "{}"))); return Promise.resolve(reply(200, tillReply(null, [], { seq: 3 }))); }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    tap(settingsOnly.doc, "1"); tap(settingsOnly.doc, "2"); tap(settingsOnly.doc, "3"); tap(settingsOnly.doc, "4");
    await waitFor(() => settingsOnly.doc.getElementById("staff-name")!.textContent === "Casey");
    settingsOnly.fireVisibility();
    await waitFor(() => settingsOnly.reloads() === 1);
    expect(lockBodiesSettings[0]).toEqual({ seq: 2 });
    expect(settingsOnly.doc.getElementById("app")!.hidden).toBe(true);
    // Till removal also locks and reloads, clearing saved state.
    let stateCalls3 = 0;
    const removed = await mountTill({
      fetch: (url, init) => {
        if (url === "/api/till/state") {
          stateCalls3 += 1;
          return Promise.resolve(stateCalls3 === 1 ? reply(200, tillReply(null, [], { seq: 1 })) : reply(401, { error: "unauthorized", message: "Gone." }));
        }
        if (url === "/api/till/unlock" && init?.method === "POST") return Promise.resolve(reply(200, tillReply(casey, [], { seq: 2 })));
        if (url === "/api/till/lock" && init?.method === "POST") { lockBodies.push(JSON.parse(String(init.body ?? "{}"))); return Promise.resolve(reply(200, tillReply(null, [], { seq: 3 }))); }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    tap(removed.doc, "1"); tap(removed.doc, "2"); tap(removed.doc, "3"); tap(removed.doc, "4");
    await waitFor(() => removed.doc.getElementById("staff-name")!.textContent === "Casey");
    removed.fireVisibility();
    await waitFor(() => removed.reloads() === 1);
    expect(lockBodies.at(-1)).toEqual({ seq: 2 });
    const check = await openStore({ factory: removed.idb });
    expect(await check.loadTillState()).toBeUndefined();
    check.close();
  });

  it("a locked page updates saved state without reload and posts Lock when the server still holds a person", async () => {
    const lockBodies: unknown[] = [];
    const { doc, idb, reloads } = await mountTill({
      seed: async (store) => { await store.saveTillState(tillReply(null, [], { seq: 1 })); },
      fetch: (url, init) => {
        if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(casey, [], { seq: 4 })));
        if (url === "/api/till/lock" && init?.method === "POST") { lockBodies.push(JSON.parse(String(init.body ?? "{}"))); return Promise.resolve(reply(200, tillReply(null, [], { seq: 5 }))); }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    await waitFor(() => lockBodies.length === 1);
    expect(reloads()).toBe(0);
    expect(doc.getElementById("pin-screen")!.hidden).toBe(false);
    expect(doc.getElementById("app")!.hidden).toBe(true);
    expect(lockBodies[0]).toEqual({ seq: 4 });
    const check = await openStore({ factory: idb });
    expect((await check.loadTillState())?.seq).toBe(4);
    check.close();
  });

  it("the open sale, kept refund and send queue come back after a reload", async () => {
    const closed = { ...syntheticCatalogue(), generated_at: new Date(Date.now() - 60_000).toISOString() };
    const item = { sku: "NL-1001", isbn: fakeIsbn(1), barcode: null, title: "The Lantern Keeper's Almanac", unit_cents: 1000, tax_class: "book" as const };
    let signedIn: Person | null = null;
    let seq = 1;
    const { doc, idb, reloads } = await mountTill({
      seed: async (store) => {
        await store.replaceCatalogue(closed);
        const open = await store.updateCart((c) => sale.addItem(c, item));
        const totals = sale.cartTotals(open.cart, closed.store.province, sale.storeDate(new Date(), closed.store.time_zone));
        await store.completeSale({ rev: open.rev, sale_id: "sale-keep", sold_at: new Date(), staff_id: "s_1", ...{} });
        // completeSale needs exact payment; seed an unsent sale with a separate cart.
        const paid = sale.addCashTender(sale.addItem(sale.emptyCart(), item), totals.total_cents);
        const done = await store.completeSale({
          rev: (await store.updateCart(() => paid)).rev, sale_id: "sale-queued", sold_at: new Date(), staff_id: "s_1",
        });
        expect(done.ok).toBe(true);
        await store.updateCart((c) => sale.addItem(c, item));
        await store.saveRefund({ refund_id: "keep-ref", rev: 0, draft: emptyRefundDraft({ sale_id: "sale-keep", receipt_number: "R-1" }), sent: null });
      },
      fetch: (url, init) => {
        if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(signedIn, [], { seq })));
        if (url === "/api/till/unlock" && init?.method === "POST") { seq += 1; signedIn = casey; return Promise.resolve(reply(200, tillReply(signedIn, [], { seq }))); }
        if (url === "/api/till/lock" && init?.method === "POST") { seq += 1; signedIn = null; return Promise.resolve(reply(200, tillReply(null, [], { seq }))); }
        if (url === "/api/pos/sales" && init?.method === "POST") return Promise.resolve(reply(503, { error: "busy", message: "Busy." }));
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    tap(doc, "1"); tap(doc, "2"); tap(doc, "3"); tap(doc, "4");
    await waitFor(() => doc.getElementById("staff-name")!.textContent === "Casey");
    await waitFor(() => doc.getElementById("lines")!.querySelector('[data-key="L1-edit"]') !== null);
    expect(doc.getElementById("refund-button")!.textContent).toBe("Finish refund");
    doc.getElementById("lock-button")!.click();
    await waitFor(() => reloads() === 1);
    const second = await mountTill({
      idb,
      fetch: (url, init) => {
        if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(signedIn, [], { seq })));
        if (url === "/api/till/unlock" && init?.method === "POST") { seq += 1; signedIn = casey; return Promise.resolve(reply(200, tillReply(signedIn, [], { seq }))); }
        if (url === "/api/till/lock" && init?.method === "POST") { seq += 1; signedIn = null; return Promise.resolve(reply(200, tillReply(null, [], { seq }))); }
        if (url === "/api/pos/sales" && init?.method === "POST") return Promise.resolve(reply(503, { error: "busy", message: "Busy." }));
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    tap(second.doc, "1"); tap(second.doc, "2"); tap(second.doc, "3"); tap(second.doc, "4");
    await waitFor(() => second.doc.getElementById("staff-name")!.textContent === "Casey");
    await waitFor(() => second.doc.getElementById("lines")!.querySelector('[data-key="L1-edit"]') !== null);
    expect(second.doc.getElementById("refund-button")!.textContent).toBe("Finish refund");
    const check = await openStore({ factory: idb });
    expect((await check.outbox("pending")).some((entry) => entry.sale_id === "sale-queued")).toBe(true);
    expect((await check.outbox("pending")).some((entry) => entry.sale_id === "sale-keep")).toBe(false);
    check.close();
  });

  it("turns lock and quiet lock off for a part payment or card step, and nothing locks later", async () => {
    let signedIn: Person | null = null;
    let seq = 1;
    const lockBodies: unknown[] = [];
    const { doc, intervals, reloads } = await mountTill({
      fetch: (url, init) => {
        if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(signedIn, [], { seq })));
        if (url === "/api/till/unlock" && init?.method === "POST") { seq += 1; signedIn = casey; return Promise.resolve(reply(200, tillReply(signedIn, [], { seq }))); }
        if (url === "/api/till/lock" && init?.method === "POST") { lockBodies.push(JSON.parse(String(init.body ?? "{}"))); return Promise.resolve(reply(200, tillReply(null, [], { seq: seq + 1 }))); }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    tap(doc, "1"); tap(doc, "2"); tap(doc, "3"); tap(doc, "4");
    await waitFor(() => doc.getElementById("staff-name")!.textContent === "Casey" && doc.getElementById("prices")!.textContent !== "");
    const scan = doc.getElementById("scan")!;
    scan.value = "NL-1001"; doc.getElementById("scan-form")!.submit();
    await waitFor(() => !(doc.getElementById("pay") as FakeElement & { disabled: boolean }).disabled);
    doc.getElementById("pay")!.click();
    const panel = doc.getElementById("panel")!;
    await waitFor(() => panel.querySelector("form") !== null);
    const cash = panel.querySelector("form")!;
    cash.querySelector("input")!.value = "1.00";
    cash.submit();
    await waitFor(() => panel.querySelector(".rows") !== null);
    expect((doc.getElementById("lock-button") as FakeElement & { disabled: boolean }).disabled).toBe(true);
    doc.getElementById("lock-button")!.click();
    let now = Date.now();
    const spy = vi.spyOn(Date, "now").mockImplementation(() => now);
    now += 16 * 60_000;
    for (const fn of intervals) fn();
    spy.mockRestore();
    await flush();
    expect(reloads()).toBe(0);
    expect(lockBodies).toHaveLength(0);
    doc.getElementById("clear")!.click();
    await waitFor(() => !(doc.getElementById("lock-button") as FakeElement & { disabled: boolean }).disabled);
    expect(reloads()).toBe(0);
    doc.getElementById("lock-button")!.click();
    await waitFor(() => reloads() === 1);
    expect(lockBodies[0]).toEqual({ seq: 2 });

    // Card step open: Lock and quiet lock are off, while a server-forced lock still reloads.
    let cardSeq = 1;
    let cardSignedIn: Person | null = null;
    const cardLocks: unknown[] = [];
    const cardItem = { sku: "NL-1001", isbn: fakeIsbn(1), barcode: null, title: "The Lantern Keeper's Almanac", unit_cents: 1000, tax_class: "book" as const };
    const cardTill = await mountTill({
      seed: async (store) => {
        await store.updateCart((c) => sale.beginCardAttempt(sale.addItem(c, cardItem), "card-att-1", 1050));
      },
      fetch: (url, init) => {
        if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(cardSignedIn, [], { seq: cardSeq })));
        if (url === "/api/till/unlock" && init?.method === "POST") { cardSeq += 1; cardSignedIn = casey; return Promise.resolve(reply(200, tillReply(cardSignedIn, [], { seq: cardSeq }))); }
        if (url === "/api/till/lock" && init?.method === "POST") { cardLocks.push(JSON.parse(String(init.body ?? "{}"))); return Promise.resolve(reply(200, tillReply(null, [], { seq: cardSeq + 1 }))); }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    tap(cardTill.doc, "1"); tap(cardTill.doc, "2"); tap(cardTill.doc, "3"); tap(cardTill.doc, "4");
    await waitFor(() => cardTill.doc.getElementById("staff-name")!.textContent === "Casey");
    expect((cardTill.doc.getElementById("lock-button") as FakeElement & { disabled: boolean }).disabled).toBe(true);
    cardTill.doc.getElementById("lock-button")!.click();
    let cardNow = Date.now();
    const cardSpy = vi.spyOn(Date, "now").mockImplementation(() => cardNow);
    cardNow += 16 * 60_000;
    for (const fn of cardTill.intervals) fn();
    cardSpy.mockRestore();
    await flush();
    expect(cardTill.reloads()).toBe(0);
    expect(cardLocks).toHaveLength(0);
    cardSeq += 1;
    cardTill.fireVisibility();
    await waitFor(() => cardTill.reloads() === 1);
    expect(cardLocks[0]).toEqual({ seq: 3 });

    // Unfinished refund on screen: Lock and quiet lock are off.
    const sold = makeCashSale();
    let refSeq = 1;
    let refSignedIn: Person | null = null;
    const refLocks: unknown[] = [];
    const refTill = await mountTill({
      fetch: (url, init) => {
        if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(refSignedIn, [], { seq: refSeq })));
        if (url === "/api/till/unlock" && init?.method === "POST") { refSeq += 1; refSignedIn = casey; return Promise.resolve(reply(200, tillReply(refSignedIn, [], { seq: refSeq }))); }
        if (url === "/api/till/lock" && init?.method === "POST") { refLocks.push(JSON.parse(String(init.body ?? "{}"))); return Promise.resolve(reply(200, tillReply(null, [], { seq: refSeq + 1 }))); }
        if (url === "/api/pos/permissions") return Promise.resolve(reply(200, { may_refund: true, may_approve: false, areas: { refunds: { needs_approval: false } } }));
        if (url.startsWith("/api/pos/sales/lookup")) {
          return Promise.resolve(reply(200, { sale: sold, sale_meta: { received_at: sold.sold_at, actor_id: "s_1", actor_name: "Casey", flag: null }, refunds: [], refundable: refundableState(sold, []) }));
        }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    tap(refTill.doc, "1"); tap(refTill.doc, "2"); tap(refTill.doc, "3"); tap(refTill.doc, "4");
    await waitFor(() => refTill.doc.getElementById("staff-name")!.textContent === "Casey");
    refTill.doc.getElementById("refund-button")!.click();
    const refPanel = refTill.doc.getElementById("panel")!;
    await waitFor(() => refPanel.querySelector('[data-key="receipt"]') !== null && refPanel.getAttribute("aria-busy") !== "true");
    const receiptField = refPanel.querySelector('[data-key="receipt"]')!;
    receiptField.value = sold.receipt_number;
    receiptField.oninput?.(new FakeEvent("input"));
    refPanel.querySelector("form")!.submit();
    await waitFor(() => refPanel.querySelector('[data-key="L1-more"]') !== null);
    expect((refTill.doc.getElementById("lock-button") as FakeElement & { disabled: boolean }).disabled).toBe(true);
    refTill.doc.getElementById("lock-button")!.click();
    let refNow = Date.now();
    const refSpy = vi.spyOn(Date, "now").mockImplementation(() => refNow);
    refNow += 16 * 60_000;
    for (const fn of refTill.intervals) fn();
    refSpy.mockRestore();
    await flush();
    expect(refTill.reloads()).toBe(0);
    expect(refLocks).toHaveLength(0);
  });

  it("one pad request at a time; a timed-out unlock aborts and frees the pad", async () => {
    let unlockCalls = 0;
    let hanging = true;
    let aborted = false;
    const { doc } = await mountTill({
      fetch: (url, init) => {
        if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(null, [], { seq: 1 })));
        if (url === "/api/till/unlock" && init?.method === "POST") {
          unlockCalls += 1;
          if (!hanging) return Promise.resolve(reply(200, tillReply(casey, [], { seq: 2 })));
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new DOMException("aborted", "AbortError"));
            });
          });
        }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    const screen = doc.getElementById("pin-screen")!;
    await waitFor(() => !screen.hidden);
    vi.useFakeTimers();
    tap(doc, "1"); tap(doc, "2"); tap(doc, "3"); tap(doc, "4");
    expect(unlockCalls).toBe(1);
    expect(screen.getAttribute("aria-busy")).toBe("true");
    expect(screen.querySelectorAll(".pin-key").every((b) => (b as FakeElement & { disabled: boolean }).disabled)).toBe(true);
    tap(doc, "9");
    expect(unlockCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(aborted).toBe(true);
    expect(screen.getAttribute("aria-busy")).toBe("false");
    expect(screen.querySelectorAll(".pin-key").every((b) => !(b as FakeElement & { disabled: boolean }).disabled)).toBe(true);
    vi.useRealTimers();
    hanging = false;
    tap(doc, "1"); tap(doc, "2"); tap(doc, "3"); tap(doc, "4");
    await waitFor(() => screen.hidden && doc.getElementById("staff-name")!.textContent === "Casey");
    expect(unlockCalls).toBe(2);
  });

  it("waits for the first server answer when nothing is saved, and says so when unreachable", async () => {
    const held = deferred<Response>();
    const waiting = await mountTill({
      awaitStart: false,
      fetch: (url) => {
        if (url === "/api/till/state") return held.promise;
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    await flush();
    expect(waiting.doc.getElementById("app")!.hidden).toBe(true);
    expect(waiting.doc.getElementById("pin-screen")!.hidden).toBe(true);
    const scan = waiting.doc.getElementById("scan")!;
    scan.value = "NL-1001";
    waiting.doc.getElementById("scan-form")!.submit();
    await flush();
    expect(waiting.doc.getElementById("lines")!.querySelector('[data-key="L1-edit"]')).toBeNull();
    held.resolve(reply(200, tillReply(null, [], { pins: false, seq: 2 })));
    await waiting.starting;
    expect(waiting.doc.getElementById("app")!.hidden).toBe(false);

    let up = false;
    const unreachable = await mountTill({
      fetch: (url, init) => {
        if (url === "/api/till/state") {
          if (!up) return Promise.reject(new TypeError("offline"));
          return Promise.resolve(reply(200, tillReply(null, [], { pins: false, seq: 3 })));
        }
        if (url.startsWith("/api/pos/catalogue")) return Promise.resolve(reply(404, {}));
        if (init?.method === "POST" && url === "/api/pos/sales") return Promise.resolve(reply(400, {}));
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    expect(unreachable.doc.getElementById("app")!.hidden).toBe(true);
    expect(unreachable.doc.getElementById("pin-screen")!.hidden).toBe(true);
    expect(unreachable.doc.getElementById("window-lock")!.hidden).toBe(false);
    expect(unreachable.doc.getElementById("window-lock")!.textContent).toContain("The server could not be reached.");
    const scan2 = unreachable.doc.getElementById("scan")!;
    scan2.value = "NL-1001";
    unreachable.doc.getElementById("scan-form")!.submit();
    await flush();
    expect(unreachable.doc.getElementById("lines")!.querySelector('[data-key="L1-edit"]')).toBeNull();
    up = true;
    unreachable.fireOnline();
    await waitFor(() => !unreachable.doc.getElementById("app")!.hidden);

    // A failed first read followed by a server answer with PINs on stays locked on the pad (never opens without PIN).
    let upPins = false;
    const unreachablePins = await mountTill({
      fetch: (url) => {
        if (url === "/api/till/state") {
          if (!upPins) return Promise.reject(new TypeError("offline"));
          return Promise.resolve(reply(200, tillReply(casey, [], { pins: true, seq: 4 })));
        }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    expect(unreachablePins.doc.getElementById("app")!.hidden).toBe(true);
    expect(unreachablePins.doc.getElementById("window-lock")!.hidden).toBe(false);
    upPins = true;
    unreachablePins.fireOnline();
    await waitFor(() => !unreachablePins.doc.getElementById("pin-screen")!.hidden);
    expect(unreachablePins.doc.getElementById("app")!.hidden).toBe(true);
    expect(unreachablePins.doc.getElementById("staff-name")!.textContent).toBe("");
  });

  it("a new app version waits for the next lock and never reloads a signed-in page", async () => {
    const posted: unknown[] = [];
    const waitingWorker = { postMessage: (message: unknown) => { posted.push(message); } };
    const registration = { waiting: waitingWorker, onupdatefound: null as unknown };
    let registered = 0;
    let signedIn: Person | null = null;
    let seq = 1;
    const lockBodies: unknown[] = [];
    const { doc, reloads } = await mountTill({
      serviceWorker: {
        controller: {},
        register: async () => {
          registered += 1;
          return registration;
        },
        addEventListener: () => {},
      },
      fetch: (url, init) => {
        if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(signedIn, [], { seq })));
        if (url === "/api/till/unlock" && init?.method === "POST") { seq += 1; signedIn = casey; return Promise.resolve(reply(200, tillReply(signedIn, [], { seq }))); }
        if (url === "/api/till/lock" && init?.method === "POST") { lockBodies.push(JSON.parse(String(init.body ?? "{}"))); return Promise.resolve(reply(200, tillReply(null, [], { seq: seq + 1 }))); }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    tap(doc, "1"); tap(doc, "2"); tap(doc, "3"); tap(doc, "4");
    await waitFor(() => doc.getElementById("staff-name")!.textContent === "Casey");
    await waitFor(() => registered === 1);
    await flush();
    expect(doc.getElementById("update")!.hidden).toBe(true);
    doc.getElementById("update")!.click();
    await flush();
    expect(posted).toEqual([]);
    expect(reloads()).toBe(0);
    doc.getElementById("lock-button")!.click();
    await waitFor(() => reloads() === 1);
    expect(posted).toEqual(["activate"]);
    expect(lockBodies[0]).toEqual({ seq: 2 });
  });

  it("stays on a locked screen offline when the page copy is missing, and reloads when online", async () => {
    let online = true;
    let signedIn: Person | null = null;
    let seq = 1;
    const lockBodies: unknown[] = [];
    const { doc, reloads, fireOnline } = await mountTill({
      online: () => online,
      fetch: (url, init) => {
        if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(signedIn, [], { seq })));
        if (url === "/api/till/unlock" && init?.method === "POST") { seq += 1; signedIn = casey; return Promise.resolve(reply(200, tillReply(signedIn, [], { seq }))); }
        if (url === "/api/till/lock" && init?.method === "POST") { lockBodies.push(JSON.parse(String(init.body ?? "{}"))); return Promise.resolve(reply(200, tillReply(null, [], { seq: seq + 1 }))); }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    tap(doc, "1"); tap(doc, "2"); tap(doc, "3"); tap(doc, "4");
    await waitFor(() => doc.getElementById("staff-name")!.textContent === "Casey");
    online = false;
    doc.getElementById("lock-button")!.click();
    expect(reloads()).toBe(0);
    expect(lockBodies).toHaveLength(0);
    expect(doc.getElementById("app")!.hidden).toBe(true);
    expect(doc.getElementById("app")!.children).toHaveLength(0);
    expect(doc.getElementById("pin-screen")!.hidden).toBe(true);
    expect(doc.getElementById("window-lock")!.hidden).toBe(false);
    expect(doc.getElementById("window-lock")!.textContent).toBe("Locked. Reconnect to continue.");
    online = true;
    fireOnline();
    await waitFor(() => reloads() === 1);
  });

  it("an offline-signed-in person stays across a moved number, reloads when their PIN changed, sells under their name and needs an online PIN for refunds", async () => {
    const hash = await derivePinHash("1234", "salt-a", 100);
    const row = (h: string): OfflineRow => ({ staff_id: "s_1", name: "Casey", may_approve: true, salt: "salt-a", hash: h });
    let online = false;
    let signedIn: Person | null = null;
    let seq = 1;
    let offlineRows = [row(hash)];
    const lockBodies: unknown[] = [];
    const catalogue = { ...syntheticCatalogue(), generated_at: new Date(Date.now() - 60_000).toISOString() };
    const fetchTill = (url: string, init?: RequestInit) => {
      if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(signedIn, offlineRows, { seq })));
      if (url === "/api/till/unlock" && init?.method === "POST") { seq += 1; signedIn = casey; return Promise.resolve(reply(200, tillReply(signedIn, offlineRows, { seq }))); }
      if (url === "/api/till/lock" && init?.method === "POST") { lockBodies.push(JSON.parse(String(init.body ?? "{}"))); return Promise.resolve(reply(200, tillReply(null, offlineRows, { seq: seq + 1 }))); }
      if (url === "/api/pos/sales" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { sale_id: string };
        return Promise.resolve(reply(201, { sale_id: body.sale_id, status: "accepted" }));
      }
      return Promise.resolve(reply(404, { error: "not_found" }));
    };
    const { doc, idb, reloads, fireOnline, fireVisibility } = await mountTill({
      online: () => online,
      seed: async (store) => {
        await store.replaceCatalogue(catalogue);
        await store.saveTillState(tillReply(null, offlineRows, { seq: 1 }));
      },
      fetch: fetchTill,
    });
    await waitFor(() => !doc.getElementById("pin-screen")!.hidden);
    tap(doc, "1"); tap(doc, "2"); tap(doc, "3"); tap(doc, "4");
    await waitFor(() => doc.getElementById("staff-name")!.textContent === "Casey (offline)");
    online = true;
    seq = 5;
    signedIn = robin;
    fireOnline();
    await flush();
    expect(reloads()).toBe(0);
    expect(lockBodies).toHaveLength(0);
    expect(doc.getElementById("staff-name")!.textContent).toBe("Casey (offline)");
    const check = await openStore({ factory: idb });
    expect((await check.loadTillState())?.seq).toBe(5);
    check.close();
    // Sale takes the offline person's id.
    const scan = doc.getElementById("scan")!;
    scan.value = "NL-1001"; doc.getElementById("scan-form")!.submit();
    await waitFor(() => !(doc.getElementById("pay") as FakeElement & { disabled: boolean }).disabled);
    doc.getElementById("pay")!.click();
    const panel = doc.getElementById("panel")!;
    await waitFor(() => panel.querySelector(".quick")?.querySelector("button") !== null);
    panel.querySelector(".quick")!.querySelector("button")!.click();
    await waitFor(() => panel.dataset.kind === "done");
    const afterSale = await openStore({ factory: idb });
    const [recent] = await afterSale.recentSales(5);
    expect(recent?.staff_id).toBe("s_1");
    afterSale.close();
    // Refund button asks for an online PIN and locks the page.
    doc.getElementById("refund-button")!.click();
    await waitFor(() => reloads() === 1);
    expect(lockBodies.at(-1)).toEqual({ seq: 5 });
    // A changed PIN on the server locks the offline page.
    const hash2 = await derivePinHash("9999", "salt-b", 100);
    offlineRows = [row(hash2)];
    seq = 6;
    online = false;
    const second = await mountTill({
      online: () => online,
      seed: async (store) => { await store.saveTillState(tillReply(null, [row(hash)], { seq: 1 })); },
      fetch: fetchTill,
    });
    await waitFor(() => !second.doc.getElementById("pin-screen")!.hidden);
    tap(second.doc, "1"); tap(second.doc, "2"); tap(second.doc, "3"); tap(second.doc, "4");
    await waitFor(() => second.doc.getElementById("staff-name")!.textContent === "Casey (offline)");
    online = true;
    second.fireVisibility();
    await waitFor(() => second.reloads() === 1);
    expect(lockBodies.at(-1)).toEqual({ seq: 6 });
  });

  it("reloads through the same lock when PINs turn on for a page selling with them off or a legacy browser", async () => {
    let stateCalls = 0;
    const lockBodies: unknown[] = [];
    const off = await mountTill({
      fetch: (url, init) => {
        if (url === "/api/till/state") {
          stateCalls += 1;
          return Promise.resolve(reply(200, stateCalls === 1 ? tillReply(null, [], { pins: false, seq: 1 }) : tillReply(null, [], { pins: true, seq: 2 })));
        }
        if (url === "/api/till/lock" && init?.method === "POST") { lockBodies.push(JSON.parse(String(init.body ?? "{}"))); return Promise.resolve(reply(200, tillReply(null, [], { seq: 3 }))); }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    expect(off.doc.getElementById("app")!.hidden).toBe(false);
    off.fireVisibility();
    await waitFor(() => off.reloads() === 1);
    expect(lockBodies[0]).toEqual({ seq: 2 });
    expect(off.doc.getElementById("app")!.hidden).toBe(true);
    let legacyCalls = 0;
    const legacy = await mountTill({
      fetch: (url, init) => {
        if (url === "/api/till/state") {
          legacyCalls += 1;
          if (legacyCalls === 1) return Promise.resolve(reply(403, { error: { code: "not_a_till", message: "Not a till." } }));
          return Promise.resolve(reply(200, tillReply(null, [], { pins: true, seq: 4 })));
        }
        if (url === "/api/till/lock" && init?.method === "POST") { lockBodies.push(JSON.parse(String(init.body ?? "{}"))); return Promise.resolve(reply(200, tillReply(null, [], { seq: 5 }))); }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    await flush();
    legacy.fireVisibility();
    await waitFor(() => legacy.reloads() === 1);
    expect(lockBodies.at(-1)).toEqual({ seq: 4 });
  });

  it("with PINs off live requests send X-Till-Staff: till id and a locked refusal reloads", async () => {
    const mixed = makeMixedSale();
    const lookup = {
      sale: mixed,
      sale_meta: { received_at: mixed.sold_at, actor_id: "s_1", actor_name: "Casey", flag: null },
      refunds: [],
      refundable: refundableState(mixed, []),
    };
    const seenHeaders: Record<string, string>[] = [];
    const lockBodies: unknown[] = [];
    const { doc, reloads } = await mountTill({
      fetch: (url, init) => {
        const headers: Record<string, string> = { ...(init?.headers as Record<string, string> | undefined) };
        if (url.startsWith("/api/pos/")) seenHeaders.push({ url, ...headers });
        if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(null, [], { pins: false, seq: 1 })));
        if (url.startsWith("/api/pos/permissions")) return Promise.resolve(reply(200, { may_refund: true, may_approve: false, areas: { refunds: { needs_approval: false } } }));
        if (url.startsWith("/api/pos/sales/lookup")) return Promise.resolve(reply(200, lookup));
        if (url === "/api/pos/refunds" && init?.method === "POST") {
          return Promise.resolve(reply(409, { error: "locked", message: "Locked." }, { "x-till-id": "t_1", "x-till-seq": "2" }));
        }
        if (url === "/api/till/lock" && init?.method === "POST") { lockBodies.push(JSON.parse(String(init.body ?? "{}"))); return Promise.resolve(reply(200, tillReply(null, [], { seq: 3 }))); }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    doc.getElementById("refund-button")!.click();
    const panel = doc.getElementById("panel")!;
    await waitFor(() => panel.querySelector('[data-key="receipt"]') !== null && panel.getAttribute("aria-busy") !== "true");
    const receipt = panel.querySelector('[data-key="receipt"]')!;
    receipt.value = mixed.receipt_number;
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
    expect(seenHeaders.find((h) => h["url"]?.startsWith("/api/pos/sales/lookup"))?.["X-Till-Staff"]).toBe("t_1");
    expect((doc.getElementById("lock-button") as unknown as { hidden: boolean }).hidden).toBe(true);
    panel.querySelectorAll("button").find((b) => b.textContent.startsWith("Record refund"))!.click();
    await waitFor(() => reloads() === 1);
    expect(seenHeaders.filter((h) => h.url === "/api/pos/refunds").at(-1)?.["X-Till-Staff"]).toBe("t_1");
    expect(lockBodies[0]).toEqual({ seq: 2 });
  });

  it("shows a refused PIN after the PIN length changed and resets the pad to the new length", async () => {
    let pinLength: 4 | 6 = 6;
    let seq = 1;
    let stateCalls = 0;
    const { doc } = await mountTill({
      fetch: (url, init) => {
        if (url === "/api/till/state") {
          stateCalls += 1;
          return Promise.resolve(reply(200, tillReply(null, [], { seq, pin_length: pinLength })));
        }
        if (url === "/api/till/unlock" && init?.method === "POST") {
          const { pin } = JSON.parse(String(init.body ?? "{}")) as { pin: string };
          if (pin === "1234") {
            seq += 1;
            return Promise.resolve(reply(200, tillReply(casey, [], { seq, pin_length: 4 }), { "x-till-id": "t_1", "x-till-seq": String(seq) }));
          }
          return Promise.resolve(
            reply(409, { error: { code: "pin_wrong", message: "That PIN is not right." } }, { "x-till-id": "t_1", "x-till-seq": String(seq) }),
          );
        }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    const screen = doc.getElementById("pin-screen")!;
    await waitFor(() => !screen.hidden);
    expect(screen.querySelector("#pin-dot-count")?.textContent).toBe("Enter 6 digits");
    // Owner changes PIN length from 6 to 4 on the server (bumping seq) before the cashier tries a 6-digit PIN.
    seq = 2;
    pinLength = 4;
    tap(doc, "0"); tap(doc, "0"); tap(doc, "0"); tap(doc, "0"); tap(doc, "0"); tap(doc, "0");
    await waitFor(() => screen.querySelector("#pin-dot-count")?.textContent === "Enter 4 digits");
    expect(stateCalls).toBe(2);
    expect(screen.querySelector("#pin-error")?.textContent).toBe("That PIN is not right.");
    expect(screen.querySelectorAll(".pin-key").every((b) => !(b as FakeElement & { disabled: boolean }).disabled)).toBe(true);
    tap(doc, "1"); tap(doc, "2"); tap(doc, "3"); tap(doc, "4");
    await waitFor(() => screen.hidden && doc.getElementById("staff-name")!.textContent === "Casey");
  });

  it("reloads when a refused Change PIN carries a newer x-till-seq header", async () => {
    let seq = 1;
    const lockBodies: unknown[] = [];
    const { doc, reloads } = await mountTill({
      fetch: (url, init) => {
        if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(null, [], { seq })));
        if (url === "/api/till/unlock" && init?.method === "POST") { seq += 1; return Promise.resolve(reply(200, tillReply(casey, [], { seq }))); }
        if (url === "/api/till/pin" && init?.method === "POST") {
          return Promise.resolve(
            reply(409, { error: { code: "pin_wrong", message: "That PIN is not right." } }, { "x-till-id": "t_1", "x-till-seq": "5" }),
          );
        }
        if (url === "/api/till/lock" && init?.method === "POST") { lockBodies.push(JSON.parse(String(init.body ?? "{}"))); return Promise.resolve(reply(200, tillReply(null, [], { seq: 6 }))); }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    tap(doc, "1"); tap(doc, "2"); tap(doc, "3"); tap(doc, "4");
    await waitFor(() => doc.getElementById("staff-name")!.textContent === "Casey");
    doc.getElementById("change-pin-button")!.click();
    tap(doc, "1"); tap(doc, "2"); tap(doc, "3"); tap(doc, "4");
    tap(doc, "5"); tap(doc, "6"); tap(doc, "7"); tap(doc, "8");
    tap(doc, "5"); tap(doc, "6"); tap(doc, "7"); tap(doc, "8");
    await waitFor(() => reloads() === 1);
    expect(lockBodies[0]).toEqual({ seq: 5 });
    expect(doc.getElementById("app")!.hidden).toBe(true);
  });

  it("an approval pad is discarded by a forced lock, and a timed-out approval frees the pad", async () => {
    const lockBodies: unknown[] = [];
    let reloads = 0;
    const doc = new FakeDocument();
    const idb = new IDBFactory();
    const store = await openStore({ factory: idb });
    await store.saveTillState(tillReply(null, [], { pins: false, seq: 1 }));
    vi.stubGlobal("location", { reload: () => { reloads += 1; } });
    vi.stubGlobal("BroadcastChannel", undefined);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", { addEventListener: () => {}, scrollTo: () => {}, print: () => {} });
    vi.stubGlobal("navigator", { onLine: true, storage: undefined });
    vi.stubGlobal("indexedDB", idb);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/till/state") return reply(200, tillReply(null, [], { pins: false, seq: 1 }));
      if (url === "/api/till/lock" && init?.method === "POST") {
        lockBodies.push(JSON.parse(String(init.body ?? "{}")));
        return reply(200, tillReply(null, [], { seq: 2 }));
      }
      return reply(404, { error: "not_found" });
    }));
    vi.stubGlobal("confirm", () => true);
    vi.stubGlobal("HTMLInputElement", FakeElement);
    vi.stubGlobal("HTMLTextAreaElement", class FakeTextArea {});
    vi.stubGlobal("Event", FakeEvent);
    const origSetInterval = globalThis.setInterval;
    vi.stubGlobal("setInterval", () => 0);
    const pins = createPinScreen({
      store,
      hasOpenSale: () => false,
      hasOpenRefund: () => false,
      canLockNow: () => ({ cardOpen: false, hasPartPayment: false, unfinishedRefundOnScreen: false }),
      announce: () => {},
      alertUser: () => {},
      onChange: () => {},
      onTillRemoved: () => {},
      onClosePad: () => {},
    });
    try {
      await pins.boot();
    } finally {
      vi.stubGlobal("setInterval", origSetInterval);
    }
    const screen = doc.getElementById("pin-screen")!;
    const forced = pins.requestApproval(() => new Promise(() => {}));
    await waitFor(() => !screen.hidden && screen.querySelector("#pin-heading")?.textContent === "Approver PIN");
    pins.onServerLocked({ headers: { till_id: "t_1", seq: 2 } });
    expect(await forced).toBe(false);
    expect(reloads).toBe(1);
    expect(lockBodies[0]).toEqual({ seq: 2 });
    expect(doc.getElementById("app")!.hidden).toBe(true);
    expect(doc.getElementById("app")!.children).toHaveLength(0);
    expect(screen.hidden).toBe(true);
    // A timeout frees the approval pad instead of leaving it busy.
    const second = new FakeDocument();
    vi.stubGlobal("document", second);
    const pins2 = createPinScreen({
      store,
      hasOpenSale: () => false,
      hasOpenRefund: () => false,
      canLockNow: () => ({ cardOpen: false, hasPartPayment: false, unfinishedRefundOnScreen: false }),
      announce: () => {},
      alertUser: () => {},
      onChange: () => {},
      onTillRemoved: () => {},
      onClosePad: () => {},
    });
    await pins2.boot();
    const screen2 = second.getElementById("pin-screen")!;
    const pending = pins2.requestApproval(() => new Promise(() => {}));
    await waitFor(() => !screen2.hidden);
    vi.useFakeTimers();
    try {
      tap(second, "1"); tap(second, "2"); tap(second, "3"); tap(second, "4");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(screen2.getAttribute("aria-busy")).toBe("false");
      expect(screen2.querySelectorAll(".pin-key").every((b) => !(b as FakeElement & { disabled: boolean }).disabled)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    screen2.querySelector(".pin-cancel")!.click();
    expect(await pending).toBe(false);
  });

  it("opens the refund panel at once on unlock for a kept refund that was sent", async () => {
    const { doc } = await mountTill({
      seed: async (store) => {
        await store.saveTillState(tillReply(null, [], { seq: 1 }));
        await store.saveRefund({
          refund_id: "ref-sent-keep",
          rev: 0,
          draft: emptyRefundDraft({ sale_id: "sale-1", receipt_number: "ABCD-000001" }),
          sent: {} as never,
          was_sent: true,
        });
      },
      fetch: (url, init) => {
        if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(null, [], { seq: 1 })));
        if (url === "/api/till/unlock" && init?.method === "POST") return Promise.resolve(reply(200, tillReply(casey, [], { seq: 2 })));
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    await waitFor(() => !doc.getElementById("pin-screen")!.hidden);
    tap(doc, "1"); tap(doc, "2"); tap(doc, "3"); tap(doc, "4");
    await waitFor(() => doc.getElementById("panel")!.querySelector("h2")?.textContent === "Not confirmed yet");
    expect(doc.getElementById("panel")!.dataset.kind).toBe("refund");
    expect(doc.getElementById("staff-name")!.textContent).toBe("Casey");
  });

  it("opens the refund panel at once on start with PINs off for a kept refund with was_sent", async () => {
    const { doc } = await mountTill({
      seed: async (store) => {
        await store.saveTillState(tillReply(null, [], { pins: false, seq: 1 }));
        await store.saveRefund({
          refund_id: "ref-was-keep",
          rev: 0,
          draft: emptyRefundDraft({ sale_id: "sale-1", receipt_number: "ABCD-000001" }),
          sent: null,
          was_sent: true,
        });
      },
      fetch: (url) => {
        if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(null, [], { pins: false, seq: 1 })));
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    await waitFor(() => doc.getElementById("panel")!.querySelector("h2")?.textContent === "Not confirmed yet");
    expect(doc.getElementById("panel")!.dataset.kind).toBe("refund");
    expect(doc.getElementById("app")!.hidden).toBe(false);
    await waitFor(() => doc.getElementById("refund-button")!.textContent === "Finish refund");
  });

  it("a refund answered during a forced lock stays saved; the next person checks it with GET and finishes it", async () => {
    const sold = makeCashSale();
    let signedIn: Person | null = null;
    let seq = 1;
    let posts = 0;
    let gets = 0;
    let serverRefund: RefundDocument | null = null;
    let resolvePost!: () => void;
    let markPost!: () => void;
    const postBegan = new Promise<void>((resolve) => { markPost = resolve; });
    const lockBodies: unknown[] = [];
    const fetchTill = (url: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? "GET";
      if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(signedIn, [], { seq })));
      if (url === "/api/till/unlock" && method === "POST") {
        seq += 1;
        signedIn = casey;
        return Promise.resolve(reply(200, tillReply(signedIn, [], { seq })));
      }
      if (url === "/api/till/lock" && method === "POST") {
        lockBodies.push(JSON.parse(String(init?.body ?? "{}")));
        seq += 1;
        signedIn = null;
        return Promise.resolve(reply(200, tillReply(null, [], { seq })));
      }
      if (url === "/api/pos/permissions") {
        return Promise.resolve(reply(200, { may_refund: true, may_approve: false, areas: { refunds: { needs_approval: false } } }));
      }
      if (url.startsWith("/api/pos/sales/lookup")) {
        return Promise.resolve(reply(200, {
          sale: sold,
          sale_meta: { received_at: sold.sold_at, actor_id: "s_1", actor_name: "Casey", flag: null },
          refunds: [],
          refundable: refundableState(sold, []),
        }));
      }
      if (url === "/api/pos/refunds" && method === "POST") {
        posts += 1;
        const req = JSON.parse(String(init?.body)) as { refund_id: string };
        const rec = makeRecordedRefund(sold, req.refund_id, "REF-100");
        markPost();
        return new Promise<Response>((resolve) => {
          resolvePost = () => {
            serverRefund = rec;
            resolve(reply(201, { refund_id: req.refund_id, status: "accepted", refund: rec }));
          };
        });
      }
      if (url.startsWith("/api/pos/refunds/") && method === "GET") {
        gets += 1;
        return Promise.resolve(serverRefund ? reply(200, serverRefund) : reply(404, { error: "not_found", message: "Not found." }));
      }
      return Promise.resolve(reply(404, { error: "not_found" }));
    };
    const first = await mountTill({ fetch: fetchTill });
    await waitFor(() => !first.doc.getElementById("pin-screen")!.hidden);
    tap(first.doc, "1"); tap(first.doc, "2"); tap(first.doc, "3"); tap(first.doc, "4");
    await waitFor(() => first.doc.getElementById("staff-name")!.textContent === "Casey");
    first.doc.getElementById("refund-button")!.click();
    const panel = first.doc.getElementById("panel")!;
    await waitFor(() => panel.querySelector('[data-key="receipt"]') !== null && panel.getAttribute("aria-busy") !== "true");
    const receipt = panel.querySelector('[data-key="receipt"]')!;
    receipt.value = sold.receipt_number;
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
    panel.querySelectorAll("button").find((b) => b.textContent.startsWith("Record refund"))!.click();
    await postBegan;
    // Server state moves on, forcing the page to lock and reload while the refund answer is in flight.
    seq += 1;
    first.fireVisibility();
    await waitFor(() => first.reloads() === 1);
    expect(lockBodies).toEqual([{ seq: 3 }]);
    resolvePost();
    await flush();
    expect(first.doc.getElementById("app")!.hidden).toBe(true);
    expect(first.doc.body.textContent).not.toContain("No cash to give");

    // The next person unlocks: the still-saved refund opens on "Not confirmed yet"; Check again only GETs.
    const second = await mountTill({ idb: first.idb, fetch: fetchTill });
    await waitFor(() => !second.doc.getElementById("pin-screen")!.hidden);
    tap(second.doc, "1"); tap(second.doc, "2"); tap(second.doc, "3"); tap(second.doc, "4");
    await waitFor(() => second.doc.getElementById("panel")!.querySelector("h2")?.textContent === "Not confirmed yet");
    expect(second.doc.getElementById("panel")!.dataset.kind).toBe("refund");
    const check = second.doc.getElementById("panel")!.querySelectorAll("button").find((b) => b.textContent === "Check again")!;
    check.click();
    await waitFor(() => second.doc.getElementById("panel")!.querySelector("h2")?.textContent === "Refund recorded");
    expect(gets).toBe(1);
    expect(posts).toBe(1);
    expect(second.doc.getElementById("panel")!.textContent).toContain("Give $");
    const finish = second.doc.getElementById("panel")!.querySelectorAll("button").find((b) => b.textContent === "Finish")!;
    finish.click();
    await waitFor(() => second.doc.getElementById("panel")!.hidden);
    const store = await openStore({ factory: first.idb });
    expect(await store.loadRefund()).toBeUndefined();
    store.close();
  });

  it("offline reconnect does not check remembered cancelled refunds until the next online unlock", async () => {
    const hash = await derivePinHash("1234", "salt-a", 100);
    const row = { staff_id: "s_1", name: "Casey", may_approve: true, salt: "salt-a", hash };
    const sold = makeCashSale();
    const rec = makeRecordedRefund(sold, "ref-cancel-offline", "REF-200");
    let online = false;
    let signedIn: Person | null = null;
    let seq = 1;
    let cancelledGets = 0;
    const fetchTill = (url: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? "GET";
      if (url === "/api/till/state") return Promise.resolve(reply(200, tillReply(signedIn, [row], { seq })));
      if (url === "/api/till/unlock" && method === "POST") {
        seq += 1;
        signedIn = casey;
        return Promise.resolve(reply(200, tillReply(signedIn, [row], { seq })));
      }
      if (url === "/api/till/lock" && method === "POST") {
        seq += 1;
        signedIn = null;
        return Promise.resolve(reply(200, tillReply(null, [row], { seq })));
      }
      if (url === `/api/pos/refunds/${rec.refund_id}` && method === "GET") {
        cancelledGets += 1;
        return Promise.resolve(reply(200, rec));
      }
      return Promise.resolve(reply(404, { error: "not_found" }));
    };
    const first = await mountTill({
      online: () => online,
      seed: async (store) => {
        await store.saveTillState(tillReply(null, [row], { seq: 1 }));
        await store.clearRefund(rec.refund_id, rec.sale_id);
      },
      fetch: fetchTill,
    });
    await waitFor(() => !first.doc.getElementById("pin-screen")!.hidden);
    tap(first.doc, "1"); tap(first.doc, "2"); tap(first.doc, "3"); tap(first.doc, "4");
    await waitFor(() => first.doc.getElementById("staff-name")!.textContent === "Casey (offline)");
    await flush();
    expect(cancelledGets).toBe(0);
    expect(first.doc.getElementById("panel")!.hidden).toBe(true);
    online = true;
    first.fireOnline();
    await flush();
    expect(cancelledGets).toBe(0);
    expect(first.reloads()).toBe(0);
    expect(first.doc.getElementById("staff-name")!.textContent).toBe("Casey (offline)");
    expect(first.doc.getElementById("panel")!.hidden).toBe(true);

    // The next online unlock reads the remembered id and shows it as recorded to Finish.
    const second = await mountTill({ idb: first.idb, online: () => true, fetch: fetchTill });
    await waitFor(() => !second.doc.getElementById("pin-screen")!.hidden);
    tap(second.doc, "1"); tap(second.doc, "2"); tap(second.doc, "3"); tap(second.doc, "4");
    await waitFor(() => second.doc.getElementById("panel")!.querySelector("h2")?.textContent === "Refund recorded");
    expect(cancelledGets).toBe(1);
    expect(second.reloads()).toBe(0);
    const finish = second.doc.getElementById("panel")!.querySelectorAll("button").find((b) => b.textContent === "Finish")!;
    finish.click();
    await waitFor(() => second.doc.getElementById("panel")!.hidden);
    const store = await openStore({ factory: first.idb });
    expect(await store.cancelledRefundId(rec.sale_id)).toBeUndefined();
    store.close();
  });

  it("re-trusting a pins-off till as a new till with PINs on clears old state, locks, and keeps sale, outbox and cash owed", async () => {
    const oldHash = await derivePinHash("1111", "salt-old", 100);
    const oldRow: OfflineRow = { staff_id: "s_1", name: "Casey", may_approve: true, salt: "salt-old", hash: oldHash };
    const newHash = await derivePinHash("2222", "salt-new", 100);
    const newRow: OfflineRow = { staff_id: "s_2", name: "Robin", may_approve: true, salt: "salt-new", hash: newHash };
    const closed = { ...syntheticCatalogue(), generated_at: new Date(Date.now() - 60_000).toISOString() };
    const item = { sku: "NL-1001", isbn: fakeIsbn(1), barcode: null, title: "The Lantern Keeper's Almanac", unit_cents: 1000, tax_class: "book" as const };
    const sold = makeCashSale();
    const rec = makeRecordedRefund(sold, "ref-retrust-1", "REF-301");
    let seq = 1;
    let signedIn: Person | null = null;
    let gets = 0;
    const lockBodies: unknown[] = [];
    const fetchTill = (url: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? "GET";
      if (url === "/api/till/state") {
        return Promise.resolve(
          reply(200, tillReply(signedIn, [newRow], { till_id: "t_2", pins: true, seq, pin_length: 4 }), { "x-till-id": "t_2", "x-till-seq": String(seq) }),
        );
      }
      if (url === "/api/till/unlock" && method === "POST") {
        seq += 1;
        signedIn = robin;
        return Promise.resolve(
          reply(200, tillReply(signedIn, [newRow], { till_id: "t_2", pins: true, seq, pin_length: 4 }), { "x-till-id": "t_2", "x-till-seq": String(seq) }),
        );
      }
      if (url === "/api/till/lock" && method === "POST") {
        lockBodies.push(JSON.parse(String(init?.body ?? "{}")));
        seq += 1;
        signedIn = null;
        return Promise.resolve(
          reply(200, tillReply(null, [newRow], { till_id: "t_2", pins: true, seq, pin_length: 4 }), { "x-till-id": "t_2", "x-till-seq": String(seq) }),
        );
      }
      if (url === "/api/pos/sales" && method === "POST") {
        return Promise.resolve(reply(503, { error: "busy", message: "Busy." }));
      }
      if (url === `/api/pos/refunds/${rec.refund_id}` && method === "GET") {
        gets += 1;
        return Promise.resolve(reply(200, rec));
      }
      return Promise.resolve(reply(404, { error: "not_found" }));
    };

    const first = await mountTill({
      seed: async (store) => {
        await store.replaceCatalogue(closed);
        await store.saveTillState(tillReply(null, [oldRow], { till_id: "t_1", pins: false, seq: 10, pin_length: 4 }));
        const open = await store.updateCart((c) => sale.addItem(c, item));
        const totals = sale.cartTotals(open.cart, closed.store.province, sale.storeDate(new Date(), closed.store.time_zone));
        const paid = sale.addCashTender(sale.addItem(sale.emptyCart(), item), totals.total_cents);
        await store.completeSale({
          rev: (await store.updateCart(() => paid)).rev,
          sale_id: "sale-retrust-queued",
          sold_at: new Date(),
          staff_id: "s_1",
        });
        await store.updateCart((c) => sale.addItem(c, item));
        await store.saveRefund({
          refund_id: rec.refund_id,
          rev: 0,
          draft: emptyRefundDraft({ sale_id: sold.sale_id, receipt_number: sold.receipt_number }),
          sent: {} as never,
          was_sent: true,
        });
      },
      fetch: fetchTill,
    });

    await waitFor(() => first.reloads() === 1);
    expect(first.doc.getElementById("app")!.hidden).toBe(true);
    expect(lockBodies).toEqual([{ seq: 1 }]);
    const check = await openStore({ factory: first.idb });
    const saved = await check.loadTillState();
    expect(saved?.till_id).toBe("t_2");
    expect(saved?.pins).toBe(true);
    expect(saved?.offline.map((r) => r.hash)).toEqual([newHash]);
    expect((await check.loadCart()).cart.lines).toHaveLength(1);
    expect((await check.outbox("pending")).map((e) => e.sale_id)).toEqual(["sale-retrust-queued"]);
    expect((await check.loadRefund())?.refund_id).toBe(rec.refund_id);
    check.close();

    // After reload, the till starts locked on t_2; unlocking shows the kept refund and cash owed.
    const second = await mountTill({ idb: first.idb, fetch: fetchTill });
    await waitFor(() => !second.doc.getElementById("pin-screen")!.hidden);
    expect(second.doc.getElementById("app")!.hidden).toBe(true);
    tap(second.doc, "2"); tap(second.doc, "2"); tap(second.doc, "2"); tap(second.doc, "2");
    await waitFor(() => second.doc.getElementById("panel")!.querySelector("h2")?.textContent === "Not confirmed yet");
    expect(second.doc.getElementById("staff-name")!.textContent).toBe("Robin");
    expect(second.doc.getElementById("lines")!.querySelector('[data-key="L1-edit"]')).not.toBeNull();
    second.doc.getElementById("panel")!.querySelectorAll("button").find((b) => b.textContent === "Check again")!.click();
    await waitFor(() => second.doc.getElementById("panel")!.querySelector("h2")?.textContent === "Refund recorded");
    expect(gets).toBe(1);
    expect(second.doc.getElementById("panel")!.textContent).toContain("Give $");
  });

  it("re-trusting a locked till as a new till resets the pad instead of sticking and surfaces cash owed", async () => {
    const oldHash = await derivePinHash("111111", "salt-old", 100);
    const oldRow: OfflineRow = { staff_id: "s_1", name: "Casey", may_approve: true, salt: "salt-old", hash: oldHash };
    const newHash = await derivePinHash("2222", "salt-new", 100);
    const newRow: OfflineRow = { staff_id: "s_2", name: "Robin", may_approve: true, salt: "salt-new", hash: newHash };
    const closed = { ...syntheticCatalogue(), generated_at: new Date(Date.now() - 60_000).toISOString() };
    const item = { sku: "NL-1001", isbn: fakeIsbn(1), barcode: null, title: "The Lantern Keeper's Almanac", unit_cents: 1000, tax_class: "book" as const };
    const sold = makeCashSale();
    const rec = makeRecordedRefund(sold, "ref-retrust-2", "REF-302");
    let seq = 1;
    let signedIn: Person | null = null;
    let gets = 0;
    const fetchTill = (url: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? "GET";
      if (url === "/api/till/state") {
        return Promise.resolve(
          reply(200, tillReply(signedIn, [newRow], { till_id: "t_2", pins: true, seq, pin_length: 4 }), { "x-till-id": "t_2", "x-till-seq": String(seq) }),
        );
      }
      if (url === "/api/till/unlock" && method === "POST") {
        seq += 1;
        signedIn = robin;
        return Promise.resolve(
          reply(200, tillReply(signedIn, [newRow], { till_id: "t_2", pins: true, seq, pin_length: 4 }), { "x-till-id": "t_2", "x-till-seq": String(seq) }),
        );
      }
      if (url === "/api/pos/sales" && method === "POST") {
        return Promise.resolve(reply(503, { error: "busy", message: "Busy." }));
      }
      if (url === `/api/pos/refunds/${rec.refund_id}` && method === "GET") {
        gets += 1;
        return Promise.resolve(reply(200, rec));
      }
      return Promise.resolve(reply(404, { error: "not_found" }));
    };

    const { doc, idb, reloads } = await mountTill({
      seed: async (store) => {
        await store.replaceCatalogue(closed);
        await store.saveTillState(tillReply(null, [oldRow], { till_id: "t_1", pins: true, seq: 10, pin_length: 6 }));
        await store.saveOfflinePinTries({ fails: 5, wait_until: new Date(Date.now() + 60_000).toISOString(), recent: [] });
        const open = await store.updateCart((c) => sale.addItem(c, item));
        const totals = sale.cartTotals(open.cart, closed.store.province, sale.storeDate(new Date(), closed.store.time_zone));
        const paid = sale.addCashTender(sale.addItem(sale.emptyCart(), item), totals.total_cents);
        await store.completeSale({
          rev: (await store.updateCart(() => paid)).rev,
          sale_id: "sale-retrust-2",
          sold_at: new Date(),
          staff_id: "s_1",
        });
        await store.updateCart((c) => sale.addItem(c, item));
        await store.saveRefund({
          refund_id: rec.refund_id,
          rev: 0,
          draft: emptyRefundDraft({ sale_id: sold.sale_id, receipt_number: sold.receipt_number }),
          sent: {} as never,
          was_sent: true,
        });
      },
      fetch: fetchTill,
    });

    const screen = doc.getElementById("pin-screen")!;
    await waitFor(() => screen.querySelector("#pin-dot-count")?.textContent === "Enter 4 digits");
    expect(reloads()).toBe(0);
    tap(doc, "2"); tap(doc, "2"); tap(doc, "2"); tap(doc, "2");
    await waitFor(() => screen.hidden && doc.getElementById("staff-name")!.textContent === "Robin");
    await waitFor(() => doc.getElementById("panel")!.querySelector("h2")?.textContent === "Not confirmed yet");
    expect(doc.getElementById("lines")!.querySelector('[data-key="L1-edit"]')).not.toBeNull();
    doc.getElementById("panel")!.querySelectorAll("button").find((b) => b.textContent === "Check again")!.click();
    await waitFor(() => doc.getElementById("panel")!.querySelector("h2")?.textContent === "Refund recorded");
    expect(gets).toBe(1);
    expect(doc.getElementById("panel")!.textContent).toContain("Give $");
    const check = await openStore({ factory: idb });
    expect((await check.outbox("pending")).map((e) => e.sale_id)).toEqual(["sale-retrust-2"]);
    expect((await check.loadTillState())?.till_id).toBe("t_2");
    expect(await check.loadOfflinePinTries()).toBeUndefined();
    check.close();

    // Also when a PIN is submitted on the old pad before refreshState runs: unlock adopts t_2 locked and the next try unlocks.
    const holdState = deferred<Response>();
    let seq2 = 1;
    let unlockCalls = 0;
    const lockBodies2: unknown[] = [];
    const race = await mountTill({
      seed: async (store) => {
        await store.saveTillState(tillReply(null, [oldRow], { till_id: "t_1", pins: true, seq: 10, pin_length: 4 }));
      },
      fetch: (url, init) => {
        const method = init?.method ?? "GET";
        if (url === "/api/till/state") {
          holdState.start();
          return holdState.promise;
        }
        if (url === "/api/till/unlock" && method === "POST") {
          unlockCalls += 1;
          seq2 += 1;
          return Promise.resolve(
            reply(200, tillReply(robin, [newRow], { till_id: "t_2", pins: true, seq: seq2, pin_length: 4 }), { "x-till-id": "t_2", "x-till-seq": String(seq2) }),
          );
        }
        if (url === "/api/till/lock" && method === "POST") {
          lockBodies2.push(JSON.parse(String(init?.body ?? "{}")));
          seq2 += 1;
          return Promise.resolve(
            reply(200, tillReply(null, [newRow], { till_id: "t_2", pins: true, seq: seq2, pin_length: 4 }), { "x-till-id": "t_2", "x-till-seq": String(seq2) }),
          );
        }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    await holdState.began;
    tap(race.doc, "2"); tap(race.doc, "2"); tap(race.doc, "2"); tap(race.doc, "2");
    await waitFor(() => lockBodies2.length === 1);
    expect(lockBodies2).toEqual([{ seq: 2 }]);
    expect(race.doc.getElementById("pin-screen")!.hidden).toBe(false);
    // Second try now unlocks t_2 cleanly.
    tap(race.doc, "2"); tap(race.doc, "2"); tap(race.doc, "2"); tap(race.doc, "2");
    await waitFor(() => race.doc.getElementById("pin-screen")!.hidden && race.doc.getElementById("staff-name")!.textContent === "Robin");
    expect(unlockCalls).toBe(2);
    holdState.resolve(reply(200, tillReply(null, [newRow], { till_id: "t_2", pins: true, seq: 1, pin_length: 4 })));
    await flush();
  });

  it("re-trusting as a new till clears old offline PIN hashes so revoked PINs cannot unlock offline", async () => {
    const oldHash = await derivePinHash("1111", "salt-old", 100);
    const oldRow: OfflineRow = { staff_id: "s_1", name: "Casey", may_approve: true, salt: "salt-old", hash: oldHash };
    const newHash = await derivePinHash("2222", "salt-new", 100);
    const newRow: OfflineRow = { staff_id: "s_2", name: "Robin", may_approve: true, salt: "salt-new", hash: newHash };
    let online = true;
    const first = await mountTill({
      online: () => online,
      seed: async (store) => {
        await store.saveTillState(tillReply(null, [oldRow], { till_id: "t_1", pins: true, seq: 10, pin_length: 4 }));
      },
      fetch: (url) => {
        if (url === "/api/till/state") {
          return Promise.resolve(
            reply(200, tillReply(null, [newRow], { till_id: "t_2", pins: true, seq: 1, pin_length: 4 }), { "x-till-id": "t_2", "x-till-seq": "1" }),
          );
        }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    const deadline = Date.now() + 1000;
    while (true) {
      const s = await openStore({ factory: first.idb });
      const st = await s.loadTillState();
      s.close();
      if (st?.till_id === "t_2") break;
      if (Date.now() > deadline) throw new Error("timed out waiting for t_2 saved state");
      await new Promise((r) => setTimeout(r, 10));
    }

    // Go offline: old t_1 PIN "1111" must be rejected; new t_2 PIN "2222" unlocks offline.
    online = false;
    tap(first.doc, "1"); tap(first.doc, "1"); tap(first.doc, "1"); tap(first.doc, "1");
    await waitFor(() => first.doc.getElementById("pin-screen")!.querySelector("#pin-error")?.textContent === "That PIN is not right.");
    expect(first.doc.getElementById("pin-screen")!.hidden).toBe(false);
    expect(first.doc.getElementById("staff-name")!.textContent).toBe("");
    tap(first.doc, "2"); tap(first.doc, "2"); tap(first.doc, "2"); tap(first.doc, "2");
    await waitFor(() => first.doc.getElementById("pin-screen")!.hidden && first.doc.getElementById("staff-name")!.textContent === "Robin (offline)");

    // Signed-in on t_1 when server switches to t_2: locks, reloads, and clears t_1 offline hashes before reload.
    let stateCalls = 0;
    const lockBodies: unknown[] = [];
    const signed = await mountTill({
      seed: async (store) => {
        await store.saveTillState(tillReply(null, [oldRow], { till_id: "t_1", pins: true, seq: 10, pin_length: 4 }));
      },
      fetch: (url, init) => {
        const method = init?.method ?? "GET";
        if (url === "/api/till/state") {
          stateCalls += 1;
          if (stateCalls === 1) {
            return Promise.resolve(reply(200, tillReply(null, [oldRow], { till_id: "t_1", pins: true, seq: 10, pin_length: 4 })));
          }
          return Promise.resolve(
            reply(200, tillReply(null, [newRow], { till_id: "t_2", pins: true, seq: 1, pin_length: 4 }), { "x-till-id": "t_2", "x-till-seq": "1" }),
          );
        }
        if (url === "/api/till/unlock" && method === "POST") {
          return Promise.resolve(reply(200, tillReply(casey, [oldRow], { till_id: "t_1", pins: true, seq: 11, pin_length: 4 })));
        }
        if (url === "/api/till/lock" && method === "POST") {
          lockBodies.push(JSON.parse(String(init?.body ?? "{}")));
          return Promise.resolve(reply(200, tillReply(null, [newRow], { till_id: "t_2", pins: true, seq: 2, pin_length: 4 })));
        }
        return Promise.resolve(reply(404, { error: "not_found" }));
      },
    });
    tap(signed.doc, "1"); tap(signed.doc, "1"); tap(signed.doc, "1"); tap(signed.doc, "1");
    await waitFor(() => signed.doc.getElementById("staff-name")!.textContent === "Casey");
    signed.fireVisibility();
    await waitFor(() => signed.reloads() === 1);
    expect(lockBodies).toEqual([{ seq: 1 }]);
    // Mount offline after reload: old t_1 PIN "1111" must fail, new t_2 PIN "2222" unlocks.
    const afterOffline = await mountTill({
      idb: signed.idb,
      online: () => false,
      fetch: () => Promise.reject(new Error("offline")),
    });
    await waitFor(() => !afterOffline.doc.getElementById("pin-screen")!.hidden);
    tap(afterOffline.doc, "1"); tap(afterOffline.doc, "1"); tap(afterOffline.doc, "1"); tap(afterOffline.doc, "1");
    await waitFor(() => afterOffline.doc.getElementById("pin-screen")!.querySelector("#pin-error")?.textContent === "That PIN is not right.");
    tap(afterOffline.doc, "2"); tap(afterOffline.doc, "2"); tap(afterOffline.doc, "2"); tap(afterOffline.doc, "2");
    await waitFor(() => afterOffline.doc.getElementById("pin-screen")!.hidden && afterOffline.doc.getElementById("staff-name")!.textContent === "Robin (offline)");
  });
});
