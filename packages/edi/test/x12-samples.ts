import { render850, VirtualPartnerTransport } from "../src/index.ts";

export type SampleType = "850" | "855" | "856" | "810" | "997";

export const bytes = (text: string) => new TextEncoder().encode(text);

/** An 850 and the four documents the virtual partner answers it with. */
export async function sampleFiles(): Promise<Record<SampleType, string>> {
  const partner = new VirtualPartnerTransport({ backorderByIsbn: { "9780000000026": 1 }, now: () => new Date("2026-10-15T14:30:00Z") });
  const order = render850(
    { sender_id: "S1000012", receiver_id: "S2000024", isa13: 1, gs06: 1, usage: "T", date: "20261015", time: "1430", st02: "0001" },
    {
      po_number: "PO-2026-1001", order_date: "20261015", currency: "CAD", backorder: "O",
      bill_to_san: "1000012", ship_to_san: "1000012", vendor_san: "2000024",
      lines: [
        { isbn13: "9780000000019", qty: 4, price_basis: "SR", unit_price_cents: 2500 },
        { isbn13: "9780000000026", qty: 3, price_basis: "SR", unit_price_cents: 3250 },
      ],
    },
  );
  await partner.put({ filename: "order.edi", payload: bytes(order) });
  const files: Partial<Record<SampleType, string>> = { "850": order };
  for (const item of await partner.list())
    files[item.document_type as SampleType] = new TextDecoder().decode(await partner.get(item.id));
  return files as Record<SampleType, string>;
}
