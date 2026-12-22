import { render850, VirtualPartnerTransport } from "@endpaper/edi";
import { describe, expect, it } from "vitest";
import { applyImport, previewImport } from "../src/catalogue/import.ts";
import { getItem, putItem, putStock } from "../src/catalogue/items.ts";
import { migrate } from "../src/db/migrations.ts";
import { deleteSetting, writeSetting } from "../src/db/store.ts";
import { ingestFile } from "../src/edi/inbound.ts";
import { createPartner } from "../src/edi/partners.ts";
import { findBySscc, getShipment, listInvoices, listShipments } from "../src/edi/receiving.ts";
import { AppError } from "../src/errors.ts";
import { receiveCount, voidReceipt } from "../src/receiving.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const A = "9780000000019";
const B = "9780000000026";
const NOW = "2026-12-21T15:00:00.000Z";

/** A store with a sent order for one copy of A per PO, and the 856 and 810 that answer it. */
async function shipped(...pos: string[]): Promise<TestTenant> {
  const ctx = testTenant({ now: NOW });
  writeSetting(ctx, "setup.profile", { store_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012" });
  const partner = await createPartner(ctx, { name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: "manual" } });
  for (const [index, po] of pos.entries()) {
    const id = `po_${index}`;
    ctx.sql.run(
      `INSERT INTO orders (id, partner_id, po_number, order_date, currency, backorder, status, line_count, unit_count, created_at, updated_at)
       VALUES (?, ?, ?, '2026-12-21', 'CAD', 'O', 'sent', 1, 2, ?, ?)`, id, partner.id, po, NOW, NOW);
    ctx.sql.run("INSERT INTO order_lines (order_id, line_no, isbn13, description, qty, price_basis, unit_price_cents) VALUES (?, 1, ?, '', 2, 'SR', 2000)", id, A);
    const practice = new VirtualPartnerTransport({ now: () => new Date(NOW), lastSequence: index * 10 });
    await practice.put({ filename: "850.edi", payload: render850(
      { sender_id: "S1000012", receiver_id: "S2000024", isa13: index + 1, gs06: index + 1, usage: "T", date: "20261221", time: "1500", st02: "0001" },
      { po_number: po, order_date: "20261221", currency: "CAD", backorder: "O", bill_to_san: "1000012", ship_to_san: "1000012", vendor_san: "2000024",
        // B is not on the store's order, so it arrives as a book nobody asked for.
        lines: [{ isbn13: A, qty: 2, price_basis: "SR", unit_price_cents: 2000 }, { isbn13: B, qty: 1, price_basis: "SR", unit_price_cents: 2000 }] },
    ) });
    for (const object of await practice.list()) {
      if (object.document_type !== "856" && object.document_type !== "810") continue;
      await ingestFile(ctx, { bytes: await practice.get(object.id), filename: object.filename, source: "upload" });
    }
  }
  return ctx;
}

describe("receiving expectations", () => {
  it("shows the pack graph with each book, and which were not ordered", async () => {
    const ctx = await shipped("PO-1");
    const [summary] = listShipments(ctx).items;
    expect(summary).toMatchObject({ partner_name: "Maple Book Distribution", shipment_id: "SHIP-PO-1", ship_date: "2026-12-21", carton_count: 1, unit_count: 3 });
    const detail = getShipment(ctx, summary!.transaction_id);
    expect(detail.packs.map((p) => [p.kind, p.hl, p.parent_hl])).toEqual([
      ["shipment", 0, null], ["order", 1, 0], ["carton", 2, 1], ["item", 3, 2], ["item", 4, 2],
    ]);
    expect(detail.packs[3]!.items).toEqual([{ isbn13: A, po_number: "PO-1", quantity: 2, ordered: true }]);
    expect(detail.packs[4]!.items).toEqual([{ isbn13: B, po_number: "PO-1", quantity: 1, ordered: false }]);
  });

  it("finds a shipment from a scanned carton label, with or without the 00 prefix", async () => {
    const ctx = await shipped("PO-1");
    const sscc = getShipment(ctx, listShipments(ctx).items[0]!.transaction_id).packs[2]!.sscc!;
    expect(sscc).toMatch(/^\d{18}$/);
    expect(findBySscc(ctx, sscc)).toHaveLength(1);
    expect(findBySscc(ctx, `(00) ${sscc}`)).toHaveLength(1);
    expect(findBySscc(ctx, "000000000000000000")).toEqual([]);
  });

  it("pages shipments and invoices newest first", async () => {
    const ctx = await shipped("PO-1", "PO-2");
    const first = listShipments(ctx, { limit: 1 });
    expect(first.items[0]!.shipment_id).toBe("SHIP-PO-2");
    const next = listShipments(ctx, { limit: 1, cursor: first.next_cursor });
    expect(next.items[0]!.shipment_id).toBe("SHIP-PO-1");
    expect(next.next_cursor).toBeNull();
    const invoices = listInvoices(ctx, { limit: 1 });
    expect(invoices.items[0]).toMatchObject({ invoice_number: "INV-PO-2", po_numbers: ["PO-2"], match: "exceptions" });
    expect(listInvoices(ctx, { cursor: invoices.next_cursor }).items.map((i) => i.invoice_number)).toEqual(["INV-PO-1"]);
  });

  it("says when a shipment does not exist and refuses a bad page size", async () => {
    const ctx = testTenant();
    expect(() => getShipment(ctx, "tx_none")).toThrow(/not found/);
    expect(() => listShipments(ctx, { limit: 0 })).toThrow(/limit/);
  });
});

describe("cancelling a count made before the upgrade", () => {
  it("asks first when an import has set stock since, so copies do not come off twice", async () => {
    const ctx = testTenant({ now: NOW });
    ctx.sql.tx(() => {
      putItem(ctx.sql, A, {
        isbn13: A, sku: null, title: "A Quiet Harbour", contributors: null, publisher: null, format: null, product_type: null,
        price_cents: 1800, tax_class: "book", publication_date: null,
      });
      putStock(ctx.sql, { item: A, location: "floor", on_hand: 0, unit_cost_cents: 900 });
    });
    const { receipt } = receiveCount(ctx, { command_id: "count-1", lines: [{ isbn13: A, quantity: 200 }] });
    ctx.at("2026-12-21T16:00:00.000Z");
    const form = new FormData();
    form.set("inventory", new File([`isbn,on hand,location\n${A},20,floor\n`], "inventory.csv"));
    form.set("allow_existing_balances", "true");
    await applyImport(ctx, { plan_id: (await previewImport(ctx, form)).plan_id });
    // As a store on schema 6 has it when the import ran before its time was recorded.
    deleteSetting(ctx.sql, "stock.imported_at");
    ctx.sql.run("UPDATE schema_version SET version = 6 WHERE id = 1");

    migrate(ctx.sql);

    let refused: unknown;
    try { voidReceipt(ctx, receipt.id); } catch (error) { refused = error; }
    expect(refused).toBeInstanceOf(AppError);
    expect(refused).toMatchObject({ status: 409, code: "stock_imported" });
    expect(getItem(ctx.sql, A)?.on_hand).toBe(20);
    expect(voidReceipt(ctx, receipt.id, "keep").status).toBe("voided");
    expect(getItem(ctx.sql, A)?.on_hand).toBe(20);
  });
});
