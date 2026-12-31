import { describe, expect, it } from "vitest";
import { ShippingAddress, eligibleRates, normalizeCanadianPostalCode, poBoxReason } from "../src/shipping.ts";
import type { PoBoxAddressInput, PoBoxReason, RateQuote } from "../src/shipping.ts";

const addresses: [string | PoBoxAddressInput, PoBoxReason | null][] = [
  ["PO Box 12 Main St", "po_box"],
  ["Post Office Box 9 Main St", "po_box"],
  ["Postal Box 45 Main St", "po_box"],
  ["Case postale 9 Montreal", "po_box"],
  ["Casier postal 4", "po_box"],
  ["Boîte postale 7", "po_box"],
  ["POB 123", "po_box"],
  ["CP 100 Ave", "po_box"],
  ["45 CP 123", "po_box"],
  ["Box 45 Main St", "po_box"],
  ["123 Main Street Box 45", "po_box"],
  ["Station A Box 45 Downtown", "po_box"],
  ["General Delivery", "general_delivery"],
  ["Poste restante", "general_delivery"],
  ["GD", "general_delivery"],
  ["GD Stn Main", "general_delivery"],
  ["Rural Route 3", "rural_route"],
  ["1234 Highway 7 RR 2", null],
  ["45 CP 100 Ave", null],
  ["12 Boxwood Lane", null],
  [{ company: "CP24", line1: "299 Queen St W" }, null],
  [{ company: "PO Box 45", line1: "123 Main St" }, "po_box"],
];

const address = {
  name: "Alex Reader",
  line1: "123 Main Street",
  city: "Ottawa",
  region: "ON",
  postal_code: " k1a-0b1 ",
  country: "CA",
};

describe("shipping addresses", () => {
  it.each(addresses)("classifies %j as %s", (input, reason) => {
    expect(poBoxReason(input)).toBe(reason);
  });

  it("drops courier-only quotes for a PO box destination", () => {
    const quotes = [
      { quote_id: "post", delivers_to_po_box: true },
      { quote_id: "courier", delivers_to_po_box: false },
    ] as RateQuote[];
    const ids = (to: string) => eligibleRates(quotes, to).map((quote) => quote.quote_id);
    expect(ids("PO Box 12")).toEqual(["post"]);
    expect(ids("123 Main Street")).toEqual(["post", "courier"]);
  });

  it("normalises a Canadian postal code and refuses a bad one", () => {
    expect(ShippingAddress.parse(address).postal_code).toBe("K1A 0B1");
    expect(ShippingAddress.safeParse({ ...address, postal_code: "D1A 1A1" }).success).toBe(false);
    expect(normalizeCanadianPostalCode("K1A 0B12")).toBeNull();
  });
});
