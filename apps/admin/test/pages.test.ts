import { describe, expect, it, onTestFinished } from "vitest";
import {
  ADMIN_JS, backupsPage, booksPage, brandCss, closedStorePage, CONNECTED_PROVIDERS, countPage, errorPage, filePage, inboundPage, inspector, invoicesPage,
  loginPage, openOrdersPage, orderFormPage, orderPage, ordersPage, outboundDetailPage, outboundPage, overviewPage, partnerFormPage, partnersPage, receiptPage,
  receiptsPage, setupPage, shipmentPage, shipmentsPage, shopClosedPage, shopOrderDetailPage, shopOrdersPage, SETUP_STEPS, staffKeyPage, staffMemberPage, staffPage, taxReviewPage,
  type OrderStatus, type OutboundStatus, type Role, type SetupState, type ShipmentDetail, type StaffMember,
} from "../src/index.ts";
import { as, AT, file, formFor, noForm, order, outbound, overview, partner, posts, receipt, setup, shell, toCount, view } from "./fixtures.ts";

const EVIL = `"'><script>alert(1)</script><img src=x onerror=alert(2)>`;
const member: StaffMember = { id: "st1", name: "Robin Example", email: "robin@example.com", role: "associate", active: true, created_at: AT, updated_at: AT, last_sign_in_at: null, may_refund: true, may_approve: false };
const shipment: ShipmentDetail = {
  transaction_id: "t2", partner_id: "p1", partner_name: "Maple", environment: "sandbox", shipment_id: "SHP-1", ship_date: null, carton_count: 1,
  unit_count: 3, received_at: AT, packs: [],
};
const restoreHold = { reason: "restore" as const, note: "Restored", since: AT };
const directory = setup().directory;

/** No tag or attribute may come from data. */
function expectInert(page: string): void {
  expect(page).not.toContain("<script>alert");
  expect(page).not.toContain("<img");
  for (const tag of page.match(/<[a-z][^>]*>/gi) ?? []) {
    expect(tag.replace(/="[^"]*"/g, "")).not.toMatch(/\son[a-z]+|\sstyle\b|['`]/i);
  }
  for (const [, href] of page.matchAll(/(?:href|action|src)="([^"]*)"/g)) expect(href).toMatch(/^(\/(?!\/)|#)/);
}

function connectCardProcessor() {
  CONNECTED_PROVIDERS.add("cardco");
  onTestFinished(() => void CONNECTED_PROVIDERS.delete("cardco"));
}

describe("outside strings", () => {
  it("every page stays inert when every outside string is hostile", () => {
    const s = { ...shell, store_name: EVIL, actor: { name: EVIL, role: "owner" as const }, notice: { kind: "error" as const, text: EVIL } };
    const p = partner({ id: EVIL, name: EVIL, san: EVIL, last_error: EVIL, distributor_id: EVIL });
    const o = order({ id: EVIL, po_number: EVIL, partner_name: EVIL, outbound_id: EVIL });
    o.lines[0]!.description = EVIL;
    o.exceptions[0]!.message = EVIL;
    o.documents[0] = { ...o.documents[0]!, reference: EVIL, file_id: EVIL, st01: EVIL };
    const sent = outbound({ id: EVIL, partner_name: EVIL, filename: EVIL, references: [EVIL], ack_issues: [EVIL], last_error: EVIL, status: "unknown" });
    const f = file({ id: EVIL, filename: EVIL, hold_reason: EVIL, status: "held" });
    const inside = view({ raw_preview: EVIL, file_findings: [{ severity: "error", code: EVIL, message: EVIL, offset: 1 }] });
    inside.segments[0] = { ...inside.segments[0]!, label: EVIL, elements: [{ ref: EVIL, value: EVIL }] };
    inside.envelopes[0]!.sender = EVIL;
    inside.envelopes[0]!.delimiters.element = EVIL;
    const form = { values: { name: EVIL, "lines.0.isbn13": EVIL, paste: `</textarea>${EVIL}` }, errors: { name: EVIL, paste: EVIL, [EVIL]: EVIL }, message: EVIL, notes: [EVIL] };
    const counting = toCount({ id: EVIL, po_number: EVIL, partner_name: EVIL, shipments: [{ transaction_id: EVIL, shipment_id: EVIL, carton_count: 1 }] });
    counting.lines[1] = { ...counting.lines[1]!, title: EVIL, isbn13: EVIL };
    const counted = receipt({ id: EVIL, order_id: EVIL, po_number: EVIL, reference: EVIL, actor_name: EVIL });
    counted.lines[0] = { ...counted.lines[0]!, title: EVIL, isbn13: EVIL };
    const revision = {
      business_date: EVIL, revision: 1, status: "filed" as const, batch_id: EVIL, payload_sha256: EVIL, reason: EVIL, filed_at: EVIL,
      notice: { status: "failed" as const, at: EVIL, error: EVIL },
    };
    const journal = {
      date: EVIL, provisional: true, status: "draft" as const, revision: null, revisions: [revision], changed_since_filed: true, sale_count: 1,
      collected_orders: { count: 0, total_cents: 0 },
      batch: {
        payload_sha256: EVIL, timezone: EVIL, totals: { debits: EVIL, credits: EVIL, balanced: false },
        lines: [{ role: EVIL, side: "debit" as const, amount: EVIL, category: EVIL, memo: EVIL }],
      },
    };
    const person = { ...member, id: EVIL, name: EVIL, email: EVIL };
    const state = setup({
      directory: [{ ...directory[0]!, id: EVIL, name: EVIL, san: EVIL }], partners: [p],
      brand: { display_name: EVIL, tagline: EVIL, accent: EVIL },
    });
    for (const page of [
      overviewPage(s, overview({
        partners: [p], recent_outbound: [sent], recent_inbound: [f], hold: { reason: "restore", note: EVIL, since: EVIL },
        attention: [{ kind: "file_held", title: EVIL, detail: EVIL, ref_id: EVIL, partner_name: EVIL, since: EVIL }],
      })),
      partnersPage(s, [p], [{ ...directory[0]!, id: EVIL, name: EVIL, san: EVIL, san_source: "javascript:alert(1)" }]),
      partnerFormPage(s, { partner: p, directory, form }),
      ordersPage(s, { items: [o], next_cursor: EVIL }, { status: EVIL, partner_id: EVIL }, [p]),
      orderFormPage(s, { order: o, partners: [p], form, next_po: EVIL, command_id: EVIL }),
      orderPage(s, o, { environment: "sandbox" }),
      outboundPage(s, { items: [sent], next_cursor: EVIL }),
      outboundDetailPage(s, sent, inside, { partner_status: "paused", orders: [{ id: EVIL, po_number: EVIL }] }),
      inboundPage(s, { items: [f], next_cursor: EVIL }),
      filePage(s, f, inside),
      openOrdersPage(s, { items: [counting], next_cursor: EVIL }),
      countPage(s, { order: counting, command_id: EVIL, form }),
      receiptPage(s, counted),
      receiptPage(s, receipt({ id: EVIL, voided_at: EVIL, voided_by_name: EVIL })),
      receiptsPage(s, { items: [counted], next_cursor: EVIL }, { order_id: EVIL }),
      shipmentsPage(s, { items: [{ ...shipment, shipment_id: EVIL, partner_name: EVIL, transaction_id: EVIL, ship_date: EVIL }], next_cursor: EVIL }),
      shipmentPage(s, { ...shipment, shipment_id: EVIL, packs: [{ hl: 1, parent_hl: null, kind: "carton", sscc: EVIL, items: [{ isbn13: EVIL, title: EVIL, po_number: EVIL, order_id: EVIL, quantity: 1, ordered: false }] }] }),
      invoicesPage(s, { next_cursor: EVIL, items: [{
        transaction_id: EVIL, file_id: EVIL, partner_id: "p1", partner_name: EVIL, environment: "sandbox", invoice_number: EVIL, invoice_date: EVIL, currency: EVIL,
        po_numbers: [EVIL], orders: [{ id: EVIL, po_number: EVIL }], total_cents: 1, residual_cents: 0, match: "held", received_at: EVIL,
      }] }),
      shopOrdersPage(s, { next_cursor: EVIL, items: [{
        id: EVIL, reference: EVIL, status: "open", locale: "en-CA", created_at: EVIL, ready_at: null, closed_at: null, stock_short_at: EVIL, overdue: true,
        customer: { name: EVIL, email: EVIL, phone: EVIL },
        lines: [{ isbn13: EVIL, title: EVIL, quantity: 1, unit_price_cents: 1, amount_cents: 1, held_quantity: 1, short_quantity: 1, special_order: false, stock: { on_hand: 0, held: 1, free: 0 } }],
        tax_cents: 0, total_cents: 1, emails: [{ id: EVIL, kind: "order_received", recipient: EVIL, locale: "en-CA", status: "failed", attempts: 5, error: EVIL, sent_at: null, updated_at: EVIL }],
      }] }, { all: true, emailConfigured: false }),
      shopOrderDetailPage(s, {
        id: EVIL, reference: EVIL, status: "open", locale: "fr-CA", created_at: EVIL, ready_at: null, closed_at: null, stock_short_at: EVIL, overdue: true,
        customer: { name: EVIL, email: EVIL, phone: EVIL },
        lines: [{ isbn13: EVIL, title: EVIL, quantity: 1, unit_price_cents: 1, amount_cents: 1, held_quantity: 1, short_quantity: 1, special_order: false, stock: { on_hand: 0, held: 1, free: 0 } }],
        tax_cents: 0, total_cents: 1, emails: [{ id: EVIL, kind: "order_received", recipient: EVIL, locale: "fr-CA", status: "failed", attempts: 5, error: EVIL, sent_at: null, updated_at: EVIL }],
      }, { emailConfigured: false }),
      booksPage(s, { date: EVIL, day: journal, problem: null, webhook_url: EVIL }, { command_id: EVIL }, { ...form, values: { reason: EVIL, url: EVIL } }),
      booksPage(s, { date: EVIL, day: null, problem: EVIL, webhook_url: null }, { command_id: EVIL }, form),
      ...SETUP_STEPS.map((step) => setupPage(s, state, step, form)),
      taxReviewPage(s, { next_cursor: EVIL, items: [{
        id: 1, key: EVIL, isbn13: EVIL, sku: null, title: EVIL, contributors: null, publisher: null, format: EVIL, product_type: null,
        price_cents: 1, tax_class: "needs_review", publication_date: null, on_hand: 1,
      }] }, { values: { key: EVIL }, errors: { [EVIL]: EVIL }, message: EVIL }),
      staffPage(s, [person], { settings: { refunds: false, stored_value: false, drawer: false }, without_pin: [EVIL], changes: [{ at: EVIL, actor_id: EVIL, actor_name: EVIL, subject_id: EVIL, subject_name: EVIL, what: EVIL, old_value: false, new_value: true }] }, { tills: [{ id: EVIL, name: EVIL, created_at: EVIL, created_by: EVIL }], pins: true, pin_length: 6, lock_minutes: 30, any_pin: false, has_pin: [] }, form),
      staffMemberPage(s, person, { tills: [{ id: EVIL, name: EVIL, created_at: EVIL, created_by: EVIL }], pins: true, pin_length: 6, lock_minutes: 30, any_pin: false, has_pin: [] }, form),
      staffKeyPage(s, { staff: person, sign_in_key: EVIL }),
      backupsPage(s, {
        status: { scheduled: true, destination: EVIL, last_at: EVIL, last_size_bytes: 2048, last_sha256: EVIL, last_error: EVIL, next_at: EVIL },
        copies: [{ id: EVIL, created_at: EVIL, filename: EVIL, byte_length: 1024, sha256: EVIL }],
        list_error: EVIL,
        store_name: EVIL, hold: restoreHold, form,
      }),
      loginPage({ store_name: EVIL, error: EVIL }),
      errorPage({ status: 404, title: EVIL, message: EVIL, store_name: EVIL }),
      closedStorePage(EVIL),
      shopClosedPage(EVIL, "en-CA"),
    ]) expectInert(page);
  });

  it("an id cannot leave its place in a link or form target", () => {
    const page = filePage(shell, file({ id: "../x?a=1#b", status: "held", transactions: [], obligations: [] }), view());
    expect(posts(page)).toContain("/admin/edi/files/..%2Fx%3Fa%3D1%23b/dismiss");
    const list = ordersPage(shell, { items: [], next_cursor: "a&status=x" }, {}, []);
    expect(list).toContain('href="/admin/edi/orders?cursor=a%26status%3Dx"');
  });

  it("only a hex colour reaches the stylesheet", () => {
    expect(brandCss("#FFEE00")).toContain("--brand: #ffee00;");
    expect(brandCss("red;}body{display:none")).toBe("");
    expect(brandCss("#123456;}body{display:none")).toBe("");
  });
});

describe("actions offered", () => {
  it("an outgoing file offers what its status allows", () => {
    const offered: Record<OutboundStatus, string[]> = {
      frozen: ["release", "cancel"], queued: ["cancel"], sending: [], sent: [],
      manual: ["delivered", "cancel"], failed: ["retry", "cancel"], unknown: ["resolve", "resolve"], cancelled: [],
    };
    for (const [status, actions] of Object.entries(offered)) {
      const page = outboundDetailPage(shell, outbound({ status: status as OutboundStatus }), view());
      expect(posts(page), status).toEqual(actions.map((a) => `/admin/edi/outbound/o1/${a}`));
    }
  });

  it("an order offers what its status allows", () => {
    const offered: Record<OrderStatus, string[]> = {
      draft: ["/admin/edi/orders/freeze", "/admin/edi/orders/r1/delete"], rejected: ["/admin/edi/orders/r1/reopen"],
      frozen: [], sent: ["/admin/edi/orders/r1/close"], acknowledged: ["/admin/edi/orders/r1/close"],
      shipping: ["/admin/edi/orders/r1/close"], invoiced: ["/admin/edi/orders/r1/close"],
      closed: ["/admin/edi/orders/r1/reopen-short"], complete: [],
    };
    for (const [status, actions] of Object.entries(offered)) {
      const sample = status === "closed"
        ? order({ status: "closed", closed_units: 6, lines: [{ ...order().lines[0]!, closed: 6, outstanding: 0 }] })
        : status === "complete"
          ? order({ status: "complete", lines: [{ ...order().lines[0]!, received: 6, outstanding: 0 }] })
          : order({ status: status as OrderStatus });
      const page = orderPage(shell, sample);
      expect(posts(page), status).toEqual(actions);
      expect(page.includes('href="/admin/edi/orders/r1/edit"'), status).toBe(status === "draft");
    }
    const items = [order(), order({ id: "r2", status: "sent" }), order({ id: "r3", partner_id: "p2" })];
    const list = ordersPage(shell, { items, next_cursor: null }, { partner_id: "p1" }, [partner()]);
    expect([...list.matchAll(/name="order_ids" value="([^"]*)"/g)].map((m) => m[1])).toEqual(["r1"]);
    expect(ordersPage(shell, { items, next_cursor: null }, {}, [partner()])).not.toContain("order_ids");
  });

  it("a supplier offers only the changes that apply to it", () => {
    const offered = (over: Parameters<typeof partner>[0]) =>
      posts(partnerFormPage(shell, { partner: partner(over), directory, form: noForm })).map((a) => a.replace("/admin/edi/partners/p1", ""));
    expect(offered({})).toEqual(["/test", "/pause", "/poll", ""]);
    expect(offered({ status: "paused" })).toEqual(["/test", "/activate", "/poll", ""]);
    expect(offered({ status: "setup", san_confirmed_at: null })).toEqual(["/test", "/confirm-san", ""]);
    // An SFTP supplier without a confirmed fingerprint cannot be activated yet.
    expect(offered({
      status: "setup",
      environment: "sandbox",
      transport: { kind: "sftp", host: "sftp.example.test", port: 22, username: "leaf", known_host_fingerprint: "", folders: { inbound: "/out", outbound: "/in", archive: "/done" } },
    })).toEqual(["/test", ""]);
    expect(offered({ status: "setup", environment: "sandbox", transport: { kind: "manual" }, san_confirmed_at: null })).toEqual(["/confirm-san", "/activate", ""]);
  });

  it("shows connection test results, first-use fingerprint confirmation, and changed-fingerprint warnings without echoing secrets", () => {
    const sftpUnconfirmed = partner({
      status: "setup",
      transport: { kind: "sftp", host: "sftp.example.test", port: 22, username: "leaf", known_host_fingerprint: "", folders: { inbound: "/out", outbound: "/in", archive: "/done" } },
    });
    const firstUse = partnerFormPage(shell, {
      partner: sftpUnconfirmed,
      directory,
      form: {
        values: { credential: "top-secret-pw", credential_key: "top-secret-key", credential_passphrase: "top-secret-pass" },
        errors: { "transport.host": "Check host" },
      },
      test_result: {
        ok: false,
        checked_at: AT,
        host: "sftp.example.test",
        port: 22,
        observed_fingerprint: `SHA256:${"A".repeat(43)}`,
        observed_key_type: "ssh-ed25519",
        needs_fingerprint_confirmation: true,
        fingerprint_changed: false,
        steps: {
          reach: { status: "ok", detail: "Reached sftp.example.test on port 22." },
          fingerprint: { status: "warn", detail: `First connection. The server showed SHA256:${"A".repeat(43)}.` },
          sign_in: { status: "skipped", detail: "Stopped before signing in." },
          folders: { status: "skipped", detail: "Not checked yet.", items: [] },
        },
      },
    });
    expect(firstUse).toContain("/admin/edi/partners/p1/confirm-fingerprint");
    expect(firstUse).toContain(`SHA256:${"A".repeat(43)}`);
    expect(firstUse).toContain("ssh-ed25519");
    expect(firstUse).not.toContain("top-secret-pw");
    expect(firstUse).not.toContain("top-secret-key");
    expect(firstUse).not.toContain("top-secret-pass");

    const changed = partnerFormPage(shell, {
      partner: partner(),
      directory,
      form: noForm,
      test_result: {
        ok: false,
        checked_at: AT,
        host: "sftp.example.test",
        port: 22,
        observed_fingerprint: `SHA256:${"B".repeat(43)}`,
        observed_key_type: "ssh-ed25519",
        needs_fingerprint_confirmation: false,
        fingerprint_changed: true,
        steps: {
          reach: { status: "ok", detail: "Reached sftp.example.test on port 22." },
          fingerprint: { status: "fail", detail: "Server fingerprint changed." },
          sign_in: { status: "skipped", detail: "Stopped before signing in." },
          folders: { status: "skipped", detail: "Not checked.", items: [] },
        },
      },
    });
    expect(changed).toContain("Server fingerprint changed");
    expect(changed).toContain(`SHA256:${"B".repeat(43)}`);
    expect(changed).not.toContain("/confirm-fingerprint");
  });

  it("a received file offers actions only for what is held or owed", () => {
    const acks = ["/admin/edi/acks/a1/send", "/admin/edi/acks/a1/waive"];
    const document = ["/admin/edi/transactions/t1/apply", "/admin/edi/transactions/t1/dismiss"];
    const whole = ["/admin/edi/files/f2/reprocess", "/admin/edi/files/f2/dismiss"];
    const held = [{ ...file().transactions[0]!, status: "held" as const }];
    expect(posts(filePage(shell, file(), view()))).toEqual(acks);
    expect(posts(filePage(shell, file({ obligations: [{ ...file().obligations[0]!, status: "sent" }] }), view()))).toEqual([]);
    expect(posts(filePage(shell, file({ transactions: held }), view()))).toEqual([...document, ...acks]);
    expect(posts(filePage(shell, file({ status: "held", transactions: held, obligations: [] }), view()))).toEqual([...whole, ...document]);
    const unread = file({ status: "held", sha256: "not-stored:x", transactions: [], obligations: [] });
    expect(posts(filePage(shell, unread, view()))).toEqual(["/admin/edi/files/f2/dismiss"]);
  });

  it("an online order's buttons record what they say", () => {
    const page = shopOrdersPage(shell, { next_cursor: null, items: [{
      id: "s1", reference: "W-1", status: "open", locale: "en-CA", created_at: AT, ready_at: null, closed_at: null, stock_short_at: null, overdue: false,
      customer: { name: "Pat", email: "pat@example.com" },
      lines: [], tax_cents: 0, total_cents: 0, emails: [],
    }] }, { all: false });
    const buttons = page.matchAll(/action="\/admin\/shop\/orders\/s1\/close"[^>]*><input type="hidden" name="outcome" value="(\w+)"><button[^>]*>([^<]*)/g);
    expect([...buttons].map((m) => [m[2], m[1]])).toEqual([["Collected", "collected"], ["Cancel order", "cancelled"]]);
  });

  it("releasing a live order says it is real", () => {
    expect(outboundDetailPage(shell, outbound(), view())).toContain("This is a real order.");
    expect(outboundDetailPage(shell, outbound({ environment: "sandbox" }), view())).not.toContain("real order");
  });

  it("resending or cancelling a file the supplier may have needs a ticked confirmation", () => {
    const ticked = '<input type="checkbox" name="confirm_not_received" value="true" required>';
    const unknown = outboundDetailPage(shell, outbound({ status: "unknown" }), view());
    const [delivered, resend] = unknown.match(/<form method="post" action="\/admin\/edi\/outbound\/o1\/resolve">[\s\S]*?<\/form>/g)!;
    expect(resend).toContain('name="outcome" value="resend"');
    expect(resend).toContain(ticked);
    expect(delivered).not.toContain("confirm_not_received");
    for (const status of ["frozen", "queued", "manual", "failed"] as const) {
      const page = outboundDetailPage(shell, outbound({ status, may_have_arrived: true }), view());
      expect(formFor(page, "/admin/edi/outbound/o1/cancel"), status).toContain(ticked);
      expect(outboundDetailPage(shell, outbound({ status }), view()), status).not.toContain("confirm_not_received");
    }
  });

  it("preparing an order the supplier may already have needs the box", () => {
    const draft = order({ may_have_been_sent: true });
    const list = ordersPage(shell, { items: [draft], next_cursor: null }, { partner_id: "p1" }, [partner()]);
    expect(list).toContain('<input type="checkbox" name="confirm_not_received" value="true">');
    const page = orderPage(shell, draft);
    expect(posts(page).filter((target) => target === "/admin/edi/orders/freeze")).toHaveLength(1);
    expect(formFor(page, "/admin/edi/orders/freeze")).toContain('name="confirm_not_received" value="true" required');
  });

  it("releasing a restore hold asks for each supplier's last control number", () => {
    const page = overviewPage(shell, overview({ hold: restoreHold }));
    const form = formFor(page, "/admin/edi/restore-hold/release");
    expect([...form.matchAll(/name="(last_control\.[^"]*)" type="number"[^>]* required>/g)].map((m) => m[1])).toEqual(["last_control.p1", "last_control.p2"]);
    expect(posts(page)).not.toContain("/admin/edi/hold/release");
    expect(posts(page)).not.toContain("/admin/edi/flush");
  });

  it("files for suppliers cannot be downloaded while a restore hold hides them", () => {
    for (const page of [filePage(shell, file(), null), outboundDetailPage(shell, outbound(), null)]) expect(page).not.toContain("/raw");
    expect(filePage(shell, file(), view())).toContain('href="/admin/edi/files/f2/raw"');
  });
});

describe("forms", () => {
  it("errors link to their fields and typed values are kept, but secrets are not", () => {
    const page = partnerFormPage(shell, {
      partner: null, directory,
      form: { values: { "transport.host": "bad host", credential: "hunter2" }, errors: { "transport.host": "Enter a server name.", other: "Something else." } },
    });
    expect(page).toContain('<a href="#f-transport-host">Enter a server name.</a>');
    expect(page).toContain("<li>Something else.</li>");
    expect(page).toMatch(/id="f-transport-host"[^>]*value="bad host"[^>]*aria-invalid="true"/);
    expect(page).not.toContain("hunter2");
    const login = loginPage({ store_name: "Northern Leaf Books", error: "That key did not work." });
    expect(login).toContain('<a href="#f-key">That key did not work.</a>');
    expect(login).toContain('name="key" type="password" value=""');
  });

  it("a box unticked before an error comes back unticked", () => {
    const ticked = (values: Record<string, string>) =>
      partnerFormPage(shell, { partner: partner(), directory, form: { values, errors: {} } }).includes('name="auto_997" value="true" checked');
    expect(ticked({})).toBe(true);
    expect(ticked({ environment: "production" })).toBe(false);
  });

  it("each sales tax choice saves the class it names", () => {
    const page = taxReviewPage(shell, { next_cursor: null, items: [{
      id: 1, key: "k1", isbn13: null, sku: "MUG-1", title: "Mug", contributors: null, publisher: null, format: null, product_type: null,
      price_cents: 900, tax_class: "needs_review", publication_date: null, on_hand: 1,
    }] }, noForm);
    const choices = [...page.matchAll(/<option value="(\w+)">([^<]*)/g)].map((m) => [m[2], m[1]]);
    expect(choices).toEqual([["Book", "book"], ["Standard rate", "standard"], ["Zero-rated", "zero"]]);
  });

  it("restoring needs a file and the store name, and a new staff key is shown", () => {
    const status = { scheduled: false, destination: null, last_at: null, last_size_bytes: null, last_sha256: null, last_error: null, next_at: null };
    const form = formFor(backupsPage(shell, { status, store_name: "Northern Leaf Books", hold: null, form: noForm }), "/admin/backups/restore");
    expect(form).toContain('enctype="multipart/form-data"');
    expect(form).toContain('name="file" type="file" required>');
    expect(form).toMatch(/name="confirm" type="text" value=""[^>]* required/);
    expect(staffKeyPage(shell, { staff: member, sign_in_key: "synthetic-key-123" })).toContain('<code class="hash">synthetic-key-123</code>');
  });

  it("shows where scheduled copies go, their size, and download/restore controls for stored copies", () => {
    const page = backupsPage(shell, {
      status: { scheduled: true, destination: "Cloudflare R2", last_at: AT, last_size_bytes: 2_097_152, last_sha256: "ab".repeat(32), last_error: null, next_at: AT },
      copies: [{ id: "2026-12-21T14-05-00-000Z_abababababab", created_at: AT, filename: "endpaper-backup-2026-12-21.json", byte_length: 2_097_152, sha256: "ab".repeat(32) }],
      store_name: "Northern Leaf Books", hold: null, form: noForm,
    });
    expect(page).toContain("Cloudflare R2");
    expect(page).toContain("2.0 MB");
    expect(page).toContain('href="/api/admin/backup/copies/2026-12-21T14-05-00-000Z_abababababab"');
    const restoreForm = formFor(page, "/admin/backups/copies/2026-12-21T14-05-00-000Z_abababababab/restore");
    expect(restoreForm).toMatch(/name="confirm" type="text" value=""[^>]* required/);
  });
});

describe("roles", () => {
  it("only the owner is shown owner pages", () => {
    const links = (role: Role) => [...overviewPage(as(role), overview()).matchAll(/href="([^"]*)"/g)].map((m) => m[1]!);
    const ownerOnly = ["/admin/edi/partners", "/admin/edi/partners/p1", "/admin/books", "/admin/staff", "/admin/backups", "/admin/setup/profile"];
    expect(links("owner")).toEqual(expect.arrayContaining(ownerOnly));
    for (const role of ["manager", "associate"] as const) expect(links(role).filter((href) => ownerOnly.includes(href)), role).toEqual([]);
    expect(posts(overviewPage(as("manager"), overview({ hold: restoreHold })))).not.toContain("/admin/edi/restore-hold/release");
  });

  it("an associate gets no prepare, release, held-file or cancel-count controls", () => {
    const held = file({ status: "held", transactions: [{ ...file().transactions[0]!, status: "held" }] });
    const operator = { reason: "operator" as const, note: "Stocktake", since: AT };
    const pages = (role: Role) => [
      orderPage(as(role), order({ status: "rejected" })),
      ordersPage(as(role), { items: [order()], next_cursor: null }, { partner_id: "p1" }, [partner()]),
      outboundDetailPage(as(role), outbound(), view()),
      outboundDetailPage(as(role), outbound({ status: "unknown" }), view()),
      filePage(as(role), held, view()),
      inboundPage(as(role), { items: [], next_cursor: null }),
      receiptPage(as(role), receipt()),
      overviewPage(as(role), overview({ hold: operator, partners: [] })),
    ];
    for (const page of pages("associate")) expect(posts(page)).toEqual([]);
    for (const page of pages("manager")) expect(posts(page)).not.toEqual([]);
    expect(posts(orderPage(as("associate"), order()))).toEqual(["/admin/edi/orders/r1/delete"]);
    expect(posts(overviewPage(as("associate"), overview()))).toEqual(["/admin/edi/hold"]);
  });
});

describe("store setup", () => {
  const saved: SetupState["providers"] = {
    payments: { kind: "cardco", settings: {}, has_credential: true },
    email: { kind: "mock", settings: {}, has_credential: false },
    shipping: { kind: "mock", settings: {}, has_credential: false },
  };

  it("a stored or typed secret is never shown", () => {
    connectCardProcessor();
    const form = { values: { "payments.secret_key": "typed-secret" }, errors: {} };
    const page = setupPage(shell, setup({ providers: saved, credentials_available: true }), "providers", form);
    expect(page).toContain('name="payments.secret_key" type="password" value=""');
    expect(page).not.toContain("typed-secret");
  });

  it("a real service can be chosen only when it is connected and keys can be encrypted", () => {
    const chooser = (credentials_available: boolean) => setupPage(shell, setup({ credentials_available }), "providers", noForm);
    expect(chooser(true)).toContain('value="cardco" disabled');
    connectCardProcessor();
    expect(chooser(true)).not.toContain('value="cardco" disabled');
    expect(chooser(false)).toContain('value="cardco" disabled');
    expect(chooser(false)).not.toContain('name="payments.secret_key"');
  });

  it("publishing is offered only once every required step is done", () => {
    const publish = (missing: string) => {
      const state = setup();
      for (const s of state.steps) s.complete = s.required && s.step !== "publish" && s.step !== missing;
      return posts(setupPage(shell, state, "publish", noForm));
    };
    expect(publish("tax")).toEqual([]);
    expect(publish("profile")).toEqual([]);
    expect(publish("none")).toEqual(["/admin/setup/publish"]);
  });

  it("shows an unregistered Quebec store QST only once it has a QST number", () => {
    const part = (kind: "GST" | "QST", rate_percent: string, collected_cents: number) => ({ kind, jurisdiction: "QC", rate_percent, collected_cents });
    const item = { price_cents: 2000, components: [part("GST", "5", 100), part("QST", "9.975", 200)], tax_cents: 300 };
    const shown = (provincial_tax_number: string | null) => setupPage(shell, setup({
      tax: { gst_hst_registered: false, gst_hst_number: null, provincial_tax_number, confirmed_at: AT },
      tax_preview: { province: "QC", date: "2026-12-21", book: { ...item, rebate_cents: 0 }, merchandise: item },
    }), "tax", noForm).split("If your store is not registered for GST/HST")[1]!;
    expect(shown(null)).not.toContain("QST 9.975%");
    expect(shown("1000000000TQ0001")).toContain("QST 9.975%");
  });

  it("sales tax is not done while registration is unanswered", () => {
    expect(setupPage(shell, setup(), "tax", noForm)).not.toMatch(/name="gst_hst_registered"[^>]* checked/);
    const tax = { gst_hst_number: null, provincial_tax_number: null, confirmed_at: AT };
    const state = setup({ tax, published_at: AT });
    for (const s of state.steps) s.complete = s.step !== "tax";
    const page = setupPage(shell, state, "publish", noForm);
    expect(page).toContain("Say whether your store is registered for GST/HST.");
    expect(page).toContain("Your online store is closed");
    expect(page).not.toContain("Your online store is open");
  });
});

describe("counting and ordering", () => {
  const count = (values: Record<string, string> = {}) => countPage(shell, { order: toCount(), command_id: "c1", form: { values, errors: {} } });

  it("a shipping notice is never filled in as a count", () => {
    const page = count();
    const counts = [...page.matchAll(/name="lines\.\d+\.quantity" type="text" value="([^"]*)"/g)].map((m) => m[1]);
    expect(counts).toEqual(["", "", "", "", "", ""]);
    expect(page).toContain('<input type="hidden" name="command_id" value="c1">');
    // A book new to the catalogue is saved at the price shown here.
    expect(page).toMatch(/name="lines\.1\.price" type="text" value="32\.00"/);
  });

  it("a typed count stays with its book when the order's list has moved", () => {
    const page = count({ "lines.0.isbn13": "9780000000026", "lines.0.quantity": "2" });
    expect(page).toMatch(/name="lines\.0\.isbn13" value="9780000000026">[^]*?name="lines\.0\.quantity" type="text" value="2"/);
    expect(page).toMatch(/name="lines\.1\.isbn13" value="9780000000019">[^]*?name="lines\.1\.quantity" type="text" value=""/);
  });

  it("cancelling a count after an import asks what happens to stock, with no default", () => {
    const page = receiptPage(shell, receipt(), true);
    const choices = [...page.matchAll(/<input type="radio" name="stock"[^>]*>/g)].map((m) => m[0]);
    expect(choices).toEqual(['<input type="radio" name="stock" value="take" required>', '<input type="radio" name="stock" value="keep" required>']);
    expect(formFor(page, "/admin/receiving/receipts/rc1/void")).toContain('name="confirm" value="true" required');
    expect(receiptPage(shell, receipt())).not.toContain('name="stock"');
  });

  it("a new order's form carries its command id once", () => {
    const data = { partners: [partner()], form: noForm, command_id: "order_1" };
    const page = orderFormPage(shell, { ...data, order: null });
    expect(page.match(/name="command_id"/g)).toHaveLength(1);
    expect(page).toContain('<input type="hidden" name="command_id" value="order_1">');
  });
});

describe("supplier files", () => {
  it("findings sit on their segment, and a looping pack graph still lists each pack once", () => {
    const [first, second] = String(inspector(view(), "/admin/edi/files/f2")).split('id="seg-2"');
    expect(first).not.toContain("1 copy is short.");
    expect(second).toContain("1 copy is short.");
    const pack = (hl: number, parent_hl: number | null, sscc: string) => ({ hl, parent_hl, kind: "carton" as const, sscc, items: [] });
    const page = shipmentPage(shell, { ...shipment, packs: [pack(1, null, "ROOT"), pack(2, 3, "LOOP-A"), pack(3, 2, "LOOP-B")] });
    for (const sscc of ["ROOT", "LOOP-A", "LOOP-B"]) expect(page.split(sscc), sscc).toHaveLength(2);
  });

  it("hides Apply this document on held documents truncated or cut off", () => {
    const file = {
      id: "f-big", direction: "inbound" as const, partner_id: "p1", partner_name: "Maple", filename: "big.edi",
      byte_length: 1000, sha256: "abc", source: "upload" as const, status: "held" as const, hold_reason: null,
      sender_id: "S2", receiver_id: "S1", isa13: "000000001", received_at: "2026-12-21T15:00:00.000Z",
      findings: [], obligations: [],
      transactions: [{
        id: "tx-big", file_id: "f-big", st01: "810", st02: "0001", gs06: "1", status: "held" as const,
        hold_reason: "This document cannot be filed because it was cut off.",
        reference: "INV-1", po_numbers: ["PO-1"], received_at: "2026-12-21T15:00:00.000Z",
        findings: [{ severity: "error" as const, code: "TOO_MANY_LINES", message: "More than 2,000 invoice lines.", offset: 100 }],
      }],
    };
    const caseWith = (code: string | null, hold_reason: string) => ({
      ...file,
      transactions: [{
        ...file.transactions[0]!,
        hold_reason,
        findings: code ? [{ severity: "error" as const, code, message: `Problem ${code}.`, offset: 100 }] : [],
      }],
    });
    for (const sample of [
      file,
      caseWith("HL_LIMIT", "Held"),
      caseWith("ITEM_LIMIT", "Held"),
      caseWith("EVIDENCE_LIMIT", "Held"),
      caseWith(null, "This document cannot be filed because it was cut off."),
    ]) {
      const page = filePage(shell, sample, null);
      expect(page).not.toContain("Apply this document");
      expect(page).toContain("Dismiss this document");
    }
  });

  it("labels a mailbox file problem without saying the whole mailbox was not checked", () => {
    const page = overviewPage(shell, overview({
      attention: [{
        kind: "mailbox_failing", title: "1 file in the mailbox could not be collected", detail: "a.edi: bad name",
        ref_id: "p1", partner_name: "Maple", since: AT,
      }],
    }));
    expect(page).toContain("Mailbox problem");
    expect(page).not.toContain("Mailbox not checked");
  });

  it("the browser script parses", () => {
    expect(() => new Function(ADMIN_JS)).not.toThrow();
  });
});
