import { describe, expect, it } from "vitest";
import {
  countPage, filePage, invoicesPage, openOrdersPage, orderFormPage, orderPage, outboundDetailPage, shipmentPage,
  type ExceptionCode, type OrderException, type OutboundStatus, type PartnerStatus,
} from "../src/index.ts";
import { poLabel } from "../src/format.ts";
import { as, AT, file, noForm, order, outbound, partner, shell, toCount, view } from "./fixtures.ts";

describe("poLabel", () => {
  it("keeps an existing PO prefix and adds one when missing", () => {
    expect(poLabel("PO-1001")).toBe("PO-1001");
    expect(poLabel("po 42")).toBe("po 42");
    expect(poLabel("NL-1042")).toBe("PO NL-1042");
    expect(poLabel("  NL-1042  ")).toBe("PO NL-1042");
  });
});

describe("orderPage and orderFormPage", () => {
  const billedOver = (message: string, isbn13: string | null = "9780000000019"): OrderException => ({
    code: "INVOICED_OVER_SHIPPED" as ExceptionCode,
    message,
    isbn13,
    transaction_id: "t3",
  });

  it("relabels INVOICED_OVER_SHIPPED against counted copies once counting has started", () => {
    const base = order({
      lines: [
        { ...order().lines[0]!, isbn13: "9780000000019", received: 2 },
        { ...order().lines[0]!, line_no: 2, isbn13: "9780000000026", received: 0 },
      ],
    });
    const over = orderPage(shell, { ...base, exceptions: [billedOver("Billed 6, counted 2.", "9780000000019")] });
    expect(over).toContain("Billed more than counted");
    expect(over).not.toContain("Billed more than shipped");

    const uncounted = orderPage(shell, { ...base, exceptions: [billedOver("Billed 2, counted 0.", "9780000000026")] });
    expect(uncounted).toContain("Billed, not counted yet");

    const messageHint = orderPage(shell, { ...base, exceptions: [billedOver("Billed 3, none have been counted.", null)] });
    expect(messageHint).toContain("Billed, not counted yet");

    const beforeCounting = orderPage(shell, { ...order(), exceptions: [billedOver("Billed 6, shipped 4.", "9780000000019")] });
    expect(beforeCounting).toContain("Billed more than shipped");

    const replacementOnly = orderPage(shell, {
      ...order({ lines: [{ ...order().lines[0]!, isbn13: "9780000000019", received: 0 }] }),
      exceptions: [billedOver("Line 1 (9780000000019): billed for 2 copies, but none have been counted yet.", "9780000000019")],
    });
    expect(replacementOnly).toContain("Billed, not counted yet");
    expect(replacementOnly).not.toContain("Billed more than shipped");
  });

  it("does not repeat the ISBN after an exception message that already contains it", () => {
    const withIsbn = orderPage(shell, order({
      exceptions: [{ code: "BACKORDERED", message: "1 copy of 9780000000019 is backordered.", isbn13: "9780000000019", transaction_id: "t1" }],
    }));
    expect(withIsbn).not.toContain("<code>9780000000019</code></p>");

    const withoutIsbn = orderPage(shell, order({
      exceptions: [{ code: "BACKORDERED", message: "1 copy is backordered.", isbn13: "9780000000019", transaction_id: "t1" }],
    }));
    expect(withoutIsbn).toContain("<code>9780000000019</code></p>");
  });

  it("shows the environment badge, counted column, and delivery controls on live orders only", () => {
    const live = orderPage(shell, order({ status: "shipping" }), { environment: "production" });
    expect(live).toContain('<span class="env production">Live</span>');
    expect(live).toContain('<th scope="col" class="num">Counted</th>');
    expect(live).toContain('href="/admin/receiving/r1"');
    expect(live).toContain("Count delivery");
    expect(live).toContain("Counts for this order");

    const liveComplete = orderPage(shell, order({ status: "complete" }), { environment: "production" });
    expect(liveComplete).not.toContain("Count delivery");
    expect(liveComplete).toContain("Counts for this order");

    const practice = orderPage(shell, order({ status: "shipping" }), { environment: "sandbox" });
    expect(practice).toContain('<span class="env sandbox">Practice</span>');
    expect(practice).not.toContain("Count delivery");
    expect(practice).not.toContain("Counts for this order");
  });

  it("links applied 856 documents in the paper trail to their box view only when a shipment exists", () => {
    const page = orderPage(shell, order({
      documents: [
        { transaction_id: "t-856", file_id: "f-856", st01: "856", reference: "SHP-1", status: "applied", received_at: AT, has_shipment: true },
        { transaction_id: "t-856-cancel", file_id: "f-856c", st01: "856", reference: "SHP-1", status: "applied", received_at: AT, has_shipment: false },
        { transaction_id: "t-856-held", file_id: "f-856h", st01: "856", reference: "SHP-2", status: "held", received_at: AT },
      ],
    }));
    expect(page).toContain('href="/admin/edi/shipments/t-856"');
    expect(page).toContain("See boxes");
    expect(page).not.toContain('href="/admin/edi/shipments/t-856-cancel"');
    expect(page).not.toContain('href="/admin/edi/shipments/t-856-held"');
  });

  it("uses plain backorder labels without raw EDI codes on the order form", () => {
    const page = orderFormPage(shell, { order: null, partners: [partner()], form: noForm });
    expect(page).toContain('<option value="O" selected>Backorder out-of-stock and upcoming titles</option>');
    expect(page).toContain('<option value="Y">Backorder if out of stock</option>');
    expect(page).toContain('<option value="B">Backorder upcoming titles only</option>');
    expect(page).toContain('<option value="N">Do not backorder</option>');
    expect(page).not.toContain("(O)");
    expect(page).not.toContain("(Y)");
    expect(page).not.toContain("(B)");
    expect(page).not.toContain("(N)");
  });
});

describe("outboundDetailPage", () => {
  it("links PO references when matching orders are provided and falls back to text otherwise", () => {
    const page = outboundDetailPage(
      shell,
      outbound({ references: ["NL-1042", "NL-9999"] }),
      view(),
      { orders: [{ id: "r1", po_number: "NL-1042" }] },
    );
    expect(page).toContain('<a href="/admin/edi/orders/r1">NL-1042</a>, NL-9999');
  });

  it("warns when a waiting or failed file belongs to a paused or unactivated supplier", () => {
    const show = (status: OutboundStatus, partner_status: PartnerStatus, role: "owner" | "manager" = "owner") =>
      outboundDetailPage(as(role), outbound({ status }), view(), { partner_status });

    const pausedOwner = show("queued", "paused", "owner");
    expect(pausedOwner).toContain("Supplier paused");
    expect(pausedOwner).toContain("Maple Book Distribution must be switched on before files can go out.");
    expect(pausedOwner).toContain('<a href="/admin/edi/partners/p1">Open supplier settings</a>');

    const setupManager = show("frozen", "setup", "manager");
    expect(setupManager).toContain("Supplier not switched on");
    expect(setupManager).toContain("Ask the owner to switch this supplier on.");
    expect(setupManager).not.toContain('href="/admin/edi/partners/p1"');

    expect(show("failed", "paused")).toContain("Supplier paused");
    expect(show("sent", "paused")).not.toContain("Supplier paused");
    expect(show("queued", "active")).not.toContain("must be switched on");
  });

  it("uses plain wording for the interchange and group control numbers", () => {
    const page = outboundDetailPage(shell, outbound(), view());
    expect(page).toContain("<dt>Interchange / group no. (ISA13 / GS06)</dt>");
  });
});

describe("filePage", () => {
  it("only prefixes hold_reason with Held when the transaction is held", () => {
    const f = file({
      transactions: [
        { ...file().transactions[0]!, id: "t-held", status: "held", hold_reason: "Needs checking." },
        { ...file().transactions[0]!, id: "t-sup", status: "superseded", hold_reason: "Already applied earlier." },
      ],
    });
    const page = filePage(shell, f, view());
    expect(page).toContain("<p><strong>Held:</strong> Needs checking.</p>");
    expect(page).toContain('<p class="muted">Already applied earlier.</p>');
    expect(page).not.toContain("<strong>Held:</strong> Already applied earlier.");
  });

  it("does not double the PO prefix on transaction references", () => {
    const f = file({
      transactions: [{ ...file().transactions[0]!, po_numbers: ["PO-1003", "NL-1042"] }],
    });
    const page = filePage(shell, f, view());
    expect(page).toContain(", for PO-1003, PO NL-1042");
    expect(page).not.toContain("PO PO-1003");
  });

  it("hides Apply this document for held transactions that cannot be applied", () => {
    const heldTx = (id: string, st01: string, hold_reason: string | null) => ({
      ...file().transactions[0]!, id, st01, status: "held" as const, hold_reason,
    });
    const cases: [string, string | null, boolean][] = [
      ["855", "Waiting for order match.", true],
      ["855", "This document arrived damaged.", false],
      ["810", "We cannot read this version.", false],
      ["810", "Credit memo. Record it by hand.", false],
      ["850", "Unsupported inbound document.", false],
    ];
    for (const [st01, reason, expectApply] of cases) {
      const page = filePage(shell, file({ transactions: [heldTx(`t-${st01}`, st01, reason)], obligations: [] }), view());
      expect(page.includes(`/admin/edi/transactions/t-${st01}/apply`), `${st01}: ${reason}`).toBe(expectApply);
      expect(page).toContain(`/admin/edi/transactions/t-${st01}/dismiss`);
    }
  });
});

describe("receiving, shipment, and invoice pages", () => {
  it("explains why practice orders do not appear on the open orders empty state", () => {
    const page = openOrdersPage(shell, { items: [], next_cursor: null });
    expect(page).toContain(
      "Live orders appear here once sent, whether or not the supplier sends a shipping notice. Practice orders are not listed because no real books arrive.",
    );
  });

  it("marks cancelled, replaced, and backordered lines and explains remaining replacement copies on countPage", () => {
    const o = toCount({
      outstanding: 9,
      lines: [
        { ...toCount().lines[0]!, cancelled: 1, substituted: 2, backordered: 3, expected: 0, outstanding: 5 },
        { ...toCount().lines[1]!, outstanding: 2 },
      ],
    });
    const page = countPage(shell, { order: o, command_id: "c1", form: noForm });
    expect(page).toContain("1 cancelled");
    expect(page).toContain("2 replaced");
    expect(page).toContain("3 backordered");
    expect(page).toContain(
      "Still to come includes 2 copies from a replacement edition. Count each replacement copy once: in its row in the table below if the book is already listed there, otherwise under “Books that are not on the order”.",
    );

    const arrived = countPage(shell, {
      order: toCount({
        outstanding: 1,
        lines: [
          { ...toCount().lines[0]!, backordered: 3, outstanding: 0 },
          { ...toCount().lines[1]!, backordered: 3, outstanding: 1 },
        ],
      }),
      command_id: "c2",
      form: noForm,
    });
    expect(arrived).toContain("1 backordered");
    expect(arrived).not.toContain("3 backordered");
  });

  it("does not call copies backordered once a shipping notice lists them", () => {
    const line = { ...toCount().lines[0]!, ordered: 5, expected: 5, received: 0, backordered: 2, outstanding: 5 };
    const page = countPage(shell, { order: toCount({ outstanding: 5, lines: [line] }), command_id: "c1", form: noForm });
    expect(page).not.toContain("backordered");
  });

  it("points to a replacement's own row, ordered or not, so its copies are not counted twice", () => {
    const [first] = toCount().lines;
    const page = countPage(shell, {
      order: toCount({
        outstanding: 2,
        lines: [
          { ...first!, ordered: 2, substituted: 2, expected: 0, received: 0, outstanding: 0 },
          { ...first!, isbn13: "9780000000026", ordered: 0, expected: 2, received: 0, outstanding: 0 },
        ],
      }),
      command_id: "c1",
      form: noForm,
    });
    expect(page).toContain("Count each replacement copy once: in its row in the table below");

    const ordered = countPage(shell, {
      order: toCount({
        outstanding: 3,
        lines: [
          { ...first!, ordered: 2, substituted: 2, expected: 0, received: 0, outstanding: 0 },
          { ...first!, isbn13: "9780000000026", ordered: 1, expected: 0, received: 0, outstanding: 1 },
        ],
      }),
      command_id: "c2",
      form: noForm,
    });
    expect(ordered).toContain("Count each replacement copy once: in its row in the table below");
  });

  it("shows titles and links formatted PO numbers in shipment pack trees", () => {
    const page = shipmentPage(shell, {
      transaction_id: "t2", partner_id: "p1", partner_name: "Maple", environment: "production", shipment_id: "SHP-1", ship_date: null,
      carton_count: 1, unit_count: 2, received_at: AT,
      packs: [{
        hl: 1, parent_hl: null, kind: "carton", sscc: "00012345678901234567",
        items: [
          { isbn13: "9780000000019", title: "Small Harbours", po_number: "PO-1001", order_id: "r1", quantity: 1, ordered: true },
          { isbn13: "9780000000026", title: null, po_number: "NL-1042", order_id: null, quantity: 1, ordered: true },
        ],
      }],
    });
    expect(page).toContain("<code>9780000000019</code> Small Harbours");
    expect(page).toContain('<a href="/admin/edi/orders/r1">PO-1001</a>');
    expect(page).toContain("PO NL-1042");
    expect(page).not.toContain("PO PO-1001");
  });

  it("links invoice numbers to their files and PO numbers to matching orders on invoicesPage", () => {
    const page = invoicesPage(shell, {
      next_cursor: null,
      items: [
        {
          transaction_id: "ti1", file_id: "fi1", partner_id: "p1", partner_name: "Maple", environment: "production",
          invoice_number: "INV-100", invoice_date: "2026-12-20", currency: "CAD", po_numbers: ["PO-1001", "PO-9999"],
          orders: [{ id: "r1", po_number: "PO-1001" }], total_cents: 5000, residual_cents: 0, match: "matched", received_at: AT,
        },
        {
          transaction_id: "ti2", partner_id: "p1", partner_name: "Maple", environment: "production",
          invoice_number: "INV-101", invoice_date: "2026-12-21", currency: "CAD", po_numbers: ["PO-1002"],
          total_cents: 2500, residual_cents: 0, match: "matched", received_at: AT,
        },
      ],
    });
    expect(page).toContain("From invoice files (810), checked against your orders, shipments and counts.");
    expect(page).toContain('<a href="/admin/edi/files/fi1">INV-100</a>');
    expect(page).toContain('<a href="/admin/edi/orders/r1">PO-1001</a>, PO-9999');
    expect(page).toContain(">INV-101</td>");
    expect(page).toContain(">PO-1002</td>");
  });
});
