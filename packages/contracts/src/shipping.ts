// Shipping providers: addresses, rates, labels, tracking, and PO-box rules.
import { z } from "zod";
import {
  Base64,
  CanadianJurisdiction,
  CurrencyCode,
  Identifier,
  IsoDate,
  IsoTimestamp,
  NonNegativeCents,
  ProviderError,
} from "./common.ts";

export const SHIPPING_PROVIDER_KINDS = ["canada_post", "freightcom", "clickship", "mock"] as const;
export const ShippingProviderKind = z.enum(SHIPPING_PROVIDER_KINDS);
export type ShippingProviderKind = z.infer<typeof ShippingProviderKind>;

export const SHIPPING_ENVIRONMENTS = ["sandbox", "production"] as const;
export const ShippingEnvironment = z.enum(SHIPPING_ENVIRONMENTS);
export type ShippingEnvironment = z.infer<typeof ShippingEnvironment>;

export const SHIPMENT_LABEL_FORMATS = ["pdf", "zpl"] as const;
export const ShipmentLabelFormat = z.enum(SHIPMENT_LABEL_FORMATS);
export type ShipmentLabelFormat = z.infer<typeof ShipmentLabelFormat>;

// Credentials live only in the adapter config, never in requests or results.
export const CanadaPostProviderConfig = z.strictObject({
  kind: z.literal("canada_post"),
  username: z.string().min(1),
  password: z.string().min(1),
  customer_number: Identifier,
  contract_id: Identifier.optional(),
  environment: ShippingEnvironment,
});
export const FreightcomProviderConfig = z.strictObject({
  kind: z.literal("freightcom"),
  api_key: z.string().min(1),
  environment: ShippingEnvironment,
});
export const ClickshipProviderConfig = z.strictObject({
  kind: z.literal("clickship"),
  api_key: z.string().min(1),
  environment: ShippingEnvironment,
});
export const MockShippingProviderConfig = z.strictObject({
  kind: z.literal("mock"),
});
export const ShippingProviderConfig = z.discriminatedUnion("kind", [
  CanadaPostProviderConfig,
  FreightcomProviderConfig,
  ClickshipProviderConfig,
  MockShippingProviderConfig,
]);
export type ShippingProviderConfig = z.infer<typeof ShippingProviderConfig>;

const CANADIAN_FIRST_LETTERS = "ABCEGHJKLMNPRSTVXY";
const CANADIAN_OTHER_LETTERS = "ABCEGHJKLMNPRSTVWXYZ";
const CANADIAN_POSTAL_PATTERN = new RegExp(
  `^[${CANADIAN_FIRST_LETTERS}][0-9][${CANADIAN_OTHER_LETTERS}][0-9][${CANADIAN_OTHER_LETTERS}][0-9]$`,
);

/** Returns the canonical "A1A 1A1" form, or null when the value is not a valid Canadian postal code. */
export function normalizeCanadianPostalCode(input: string): string | null {
  const compact = input.trim().toUpperCase().replace(/[\s-]+/g, "");
  if (compact.length !== 6 || !CANADIAN_POSTAL_PATTERN.test(compact)) return null;
  return `${compact.slice(0, 3)} ${compact.slice(3)}`;
}

export function jurisdictionForPostalCode(postal: string): CanadianJurisdiction | null {
  const normalized = normalizeCanadianPostalCode(postal);
  if (normalized === null) return null;
  const first = normalized[0]!;
  if (first === "A") return "NL";
  if (first === "B") return "NS";
  if (first === "C") return "PE";
  if (first === "E") return "NB";
  if (first === "G" || first === "H" || first === "J") return "QC";
  if (first === "K" || first === "L" || first === "M" || first === "N" || first === "P") return "ON";
  if (first === "R") return "MB";
  if (first === "S") return "SK";
  if (first === "T") return "AB";
  if (first === "V") return "BC";
  if (first === "Y") return "YT";
  if (first === "X") {
    const fsa = normalized.slice(0, 3);
    return fsa === "X0A" || fsa === "X0B" || fsa === "X0C" ? "NU" : "NT";
  }
  return null;
}

export type PoBoxReason = "po_box" | "rural_route" | "general_delivery";

export interface PoBoxAddressInput {
  line1: string;
  line2?: string | undefined;
  company?: string | undefined;
}

const foldText = (value: string): string =>
  value
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();

// Commas are kept because a bare "Box 45" is only a PO box at a line start or after a comma.
const normalizeAddressLine = (value: string): string =>
  foldText(value)
    .replace(/,/g, " , ")
    .replace(/[^a-z0-9,\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// Unmistakable wording, honoured wherever it appears, including the company line.
const EXPLICIT_PO_BOX: readonly RegExp[] = [
  /(?<![a-z0-9])p\s*o\s*(?:box|bag|drawer)(?![a-z])/,
  /(?<![a-z0-9])post\s+office\s+box(?![a-z])/,
  /(?<![a-z0-9])post(?:al)?\s+box\s*(?:no?\s*)?\d+/,
  /(?<![a-z0-9])case\s+postale(?![a-z])/,
  /(?<![a-z0-9])casier\s+postal(?![a-z])/,
  /(?<![a-z0-9])boite\s+postale(?![a-z])/,
];
const BOX_NUMBER = "(?:box|boite|case|drawer)\\s*(?:no?\\s*)?\\d+";
const CP_NUMBER = "(?<![a-z0-9])[cb]\\s*p\\s*(?:no?\\s*)?\\d+";
const STREET_TYPE = "(?:st|street|av|ave|avenue|rd|road|dr|drive|blvd|boul|way|lane|cres|court|hwy)";
// Short forms that need a number, and that a business name can resemble ("CP24", "Box 45 Publishing").
const SHORT_PO_BOX: readonly RegExp[] = [
  /(?<![a-z0-9])p\s*o\s*b\s*(?:no?\s*)?\d+/,
  // CP or BP is a numbered road only between a civic number and a street type ("45 CP 100 Ave").
  new RegExp(`(?<!^\\d+\\s?[a-z]?\\s)${CP_NUMBER}`),
  new RegExp(`${CP_NUMBER}(?!\\d|\\s*${STREET_TYPE}(?![a-z]))`),
  // A bare box or drawer number opens or closes a line or a comma part.
  new RegExp(`(?:^|,)\\s*${BOX_NUMBER}`),
  new RegExp(`(?<![a-z0-9])${BOX_NUMBER}[a-z]?(?=$|\\s*,)`),
];
const ANY_BOX_NUMBER = new RegExp(`(?<![a-z0-9])${BOX_NUMBER}`);
// Station, retail postal outlet, letter carrier depot, and their French equivalents.
const POSTAL_INSTALLATION = "(?:stn|station|succ|succursale|rpo|csp|lcd|bdp|csc)";
const POSTAL_INSTALLATION_MARKER = new RegExp(`(?<![a-z0-9])${POSTAL_INSTALLATION}(?![a-z0-9])`);

const GENERAL_DELIVERY_PATTERNS: readonly RegExp[] = [
  /(?<![a-z0-9])general\s+delivery(?![a-z0-9])/,
  /(?<![a-z0-9])poste\s+restante(?![a-z0-9])/,
  /^g\s*d$/,
  new RegExp(`(?<![a-z0-9])g\\s*d\\s*,?\\s*${POSTAL_INSTALLATION}(?![a-z0-9])`),
];

const RURAL_ROUTE = /(?<![a-z0-9])(?:r\s*r|rural\s+route|route\s+rurale)\s*(?:no?\s*)?\d+/;

// What precedes the rural route marker is a street when it opens with a civic number and has a word.
const isCivicStreet = (segment: string): boolean =>
  /^\d+\s?[a-z]?\s.*[a-z]{2}/.test(segment.split(RURAL_ROUTE)[0]!);

const hasCivicStreet = (line: string): boolean =>
  [line.replace(/\s*,\s*/g, " "), ...line.split(/\s*,\s*/)].some(isCivicStreet);

const matchesAny = (line: string, patterns: readonly RegExp[]): boolean =>
  patterns.some((pattern) => pattern.test(line));

const isShortPoBox = (line: string): boolean =>
  matchesAny(line, SHORT_PO_BOX) || (POSTAL_INSTALLATION_MARKER.test(line) && ANY_BOX_NUMBER.test(line));

/**
 * Classifies an address a courier may be unable to reach. A bare "Box N" or "Drawer N" counts only
 * at the start or end of a line or comma part, or beside a postal installation. A rural route with a civic
 * street address is deliverable, so it is not reported.
 */
export function poBoxReason(address: string | PoBoxAddressInput): PoBoxReason | null {
  const clean = (values: readonly (string | undefined)[]) =>
    values.map((value) => normalizeAddressLine(value ?? "")).filter((line) => line.length > 0);
  const streetLines =
    typeof address === "string" ? clean(address.split(/\r?\n/)) : clean([address.line1, address.line2]);
  const companyLines = typeof address === "string" ? [] : clean([address.company]);
  const lines = [...companyLines, ...streetLines];
  const civic = streetLines.some(hasCivicStreet);

  if (lines.some((line) => matchesAny(line, EXPLICIT_PO_BOX))) return "po_box";
  if ((civic ? streetLines : lines).some(isShortPoBox)) return "po_box";
  if (lines.some((line) => matchesAny(line, GENERAL_DELIVERY_PATTERNS))) return "general_delivery";
  if (!civic && lines.some((line) => RURAL_ROUTE.test(line))) return "rural_route";
  return null;
}

export function isPoBoxAddress(address: string | PoBoxAddressInput): boolean {
  return poBoxReason(address) !== null;
}

const ShippingAddressObject = z.strictObject({
  name: z.string().trim().min(1).max(200),
  company: z.string().trim().min(1).max(200).optional(),
  line1: z.string().trim().min(1).max(255),
  line2: z.string().trim().min(1).max(255).optional(),
  city: z.string().trim().min(1).max(120),
  region: z.string().trim().min(1).max(20),
  postal_code: z.string().trim().min(1).max(32),
  country: z.string().regex(/^[A-Z]{2}$/, "expected an ISO 3166-1 alpha-2 country code"),
  phone: z.string().trim().min(1).max(40).optional(),
  email: z.email().optional(),
});

export const ShippingAddress = ShippingAddressObject.superRefine((address, ctx) => {
  if (address.country !== "CA") return;
  if (!CanadianJurisdiction.safeParse(address.region).success) {
    ctx.addIssue({
      code: "custom",
      path: ["region"],
      message: "expected a Canadian province or territory code",
    });
  }
  if (normalizeCanadianPostalCode(address.postal_code) === null) {
    ctx.addIssue({
      code: "custom",
      path: ["postal_code"],
      message: "invalid Canadian postal code",
    });
  }
}).transform((address) => {
  if (address.country !== "CA") return address;
  return {
    ...address,
    postal_code: normalizeCanadianPostalCode(address.postal_code) ?? address.postal_code,
  };
});
export type ShippingAddress = z.infer<typeof ShippingAddress>;

export const Parcel = z.strictObject({
  weight_grams: z.number().int().positive(),
  length_mm: z.number().int().positive(),
  width_mm: z.number().int().positive(),
  height_mm: z.number().int().positive(),
  declared_value_cents: NonNegativeCents.optional(),
});
export type Parcel = z.infer<typeof Parcel>;

export const RateRequest = z.strictObject({
  from: ShippingAddress,
  to: ShippingAddress,
  parcels: z.array(Parcel).min(1),
  ship_date: IsoDate.optional(),
  currency: CurrencyCode.default("CAD"),
});
export type RateRequest = z.infer<typeof RateRequest>;

export const RateQuote = z.strictObject({
  quote_id: Identifier,
  carrier: Identifier,
  service_code: Identifier,
  service_name: z.string().trim().min(1).max(200),
  total_cents: NonNegativeCents,
  base_cents: NonNegativeCents.optional(),
  taxes_cents: NonNegativeCents.optional(),
  currency: CurrencyCode,
  transit_days: z.number().int().positive().optional(),
  expires_at: IsoTimestamp.optional(),
  delivers_to_po_box: z.boolean(),
});
export type RateQuote = z.infer<typeof RateQuote>;

export function eligibleRates(
  quotes: readonly RateQuote[],
  to: ShippingAddress | string,
): RateQuote[] {
  const poBox = isPoBoxAddress(to);
  return quotes.filter((quote) => !poBox || quote.delivers_to_po_box);
}

export function assertDeliverable(quote: RateQuote, to: ShippingAddress | string): void {
  if (isPoBoxAddress(to) && !quote.delivers_to_po_box) {
    throw new ProviderError("unsupported", quote.carrier, "carrier cannot deliver to a PO box");
  }
}

export const BookLabelRequest = z.strictObject({
  idempotency_key: Identifier,
  quote_id: Identifier,
  service_code: Identifier,
  from: ShippingAddress,
  to: ShippingAddress,
  parcels: z.array(Parcel).min(1),
  reference: Identifier,
  label_format: ShipmentLabelFormat,
});
export type BookLabelRequest = z.infer<typeof BookLabelRequest>;

export const ShipmentLabelDocument = z.strictObject({
  content_type: z.string().trim().min(1),
  content_base64: Base64,
});
export type ShipmentLabelDocument = z.infer<typeof ShipmentLabelDocument>;

export const ShipmentLabel = z.strictObject({
  shipment_id: Identifier,
  tracking_number: Identifier,
  label: ShipmentLabelDocument,
  total_cents: NonNegativeCents,
  currency: CurrencyCode,
});
export type ShipmentLabel = z.infer<typeof ShipmentLabel>;

export const VOID_LABEL_STATUSES = ["voided", "pending", "refused"] as const;
export const VoidLabelStatus = z.enum(VOID_LABEL_STATUSES);
export type VoidLabelStatus = z.infer<typeof VoidLabelStatus>;

export const VoidLabelResult = z.strictObject({
  status: VoidLabelStatus,
  message: z.string().min(1).optional(),
});
export type VoidLabelResult = z.infer<typeof VoidLabelResult>;

export const TRACKING_STATUSES = [
  "pre_transit",
  "in_transit",
  "out_for_delivery",
  "available_for_pickup",
  "delivered",
  "exception",
  "returned",
  "unknown",
] as const;
export const TrackingStatus = z.enum(TRACKING_STATUSES);
export type TrackingStatus = z.infer<typeof TrackingStatus>;

export const TrackingEvent = z.strictObject({
  occurred_at: IsoTimestamp,
  description: z.string().trim().min(1).max(500),
  location: z.string().trim().min(1).max(200).optional(),
});
export type TrackingEvent = z.infer<typeof TrackingEvent>;

export const TrackingResult = z.strictObject({
  tracking_number: Identifier,
  status: TrackingStatus,
  events: z.array(TrackingEvent),
});
export type TrackingResult = z.infer<typeof TrackingResult>;

export const ShippingCapabilities = z.strictObject({
  po_box_delivery: z.boolean(),
  void_labels: z.boolean(),
  tracking: z.boolean(),
  multi_parcel: z.boolean(),
  label_formats: z.array(ShipmentLabelFormat),
});
export type ShippingCapabilities = z.infer<typeof ShippingCapabilities>;

export interface ShippingProvider {
  readonly kind: ShippingProviderKind;
  readonly capabilities: ShippingCapabilities;
  quote(request: RateRequest): Promise<RateQuote[]>;
  /** Idempotent by request.idempotency_key; a timeout after send throws unknown_outcome. */
  book(request: BookLabelRequest): Promise<ShipmentLabel>;
  void(shipmentId: string): Promise<VoidLabelResult>;
  track(trackingNumber: string): Promise<TrackingResult>;
  /** Reconciles a booking whose outcome was unknown. */
  findByIdempotencyKey(idempotencyKey: string): Promise<ShipmentLabel | null>;
}
