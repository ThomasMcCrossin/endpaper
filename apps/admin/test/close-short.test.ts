import { describe, expect, it } from "vitest";
import { countPage, openOrdersPage, orderPage, ordersPage } from "../src/index.ts";
import { as, AT, noForm, order, partner, shell, toCount } from "./fixtures.ts";

describe("close-short admin screens", () => {
  it("shows the plain warning, one-step supplier-cancelled offer, close form, reopen control, and closure record on orderPage", () => {
    const o = order({
      status: "acknowledged",
      closed_units: 1,
      supplier_cancelled_open: 2,
      lines: [
        {
          line_no: 1, isbn13: "9780000000019", description: "Small Harbours", price_basis: "SR", unit_price_cents: 2499,
          ordered: 6, acknowledged: 3, backordered: 0, cancelled: 3, substituted: 0, shipped: 3, invoiced: 3,
          received: 3, closed: 1, closed_received: 0, outstanding: 2,
        },
      ],
      exceptions: [{ code: "INVOICED_CLOSED", message: "Line 1 (9780000000019): billed for 4 copies, including 1 closed copy that was never received.", isbn13: "9780000000019", transaction_id: "t2" }],
      closures: [{
        id: "cl1", command_id: "cmd1", order_id: "r1", kind: "close", reason: "out_of_print",
        note: "<script>alert(1)</script>", unit_count: 1, lines: [{ isbn13: "9780000000019", quantity: 1 }],
        created_at: AT, actor_id: "st1", actor_name: "Alex <Clerk>",
      }],
    });

    const page = orderPage(as("associate"), o, { environment: "production" });
    expect(page).toContain("Closing copies here does not tell the supplier, and Endpaper sends nothing.");
    expect(page).toContain("Close 2 copies cancelled by supplier");
    expect(page).toContain('name="mode" value="supplier_cancelled"');
    expect(page).toContain("Billed for closed copies");
    expect(page).toContain("<h2>Closed copies</h2>");
    expect(page).not.toContain("Close-short record");
    expect(page).toContain('<select id="f-close-reason" name="reason" required><option value="">Choose a reason</option>');
    expect(page).toContain('<form method="post" action="/admin/edi/orders/r1/close" class="actions">');
    expect(page).toContain("Out of print");
    expect(page).toContain("Undo a close (reopen closed copies)");
    expect(page).toContain("/admin/edi/orders/r1/reopen-short");
    // Hostile strings escaped.
    expect(page).not.toContain("<script>alert(1)</script>");
    expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(page).toContain("Alex &lt;Clerk&gt;");
  });

  it("shows closed-short status, late delivery link, and closed-arrived badge on closed orders", () => {
    const o = order({
      status: "closed",
      closed_units: 3,
      lines: [
        {
          line_no: 1, isbn13: "9780000000019", description: "Small Harbours", price_basis: "SR", unit_price_cents: 2499,
          ordered: 10, acknowledged: 7, backordered: 0, cancelled: 0, substituted: 0, shipped: 7, invoiced: 7,
          received: 9, closed: 3, closed_received: 2, outstanding: 0,
        },
      ],
      exceptions: [],
    });

    const livePage = orderPage(as("associate"), o, { environment: "production" });
    expect(livePage).toContain("Closed short");
    expect(livePage).toContain("Count late delivery");
    expect(livePage).toContain("2 closed arrived");
    expect(livePage).toContain("3 copies (2 copies arrived anyway)");

    const practicePage = orderPage(as("associate"), o, { environment: "sandbox" });
    expect(practicePage).not.toContain("Count late delivery");

    const list = ordersPage(shell, { items: [o], next_cursor: null }, { status: "closed" }, [partner()]);
    expect(list).toContain('<option value="closed" selected>Closed short</option>');
  });

  it("shows closed copies and one-step supplier-cancelled offer on receiving pages", () => {
    const o = toCount({
      closed: 2,
      supplier_cancelled_open: 1,
      lines: [
        {
          isbn13: "9780000000019", title: "Small Harbours", ordered: 6, acknowledged: 4, cancelled: 3,
          expected: 4, received: 1, closed: 2, closed_received: 0, outstanding: 3, in_catalogue: true, price_cents: 2499,
        },
      ],
    });

    const openList = openOrdersPage(shell, { items: [o], next_cursor: null });
    expect(openList).toContain("2 copies closed");

    const count = countPage(as("associate"), { order: o, command_id: "c1", form: noForm });
    expect(count).toContain("2 closed");
    expect(count).toContain("1 cancelled");
    expect(count).toContain("Close 1 copy cancelled by supplier");
    expect(count).toContain("Close short");

    const closedCount = countPage(as("associate"), { order: toCount({ status: "closed", closed: 3, outstanding: 0 }), command_id: "c2", form: noForm });
    expect(closedCount).toContain("This order is closed short. If closed copies turned up anyway, enter them below to add them to stock.");
  });
});
