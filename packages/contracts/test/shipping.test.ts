import { describe, expect, it } from "vitest";
import { ProviderError } from "../src/common.ts";
import {
  BookLabelRequest,
  Parcel,
  RateQuote,
  RateRequest,
  ShipmentLabel,
  ShippingAddress,
  ShippingProviderConfig,
  TrackingResult,
  VoidLabelResult,
  assertDeliverable,
  eligibleRates,
  isPoBoxAddress,
  jurisdictionForPostalCode,
  normalizeCanadianPostalCode,
  poBoxReason,
} from "../src/shipping.ts";

describe("normalizeCanadianPostalCode", () => {
  it.each([
    ["K1A 0B1", "K1A 0B1"],
    ["k1a0b1", "K1A 0B1"],
    [" k1a-0b1 ", "K1A 0B1"],
    ["K1A  0B1", "K1A 0B1"],
    ["K1a-0b1", "K1A 0B1"],
    ["V6B1A1", "V6B 1A1"],
  ])("normalizes %j to %j", (input, expected) => {
    expect(normalizeCanadianPostalCode(input)).toBe(expected);
  });

  it.each([
    "D1A 1A1",
    "F1A 1A1",
    "I1A 1A1",
    "O1A 1A1",
    "Q1A 1A1",
    "U1A 1A1",
    "W1A 1A1",
    "Z1A 1A1",
    "A1D 1A1",
    "A1F 1A1",
    "A1I 1A1",
    "A1O 1A1",
    "A1Q 1A1",
    "A1U 1A1",
    "A1A 1D1",
    "A1A 1F1",
    "A1A 1O1",
    "A1A 1Q1",
    "A1A 1U1",
    "K1A 0B",
    "K1A 0B12",
    "K1A 0B1X",
    "K11 0B1",
    "K1A 0BA",
    "12345",
    "",
  ])("rejects %j", (input) => {
    expect(normalizeCanadianPostalCode(input)).toBeNull();
  });
});

describe("jurisdictionForPostalCode", () => {
  it.each([
    ["A1C 5H7", "NL"],
    ["B3H 4R2", "NS"],
    ["C1A 1A1", "PE"],
    ["E1A 1A1", "NB"],
    ["G1R 4P5", "QC"],
    ["H2Y 1C6", "QC"],
    ["J3B 1A1", "QC"],
    ["K1A 0B1", "ON"],
    ["L5B 2C9", "ON"],
    ["M5V 3L9", "ON"],
    ["N2L 3G1", "ON"],
    ["P3A 1A1", "ON"],
    ["R3C 0V8", "MB"],
    ["S4P 3Y2", "SK"],
    ["T2P 2M5", "AB"],
    ["V6B 1A1", "BC"],
    ["Y1A 2C6", "YT"],
    ["X0A 1A1", "NU"],
    ["X0B 0A1", "NU"],
    ["X0C 0A1", "NU"],
    ["X1A 2C6", "NT"],
    ["X0E 0A1", "NT"],
    ["x0a-1a1", "NU"],
  ])("maps %j to %j", (postal, expected) => {
    expect(jurisdictionForPostalCode(postal)).toBe(expected);
  });

  it.each(["D1A 1A1", "12345", "K1A 0B", ""])("returns null for invalid %j", (postal) => {
    expect(jurisdictionForPostalCode(postal)).toBeNull();
  });
});

describe("ShippingAddress", () => {
  const base = {
    name: "Example Books",
    line1: "123 Main Street",
    city: "Ottawa",
    region: "ON",
    postal_code: "K1A 0B1",
    country: "CA",
  };

  it("normalizes a Canadian postal code and keeps optional fields", () => {
    const parsed = ShippingAddress.parse({
      ...base,
      company: "Example Books Ltd.",
      line2: "Unit 4",
      postal_code: " k1a-0b1 ",
      phone: "555-0100",
      email: "orders@example.com",
    });
    expect(parsed.postal_code).toBe("K1A 0B1");
    expect(parsed.region).toBe("ON");
    expect(parsed.company).toBe("Example Books Ltd.");
  });

  it("accepts a non-Canadian address without rewriting its postal code", () => {
    const parsed = ShippingAddress.parse({
      name: "Example Books",
      line1: "1 Example Plaza",
      city: "Buffalo",
      region: "NY",
      postal_code: "14201-1234",
      country: "US",
    });
    expect(parsed.postal_code).toBe("14201-1234");
  });

  it.each([
    ["bad region", { ...base, region: "ZZ" }],
    ["lower-case region", { ...base, region: "on" }],
    ["bad postal code", { ...base, postal_code: "D1A 1A1" }],
    ["non-Canadian postal", { ...base, postal_code: "12345" }],
    ["lower-case country", { ...base, country: "ca" }],
    ["extra field", { ...base, api_key: "secret" }],
  ])("rejects %s", (_label, input) => {
    expect(ShippingAddress.safeParse(input).success).toBe(false);
  });
});

describe("PO box detection", () => {
  const cases: Array<[string, ReturnType<typeof poBoxReason>]> = [
    // Positive forms in English and French.
    ["PO Box 12", "po_box"],
    ["P.O. Box 12", "po_box"],
    ["P O Box 12", "po_box"],
    ["P O Box", "po_box"],
    ["POBox 12", "po_box"],
    ["Post Office Box 9", "po_box"],
    ["Box 45", "po_box"],
    ["123 Main Street, Box 45", "po_box"],
    ["CP 123", "po_box"],
    ["C.P. 123", "po_box"],
    ["C P 123", "po_box"],
    ["Case postale 12", "po_box"],
    ["Casier postal 4", "po_box"],
    ["Boîte postale 7", "po_box"],
    ["Boite postale 7", "po_box"],
    ["B.P. 7", "po_box"],
    ["BP 7", "po_box"],
    ["RR 2", "rural_route"],
    ["R.R. #2", "rural_route"],
    ["RR#1", "rural_route"],
    ["Rural Route 3", "rural_route"],
    ["Route rurale 3", "rural_route"],
    ["General Delivery", "general_delivery"],
    ["Poste restante", "general_delivery"],
    ["GD Stn Main", "general_delivery"],
    ["PO Box 12 STN Main", "po_box"],
    ["STN Main Box 45", "po_box"],
    ["Succ Centre-ville, C.P. 123", "po_box"],
    ["Succ Centre-ville Box 45", "po_box"],
    ["123 Main Street\nPO Box 4", "po_box"],
    ["123 Main Street\nBox 4", "po_box"],

    // Negative forms in English and French.
    ["12 Boxwood Lane", null],
    ["45 Box Elder Rd", null],
    ["100 CPR Street", null],
    ["7 Cp Rail Road", null],
    ["22 BP Plaza", null],
    ["5 Post Office Road", null],
    ["300 Rural Road", null],
    ["14 Postale Ave", null],
    ["8 Carr 2 Street", null],
    ["Unit 5 Mailbox Plaza", null],
    ["1234 Highway 7 RR 2", null],
    ["1234 Highway 7\nRR 2", null],
    ["RR 2\n1234 Highway 7", null],
    ["STN Main", null],
    ["Succ Centre-ville", null],
    ["100 Rue C.P.R.", null],
    ["7 Chemin du CP Rail", null],
    ["300 Chemin Rural", null],
    ["14 Avenue Postale", null],
    ["22 Place BP", null],
    ["8 Rue Carr 2", null],
    ["5 Chemin du Bureau de Poste", null],
  ];

  it.each(cases)("poBoxReason(%j) is %j", (address, expected) => {
    expect(poBoxReason(address)).toBe(expected);
    expect(isPoBoxAddress(address)).toBe(expected !== null);
  });

  it("checks company, line1 and line2 for object addresses", () => {
    expect(poBoxReason({ line1: "Box 45", company: "Example Books" })).toBe("po_box");
    expect(poBoxReason({ line1: "1234 Highway 7", line2: "RR 2" })).toBeNull();
    expect(poBoxReason({ line1: "RR 2", company: "Example Books" })).toBe("rural_route");
    expect(poBoxReason({ line1: "1234 Highway 7", line2: "PO Box 4" })).toBe("po_box");
    expect(poBoxReason({ line1: "5 Main Street", line2: "General Delivery" })).toBe(
      "general_delivery",
    );
    expect(isPoBoxAddress({ line1: "12 Boxwood Lane" })).toBe(false);
  });
});

const addressInput = {
  name: "Example Books",
  line1: "123 Main Street",
  city: "Ottawa",
  region: "ON",
  postal_code: "K1A 0B1",
  country: "CA",
};

const poBoxAddress = ShippingAddress.parse({ ...addressInput, line1: "PO Box 12" });
const streetAddress = ShippingAddress.parse(addressInput);

const quote = (overrides: Partial<RateQuote> = {}): RateQuote =>
  RateQuote.parse({
    quote_id: "quote-1",
    carrier: "canada_post",
    service_code: "regular",
    service_name: "Regular Parcel",
    total_cents: 1499,
    currency: "CAD",
    delivers_to_po_box: true,
    ...overrides,
  });

describe("rate eligibility", () => {
  const poCapable = quote({ quote_id: "quote-po", delivers_to_po_box: true });
  const noPo = quote({ quote_id: "quote-no", delivers_to_po_box: false });

  it("drops non-PO-box quotes only when the destination is a PO box", () => {
    expect(eligibleRates([poCapable, noPo], poBoxAddress).map((q) => q.quote_id)).toEqual([
      "quote-po",
    ]);
    expect(eligibleRates([poCapable, noPo], streetAddress).map((q) => q.quote_id)).toEqual([
      "quote-po",
      "quote-no",
    ]);
    expect(eligibleRates([poCapable, noPo], "PO Box 12").map((q) => q.quote_id)).toEqual([
      "quote-po",
    ]);
  });

  it("throws unsupported from assertDeliverable for a non-deliverable quote", () => {
    let caught: unknown;
    try {
      assertDeliverable(noPo, poBoxAddress);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    const providerError = caught as ProviderError;
    expect(providerError.code).toBe("unsupported");
    expect(providerError.provider).toBe("canada_post");
    expect(providerError.message).toBe("carrier cannot deliver to a PO box");
    expect(() => assertDeliverable(poCapable, poBoxAddress)).not.toThrow();
    expect(() => assertDeliverable(noPo, streetAddress)).not.toThrow();
  });
});

describe("shipping schemas", () => {
  const parcel = { weight_grams: 500, length_mm: 200, width_mm: 150, height_mm: 50 };

  it("parses each shipping provider config variant", () => {
    expect(
      ShippingProviderConfig.parse({
        kind: "canada_post",
        username: "user",
        password: "secret",
        customer_number: "1234567",
        contract_id: "contract-1",
        environment: "sandbox",
      }),
    ).toEqual({
      kind: "canada_post",
      username: "user",
      password: "secret",
      customer_number: "1234567",
      contract_id: "contract-1",
      environment: "sandbox",
    });
    expect(
      ShippingProviderConfig.parse({
        kind: "freightcom",
        api_key: "key",
        environment: "production",
      }),
    ).toEqual({ kind: "freightcom", api_key: "key", environment: "production" });
    expect(
      ShippingProviderConfig.parse({
        kind: "clickship",
        api_key: "key",
        environment: "sandbox",
      }),
    ).toEqual({ kind: "clickship", api_key: "key", environment: "sandbox" });
    expect(ShippingProviderConfig.parse({ kind: "mock" })).toEqual({ kind: "mock" });
  });

  it.each([
    ["missing password", { kind: "canada_post", username: "u", customer_number: "1", environment: "sandbox" }],
    ["missing customer number", { kind: "canada_post", username: "u", password: "p", environment: "sandbox" }],
    ["bad environment", { kind: "freightcom", api_key: "k", environment: "test" }],
    ["missing api key", { kind: "clickship", environment: "sandbox" }],
    ["extra field", { kind: "mock", api_key: "secret" }],
    ["unknown kind", { kind: "other" }],
  ])("rejects shipping config with %s", (_label, input) => {
    expect(ShippingProviderConfig.safeParse(input).success).toBe(false);
  });

  it("defaults RateRequest currency to CAD and normalizes nested addresses", () => {
    const request = RateRequest.parse({
      from: addressInput,
      to: { ...addressInput, postal_code: "k1a0b1" },
      parcels: [parcel],
    });
    expect(request.currency).toBe("CAD");
    expect(request.to.postal_code).toBe("K1A 0B1");
    expect(request.parcels).toHaveLength(1);
  });

  it.each([
    ["empty parcels", { from: addressInput, to: addressInput, parcels: [] }],
    ["lower-case currency", { from: addressInput, to: addressInput, parcels: [parcel], currency: "cad" }],
    ["bad ship date", { from: addressInput, to: addressInput, parcels: [parcel], ship_date: "2026-02-30" }],
    ["unknown extra field", { from: addressInput, to: addressInput, parcels: [parcel], api_key: "secret" }],
  ])("rejects RateRequest with %s", (_label, input) => {
    expect(RateRequest.safeParse(input).success).toBe(false);
  });

  it("rejects invalid parcel dimensions and weights", () => {
    expect(Parcel.safeParse(parcel).success).toBe(true);
    expect(Parcel.safeParse({ ...parcel, weight_grams: 0 }).success).toBe(false);
    expect(Parcel.safeParse({ ...parcel, length_mm: 1.5 }).success).toBe(false);
    expect(Parcel.safeParse({ ...parcel, height_mm: -1 }).success).toBe(false);
    expect(Parcel.safeParse({ ...parcel, declared_value_cents: -1 }).success).toBe(false);
  });

  it("validates RateQuote fields", () => {
    const parsed = quote({
      base_cents: 1200,
      taxes_cents: 299,
      transit_days: 2,
      expires_at: "2026-06-01T12:00:00Z",
    });
    expect(parsed.total_cents).toBe(1499);
    expect(parsed.delivers_to_po_box).toBe(true);
    expect(RateQuote.safeParse({ ...parsed, transit_days: 0 }).success).toBe(false);
    expect(RateQuote.safeParse({ ...parsed, currency: "cad" }).success).toBe(false);
    expect(RateQuote.safeParse({ ...parsed, total_cents: 14.99 }).success).toBe(false);
  });

  it("validates BookLabelRequest and rejects credentials or unknown formats", () => {
    const request = {
      idempotency_key: "idem-1",
      quote_id: "quote-1",
      service_code: "regular",
      from: addressInput,
      to: addressInput,
      parcels: [parcel],
      reference: "ORDER-1001",
      label_format: "pdf",
    };
    expect(BookLabelRequest.parse(request).label_format).toBe("pdf");
    expect(BookLabelRequest.safeParse({ ...request, label_format: "zpl" }).success).toBe(true);
    expect(BookLabelRequest.safeParse({ ...request, label_format: "png" }).success).toBe(false);
    expect(BookLabelRequest.safeParse({ ...request, api_key: "secret" }).success).toBe(false);
  });

  it("validates ShipmentLabel, VoidLabelResult and TrackingResult", () => {
    expect(
      ShipmentLabel.parse({
        shipment_id: "ship-1",
        tracking_number: "TRACK-1",
        label: { content_type: "application/pdf", content_base64: "JVBERi0=" },
        total_cents: 1499,
        currency: "CAD",
      }).label.content_type,
    ).toBe("application/pdf");
    for (const status of ["voided", "pending", "refused"] as const) {
      expect(VoidLabelResult.parse({ status }).status).toBe(status);
    }
    expect(VoidLabelResult.safeParse({ status: "cancelled" }).success).toBe(false);
    expect(VoidLabelResult.parse({ status: "refused", message: "already shipped" }).message).toBe(
      "already shipped",
    );

    expect(
      TrackingResult.parse({
        tracking_number: "TRACK-1",
        status: "in_transit",
        events: [
          {
            occurred_at: "2026-06-01T12:00:00Z",
            description: "Accepted at facility",
            location: "Ottawa, ON",
          },
        ],
      }).status,
    ).toBe("in_transit");
    expect(
      TrackingResult.safeParse({ tracking_number: "T", status: "lost", events: [] }).success,
    ).toBe(false);
    expect(
      TrackingResult.safeParse({
        tracking_number: "T",
        status: "unknown",
        events: [{ occurred_at: "not-a-date", description: "Bad event" }],
      }).success,
    ).toBe(false);
  });
});
