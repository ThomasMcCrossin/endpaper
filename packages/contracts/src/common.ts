// Shared primitives. Everything here runs unchanged in Node 20+, Workers, and browsers.
import { z } from "zod";

/** Integer minor units (cents). Never a float, never a decimal string. */
export const Cents = z.number().int();
export const NonNegativeCents = Cents.nonnegative();
export const PositiveCents = Cents.positive();

/** ISO 4217 alphabetic code, upper case. */
export const CurrencyCode = z.string().regex(/^[A-Z]{3}$/, "expected an ISO 4217 code such as CAD");

/** Calendar date, YYYY-MM-DD, that really exists. */
export const IsoDate = z.iso.date();
/** RFC 3339 instant with an explicit offset or Z. */
export const IsoTimestamp = z.iso.datetime({ offset: true });

export const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, "expected 64 lower-case hex digits");

// Validated, never trimmed: identifiers feed hashes, UUIDs, and headers, so parsing must not change them.
export const Identifier = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^\u0000-\u001f\u007f]*$/, "must not contain control characters")
  .refine((value) => value === value.trim(), "must not start or end with whitespace");

/** Safe to use as a link: rejects javascript:, data:, and other schemes. */
export const HttpUrl = z.url({ protocol: /^https?$/ });

/** Standard Address Number without the hyphen: six digits and a mod-11 check character. */
export const San = z
  .string()
  .regex(/^\d{6}[\dX]$/, "expected a 7-character SAN such as 1000012 or 100008X")
  .refine(hasSanCheckDigit, "SAN check digit does not match");

// Weights 7 down to 2 over the first six digits; a check value of 10 is written X.
function hasSanCheckDigit(san: string): boolean {
  let sum = 0;
  for (let i = 0; i < 6; i++) sum += Number(san[i]) * (7 - i);
  const check = (11 - (sum % 11)) % 11;
  return san[6] === (check === 10 ? "X" : String(check));
}

/** Free text that ends up in a header or on one line. */
export const SingleLineText = z.string().regex(/^[^\u0000-\u001f\u007f]*$/, "must not contain control characters");

export const FileName = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^/\\\u0000-\u001f\u007f]*$/, "must not contain slashes or control characters")
  .refine((value) => value !== "." && value !== "..", "expected a file name");

// Linear scan: a grouped regex overflows the stack on multi-megabyte input.
export function isBase64(value: string): boolean {
  return value.length > 0 && value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
}
export const Base64 = z.string().refine(isBase64, "expected standard padded base64");

export function isIanaTimezone(value: string): boolean {
  // Newer engines also accept raw offsets such as "+05:00", which are not IANA names.
  if (!/^[A-Za-z]/.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
export const IanaTimezone = z.string().refine(isIanaTimezone, "expected an IANA timezone such as America/Toronto");

export const CANADIAN_JURISDICTIONS = ["AB", "BC", "MB", "NB", "NL", "NS", "NT", "NU", "ON", "PE", "QC", "SK", "YT"] as const;
export const CanadianJurisdiction = z.enum(CANADIAN_JURISDICTIONS);
export type CanadianJurisdiction = z.infer<typeof CanadianJurisdiction>;

export const PROVIDER_ERROR_CODES = [
  "invalid_request",
  "authentication",
  "not_found",
  "conflict",
  "declined",
  "unsupported",
  "rate_limited",
  "unavailable",
  "unknown_outcome",
] as const;
export type ProviderErrorCode = (typeof PROVIDER_ERROR_CODES)[number];

/**
 * The one error adapters throw. `unknown_outcome` means the request may have taken effect
 * (for example, a timeout after sending): callers reconcile by key instead of trying again.
 */
export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly provider: string;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    code: ProviderErrorCode,
    provider: string,
    message: string,
    options: { cause?: unknown; retryAfterSeconds?: number } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ProviderError";
    this.code = code;
    this.provider = provider;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }

  /** True only when the provider certainly did nothing and a later attempt may succeed. */
  get retryable(): boolean {
    return this.code === "rate_limited" || this.code === "unavailable";
  }
}
