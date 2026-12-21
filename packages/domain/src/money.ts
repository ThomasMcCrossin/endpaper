export type MoneyLocale = "en-CA" | "fr-CA";

/** Denominator for rates in tenths of a basis point: 100_000 = 100%. */
export const RATE_SCALE = 100_000;

const MAX_SAFE_BIGINT = 9007199254740991n;

function assertRate(rate: number, label: string): number {
  if (!Number.isSafeInteger(rate)) {
    throw new RangeError(`${label} must be a safe integer`);
  }
  if (rate < 0) {
    throw new RangeError(`${label} must be >= 0`);
  }
  return rate === 0 ? 0 : rate;
}

function roundDivHalfAwayFromZero(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n;
  const magnitude = negative ? -numerator : numerator;
  const quotient = magnitude / denominator;
  const remainder = magnitude % denominator;
  const rounded = remainder * 2n >= denominator ? quotient + 1n : quotient;
  return negative ? -rounded : rounded;
}

function assertSafeResult(value: bigint, label: string): number {
  if (value > MAX_SAFE_BIGINT || value < -MAX_SAFE_BIGINT) {
    throw new RangeError(`${label} result must be a safe integer`);
  }
  return Number(value);
}

function applyRateScaled(
  cents: number,
  rate: number,
  denominator: bigint,
  label: string,
): number {
  const validCents = assertCents(cents);
  const validRate = assertRate(rate, label);
  const result = roundDivHalfAwayFromZero(
    BigInt(validCents) * BigInt(validRate),
    denominator,
  );
  return assertSafeResult(result, label);
}

/** Throws RangeError unless `cents` is a safe integer. Returns it with -0 normalised to 0. */
export function assertCents(cents: number, label = "cents"): number {
  if (!Number.isSafeInteger(cents)) {
    throw new RangeError(`${label} must be a safe integer`);
  }
  return cents === 0 ? 0 : cents;
}

/** Exact cents * rate_tenths_bp / 100_000, rounded half away from zero. */
export function applyRateTenthsBp(cents: number, rate_tenths_bp: number): number {
  return applyRateScaled(
    cents,
    rate_tenths_bp,
    BigInt(RATE_SCALE),
    "rate_tenths_bp",
  );
}

/** Exact cents * bp / 10_000, rounded half away from zero. */
export function applyRateBp(cents: number, rate_bp: number): number {
  return applyRateScaled(cents, rate_bp, 10_000n, "rate_bp");
}

/**
 * Split `total_cents` in proportion to non-negative integer `weights`, summing exactly to the total.
 * Largest remainder method; ties go to the earlier index.
 */
export function allocateCents(total_cents: number, weights: readonly number[]): number[] {
  const total = assertCents(total_cents, "total_cents");
  if (!Array.isArray(weights) || weights.length === 0) {
    throw new RangeError("weights must be non-empty");
  }
  let weightSum = 0n;
  for (const weight of weights) {
    if (!Number.isSafeInteger(weight) || weight < 0) {
      throw new RangeError("weights must be non-negative safe integers");
    }
    weightSum += BigInt(weight);
  }
  if (weightSum === 0n) {
    throw new RangeError("weights must sum to greater than zero");
  }

  const absTotal = BigInt(total < 0 ? -total : total);
  const bases: bigint[] = [];
  const remainders: bigint[] = [];
  let floorSum = 0n;
  for (const weight of weights) {
    const product = absTotal * BigInt(weight);
    const quotient = product / weightSum;
    const remainder = product % weightSum;
    bases.push(quotient);
    remainders.push(remainder);
    floorSum += quotient;
  }

  const order = weights.map((_, index) => index);
  order.sort((a, b) => {
    const diff = remainders[b]! - remainders[a]!;
    if (diff !== 0n) {
      return diff > 0n ? 1 : -1;
    }
    return a - b;
  });

  let leftover = absTotal - floorSum;
  for (const index of order) {
    if (leftover === 0n) {
      break;
    }
    bases[index] = bases[index]! + 1n;
    leftover -= 1n;
  }

  return bases.map((share) => Number(total < 0 ? -share : share));
}

/** Cash total rounded to the nearest five cents. */
export function cashRound(cents: number): number {
  const value = assertCents(cents);
  const negative = value < 0;
  const magnitude = negative ? -value : value;
  const remainder = magnitude % 5;
  const whole = (magnitude - remainder) / 5;
  const rounded = (remainder >= 3 ? whole + 1 : whole) * 5;
  const result = negative ? -rounded : rounded;
  return result === 0 ? 0 : result;
}

/** cashRound(cents) - cents: positive when the customer pays more in cash. */
export function cashRoundingDelta(cents: number): number {
  const value = assertCents(cents);
  const delta = cashRound(value) - value;
  return delta === 0 ? 0 : delta;
}

export function fmtCad(cents: number, locale: MoneyLocale = "en-CA"): string {
  const value = assertCents(cents);
  if (locale !== "en-CA" && locale !== "fr-CA") {
    throw new RangeError(`unsupported locale: ${String(locale)}`);
  }
  const magnitude = BigInt(value < 0 ? -value : value);
  const dollars = magnitude / 100n;
  const fraction = magnitude % 100n;
  const decimal = `${value < 0 ? "-" : ""}${dollars.toString()}.${fraction
    .toString()
    .padStart(2, "0")}`;
  const formatter = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "CAD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const format = formatter.format as unknown as (value: string) => string;
  return format(decimal);
}
