import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import * as sale from "../../src/sale.ts";
import { openStore, type PosStore, type StoreOptions } from "../../src/store.ts";
import { syntheticCatalogue } from "./catalogue.ts";

export async function newTill(options: StoreOptions = {}) {
  const factory = options.factory ?? new IDBFactory();
  const store = await openStore({ ...options, factory });
  await store.replaceCatalogue(syntheticCatalogue());
  return { factory, store };
}

export const item = (cents: number, tax_class: sale.LineInput["tax_class"] = "standard"): sale.LineInput => ({
  sku: null,
  isbn: null,
  barcode: null,
  title: `Item at ${cents}`,
  unit_cents: cents,
  tax_class,
});

/** Rings up one item, pays exact cash and completes. */
export async function ring(store: PosStore, cents = 1000) {
  const { rev } = await store.updateCart((cart) => {
    const added = sale.addItem(cart, item(cents));
    const total = sale.cartTotals(added, "ON", "2026-01-15").total_cents;
    return sale.addCashTender(added, sale.quickCashAmounts(total)[0]!);
  });
  const result = await store.completeSale({ rev, sale_id: crypto.randomUUID(), sold_at: new Date("2026-01-15T17:00:00Z") });
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.sale;
}
