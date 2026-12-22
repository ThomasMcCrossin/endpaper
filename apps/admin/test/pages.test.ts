import { describe, expect, it } from "vitest";
import {
  ADMIN_JS, brandCss, closedStorePage, countPage, errorPage, filePage, html, inboundPage, inspector, invoicesPage, loginPage, openOrdersPage, orderFormPage, orderPage, ordersPage,
  outboundDetailPage, outboundPage, overviewPage, partnerFormPage, partnersPage, raw, receiptPage, setupPage, shipmentPage, shipmentsPage, shopOrdersPage, SETUP_STEPS, url,
  type OpenOrder, type OrderStatus, type OutboundStatus, type Receipt,
} from "../src/index.ts";
import { directory, file, order, outbound, overview, partner, setup, shell, shopOrder, view } from "./fixtures.ts";

const EVIL = `"'><script>alert(1)</script><img src=x onerror=alert(2)>`;
const toCount = (over: Partial<OpenOrder> = {}): OpenOrder => ({
  id: "r1", partner_id: "p1", partner_name: "Maple Book Distribution", po_number: "NL-1042", order_date: "2026-12-14", status: "shipping",
  ordered: 8, expected: 5, received: 1, outstanding: 7, shipments: [{ transaction_id: "t2", shipment_id: "SHP-7781", carton_count: 2 }],
  lines: [
    { isbn13: "9780000000019", title: "Small Harbours", ordered: 6, acknowledged: 6, expected: 5, received: 1, outstanding: 5, in_catalogue: true, price_cents: 2499 },
    { isbn13: "9780000000026", title: "Winter Birds", ordered: 2, acknowledged: null, expected: 0, received: 0, outstanding: 2, in_catalogue: false, price_cents: 3200 },
  ],
  ...over,
});
const receipt = (over: Partial<Receipt> = {}): Receipt => ({
  id: "rc1", command_id: "c1", order_id: "r1", po_number: "NL-1042", order_status: "shipping", reference: null, unit_count: 3, received_at: "2026-12-21T14:05:00Z",
  lines: [{ isbn13: "9780000000019", title: "Small Harbours", quantity: 3, on_hand: 7, on_order: true, added: false, needs_review: false }], ...over,
});
const noForm = { values: {}, errors: {} };
const posts = (page: string) => [...page.matchAll(/<form method="post" action="([^"]*)"/g)].map((m) => m[1]!).filter((target) => target !== "/admin/logout");

/** No tag or attribute may come from data. */
function expectInert(page: string): void {
  expect(page).not.toContain("<script>alert");
  expect(page).not.toContain("<img");
  for (const tag of page.match(/<[a-z][^>]*>/gi) ?? []) {
    const bare = tag.replace(/="[^"]*"/g, "");
    expect(bare).not.toMatch(/\son[a-z]+|\sstyle\b|['`]/i);
  }
  for (const [, href] of page.matchAll(/(?:href|action|src)="([^"]*)"/g)) expect(href).toMatch(/^(\/(?!\/)|#)/);
}

describe("escaping", () => {
  it("escapes interpolations, arrays and look-alikes of safe markup", () => {
    expect(String(html`<p title="${EVIL}">${[EVIL, raw("<b>ok</b>")]}</p>`)).not.toContain("<script>");
    expect(String(html`${{ toString: () => "<i>" } as unknown as string}`)).toBe("&lt;i&gt;");
    expect(String(html`${raw("<b>ok</b>")}${false}${null}${0}`)).toBe("<b>ok</b>0");
  });

  it("keeps ids inside their path segment", () => {
    expect(url`/admin/edi/files/${"../x?a=1#b"}/raw`).toBe("/admin/edi/files/..%2Fx%3Fa%3D1%23b/raw");
  });

  it("stays inert when every supplier and user string is hostile", () => {
    const s = { ...shell, store_name: EVIL, notice: { kind: "error" as const, text: EVIL } };
    const p = partner({ id: EVIL, name: EVIL, san: EVIL, last_error: EVIL, distributor_id: EVIL });
    const bad = view({ raw_preview: EVIL, file_findings: [{ severity: "error", code: EVIL, message: EVIL, offset: 1 }] });
    bad.segments[0]!.elements[0] = { ref: EVIL, value: EVIL };
    bad.segments[0]!.label = EVIL;
    bad.envelopes[0]!.sender = EVIL;
    bad.envelopes[0]!.delimiters.element = EVIL;
    const o = order({ id: EVIL, po_number: EVIL, partner_name: EVIL, outbound_id: EVIL, status: "draft" });
    o.lines[0]!.description = EVIL;
    o.exceptions[0]!.message = EVIL;
    o.documents[0] = { ...o.documents[0]!, reference: EVIL, file_id: EVIL, st01: EVIL };
    const form = { values: { name: EVIL, "lines.0.isbn13": EVIL, paste: `</textarea>${EVIL}` }, errors: { name: EVIL, paste: EVIL, [EVIL]: EVIL }, message: EVIL, notes: [EVIL] };
    const f = file({ filename: EVIL, hold_reason: EVIL, status: "held", id: EVIL });
    for (const page of [
      overviewPage(s, overview({ partners: [p], hold: { reason: "restore", note: EVIL, since: EVIL }, attention: [{ kind: "file_held", title: EVIL, detail: EVIL, ref_id: EVIL, partner_name: EVIL, since: EVIL }] })),
      partnersPage(s, [p], [{ ...directory[0]!, id: EVIL, name: EVIL, san: EVIL, san_source: "javascript:alert(1)" }]),
      partnerFormPage(s, { partner: p, directory, form }),
      ordersPage(s, { items: [o], next_cursor: EVIL }, { status: EVIL, partner_id: EVIL }, [p]),
      orderFormPage(s, { order: o, partners: [p], form, next_po: EVIL }),
      orderPage(s, o),
      openOrdersPage(s, { items: [toCount({ id: EVIL, po_number: EVIL, partner_name: EVIL })], next_cursor: EVIL }),
      countPage(s, { order: toCount({ id: EVIL, po_number: EVIL, partner_name: EVIL, shipments: [{ transaction_id: EVIL, shipment_id: EVIL, carton_count: 1 }],
        lines: [{ ...toCount().lines[1]!, title: EVIL, isbn13: EVIL }] }), command_id: EVIL, form }),
      receiptPage(s, receipt({ order_id: EVIL, po_number: EVIL, reference: EVIL, lines: [{ ...receipt().lines[0]!, title: EVIL, isbn13: EVIL }] })),
      outboundDetailPage(s, outbound({ id: EVIL, partner_name: EVIL, filename: EVIL, references: [EVIL], ack_issues: [EVIL], last_error: EVIL, status: "unknown" }), bad),
      filePage(s, f, bad),
      loginPage({ store_name: EVIL, error: EVIL }),
      errorPage({ status: 404, title: EVIL, message: EVIL, store_name: EVIL }),
      closedStorePage(EVIL),
      shopOrdersPage(s, { items: [shopOrder({
        id: EVIL, reference: EVIL, customer: { name: EVIL, email: EVIL, phone: EVIL },
        lines: [{ isbn13: EVIL, title: EVIL, quantity: 1, unit_price_cents: 1, amount_cents: 1 }],
      })], next_cursor: EVIL }, { all: true }),
      setupPage(s, setup({ directory: [{ ...directory[0]!, name: EVIL, id: EVIL }] }), "suppliers", form),
    ]) expectInert(page);
  });

  it("only turns a hex colour into CSS", () => {
    expect(brandCss("#FFEE00")).toContain("--brand: #ffee00; --brand-ink: black");
    expect(brandCss("#123456")).toContain("--brand-ink: white");
    expect(brandCss("red;}body{display:none")).toBe("");
  });
});

describe("outbound actions by status", () => {
  const expected: Record<OutboundStatus, string[]> = {
    frozen: ["release", "cancel"],
    queued: ["cancel"],
    sending: [],
    sent: [],
    manual: ["delivered", "cancel"],
    failed: ["retry", "cancel"],
    unknown: ["resolve", "resolve"],
    cancelled: [],
  };
  it.each(Object.entries(expected))("%s", (status, actions) => {
    const page = outboundDetailPage(shell, outbound({ status: status as OutboundStatus }), view());
    expect(posts(page)).toEqual(actions.map((a) => `/admin/edi/outbound/o1/${a}`));
  });

  it("says a production release is a real order, and only then", () => {
    expect(outboundDetailPage(shell, outbound(), view())).toContain("Send real order to Maple Book Distribution");
    expect(outboundDetailPage(shell, outbound({ environment: "sandbox" }), view())).not.toContain("real order");
  });

  it("warns before resending an unknown file and requires a confirmation", () => {
    const page = outboundDetailPage(shell, outbound({ status: "unknown" }), view());
    expect(page).toContain("double order");
    expect(page).toContain('name="outcome" value="resend"');
    expect(page).toContain('value="delivered"');
    expect(page).toContain('type="checkbox" required');
  });
});

describe("order, partner, file and hold actions", () => {
  const orders: Record<OrderStatus, string[]> = {
    draft: ["/admin/edi/orders/freeze", "/admin/edi/orders/r1/delete"],
    frozen: [], sent: [], acknowledged: [], shipping: [], invoiced: [], complete: [],
    rejected: ["/admin/edi/orders/r1/reopen"],
  };
  it.each(Object.entries(orders))("order %s", (status, actions) => {
    const page = orderPage(shell, order({ status: status as OrderStatus }));
    expect(posts(page)).toEqual(actions);
    expect(page.includes("/admin/edi/orders/r1/edit")).toBe(status === "draft");
  });

  const controls = (over: Parameters<typeof partner>[0]) =>
    posts(partnerFormPage(shell, { partner: partner(over), directory, form: noForm })).map((a) => a.replace("/admin/edi/partners/p1", ""));
  it("offers only the partner actions that apply", () => {
    expect(controls({})).toEqual(["/pause", "/poll", ""]);
    expect(controls({ status: "paused" })).toEqual(["/activate", "/poll", ""]);
    expect(controls({ status: "setup", san_confirmed_at: null })).toEqual(["/confirm-san", ""]);
    expect(controls({ status: "setup", environment: "sandbox", transport: { kind: "manual" }, san_confirmed_at: null })).toEqual(["/confirm-san", "/activate", ""]);
  });

  it("offers document actions only for held items", () => {
    expect(posts(filePage(shell, file(), view()))).toEqual(["/admin/edi/acks/a1/send", "/admin/edi/acks/a1/waive"]);
    const held = file({ status: "held", obligations: [] });
    held.transactions[0]!.status = "held";
    expect(posts(filePage(shell, held, view()))).toEqual([
      "/admin/edi/files/f2/reprocess", "/admin/edi/files/f2/dismiss", "/admin/edi/transactions/t1/apply", "/admin/edi/transactions/t1/dismiss",
    ]);
  });

  it("asks for each supplier's last control number to release a restore hold", () => {
    const page = overviewPage(shell, overview({ hold: { reason: "restore", note: "Restored", since: "2026-12-21T00:00:00Z" } }));
    expect(page).toContain('name="last_control.p1"');
    expect(page).toContain('name="last_control.p2"');
    expect(page).not.toContain('action="/admin/edi/flush"');
    expect(page).not.toContain('action="/admin/edi/hold"');
  });

  it("offers to prepare drafts only when filtered to one supplier", () => {
    const items = [order({ status: "draft" }), order({ id: "r2", status: "sent" })];
    const one = ordersPage(shell, { items, next_cursor: "c2" }, { partner_id: "p1" }, [partner()]);
    expect(one).toContain('action="/admin/edi/orders/freeze"');
    expect(one.match(/name="order_ids"/g)).toHaveLength(1);
    expect(one).toContain("?partner_id=p1&amp;cursor=c2");
    expect(ordersPage(shell, { items, next_cursor: null }, {}, [partner()])).not.toContain("order_ids");
  });
});

describe("forms", () => {
  it("links errors to their fields and keeps what was typed, but never secrets", () => {
    const page = partnerFormPage(shell, {
      partner: null, directory,
      form: { values: { name: "Maple", "transport.kind": "sftp", "transport.host": "bad host", credential: "hunter2" }, errors: { "transport.host": "Enter a server name.", other: "Something else." } },
    });
    expect(page).toContain('<a href="#f-transport-host">Enter a server name.</a>');
    expect(page).toContain("<li>Something else.</li>");
    expect(page).toMatch(/id="f-transport-host"[^>]*value="bad host"[^>]*aria-describedby="f-transport-host-error" aria-invalid="true"/);
    expect(page).toContain('id="f-transport-host-error"');
    expect(page).not.toContain("hunter2");
  });

  it("wires errors on dotted order lines and keeps eight blank rows", () => {
    const blank = orderFormPage(shell, { order: null, partners: [partner()], form: noForm });
    expect(blank.match(/name="lines\.\d+\.isbn13"/g)).toHaveLength(8);
    const page = orderFormPage(shell, { order: null, partners: [partner()], form: { values: { "lines.0.isbn13": "123" }, errors: { "lines.0.isbn13": "Not an ISBN-13." } } });
    expect(page).toContain('href="#f-lines-0-isbn13"');
    expect(page).toContain('id="f-lines-0-isbn13-error"');
  });

  it("offers a pasted list and the next PO number, and marks a checked form as unsaved", () => {
    const blank = orderFormPage(shell, { order: null, partners: [partner()], form: noForm, next_po: "NL-1043" });
    expect(blank).toContain("Leave blank to use NL-1043, or enter your own.");
    expect(blank).toContain('<label for="f-paste" class="">Paste a list</label>');
    expect(blank).toContain('name="step" value="check">Check titles</button>');
    expect(blank).not.toContain("data-unsaved");
    const checked = orderFormPage(shell, { order: null, partners: [partner()], form: { values: { paste: "\nbad line" }, errors: {}, notes: ["Nothing is saved yet."] } });
    expect(checked).toContain("data-guard data-unsaved");
    expect(checked).toMatch(/role="status"><p>Nothing is saved yet\.<\/p>/);
    expect(checked).toContain(">\n\nbad line</textarea>");
    expect(ADMIN_JS).toContain('form.hasAttribute("data-unsaved")');
  });

  it("does not echo the login key", () => {
    const page = loginPage({ store_name: "Northern Leaf Books", error: "That key did not work." });
    expect(page).toContain('href="#f-key"');
    expect(page).toContain('name="key" type="password" value=""');
  });
});

describe("online orders", () => {
  const list = (items = [shopOrder()], all = false, next_cursor: string | null = null) =>
    shopOrdersPage({ ...shell, path: "/admin/shop/orders" }, { items, next_cursor }, { all });

  it("shows what to hand over and who to tell", () => {
    const page = list();
    for (const text of ["W-12", "Robin Reader", "robin@example.test", "555-010-0142", "2 ×", "9780000000019", "$52.48", "21 Dec 2026"]) expect(page).toContain(text);
    expect(page).toMatch(/href="\/admin\/shop\/orders" aria-current="page">Online orders/);
  });

  it("closes only open orders, as collected or cancelled", () => {
    const page = list();
    expect(posts(page)).toEqual(["/admin/shop/orders/w1/close", "/admin/shop/orders/w1/close"]);
    expect(page).toMatch(/value="collected"><button class="">Collected</);
    expect(page).toMatch(/value="cancelled"><button class="danger">Cancel order</);
    for (const status of ["collected", "cancelled"] as const) expect(posts(list([shopOrder({ status })], true))).toEqual([]);
  });

  it("switches between waiting and all orders, keeping the filter across pages", () => {
    expect(list()).toContain('href="/admin/shop/orders?all=1"');
    expect(list([shopOrder()], false, "c2")).toContain('href="/admin/shop/orders?cursor=c2"');
    const all = list([shopOrder()], true, "c2");
    expect(all).toContain('href="/admin/shop/orders">');
    expect(all).toContain('href="/admin/shop/orders?all=1&amp;cursor=c2"');
  });

  it("says what will appear when there is nothing", () => {
    for (const all of [false, true]) expect(list([], all)).toContain('class="empty"');
  });
});

describe("counting deliveries", () => {
  const count = (order: OpenOrder | null, form = noForm as { values: Record<string, string>; errors: Record<string, string> }) =>
    countPage({ ...shell, path: "/admin/receiving/r1" }, { order, command_id: "c1", form });

  it("lists what is still to come, and says when there is no shipping notice", () => {
    const page = openOrdersPage(shell, { items: [toCount(), toCount({ id: "r2", expected: null })], next_cursor: "c2" });
    expect(page).toContain('href="/admin/receiving/r1"');
    expect(page.match(/No notice/g)).toHaveLength(1);
    expect(page).toContain('href="/admin/receiving?cursor=c2"');
  });

  it("shows the notice as a hint and never fills in a count from it", () => {
    const page = count(toCount());
    expect(posts(page)).toEqual(["/admin/receiving"]);
    expect(page).toMatch(/href="\/admin\/receiving" aria-current="page"/);
    expect(page).toContain('name="command_id" value="c1"');
    expect(page).toContain('name="order_id" value="r1"');
    expect(page).toContain('href="/admin/edi/shipments/t2"');
    const counts = [...page.matchAll(/name="lines\.\d+\.quantity" type="text" value="([^"]*)"/g)].map((m) => m[1]);
    expect(counts.length).toBeGreaterThan(2);
    expect(counts.every((value) => value === "")).toBe(true);
  });

  it("asks for a title, price and tax class only for a book that is new to the catalogue", () => {
    const page = count(toCount());
    expect(page).not.toContain('name="lines.0.price"');
    expect(page).toMatch(/name="lines\.1\.title"[^>]*value="Winter Birds"/);
    expect(page).toMatch(/name="lines\.1\.price"[^>]*value="32\.00"/);
  });

  it("keeps a typed count with its book when the list has changed", () => {
    const page = count(toCount(), { values: { "lines.0.isbn13": "9780000000026", "lines.0.quantity": "2x" }, errors: { "lines.0.quantity": "Enter a whole number." } });
    expect(page).toMatch(/name="lines\.0\.isbn13" value="9780000000026">[\s\S]*?name="lines\.0\.quantity"[^>]*value="2x"/);
    expect(page).toMatch(/name="lines\.1\.isbn13" value="9780000000019"/);
    expect(page).toContain('href="#f-lines-0-quantity"');
  });

  it("takes a delivery without an order", () => {
    const page = count(null);
    expect(page).not.toContain('name="order_id"');
    expect(page.match(/name="lines\.\d+\.isbn13"/g)).toHaveLength(8);
  });

  it("confirms what was added and what to do next", () => {
    const page = receiptPage(shell, receipt());
    expect(page).toContain("3 copies added to stock");
    expect(page).toContain('href="/admin/receiving/r1"');
    expect(page).not.toContain("Tax not set");
    expect(receiptPage(shell, receipt({ order_status: "complete" }))).not.toContain('href="/admin/receiving/r1"');
    expect(receiptPage(shell, receipt({ lines: [{ ...receipt().lines[0]!, needs_review: true, added: true }] }))).toContain("Tax not set");
  });
});

describe("setup wizard for a brand-new store", () => {
  it.each([...SETUP_STEPS])("renders %s", (step) => {
    const page = setupPage({ ...shell, published: false, path: `/admin/setup/${step}` }, setup(), step, noForm);
    expect(page).toContain(`Step ${SETUP_STEPS.indexOf(step) + 1} of 8`);
    if (step === "publish") {
      expect(page).not.toContain('action="/admin/setup/publish"');
      expect(page).toContain("Still needed");
    } else expect(posts(page)).toEqual([`/admin/setup/${step}`]);
    expect(page.includes("Skip for now")).toBe(!["profile", "tax", "publish"].includes(step));
  });

  it("asks for an optional address and phone and shows what is saved", () => {
    const blank = setupPage(shell, setup(), "profile", noForm);
    expect(blank).toContain('<option value="America/Whitehorse">Yukon</option>');
    for (const label of ["Street address", "City or town", "Postal code", "Phone"]) expect(blank).toContain(`${label} (optional)`);
    expect(blank).toContain("Printed on receipts and shown in your online store.");
    const profile = {
      store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books Ltd.", san: "1000012", mailbox_id: "S1000012", province: "ON",
      timezone: "America/Toronto", contact_email: "owner@example.com", street: "12 Example Lane", city: null, postal_code: "A1A 1A1", phone: null,
    };
    const saved = setupPage(shell, setup({ profile }), "profile", noForm);
    expect(saved).toContain('value="12 Example Lane"');
    expect(saved).toContain('value="A1A 1A1"');
    expect(saved).not.toContain('value="null"');
  });

  it("posts each provider field once and disables real providers without a credential key", () => {
    const page = setupPage(shell, setup({ credentials_available: true }), "providers", noForm);
    expect(page.match(/name="payments\.secret_key"/g)).toHaveLength(1);
    expect(page).toContain("pf for-k1 for-k2");
    const locked = setupPage(shell, setup(), "providers", noForm);
    expect(locked).not.toContain('name="payments.secret_key"');
    expect(locked).toContain('value="cardco" disabled');
  });

  it("lists directory suppliers plus one blank row", () => {
    const page = setupPage(shell, setup(), "suppliers", noForm);
    for (const name of ["partners.0.selected", "partners.1.san", "partners.2.name", "partners.2.selected"]) expect(page).toContain(`name="${name}"`);
    expect(page).toContain("Ask the distributor");
  });

  it("offers publishing once required steps are done", () => {
    const state = setup();
    for (const s of state.steps) s.complete = s.required;
    expect(posts(setupPage(shell, state, "publish", noForm))).toEqual(["/admin/setup/publish"]);
  });

  it("gives every empty screen a next step", () => {
    const none = { items: [], next_cursor: null };
    for (const page of [
      overviewPage(shell, overview({ attention: [], partners: [], recent_inbound: [], recent_outbound: [] })),
      partnersPage(shell, [], []), ordersPage(shell, none, {}, []), outboundPage(shell, none), inboundPage(shell, none), shipmentsPage(shell, none), invoicesPage(shell, none), openOrdersPage(shell, none),
    ]) expect(page).toContain('class="empty"');
  });
});

describe("inspector and shipments", () => {
  const page = (over: Parameters<typeof view>[0]) => String(inspector(view(over), "/admin/edi/files/f2"));

  it("pages by segment offset", () => {
    const all = view().segments;
    const first = page({ segments: all.slice(0, 4), next_offset: 4 });
    expect(first).toContain('href="/admin/edi/files/f2?offset=4#wire"');
    expect(first).not.toContain(">Previous<");
    const middle = page({ segments: all.slice(4, 8), offset: 4, next_offset: 8 });
    expect(middle).toContain('href="/admin/edi/files/f2?offset=0#wire">Previous');
    expect(middle).toContain("Segments 5 to 8 of 9");
    expect(middle).toContain('href="/admin/edi/files/f2?offset=2#seg-3"');
    const last = page({ segments: all.slice(8), offset: 8 });
    expect(last).toContain("?offset=7#wire");
    expect(last).not.toContain(">Next<");
    expect(page({})).toContain('href="#seg-3"');
    expect(page({})).not.toContain("Segment pages");
  });

  it("puts findings on their segment and shows a preview when unframed", () => {
    expect(page({})).toMatch(/id="seg-6"[\s\S]*1 copy is backordered[\s\S]*id="seg-7"/);
    expect(page({ ok: false, envelopes: [], segments: [], segment_total: 0, raw_preview: "ISA*00" })).toContain('<pre class="raw">ISA*00</pre>');
  });

  it("nests cartons and survives a looping pack graph", () => {
    const base = { transaction_id: "t2", partner_id: "p1", partner_name: "Maple", shipment_id: "SHP-1", ship_date: null, carton_count: 1, unit_count: 3, received_at: "2026-12-18T10:00:00Z" };
    const nested = shipmentPage(shell, { ...base, packs: [
      { hl: 1, parent_hl: null, kind: "shipment", sscc: null, items: [] },
      { hl: 2, parent_hl: 1, kind: "carton", sscc: "000000000000000018", items: [{ isbn13: "9780000000019", po_number: "NL-1042", quantity: 3, ordered: false }] },
      { hl: 3, parent_hl: 4, kind: "carton", sscc: "LOOP-A", items: [] },
      { hl: 4, parent_hl: 3, kind: "carton", sscc: "LOOP-B", items: [] },
    ] });
    expect(nested).toContain("000000000000000018");
    expect(nested).toContain("Not on the order");
    expect(nested.match(/LOOP-A/g)).toHaveLength(1);
    expect(nested.match(/LOOP-B/g)).toHaveLength(1);
  });

  it("ships a script that parses", () => {
    expect(() => new Function(ADMIN_JS)).not.toThrow();
  });
});
