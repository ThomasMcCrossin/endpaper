import { describe, expect, it } from "vitest";
import {
  ADMIN_CSS,
  ADMIN_JS,
  backupsPage,
  booksPage,
  brandCss,
  countPage,
  filePage,
  inspector,
  invoicesPage,
  orderFormPage,
  orderPage,
  outboundDetailPage,
  overviewPage,
  reorderPage,
  setupPage,
  shopClosedPage,
  shopOrderDetailPage,
  shopOrdersPage,
  staffMemberPage,
  staffPage,
  taxReviewPage,
  type ReorderLine,
  type ReorderView,
  type StaffMember,
} from "../src/index.ts";
import { AT, file, noForm, order, outbound, overview, partner, setup, shell, toCount, view } from "./fixtures.ts";

describe("admin accessibility rules", () => {
  it("error summary links have target-size spacing and padding", () => {
    expect(ADMIN_CSS).toMatch(/\.error-summary ul\s*\{[^}]*gap:/);
    expect(ADMIN_CSS).toMatch(/\.error-summary a\s*\{[^}]*padding-block:/);
    expect(ADMIN_CSS).toMatch(/\.error-summary a\s*\{[^}]*min-block-size:\s*44px/);
  });

  it("all details summaries receive disclosure padding and touch target size", () => {
    expect(ADMIN_CSS).toMatch(/(?:^|\n)summary\s*\{[^}]*padding-block:/);
    expect(ADMIN_CSS).toMatch(/\n\s+summary\s*\{[^}]*min-block-size:\s*44px/);
  });

  it("skipped reorder titles and unchecked supplier rows keep readable contrast without opacity dimming", () => {
    expect(ADMIN_CSS).not.toContain(".reorder-title.is-skipped { opacity:");
    expect(ADMIN_CSS).toMatch(/\.reorder-title\.is-skipped[^{]*\{[^}]*color:\s*var\(--muted\)/);
    expect(ADMIN_CSS).not.toContain("opacity: 0.85");
  });

  it("date inputs keep a visible focus mark across internal controls", () => {
    expect(ADMIN_CSS).toMatch(/:focus-visible,\s*input\[type="date"\]:focus-within\s*\{[^}]*outline:/);
  });

  it("raw EDI text preview is keyboard focusable for scrolling", () => {
    const markup = String(inspector(view({ raw_preview: "ISA*00*example~" }), "/admin/edi/files/f2"));
    expect(markup).toContain('<pre class="raw" tabindex="0">ISA*00*example~</pre>');
  });

  it("top and bottom segment pagers use distinct landmark labels", () => {
    const markup = String(inspector(view({ segment_total: 20, offset: 5, next_offset: 10 }), "/admin/edi/files/f2"));
    const labels = [...markup.matchAll(/<nav class="pager" aria-label="([^"]+)">/g)].map((m) => m[1]);
    expect(labels).toHaveLength(2);
    expect(new Set(labels).size).toBe(2);
  });

  it("unknown-delivery resolution choices use h2 headings without skipping heading levels", () => {
    const page = outboundDetailPage(shell, outbound({ status: "unknown" }), view());
    expect(page).toContain("<h2>They have it</h2>");
    expect(page).toContain("<h2>They do not have it</h2>");
    expect(page).not.toContain("<h3>They have it</h3>");
  });

  it("invoice cells with multiple PO links wrap them inline for phone reflow target size", () => {
    const page = invoicesPage(shell, {
      next_cursor: null,
      items: [{
        transaction_id: "t1", file_id: "f1", partner_id: "p1", partner_name: "Maple", environment: "production",
        invoice_number: "INV-1", invoice_date: "2026-12-20", currency: "CAD",
        po_numbers: ["NL-1042", "NL-1043"],
        orders: [{ id: "r1", po_number: "NL-1042" }, { id: "r2", po_number: "NL-1043" }],
        total_cents: 5000, residual_cents: 0, match: "matched", received_at: AT,
      }],
    });
    expect(page).toContain('<td data-label="PO" class=""><span><a href="/admin/edi/orders/r1">NL-1042</a>, <a href="/admin/edi/orders/r2">NL-1043</a></span></td>');
  });

  it("French closed-shop page sets the document language to fr-CA", () => {
    expect(shopClosedPage("Northern Leaf Books", "fr-CA")).toContain('<html lang="fr-CA">');
  });

  it("stored backup restore forms use unique ids and link error summaries to the active copy", () => {
    const page = backupsPage(shell, {
      status: { scheduled: true, destination: "R2", last_at: AT, last_size_bytes: 1024, last_sha256: "ab".repeat(32), last_error: null, next_at: AT },
      copies: [
        { id: "cp1", created_at: AT, filename: "b1.db", byte_length: 1024, sha256: "ab".repeat(32) },
        { id: "cp2", created_at: AT, filename: "b2.db", byte_length: 1024, sha256: "cd".repeat(32) },
      ],
      store_name: "Northern Leaf Books",
      hold: null,
      form: { values: { copy_id: "cp2", confirm: "Wrong" }, errors: { confirm: "Store name did not match." } },
    });
    const ids = [...page.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!);
    expect(new Set(ids).size).toBe(ids.length);
    expect(page).toContain('<a href="#f-copy-1-confirm">Store name did not match.</a>');
    expect(page).toContain('id="f-copy-1-confirm"');
  });

  it("backup upload file input links its validation error with aria-invalid and aria-describedby", () => {
    const page = backupsPage(shell, {
      status: { scheduled: false, destination: null, last_at: null, last_size_bytes: null, last_sha256: null, last_error: null, next_at: null },
      store_name: "Northern Leaf Books",
      hold: null,
      form: { values: {}, errors: { file: "Choose a backup file." } },
    });
    expect(page).toContain('id="f-file" name="file" type="file" required aria-invalid="true" aria-describedby="f-file-error"');
    expect(page).toContain('<p class="field-error" id="f-file-error">Choose a backup file.</p>');
  });

  it("close-short inputs link their hints and line fieldsets link their errors", () => {
    const detail = orderPage(shell, order({ status: "shipping" }), { environment: "production" });
    expect(detail).toContain('id="f-close-note" name="note" type="text" maxlength="500" autocomplete="off" aria-describedby="f-close-note-hint"');
    expect(detail).toContain('id="f-close-note-hint"');
    expect(detail).toContain('id="f-close-qty" name="quantity" type="text" inputmode="numeric" autocomplete="off" aria-describedby="f-close-qty-hint"');
    expect(detail).toContain('id="f-close-qty-hint"');

    const orderForm = orderFormPage(shell, { order: null, partners: [partner()], form: { values: {}, errors: { lines: "Add at least one title." } } });
    expect(orderForm).toContain('id="f-lines" tabindex="-1" class="lines" aria-invalid="true" aria-describedby="f-lines-error"');
    expect(orderForm).toContain('<p class="field-error" id="f-lines-error">Add at least one title.</p>');

    const countForm = countPage(shell, { order: toCount(), command_id: "c1", form: { values: {}, errors: { lines: "Enter at least one count." } } });
    expect(countForm).toContain('id="f-lines" tabindex="-1" class="lines" aria-describedby="f-lines-hint f-lines-error" aria-invalid="true"');
    expect(countForm).toContain('<p class="field-error" id="f-lines-error">Enter at least one count.</p>');
  });

  it("provisional books checkbox and tax-review select link their validation errors", () => {
    const books = booksPage(
      shell,
      {
        date: "2026-12-21",
        problem: null,
        webhook_url: null,
        day: {
          date: "2026-12-21", provisional: true, status: "draft", revision: null, revisions: [], changed_since_filed: false, sale_count: 1,
          collected_orders: { count: 0, total_cents: 0 },
          batch: {
            payload_sha256: "ab".repeat(32), timezone: "America/Toronto",
            totals: { debits: "10.00", credits: "10.00", balanced: true },
            lines: [{ role: "till_cash", side: "debit", amount: "10.00", memo: "Cash" }],
          },
        },
      },
      { command_id: "c1" },
      { values: {}, errors: { confirm_provisional: "Confirm before filing." } },
    );
    expect(books).toContain('id="f-confirm_provisional" aria-invalid="true" aria-describedby="f-confirm_provisional-error"');
    expect(books).toContain('<p class="field-error" id="f-confirm_provisional-error">Confirm before filing.</p>');

    const tax = taxReviewPage(
      shell,
      {
        next_cursor: null,
        items: [{
          id: 7, key: "sku:MUG-1", isbn13: null, sku: "MUG-1", title: "Shop Mug", contributors: null, publisher: null,
          format: null, product_type: "Gift", price_cents: 1500, tax_class: "needs_review", publication_date: null, on_hand: 2,
        }],
      },
      { values: { key: "sku:MUG-1", tax_class: "" }, errors: { tax_class: "Choose a sales tax class." } },
    );
    expect(tax).toContain('<a href="#f-tax-class-7">Choose a sales tax class.</a>');
    expect(tax).toContain('id="f-tax-class-7" name="tax_class" aria-describedby="f-tax-class-7-hint f-tax-class-7-error" aria-invalid="true"');
    expect(tax).toContain('<p class="field-error" id="f-tax-class-7-error">Choose a sales tax class.</p>');
  });

  it("adding a line with the optional script strips removed error ids from aria-describedby", () => {
    class FakeElement {
      tagName: string;
      attrs = new Map<string, string>();
      children: FakeElement[] = [];
      textContent = "";
      value = "";
      type = "";
      removed = false;
      focused = false;
      listeners = new Map<string, () => void>();
      constructor(tagName: string, attrs: Record<string, string> = {}) {
        this.tagName = tagName.toUpperCase();
        for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
      }
      getAttribute(k: string) { return this.attrs.get(k) ?? null; }
      setAttribute(k: string, v: string) { this.attrs.set(k, v); }
      removeAttribute(k: string) { this.attrs.delete(k); }
      addEventListener(type: string, fn: () => void) { this.listeners.set(type, fn); }
      focus() { this.focused = true; }
      remove() { this.removed = true; }
      append(el: FakeElement) { this.children.push(el); }
      after(_el: FakeElement) {}
      get lastElementChild(): FakeElement | null { return this.children.at(-1) ?? null; }
      cloneNode(): FakeElement {
        const copy = new FakeElement(this.tagName, Object.fromEntries(this.attrs));
        copy.textContent = this.textContent;
        copy.value = this.value;
        copy.children = this.children.map((c) => c.cloneNode());
        return copy;
      }
      querySelector(sel: string): FakeElement | null { return this.querySelectorAll(sel)[0] ?? null; }
      querySelectorAll(sel: string): FakeElement[] {
        const out: FakeElement[] = [];
        const visit = (node: FakeElement) => {
          for (const child of node.children) {
            if (child.removed) continue;
            if (sel === ".field-error" && child.attrs.get("class") === "field-error") out.push(child);
            else if (sel === "input" && child.tagName === "INPUT") out.push(child);
            else if (sel.includes("[name]") && ["name", "id", "for", "aria-describedby"].some((a) => child.attrs.has(a))) out.push(child);
            visit(child);
          }
        };
        visit(this);
        return out;
      }
    }

    const lines = new FakeElement("div");
    const row = new FakeElement("div");
    const label = new FakeElement("label", { for: "f-lines-0-isbn13" });
    label.textContent = "ISBN-13, line 1";
    const input = new FakeElement("input", {
      id: "f-lines-0-isbn13",
      name: "lines.0.isbn13",
      "aria-describedby": "f-lines-0-isbn13-hint f-lines-0-isbn13-error",
      "aria-invalid": "true",
    });
    input.value = "bad";
    const error = new FakeElement("p", { class: "field-error", id: "f-lines-0-isbn13-error" });
    row.children.push(label, input, error);
    lines.children.push(row);

    let addButton: FakeElement | null = null;
    lines.after = (el: FakeElement) => { addButton = el; };
    const doc = {
      querySelector: (sel: string) => (sel === "[data-lines]" ? lines : null),
      querySelectorAll: () => [],
      createElement: (tag: string) => new FakeElement(tag),
    };
    new Function("document", "navigator", "addEventListener", ADMIN_JS)(doc, {}, () => {});
    expect(addButton).not.toBeNull();
    addButton!.listeners.get("click")!();

    const clonedInput = lines.children[1]!.querySelector("input")!;
    expect(clonedInput.getAttribute("id")).toBe("f-lines-1-isbn13");
    expect(clonedInput.getAttribute("aria-describedby")).toBe("f-lines-1-isbn13-hint");
    expect(clonedInput.getAttribute("aria-invalid")).toBeNull();
    expect(clonedInput.focused).toBe(true);
  });

  it("tax confirmation checkbox receives its id directly and links its validation error", () => {
    const page = setupPage(shell, setup(), "tax", {
      values: {},
      errors: { confirmed: "Check the sample tax amounts, then confirm they are right." },
    });
    expect(page).toContain('<a href="#f-confirmed">Check the sample tax amounts, then confirm they are right.</a>');
    expect(page).not.toContain('<div id="f-confirmed"');
    expect(page).toContain('name="confirmed" value="true" id="f-confirmed" required aria-invalid="true" aria-describedby="f-confirmed-error"');
    expect(page).toContain('<p class="field-error" id="f-confirmed-error">Check the sample tax amounts, then confirm they are right.</p>');
  });

  it("provider fieldsets link their validation errors and kept-credential hints", () => {
    const page = setupPage(
      shell,
      setup({
        credentials_available: false,
        providers: {
          payments: { kind: "cardco", settings: {}, has_credential: true },
          email: { kind: "mock", settings: {}, has_credential: false },
          shipping: { kind: "mock", settings: {}, has_credential: false },
        },
      }),
      "providers",
      {
        values: { "payments.kind": "cardco" },
        errors: {
          "payments.kind": "Choose a provider.",
          "payments.secret_key": "Enter the secret key.",
        },
      },
    );
    expect(page).toContain('<fieldset class="provider" id="f-payments-kind" tabindex="-1" aria-describedby="f-payments-kind-error f-payments-kind-hint f-payments-kind-refused-error" aria-invalid="true">');
    expect(page).toContain('<p class="field-error" id="f-payments-kind-error">Choose a provider.</p>');
    expect(page).toContain('<p class="hint" id="f-payments-kind-hint">The keys you saved for Card processor are kept while it stays selected.</p>');
    expect(page).toContain('<p class="field-error" id="f-payments-kind-refused-error">The keys saved for Card processor are no longer accepted. Choose the practice service instead.</p>');
  });

  it("setup suppliers fieldset links its selection error and error summary anchor", () => {
    const page = setupPage(shell, setup(), "suppliers", {
      values: {},
      errors: { partners: "Add at least one supplier." },
    });
    expect(page).toContain('<a href="#f-partners">Add at least one supplier.</a>');
    expect(page).toContain('<fieldset id="f-partners" tabindex="-1" aria-describedby="f-partners-hint f-partners-error" aria-invalid="true">');
    expect(page).toContain('<p class="hint" id="f-partners-hint">');
    expect(page).toContain('<p class="field-error" id="f-partners-error">Add at least one supplier.</p>');
  });

  it("setup supplier rows group repeated SAN and mode fields under their supplier name", () => {
    const page = setupPage(shell, setup(), "suppliers", noForm);
    expect(page).toContain('<strong id="f-partners-0-heading">Maple Book Distribution</strong>');
    expect(page).toContain('<div class="row" role="group" aria-labelledby="f-partners-0-heading">');
    expect(page).toContain('<strong id="f-partners-1-heading">A supplier not listed here</strong>');
    expect(page).toContain('<div class="row" role="group" aria-labelledby="f-partners-1-heading">');
  });

  it("setup publish back action renders as a button link", () => {
    const page = setupPage(shell, setup(), "publish", noForm);
    expect(page).toContain('<a class="button " href="/admin/setup/pins">Back</a>');
  });

  it("setup wizard and checklist links meet desktop and touch target sizes", () => {
    expect(ADMIN_CSS).toMatch(/\.checklist a,\s*\.wizard a:not\(\.button\)\s*\{[^}]*padding-block:/);
    expect(ADMIN_CSS).toMatch(/\.checklist a,\s*\.wizard a:not\(\.button\)[^{]*\{[^}]*min-block-size:\s*44px/);
  });

  it("staff table manage links use a dedicated class with desktop and touch target sizes", () => {
    const person: StaffMember = {
      id: "st1", name: "Robin Example", email: "robin@example.com", role: "associate", active: true,
      created_at: AT, updated_at: AT, last_sign_in_at: null, may_refund: true, may_approve: false,
    };
    const page = staffPage(shell, [person], { settings: { refunds: false, stored_value: false, drawer: false }, changes: [], without_pin: [] }, { tills: [], pins: true, pin_length: 6, lock_minutes: 30, any_pin: false, has_pin: [] }, noForm);
    expect(page).toContain('<a class="staff-manage" href="/admin/staff/st1">Manage<span class="sr"> Robin Example</span></a>');
    expect(ADMIN_CSS).toMatch(/\.staff-manage\s*\{[^}]*padding-block:/);
    expect(ADMIN_CSS).toMatch(/\.staff-manage[^{]*\{[^}]*min-block-size:\s*44px/);
  });

  it("staff approvals section provides a visible heading for recent approval changes", () => {
    const empty = staffPage(shell, [], { settings: { refunds: false, stored_value: false, drawer: false }, changes: [], without_pin: [] }, { tills: [], pins: true, pin_length: 6, lock_minutes: 30, any_pin: false, has_pin: [] }, noForm);
    const populated = staffPage(shell, [], { settings: { refunds: false, stored_value: false, drawer: false }, without_pin: [], changes: [{
      at: AT, actor_id: "st1", actor_name: "Alex Owner", subject_id: "st2", subject_name: "Robin Example",
      what: "may_approve", old_value: false, new_value: true,
    }] }, { tills: [], pins: true, pin_length: 6, lock_minutes: 30, any_pin: false, has_pin: [] }, noForm);
    expect(empty).toContain("<h3>Recent approval changes</h3><p>No changes yet.</p>");
    expect(populated).toContain('<h3>Recent approval changes</h3><div class="table-box"');
  });

  it("staff member approvals permissions are grouped in a fieldset with unique checkbox ids", () => {
    const person: StaffMember = {
      id: "st1", name: "Robin Example", email: "robin@example.com", role: "associate", active: true,
      created_at: AT, updated_at: AT, last_sign_in_at: null, may_refund: true, may_approve: false,
    };
    const page = staffMemberPage(shell, person, { tills: [], pins: true, pin_length: 6, lock_minutes: 30, any_pin: false, has_pin: [] }, noForm);
    expect(page).toContain('<fieldset><legend>Permissions</legend>');
    expect(page).toContain('name="may_refund" value="true" checked id="f-may_refund"');
    expect(page).toContain('name="may_approve" value="true" id="f-may_approve"');
  });

  it("staff member sign-in actions sit in block action wrappers for spacing", () => {
    const active: StaffMember = {
      id: "st1", name: "Robin Example", email: "robin@example.com", role: "associate", active: true,
      created_at: AT, updated_at: AT, last_sign_in_at: null, may_refund: true, may_approve: false,
    };
    const inactive: StaffMember = { ...active, active: false };
    const activePage = staffMemberPage(shell, active, { tills: [], pins: true, pin_length: 6, lock_minutes: 30, any_pin: false, has_pin: [] }, noForm);
    const inactivePage = staffMemberPage(shell, inactive, { tills: [], pins: true, pin_length: 6, lock_minutes: 30, any_pin: false, has_pin: [] }, noForm);
    expect(activePage).toContain('<div class="actions"><form method="post" action="/admin/staff/st1/reset-key"');
    expect(activePage).toContain('<div class="actions"><form method="post" action="/admin/staff/st1/deactivate"');
    expect(inactivePage).toContain('<div class="actions"><form method="post" action="/admin/staff/st1/activate"');
  });

  it("styles admin placeholders at full opacity, keeps focused main inset, and gives skip link a 44px target", () => {
    expect(ADMIN_CSS).toContain("::placeholder { color: var(--muted); opacity: 1; }");
    expect(ADMIN_CSS).toContain("main:focus-visible { outline-offset: -2px; }");
    expect(ADMIN_CSS).toMatch(/\.skip:focus\s*\{[^}]*min-block-size:\s*44px/);
  });

  it("preserves primary button hover contrast for both light and dark store brand accents", () => {
    expect(brandCss("#787878")).toContain("--brand-ink: black; --brand-hover-mix: white;");
    expect(brandCss("#2f5d50")).toContain("--brand-ink: white; --brand-hover-mix: black;");
    expect(ADMIN_CSS).toMatch(/button\.primary:hover,\s*\.button\.primary:hover\s*\{[^}]*var\(--brand-hover-mix\)[^}]*text-decoration:\s*underline/);
  });

  it("prevents Friday Reorder table column overlap on tablets and stacks narrow mobile order lines cleanly", () => {
    expect(ADMIN_CSS).toMatch(/\.reorder-supplier table\s*\{[^}]*table-layout:\s*fixed;\s*min-inline-size:\s*52rem/);
    expect(ADMIN_CSS).toMatch(/@media \(max-width: 28rem\)\s*\{[^}]*\.line \.basis\s*\{[^}]*grid-column:\s*span 4[^}]*\}[^}]*\.line \.price\s*\{[^}]*grid-column:\s*1 \/ -1/);
    expect(ADMIN_CSS).not.toMatch(/\.shortcuts a\s*\{[^}]*white-space:\s*nowrap/);
    expect(ADMIN_CSS).toMatch(/\.actions a:not\(\.button\),\s*\.pager a,\s*\.shortcuts a\s*\{[^}]*min-block-size:\s*44px/);
  });

  it("wraps online order customer and books cells for clean phone reflow and scopes repeated action buttons", () => {
    const sampleOrder = {
      id: "so1", reference: "NL-2001", status: "open" as const, locale: "en-CA" as const,
      created_at: AT, ready_at: null, closed_at: null, stock_short_at: null, overdue: false,
      customer: { name: "Pat Sample", email: "pat@example.com", phone: "555-0100" },
      lines: [{ isbn13: "9780000000019", title: "Small Harbours", quantity: 1, unit_price_cents: 2000, amount_cents: 2000, held_quantity: 1, short_quantity: 0, special_order: false }],
      tax_cents: 100, total_cents: 2100,
      emails: [
        { id: "e1", kind: "order_received" as const, recipient: "pat@example.com", locale: "en-CA" as const, status: "failed" as const, attempts: 1, error: "bounce", sent_at: null, updated_at: AT },
        { id: "e2", kind: "shop_new_order" as const, recipient: "shop@example.com", locale: "en-CA" as const, status: "failed" as const, attempts: 1, error: "bounce", sent_at: null, updated_at: AT },
      ],
    };
    const list = shopOrdersPage(shell, { next_cursor: null, items: [sampleOrder] }, { all: false });
    expect(list).toContain('<td data-label="Customer" class=""><div>Pat Sample<br>pat@example.com<br>555-0100</div></td>');
    expect(list).toContain('<td data-label="Books" class=""><div><div>1 × Small Harbours');
    expect(list).toContain('Ready for pickup<span class="sr"> NL-2001</span>');
    expect(list).toContain('Collected<span class="sr"> NL-2001</span>');
    expect(list).toContain('Cancel order<span class="sr"> NL-2001</span>');

    const detail = shopOrderDetailPage(shell, sampleOrder);
    expect(detail).toContain('Retry email<span class="sr"> (Order received (shopper))</span>');
    expect(detail).toContain('Dismiss<span class="sr"> (New online order (store))</span>');
  });

  it("gives repeated queue, file, books revision, and Friday Reorder controls distinct accessible names", () => {
    const ov = overviewPage(shell, overview({
      attention: [
        { kind: "order_exceptions", ref_id: "o1", title: "PO NL-1042", detail: "1 backordered", partner_name: "Maple", since: AT },
        { kind: "send_failed", ref_id: "x1", title: "Purchase order NL-1044", detail: "Timeout", partner_name: "Maple", since: AT },
      ],
    }));
    expect(ov).toContain('Open the order<span class="sr">: PO NL-1042</span>');
    expect(ov).toContain('Open the sent file<span class="sr">: Purchase order NL-1044</span>');

    const received = filePage(shell, file({
      transactions: [{ ...file().transactions[0]!, status: "held", st01: "855", reference: "NL-1042" }],
      obligations: [{ ...file().obligations[0]!, group_control: "7", status: "due" }],
    }), view());
    expect(received).toContain('Apply this document<span class="sr"> (Order reply (855) NL-1042)</span>');
    expect(received).toContain('Dismiss this document<span class="sr"> (Order reply (855) NL-1042)</span>');
    expect(received).toContain('Send receipt<span class="sr"> for group 7</span>');
    expect(received).toContain('Do not send one<span class="sr"> for group 7</span>');

    const books = booksPage(shell, {
      date: "2026-12-21", problem: null, webhook_url: "https://books.example.com/hook",
      day: {
        date: "2026-12-21", provisional: false, status: "filed", revision: 1, changed_since_filed: false, sale_count: 1,
        collected_orders: { count: 0, total_cents: 0 },
        revisions: [{ business_date: "2026-12-21", revision: 1, status: "filed", batch_id: "b1", payload_sha256: "ab".repeat(32), reason: "End of day", filed_at: AT, notice: { status: "failed", at: AT, error: "500" } }],
        batch: { payload_sha256: "ab".repeat(32), timezone: "America/Toronto", totals: { debits: "10.00", credits: "10.00", balanced: true }, lines: [] },
      },
    }, { command_id: "c1" }, noForm);
    expect(books).toContain('><span class="sr">Revision </span>1</a>');
    expect(books).toContain('Send notice again<span class="sr"> for revision 1</span>');

    const line = (isbn13: string, title: string, partner_id: string | null): ReorderLine => ({
      isbn13, title, publisher: "North Press", partner_id, partner_source: partner_id ? "last_ordered" : "none",
      gross_sold: 4, returned: 0, net_sold: 4, on_hand: 1, held: 0, free_to_sell: 1, on_order: 0,
      min_stock: 2, min_stock_by: null, suggested_qty: 2, order_qty: 2, skipped: false,
      unit_cost_cents: 1200, list_price_cents: 2000, draft_price_basis: "NT", draft_price_cents: 1200,
      reason: "Sold 4.", flags: [], draft_order_id: null,
    });
    const reorderView: ReorderView = {
      settings: { lookback_weeks: 4, cover_weeks: 4 },
      today: "2026-12-21",
      partners: [{ id: "p1", name: "Maple", environment: "production", status: "active", min_order_cents: null }],
      rules: [{ isbn13: "9780000000019", title: "Small Harbours", never_suggest: true, min_stock: null, partner_id: null, partner_name: null, updated_at: AT, updated_by_id: "st1", updated_by_name: "Alex" }],
      recent_runs: [],
      run: {
        id: "rr1", lookback_weeks: 4, cover_weeks: 4, as_of_date: "2026-12-21", window_start_date: "2026-11-23",
        history_start_date: "2026-01-01", history_days: 350, sales_count: 10, non_isbn_sold_count: 0,
        status: "open", created_at: AT, updated_at: AT, actor_id: "st1", actor_name: "Alex",
        total_active_titles: 2, total_skipped_titles: 0, total_copies: 4, known_cost_cents: 4800, unknown_cost_count: 0,
        suppliers: [{
          partner: { id: "p1", name: "Maple", environment: "production", status: "active", min_order_cents: null },
          lines: [line("9780000000019", "Small Harbours", "p1")],
          active_title_count: 1, skipped_title_count: 0, total_copies: 2, known_cost_cents: 2400, unknown_cost_count: 0, missing_price_count: 0,
          warnings: [{ kind: "bill_problem", label: "Bill problem", detail: "NL-100", href: "/admin/edi/orders/o1" }],
          draft: null,
        }],
        unassigned: [line("9780000000026", "Orphan Book", null)],
      },
    };
    const reorder = reorderPage(shell, reorderView, { command_id: "c1" });
    expect(reorder).toContain('<summary>Rule &amp; supplier<span class="sr"> for Small Harbours</span></summary>');
    expect(reorder).toContain('Save rule<span class="sr"> for Small Harbours</span>');
    expect(reorder).toContain('Clear minimum<span class="sr"> for Small Harbours</span>');
    expect(reorder).toContain('Never suggest<span class="sr"> Small Harbours</span>');
    expect(reorder).toContain('Skip this week<span class="sr"> Small Harbours</span>');
    expect(reorder).toContain('Set minimum<span class="sr"> for Maple</span>');
    expect(reorder).toContain('Open<span class="sr">: Bill problem</span>');
    expect(reorder).toContain('Save quantities<span class="sr"> for Maple</span>');
    expect(reorder).toContain('Assign<span class="sr"> supplier for Orphan Book</span>');
    expect(reorder).toContain('Clear<span class="sr"> rule for Small Harbours</span>');
  });

  it("copy button announces status in a live region and resets cloned selects when adding a line", async () => {
    class FakeEl {
      tagName: string;
      attrs = new Map<string, string>();
      dataset: Record<string, string> = {};
      children: FakeEl[] = [];
      className = "";
      textContent = "";
      value = "";
      selectedIndex = 0;
      hidden = true;
      focused = false;
      afterEl: FakeEl | null = null;
      listeners = new Map<string, () => Promise<void> | void>();
      constructor(tagName: string, attrs: Record<string, string> = {}) {
        this.tagName = tagName.toUpperCase();
        for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
      }
      getAttribute(k: string) { return this.attrs.get(k) ?? null; }
      setAttribute(k: string, v: string) { this.attrs.set(k, v); }
      removeAttribute(k: string) { this.attrs.delete(k); }
      addEventListener(type: string, fn: () => Promise<void> | void) { this.listeners.set(type, fn); }
      after(el: FakeEl) { this.afterEl = el; }
      append(el: FakeEl) { this.children.push(el); }
      focus() { this.focused = true; }
      get lastElementChild(): FakeEl | null { return this.children.at(-1) ?? null; }
      cloneNode(): FakeEl {
        const copy = new FakeEl(this.tagName, Object.fromEntries(this.attrs));
        copy.textContent = this.textContent;
        copy.value = this.value;
        copy.selectedIndex = this.selectedIndex;
        copy.children = this.children.map((c) => c.cloneNode());
        return copy;
      }
      querySelector(sel: string): FakeEl | null { return this.querySelectorAll(sel)[0] ?? null; }
      querySelectorAll(sel: string): FakeEl[] {
        const out: FakeEl[] = [];
        const visit = (node: FakeEl) => {
          for (const child of node.children) {
            if (sel === "input" && child.tagName === "INPUT") out.push(child);
            else if (sel === "select" && child.tagName === "SELECT") out.push(child);
            else if (sel.includes("[name]") && ["name", "id", "for", "aria-describedby"].some((a) => child.attrs.has(a))) out.push(child);
            visit(child);
          }
        };
        visit(this);
        return out;
      }
    }

    const copyBtn = new FakeEl("button");
    copyBtn.dataset = { copy: "raw-text" };
    const rawPre = new FakeEl("pre");
    rawPre.textContent = "ISA*00~";

    const lines = new FakeEl("div");
    const row = new FakeEl("div");
    const input = new FakeEl("input", { id: "f-lines-0-isbn13", name: "lines.0.isbn13" });
    const select = new FakeEl("select", { id: "f-lines-0-price_basis", name: "lines.0.price_basis" });
    select.selectedIndex = 1;
    row.children.push(input, select);
    lines.children.push(row);

    const doc = {
      querySelector: (sel: string) => (sel === "[data-lines]" ? lines : null),
      querySelectorAll: (sel: string) => (sel === "[data-copy]" ? [copyBtn] : []),
      getElementById: (id: string) => (id === "raw-text" ? rawPre : null),
      createElement: (tag: string) => new FakeEl(tag),
    };
    let copied = "";
    const nav = { clipboard: { writeText: async (text: string) => { copied = text; } } };
    new Function("document", "navigator", "addEventListener", ADMIN_JS)(doc, nav, () => {});

    expect(copyBtn.hidden).toBe(false);
    expect(copyBtn.afterEl?.getAttribute("role")).toBe("status");
    expect(copyBtn.afterEl?.className).toBe("sr");
    await copyBtn.listeners.get("click")!();
    expect(copied).toBe("ISA*00~");
    expect(copyBtn.textContent).toBe("Copied");
    expect(copyBtn.afterEl?.textContent).toBe("Copied to clipboard.");

    lines.afterEl!.listeners.get("click")!();
    const clonedSelect = lines.children[1]!.querySelector("select")!;
    expect(clonedSelect.selectedIndex).toBe(0);
  });
});
