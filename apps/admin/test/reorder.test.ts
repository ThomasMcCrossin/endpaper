import { describe, expect, it } from "vitest";
import { reorderPage, type ReorderLine, type ReorderSupplierGroup, type ReorderView } from "../src/index.ts";
import { as, AT, shell } from "./fixtures.ts";

function makeLine(over: Partial<ReorderLine> = {}): ReorderLine {
  return {
    isbn13: "9780000000019",
    title: "Small Harbours",
    publisher: "Atlantic House",
    partner_id: "p1",
    partner_source: "last_ordered",
    gross_sold: 6,
    returned: 0,
    net_sold: 6,
    on_hand: 1,
    held: 0,
    free_to_sell: 1,
    on_order: 0,
    min_stock: null,
    min_stock_by: null,
    suggested_qty: 2,
    order_qty: 2,
    skipped: false,
    unit_cost_cents: 1450,
    list_price_cents: 2495,
    draft_price_basis: "NT",
    draft_price_cents: 1450,
    reason: "Sold 6 in 8 weeks. 1 on the shelf, 0 on the way.",
    flags: [],
    draft_order_id: null,
    ...over,
  };
}

function makeView(over: Partial<ReorderView> = {}): ReorderView {
  const supplier: ReorderSupplierGroup = {
    partner: { id: "p1", name: "Maple Book Distribution", environment: "production", status: "active", min_order_cents: 15000 },
    lines: [makeLine()],
    active_title_count: 1,
    skipped_title_count: 0,
    total_copies: 2,
    known_cost_cents: 2900,
    unknown_cost_count: 0,
    missing_price_count: 0,
    warnings: [],
    draft: null,
  };
  return {
    settings: { lookback_weeks: 8, cover_weeks: 4 },
    today: "2026-12-27",
    run: {
      id: "rr1",
      lookback_weeks: 8,
      cover_weeks: 4,
      as_of_date: "2026-12-27",
      window_start_date: "2026-11-02",
      history_start_date: "2026-06-01",
      history_days: 210,
      sales_count: 42,
      non_isbn_sold_count: 0,
      status: "open",
      created_at: AT,
      updated_at: AT,
      actor_id: "st1",
      actor_name: "Alex",
      suppliers: [supplier],
      unassigned: [],
      total_active_titles: 1,
      total_skipped_titles: 0,
      total_copies: 2,
      known_cost_cents: 2900,
      unknown_cost_count: 0,
    },
    partners: [supplier.partner],
    rules: [],
    recent_runs: [],
    ...over,
  };
}

describe("Friday Reorder admin screen", () => {
  it("shows plain-words reasons, warnings with links, cost-not-known, minimum order, unassigned books, rules, and escapes hostile text", () => {
    const view = makeView({
      run: {
        ...makeView().run,
        suppliers: [{
          partner: { id: "p1", name: "Maple <Books>", environment: "production", status: "active", min_order_cents: 15000 },
          lines: [
            makeLine({
              title: "Harbour <script>alert(1)</script> Tales",
              unit_cost_cents: null,
              list_price_cents: 2495,
              draft_price_basis: "SR",
              draft_price_cents: 2495,
              flags: [
                { kind: "stock_never_counted", message: "Stock never counted" },
                { kind: "bulk_sale", message: "One sale was 5 of 6 copies" },
              ],
            }),
          ],
          active_title_count: 1,
          skipped_title_count: 0,
          total_copies: 2,
          known_cost_cents: 0,
          unknown_cost_count: 1,
          missing_price_count: 0,
          warnings: [
            { kind: "bill_problem", label: "Bill problem", detail: "NL-100: billed more than counted", href: "/admin/edi/orders/o1" },
            { kind: "cancelled_copies", label: "Cancelled copies", detail: "NL-101: 2 supplier-cancelled copies not yet closed", href: "/admin/edi/orders/o2#close-short" },
          ],
          draft: null,
        }],
        unassigned: [makeLine({ isbn13: "9780000000026", title: "Orphan Book", partner_id: null, partner_source: "none" })],
        total_active_titles: 2,
        total_copies: 4,
        known_cost_cents: 0,
        unknown_cost_count: 1,
      },
      rules: [{
        isbn13: "9780000000033",
        title: "No Reorder Title",
        never_suggest: true,
        min_stock: null,
        partner_id: null,
        partner_name: null,
        updated_at: AT,
        updated_by_id: "st1",
        updated_by_name: "Sam <Clerk>",
      }],
    });

    const html = reorderPage(as("associate"), view, { command_id: "cmd-1" });
    expect(html).toContain("Friday Reorder");
    expect(html).toContain("Sold 6 in 8 weeks. 1 on the shelf, 0 on the way.");
    expect(html).toContain("Stock never counted");
    expect(html).toContain("One sale was 5 of 6 copies");
    expect(html).toContain("Cost not known");
    expect(html).toContain("Minimum $150.00");
    expect(html).toContain("/admin/edi/orders/o1");
    expect(html).toContain("/admin/edi/orders/o2#close-short");
    expect(html).toContain("No supplier yet (1)");
    expect(html).toContain("distributor catalogue feed");
    expect(html).toContain("Standing title rules (1)");
    expect(html).toContain("Never suggest");
    expect(html).toContain("Make draft order for Maple &lt;Books&gt;");
    // XSS escaped.
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("Harbour &lt;script&gt;alert(1)&lt;/script&gt; Tales");
    expect(html).toContain("Sam &lt;Clerk&gt;");
    // Never nest <form> inside <form>.
    let depth = 0;
    for (const m of html.matchAll(/<(\/?)form\b/gi)) {
      depth += m[1] ? -1 : 1;
      expect(depth).toBeLessThanOrEqual(1);
    }
    expect(depth).toBe(0);
  });

  it("renders cleanly for a brand new shop with no history and no suggestions", () => {
    const base = makeView();
    const empty: ReorderView = {
      ...base,
      run: {
        ...base.run,
        id: null,
        status: "preview",
        history_start_date: null,
        history_days: 0,
        sales_count: 0,
        suppliers: [],
        unassigned: [],
        total_active_titles: 0,
        total_skipped_titles: 0,
        total_copies: 0,
        known_cost_cents: 0,
        unknown_cost_count: 0,
      },
    };
    const html = reorderPage(shell, empty, { command_id: "cmd-empty" });
    expect(html).toContain("Not enough sales history yet.");
    expect(html).toContain("Nothing needs reordering right now.");
  });

  it("renders worst-case 400 suggested titles with very long titles and supplier names cleanly", () => {
    const longSupplier = "Very Long Atlantic Maritime & Northern Canadian Independent Book Distribution Cooperative Incorporated";
    const lines = Array.from({ length: 400 }, (_, i) => {
      const isbn = `978000000${String(1000 + i).slice(-4)}`;
      return makeLine({
        isbn13: isbn,
        title: `Title ${i + 1}: An Unusually Long Literary Monograph on Coastal Architecture and Maritime Cartography in Eastern Canada Volume ${i + 1}`,
        unit_cost_cents: i % 3 === 0 ? null : 1450,
      });
    });
    const base = makeView();
    const big: ReorderView = {
      ...base,
      partners: [{ id: "p1", name: longSupplier, environment: "production", status: "active", min_order_cents: null }],
      run: {
        ...base.run,
        suppliers: [{
          partner: { id: "p1", name: longSupplier, environment: "production", status: "active", min_order_cents: null },
          lines,
          active_title_count: 400,
          skipped_title_count: 0,
          total_copies: 800,
          known_cost_cents: 266 * 2900,
          unknown_cost_count: 134,
          missing_price_count: 0,
          warnings: [],
          draft: null,
        }],
        total_active_titles: 400,
        total_copies: 800,
        known_cost_cents: 266 * 2900,
        unknown_cost_count: 134,
      },
    };
    const html = reorderPage(shell, big, { command_id: "cmd-400" });
    expect(html).toContain(longSupplier.replace("&", "&amp;"));
    expect(html).toContain("Title 400:");
    expect(html).toContain("400 titles");
    expect(html).toContain("800 copies");
  });
});
