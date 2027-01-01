import { describe, expect, it } from "vitest";
import {
  ADMIN_CSS,
  ADMIN_JS,
  backupsPage,
  booksPage,
  countPage,
  inspector,
  invoicesPage,
  orderFormPage,
  orderPage,
  outboundDetailPage,
  shopClosedPage,
  taxReviewPage,
} from "../src/index.ts";
import { AT, order, outbound, partner, shell, toCount, view } from "./fixtures.ts";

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
});
