import { describe, expect, it, onTestFinished } from "vitest";
import {
  ADMIN_JS, backupsPage, brandCss, canSee, closedStorePage, CONNECTED_PROVIDERS, countPage, errorPage, filePage, html, inboundPage, inspector, invoicesPage, loginPage, openOrdersPage, orderFormPage, orderPage, ordersPage,
  outboundDetailPage, outboundPage, overviewPage, partnerFormPage, partnersPage, raw, receiptPage, receiptsPage, setupPage, shipmentPage, shipmentsPage, shopOrdersPage, SETUP_STEPS, staffKeyPage, staffMemberPage, staffPage, taxReviewPage, url,
  type BackupStatus, type InspectorView, type OpenOrder, type OrderStatus, type OutboundStatus, type Receipt, type Role, type SetupState, type Shell, type StaffMember, type TaxReviewItem,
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
  actor_id: "st1", actor_name: "Robin Example", voided_at: null, voided_by_id: null, voided_by_name: null, id: "rc1", command_id: "c1", order_id: "r1", po_number: "NL-1042", order_status: "shipping", reference: null, unit_count: 3, received_at: "2026-12-21T14:05:00Z",
  lines: [{ isbn13: "9780000000019", title: "Small Harbours", quantity: 3, on_hand: 7, on_order: true, added: false, needs_review: false }], ...over,
});
const noForm = { values: {}, errors: {} };
const member = (over: Partial<StaffMember> = {}): StaffMember => ({
  id: "st1", name: "Robin Example", email: "robin@example.com", role: "associate", active: true,
  created_at: "2026-12-21T14:05:00Z", updated_at: "2026-12-21T14:05:00Z", last_sign_in_at: null, ...over,
});
const copies: BackupStatus = { scheduled: false, last_at: null, last_sha256: null, last_error: null, next_at: null };
const as = (role: Role): Shell => ({ ...shell, actor: { name: "Robin Example", role } });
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
      receiptPage(s, receipt({ id: EVIL, voided_at: EVIL, voided_by_name: EVIL })),
      receiptsPage(s, { items: [receipt({ id: EVIL, order_id: EVIL, po_number: EVIL, actor_name: EVIL })], next_cursor: EVIL }, { order_id: EVIL }),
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
      staffPage({ ...s, actor: { name: EVIL, role: "owner" } }, [member({ id: EVIL, name: EVIL, email: EVIL })], form),
      staffMemberPage(s, member({ id: EVIL, name: EVIL, email: EVIL }), form),
      staffKeyPage(s, { staff: member({ name: EVIL, email: EVIL }), sign_in_key: EVIL }),
      backupsPage(s, { status: { scheduled: true, last_at: EVIL, last_sha256: EVIL, last_error: EVIL, next_at: EVIL }, store_name: EVIL, hold: { reason: "restore", note: EVIL, since: EVIL }, form }),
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
    expect(page).toContain('type="checkbox" name="confirm_not_received" value="true" required');
  });

  it.each(["queued", "manual", "failed"] as const)("asks for the supplier's word before cancelling a %s file they may have", (status) => {
    const page = outboundDetailPage(shell, outbound({ status, may_have_arrived: true }), view());
    expect(page).toContain('name="confirm_not_received" value="true" required');
    expect(page).toMatch(/the supplier may (already )?have/i);
    expect(page).not.toContain("certainly did not arrive");
    expect(posts(page)).toContain("/admin/edi/outbound/o1/cancel");
    expect(posts(page).includes("/admin/edi/outbound/o1/delivered")).toBe(status !== "failed");
    expect(outboundDetailPage(shell, outbound({ status }), view())).not.toContain("confirm_not_received");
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

  it("offers only to dismiss a file whose contents were not stored", () => {
    const page = filePage(shell, file({ status: "held", sha256: `not-stored:["p1","empty.edi"]`, hold_reason: "The file is empty.", transactions: [], obligations: [] }), view());
    expect(posts(page)).toEqual(["/admin/edi/files/f2/dismiss"]);
    expect(page).toContain("The file is empty.");
    for (const absent of ["not-stored:", "/raw", "Inside the file", "Documents inside"]) expect(page).not.toContain(absent);
  });

  it("sends the owner to a supplier whose mailbox keeps failing", () => {
    const queue = overview({ attention: [{ kind: "mailbox_failing", title: "The mailbox failed its last 3 checks", detail: "", ref_id: "p9", partner_name: "Maple", since: "2026-12-21T15:00:00.000Z" }] });
    for (const role of ["owner", "manager", "associate"] as const) {
      const page = overviewPage({ ...shell, actor: { name: "Sam Example", role } }, queue);
      expect(page.includes('href="/admin/edi/partners/p9"'), role).toBe(role === "owner");
      expect(page).toContain("Mailbox not checked");
    }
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
    expect(one).not.toContain("confirm_not_received");
  });

  it("asks about a draft the supplier may already have, wherever it can be prepared", () => {
    const draft = order({ status: "draft", may_have_been_sent: true });
    const list = ordersPage(shell, { items: [draft, order({ id: "r2", status: "draft" })], next_cursor: null }, { partner_id: "p1" }, [partner()]);
    expect(list.match(/May have been sent<\/span>/g)).toHaveLength(1);
    expect(list).toContain('name="confirm_not_received" value="true"');
    const page = orderPage(shell, draft);
    expect(page).toContain('name="confirm_not_received" value="true" required');
    expect(posts(page).filter((target) => target === "/admin/edi/orders/freeze")).toHaveLength(1);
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

  it("keeps a directory entry's defaults until the supplier form is submitted", () => {
    const ticked = (values: Record<string, string>) => {
      const page = partnerFormPage(shell, { partner: null, directory, form: { values, errors: {} } });
      return [...page.matchAll(/type="checkbox" name="([^"]+)" value="([^"]+)" checked/g)].map((m) => (m[1] === "documents" ? m[2] : m[1]));
    };
    const prefill = { distributor_id: "maple", name: "Maple Book Distribution", san: "2000024" };
    expect(ticked(prefill)).toEqual(["850", "855", "856", "auto_997"]);
    expect(ticked({ ...prefill, environment: "sandbox", "transport.kind": "manual" })).toEqual([]);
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

describe("cancelling a count", () => {
  const as = (role: Role): Shell => ({ ...shell, actor: { name: "Robin Example", role } });

  it("asks a manager to confirm, and offers an associate no button", () => {
    const page = receiptPage(as("manager"), receipt());
    expect(posts(page)).toEqual(["/admin/receiving/receipts/rc1/void"]);
    expect(page).toMatch(/type="checkbox" name="confirm" value="true" required/);
    expect(posts(receiptPage(as("associate"), receipt()))).toEqual([]);
    expect(page).not.toContain('name="stock"');
  });

  it("asks what happens to stock after an import, with neither answer chosen", () => {
    const page = receiptPage(as("manager"), receipt(), true);
    expect([...page.matchAll(/<input type="radio" name="stock" value="(\w+)" required>/g)].map((m) => m[1])).toEqual(["take", "keep"]);
    expect(page).not.toContain("checked");
    expect(page).toContain("Stock was imported after this count");
    expect(page).not.toContain("back off stock");
  });

  it("says whether a cancelled count's copies came off stock", () => {
    const voided = { voided_at: "2026-12-22T10:00:00Z", voided_by_name: "Sam Example" };
    expect(receiptPage(shell, receipt(voided))).toContain("Its copies were taken back off stock.");
    const kept = receiptPage(shell, receipt({ ...voided, stock_kept: true }));
    expect(kept).toContain("Stock was left as a later import had set it.");
    expect(kept).not.toContain("back off stock");
  });

  it("says who cancelled a count, offers to count again and no second cancel", () => {
    const page = receiptPage(as("owner"), receipt({ order_status: "complete", voided_at: "2026-12-22T10:00:00Z", voided_by_name: "Sam Example" }));
    expect(posts(page)).toEqual([]);
    expect(page).toContain("by Sam Example");
    expect(page).toContain('href="/admin/receiving/r1"');
  });

  it("lists past counts, links them from receiving and the order, and keeps the order filter across pages", () => {
    const page = receiptsPage(shell, { items: [receipt(), receipt({ id: "rc2", voided_at: "2026-12-22T10:00:00Z" })], next_cursor: "rc_2" }, { order_id: "r1" });
    expect(page).toContain('href="/admin/receiving/receipts/rc2"');
    expect(page).toContain("Cancelled");
    expect(page).toContain('href="/admin/receiving/receipts?order_id=r1&amp;cursor=rc_2"');
    expect(openOrdersPage(shell, { items: [], next_cursor: null })).toContain('href="/admin/receiving/receipts"');
    expect(orderPage(shell, order({ status: "complete" }))).toContain('href="/admin/receiving/receipts?order_id=r1"');
    expect(orderPage(shell, order({ status: "draft" }))).not.toContain("/admin/receiving/receipts");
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
    // As a branch that ships these adapters would.
    for (const kind of ["cardco", "cardco_connect"]) CONNECTED_PROVIDERS.add(kind);
    onTestFinished(() => { for (const kind of ["cardco", "cardco_connect"]) CONNECTED_PROVIDERS.delete(kind); });
    const page = setupPage(shell, setup({ credentials_available: true }), "providers", noForm);
    expect(page.match(/name="payments\.secret_key"/g)).toHaveLength(1);
    expect(page).toContain("pf for-k1 for-k2");
    const locked = setupPage(shell, setup(), "providers", noForm);
    expect(locked).not.toContain('name="payments.secret_key"');
    expect(locked).toContain('value="cardco" disabled');
  });

  it("offers only connected services to a new store and takes no keys for the rest", () => {
    const page = setupPage(shell, setup({ credentials_available: true }), "providers", noForm);
    expect(page).toContain('value="mock" checked>');
    for (const kind of ["cardco", "cardco_connect"]) expect(page).toContain(`value="${kind}" disabled`);
    expect(page.match(/Not connected yet/g)).toHaveLength(2);
    for (const name of ["secret_key", "account_id", "environment"]) expect(page).not.toContain(`name="payments.${name}"`);
    expect(page).not.toContain('type="password"');
    expect(setupPage(shell, setup(), "providers", noForm)).not.toContain("credential key");
  });

  it("lets a store that saved an unconnected service save the step again without its keys", () => {
    const saved: SetupState["providers"] = {
      payments: { kind: "cardco", settings: { environment: "live" }, has_credential: true },
      email: { kind: "mock", settings: {}, has_credential: false },
      shipping: { kind: "mock", settings: {}, has_credential: false },
    };
    for (const credentials_available of [true, false]) {
      const page = setupPage(shell, setup({ providers: saved, credentials_available }), "providers", noForm);
      expect(page).toContain('value="cardco" checked>');
      expect(page).toContain('value="cardco_connect" disabled');
      expect(page).toMatch(/name="payments\.environment"[\s\S]*?<option value="live" selected>/);
      expect(page).not.toContain('name="payments.secret_key"');
      expect(page).toContain("keys you saved for Card processor are kept");
    }
    // An error on a key that has no box here still has to say what to do.
    const refused = setupPage(shell, setup({ providers: saved }), "providers", { values: {}, errors: { "payments.secret_key": "Check the secret key." } });
    expect(refused).toContain("keys saved for Card processor are no longer accepted. Choose the practice service instead.");
    const state = setup({ providers: saved });
    for (const s of state.steps) s.complete = true;
    const list = setupPage(shell, state, "publish", noForm);
    expect(list).toMatch(/Not connected yet<\/span><a href="\/admin\/setup\/providers"/);
    expect(list).toMatch(/Done<\/span><a href="\/admin\/setup\/tax"/);
  });

  it("asks whether the store is registered and keeps the answer", () => {
    const page = setupPage(shell, setup(), "tax", noForm);
    expect(page).toContain("Registered for GST/HST");
    expect(page).toContain("Not registered: charge no GST or HST");
    expect(page).not.toMatch(/name="gst_hst_registered"[^>]* checked/);
    expect(page).not.toMatch(/name="gst_hst_number"[^>]* required/);
    const saved = setupPage(shell, setup({ tax: { gst_hst_registered: false, gst_hst_number: null, provincial_tax_number: null, confirmed_at: "2026-12-14T15:00:00.000Z" } }), "tax", noForm);
    expect(saved).toMatch(/name="gst_hst_registered" value="false" checked/);
    // The attribute does nothing on a form marked novalidate.
    expect(page).not.toContain("novalidate");
    expect(setupPage(shell, setup(), "profile", noForm)).toContain("novalidate");
  });

  it("shows what an unregistered store would charge", () => {
    const part = (kind: string, collected_cents: number) => ({ kind, jurisdiction: "QC", rate_percent: "5", collected_cents });
    const item = { price_cents: 2000, tax_cents: 300, components: [part("GST", 100), part("QST", 200)] };
    const page = setupPage(shell, setup({ tax_preview: { province: "QC", date: "2026-12-21", book: { ...item, rebate_cents: 0 }, merchandise: item } }), "tax", noForm);
    const [registered, not] = page.split("If your store is not registered for GST/HST");
    expect(registered).toContain("GST 5%");
    expect(not).toContain("QST 5%");
    expect(not).not.toContain("GST 5%");
    expect(not).toContain("$2.00");
    expect(not).not.toContain("$3.00");
  });

  it("does not call sales tax done, or the store open, while registration is unanswered", () => {
    const list = (done: boolean, published_at: string | null = null) => {
      const state = setup({ published_at, tax: { gst_hst_number: null, provincial_tax_number: null, confirmed_at: "2026-12-14T15:00:00.000Z" } });
      for (const s of state.steps) s.complete = s.step !== "publish" && (done || s.step !== "tax");
      return setupPage(shell, state, "publish", noForm);
    };
    expect(list(false)).toMatch(/Still needed<\/span><a href="\/admin\/setup\/tax"/);
    expect(list(false)).toContain("Say whether your store is registered");
    expect(list(false, "2026-12-14T15:00:00.000Z")).toContain("Your online store is closed");
    expect(list(true, "2026-12-14T15:00:00.000Z")).toContain("Your online store is open");
    expect(list(true)).not.toContain("Say whether your store is registered");
  });

  it("sends a manager to set tax classes, and tells an associate who can", () => {
    const held = receipt({ lines: [{ ...receipt().lines[0]!, needs_review: true }] });
    const queue = overview({ attention: [{ kind: "tax_review", title: "1 item needs a tax class", detail: "", ref_id: "", partner_name: null, since: "2026-12-21T15:00:00.000Z" }] });
    for (const role of ["manager", "associate"] as const) {
      const as = { ...shell, actor: { name: "Sam Example", role } };
      for (const page of [receiptPage(as, held), overviewPage(as, queue)]) {
        expect(page.includes('href="/admin/catalogue/tax-review"'), role).toBe(role === "manager");
        expect(page.includes("A manager can set it."), role).toBe(role === "associate");
      }
    }
  });

  it("sends the owner to answer the sales tax question, and tells others who can", () => {
    const item = { title: "Check", detail: "", partner_name: null, since: "2026-12-21T15:00:00.000Z" };
    const queue = overview({ attention: [{ ...item, kind: "tax_not_set", ref_id: "" }, { ...item, kind: "sale_flagged", ref_id: "sale-1" }] });
    for (const role of ["owner", "manager", "associate"] as const) {
      const page = overviewPage({ ...shell, actor: { name: "Sam Example", role } }, queue);
      expect(page.includes('href="/admin/setup/tax"'), role).toBe(role === "owner");
      expect(page.includes("The owner can answer it."), role).toBe(role !== "owner");
      expect(page).toContain("Shop closed");
      expect(page).toContain("Check sales tax");
      expect(page).not.toContain("sale-1");
    }
  });

  it("sends a command id only from a new order's form, escaped", () => {
    const data = { partners: [partner()], form: noForm };
    expect(orderFormPage(shell, { ...data, order: null, command_id: EVIL })).not.toContain(EVIL);
    expect(orderFormPage(shell, { ...data, order: null, command_id: "order_1" })).toContain('<input type="hidden" name="command_id" value="order_1">');
    expect(orderFormPage(shell, { ...data, order: order({ status: "draft" }) })).not.toContain('name="command_id"');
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

describe("public pages", () => {
  it("says the store is closed in English and French", () => {
    const page = closedStorePage("Northern Leaf Books");
    expect(page).toContain('<p lang="en-CA">Our online store is not open yet.');
    expect(page).toContain('<p lang="fr-CA">Notre boutique en ligne');
  });

  it("gives the error page's fixed text in both languages", () => {
    const page = errorPage({ status: 404, title: "Page not found", message: "Gone.", store_name: "Northern Leaf Books" });
    expect(page).toContain('<span lang="fr-CA">Erreur 404</span>');
    expect(page).toContain('<span lang="en-CA">Back to the start page</span> · <span lang="fr-CA">Retour');
  });
});

describe("tax class review", () => {
  const held = (over: Partial<TaxReviewItem> = {}): TaxReviewItem => ({
    id: 7, key: "isbn:9780000000019", isbn13: "9780000000019", sku: null, title: "Small Harbours", contributors: null, publisher: null,
    format: "Paperback", product_type: null, price_cents: 2499, tax_class: "needs_review", publication_date: null, on_hand: 2, ...over,
  });
  const items = [held(), held({ id: 8, key: "sku:2", isbn13: null, sku: "S-2", title: "Winter Birds" })];

  it("posts one labelled form per item with the key and the chosen class", () => {
    const page = taxReviewPage(shell, { items, next_cursor: "8" }, noForm);
    expect(posts(page)).toEqual(["/admin/catalogue/tax-class", "/admin/catalogue/tax-class"]);
    for (const form of page.match(/<form method="post" action="\/admin\/catalogue[\s\S]*?<\/form>/g)!) {
      expect([...form.matchAll(/ name="([^"]+)"/g)].map((m) => m[1])).toEqual(["key", "tax_class"]);
    }
    expect([...page.matchAll(/<option value="([^"]*)"/g)].slice(0, 4).map((m) => m[1])).toEqual(["", "book", "standard", "zero"]);
    expect(page).toContain('<label for="f-tax-class-7">Sales tax for Small Harbours</label>');
    expect(page).toContain('<label for="f-tax-class-8">Sales tax for Winter Birds</label>');
    expect(page).toContain('href="/admin/catalogue/tax-review?cursor=8"');
  });

  it("shows what failed, and has an empty state", () => {
    const failed = taxReviewPage(shell, { items, next_cursor: null }, { values: { key: "sku:2", tax_class: "zero" }, errors: { tax_class: "Pick another." }, message: "Choose a tax class." });
    expect(failed).toContain("Pick another.");
    expect(failed.match(/<option value="zero" selected>/g)).toHaveLength(1);
    expect(taxReviewPage(shell, { items: [], next_cursor: null }, noForm)).toContain('class="empty"');
  });

  it("stays inert with hostile data", () => {
    expectInert(taxReviewPage(shell, { items: [held({ key: EVIL, title: EVIL, isbn13: EVIL, format: EVIL })], next_cursor: EVIL }, { values: { key: EVIL }, errors: { [EVIL]: EVIL }, message: EVIL }));
  });
});

describe("inspector and shipments", () => {
  it("writes each envelope's segments with its own separators", () => {
    const one = view();
    const two: InspectorView = view({
      segment_total: 18,
      envelopes: [one.envelopes[0]!, { ...one.envelopes[0]!, isa13: "000000018", delimiters: { element: "|", component: ":", segment: "!" },
        groups: [{ ...one.envelopes[0]!.groups[0]!, transactions: [{ st01: "855", st02: "0001", first_segment: 12, segment_count: 5, ok: true }] }] }],
      segments: [...one.segments, ...one.segments.map((s) => ({ ...s, index: s.index + 9, elements: s.elements.map((e, i) => (s.id === "ISA" && i === 12 ? { ...e, value: "000000018" } : e)) }))],
    });
    const rawText = (data: InspectorView) => /id="raw-text" tabindex="0">([\s\S]*?)<\/pre>/.exec(String(inspector(data, "/admin/edi/files/f2")))![1]!;
    const text = rawText(two);
    expect(text).toContain("ST*855*0001~");
    expect(text).toContain("ISA|00|");
    expect(text).toContain("IEA|1|000000017!");
    // A later page holds no ISA to go by.
    expect(rawText({ ...two, offset: 11, segments: two.segments.slice(11, 13) })).toBe("ST|855|0001!\nBAK|00|AC|NL-1042|20261214!");
  });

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
    const base = { transaction_id: "t2", partner_id: "p1", partner_name: "Maple", environment: "sandbox" as const, shipment_id: "SHP-1", ship_date: null, carton_count: 1, unit_count: 3, received_at: "2026-12-18T10:00:00Z" };
    const nested = shipmentPage(shell, { ...base, packs: [
      { hl: 1, parent_hl: null, kind: "shipment", sscc: null, items: [] },
      { hl: 2, parent_hl: 1, kind: "carton", sscc: "000000000000000018", items: [{ isbn13: "9780000000019", po_number: "NL-1042", quantity: 3, ordered: false }] },
      { hl: 3, parent_hl: 4, kind: "carton", sscc: "LOOP-A", items: [] },
      { hl: 5, parent_hl: null, kind: "item", sscc: null, items: [{ isbn13: "9780000000026", po_number: null, quantity: 1, ordered: false }] },
      { hl: 4, parent_hl: 3, kind: "carton", sscc: "LOOP-B", items: [] },
    ] });
    expect(nested).toContain("000000000000000018");
    expect(nested).toContain('class="env sandbox"');
    expect(nested.match(/Not on the order/g)).toHaveLength(1);
    expect(nested.match(/Order not known/g)).toHaveLength(1);
    expect(nested.match(/LOOP-A/g)).toHaveLength(1);
    expect(nested.match(/LOOP-B/g)).toHaveLength(1);
  });

  it("ships a script that parses", () => {
    expect(() => new Function(ADMIN_JS)).not.toThrow();
  });
});

describe("roles", () => {
  const links = (role: Role) => [...overviewPage(as(role), overview()).split("</nav>")[0]!.matchAll(/<li><a href="([^"]*)"/g)].map((m) => m[1]);
  const ownerOnly = ["/admin/edi/partners", "/admin/books", "/admin/staff", "/admin/backups", "/admin/setup/profile"];

  it("ranks roles", () => {
    expect([canSee(as("owner"), "associate"), canSee(as("manager"), "manager"), canSee(as("manager"), "owner"), canSee(as("associate"), "manager")]).toEqual([true, true, false, false]);
  });

  it("shows owner pages to the owner only, and who is signed in", () => {
    expect(links("owner")).toEqual(expect.arrayContaining(ownerOnly));
    expect(links("owner").slice(-5)).toEqual(["/admin/shop/orders", "/admin/books", "/admin/staff", "/admin/backups", "/admin/setup/profile"]);
    for (const role of ["manager", "associate"] as const) for (const href of ownerOnly) expect(links(role)).not.toContain(href);
    expect(overviewPage(as("associate"), overview())).toContain('<p class="muted">Robin Example</p><button>Sign out');
    expect(staffPage({ ...shell, path: "/admin/staff/st1" }, [], noForm)).toMatch(/href="\/admin\/staff" aria-current="page"/);
    expect(backupsPage({ ...shell, path: "/admin/backups" }, { status: copies, store_name: "Northern Leaf Books", hold: null, form: noForm })).toMatch(/href="\/admin\/backups" aria-current="page"/);
    expect(overviewPage({ ...as("manager"), published: false }, overview())).not.toContain("not published");
    expect(overviewPage({ ...as("owner"), published: false }, overview())).toContain("not published");
  });

  it("hides preparing, releasing and dealing with held files from associates", () => {
    const held = file({ status: "held" });
    held.transactions[0]!.status = "held";
    for (const page of [
      orderPage(as("associate"), order({ status: "rejected" })),
      outboundDetailPage(as("associate"), outbound(), view()),
      outboundDetailPage(as("associate"), outbound({ status: "unknown" }), view()),
      filePage(as("associate"), held, view()),
      inboundPage(as("associate"), { items: [], next_cursor: null }),
      ordersPage(as("associate"), { items: [order({ status: "draft" })], next_cursor: null }, { partner_id: "p1" }, [partner()]),
    ]) expect(posts(page)).toEqual([]);
    expect(posts(orderPage(as("associate"), order({ status: "draft" })))).toEqual(["/admin/edi/orders/r1/delete"]);
    expect(posts(orderPage(as("manager"), order({ status: "draft" })))).toContain("/admin/edi/orders/freeze");
    expect(posts(filePage(as("manager"), held, view()))).toHaveLength(6);
  });

  it("keeps overview controls to the roles that may use them", () => {
    const restore = overview({ hold: { reason: "restore", note: "Restored", since: "2026-12-21T00:00:00Z" } });
    const stopped = overview({ hold: { reason: "operator", note: "Stocktake", since: "2026-12-21T00:00:00Z" } });
    expect(posts(overviewPage(as("owner"), restore))).toContain("/admin/edi/restore-hold/release");
    expect(posts(overviewPage(as("manager"), restore))).not.toContain("/admin/edi/restore-hold/release");
    expect(overviewPage(as("manager"), restore)).toContain("The owner must release this");
    expect(posts(overviewPage(as("manager"), stopped))).toContain("/admin/edi/hold/release");
    expect(posts(overviewPage(as("associate"), stopped))).not.toContain("/admin/edi/hold/release");
    expect(posts(overviewPage(as("manager"), overview()))).toContain("/admin/edi/flush");
    expect(posts(overviewPage(as("associate"), overview()))).toEqual(["/admin/edi/hold"]);
    expect(overviewPage(as("owner"), overview())).toContain('href="/admin/edi/partners/p1"');
    expect(overviewPage(as("manager"), overview())).not.toContain('href="/admin/edi/partners/p1"');
  });

  it("says who made an order and counted a delivery", () => {
    expect(orderPage(shell, order())).toContain("<dt>Created by</dt><dd>Robin Example</dd>");
    expect(orderPage(shell, order({ actor_name: null }))).toContain("<dt>Created by</dt><dd>Not recorded</dd>");
    expect(receiptPage(shell, receipt())).toContain("<dt>Counted by</dt><dd>Robin Example</dd>");
    expect(receiptPage(shell, receipt({ actor_name: null }))).toContain("<dt>Counted by</dt><dd>Not recorded</dd>");
  });
});

describe("staff and backups", () => {
  it("adds, edits and offers only the sign-in actions that apply", () => {
    expect(posts(staffPage(shell, [member()], noForm))).toEqual(["/admin/staff"]);
    expect(staffPage(shell, [member()], noForm)).toContain('href="/admin/staff/st1"');
    expect(posts(staffMemberPage(shell, member(), noForm))).toEqual(["/admin/staff/st1", "/admin/staff/st1/reset-key", "/admin/staff/st1/deactivate"]);
    expect(posts(staffMemberPage(shell, member({ active: false }), noForm))).toEqual(["/admin/staff/st1", "/admin/staff/st1/activate"]);
  });

  it("shows a new key and how to use it", () => {
    const page = staffKeyPage(shell, { staff: member(), sign_in_key: "synthetic-key-123" });
    expect(page).toContain('<code class="hash">synthetic-key-123</code>');
    expect(page).toContain("not shown again");
    expect(page).toContain("/admin/login");
  });

  it("downloads, and restores only with a file and the store name", () => {
    const page = backupsPage(shell, { status: copies, store_name: "Northern Leaf Books", hold: null, form: noForm });
    expect(page).toContain('href="/api/admin/backup/export"');
    expect(page).toContain("keeps no scheduled copies");
    expect(page).toContain('<form method="post" action="/admin/backups/restore" class="form" novalidate enctype="multipart/form-data">');
    expect(page).toContain('name="file" type="file"');
    expect(page).toContain('name="confirm"');
    expect(page).toContain("20 MB");
    const held = backupsPage(shell, { status: { ...copies, scheduled: true }, store_name: "Northern Leaf Books", hold: { reason: "restore", note: "Restored", since: "2026-12-21T00:00:00Z" }, form: noForm });
    expect(held).toContain('href="/admin/edi"');
    expect(held).not.toContain("keeps no scheduled copies");
  });
});
