import { allocateCents, applyRateTenthsBp, assertCents } from "./money.ts";

export type Province =
  | "AB"
  | "BC"
  | "MB"
  | "NB"
  | "NL"
  | "NS"
  | "NT"
  | "NU"
  | "ON"
  | "PE"
  | "QC"
  | "SK"
  | "YT";

export const PROVINCES: readonly Province[] = [
  "AB",
  "BC",
  "MB",
  "NB",
  "NL",
  "NS",
  "NT",
  "NU",
  "ON",
  "PE",
  "QC",
  "SK",
  "YT",
];

export function isProvince(value: string): value is Province {
  return (PROVINCES as readonly string[]).includes(value);
}

export type TaxClass = "book" | "standard" | "zero" | "exempt";
export type TaxKind = "GST" | "HST" | "PST" | "RST" | "QST";

export interface TaxComponentRule {
  kind: TaxKind;
  jurisdiction: Province | "CA";
  rate_tenths_bp: number;
  book_rebate_tenths_bp: number;
  books_exempt: boolean;
}

export interface TaxRule {
  effective_from: string;
  effective_to: string | null;
  components: readonly TaxComponentRule[];
}

function gst(): TaxComponentRule {
  return {
    kind: "GST",
    jurisdiction: "CA",
    rate_tenths_bp: 5000,
    book_rebate_tenths_bp: 0,
    books_exempt: false,
  };
}

function hst(
  jurisdiction: Province,
  rate_tenths_bp: number,
  book_rebate_tenths_bp: number,
): TaxComponentRule {
  return {
    kind: "HST",
    jurisdiction,
    rate_tenths_bp,
    book_rebate_tenths_bp,
    books_exempt: false,
  };
}

function provincial(
  kind: "PST" | "RST" | "QST",
  jurisdiction: Province,
  rate_tenths_bp: number,
): TaxComponentRule {
  return {
    kind,
    jurisdiction,
    rate_tenths_bp,
    book_rebate_tenths_bp: 0,
    books_exempt: true,
  };
}

function rule(
  effective_from: string,
  effective_to: string | null,
  ...components: TaxComponentRule[]
): TaxRule {
  return { effective_from, effective_to, components };
}

export const TAX_RULES: Readonly<Record<Province, readonly TaxRule[]>> = {
  AB: [rule("2008-01-01", null, gst())],
  BC: [rule("2013-04-01", null, gst(), provincial("PST", "BC", 7000))],
  MB: [rule("2019-07-01", null, gst(), provincial("RST", "MB", 7000))],
  NB: [rule("2016-07-01", null, hst("NB", 15000, 10000))],
  NL: [rule("2018-01-01", null, hst("NL", 15000, 10000))],
  NS: [
    rule("2010-07-01", "2025-03-31", hst("NS", 15000, 10000)),
    rule("2025-04-01", null, hst("NS", 14000, 9000)),
  ],
  NT: [rule("2008-01-01", null, gst())],
  NU: [rule("2008-01-01", null, gst())],
  ON: [rule("2010-07-01", null, hst("ON", 13000, 8000))],
  PE: [rule("2016-10-01", null, hst("PE", 15000, 10000))],
  QC: [rule("2013-01-01", null, gst(), provincial("QST", "QC", 9975))],
  SK: [rule("2017-03-23", null, gst(), provincial("PST", "SK", 6000))],
  YT: [rule("2008-01-01", null, gst())],
};

export const EXPORT_RULES: readonly TaxRule[] = [
  { effective_from: "0001-01-01", effective_to: null, components: [] },
];

// ISO 3166-1 alpha-2, plus XK (Kosovo), which carriers and payment processors use.
const COUNTRY_CODES: ReadonlySet<string> = new Set(
  (
    "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ " +
    "BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR " +
    "CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR " +
    "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU " +
    "ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ " +
    "LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ " +
    "MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF " +
    "PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI " +
    "SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR " +
    "TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW " +
    "XK"
  ).split(" "),
);

export interface TaxDestination {
  country?: string;
  province?: string;
  home_province?: string;
}

export type ResolvedJurisdiction = Province | "EXPORT";

export function resolveJurisdiction(destination: TaxDestination): ResolvedJurisdiction {
  const country = destination.country;
  if (country !== undefined) {
    if (typeof country !== "string") {
      throw new RangeError("country must be a two-letter ISO code");
    }
    const code = country.trim().toUpperCase();
    if (!COUNTRY_CODES.has(code)) {
      throw new RangeError(`Invalid country code: ${country}`);
    }
    if (code !== "CA") {
      // NL, NU, PE, SK and YT are also countries; a repeated code is a province in the wrong field.
      if (isProvince(code) && destination.province?.trim().toUpperCase() === code) {
        throw new RangeError(`country ${code} repeats the province; use CA for Canada`);
      }
      return "EXPORT";
    }
  }

  const province = destination.province;
  if (province !== undefined) {
    if (typeof province !== "string") {
      throw new RangeError("Unknown province");
    }
    const code = province.trim().toUpperCase();
    if (!isProvince(code)) {
      throw new RangeError(`Unknown province: ${province}`);
    }
    return code;
  }

  const home = destination.home_province;
  if (home === undefined) {
    throw new Error("a province or home_province is required");
  }
  if (typeof home !== "string") {
    throw new RangeError("Unknown home_province");
  }
  const code = home.trim().toUpperCase();
  if (!isProvince(code)) {
    throw new RangeError(`Unknown home_province: ${home}`);
  }
  return code;
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function assertIsoDate(date: string): void {
  const match = ISO_DATE_RE.exec(date);
  if (!match) {
    throw new RangeError(`Invalid date (expected YYYY-MM-DD): ${date}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const month_days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const max_day = month_days[month - 1];
  if (month < 1 || month > 12 || max_day === undefined || day < 1 || day > max_day) {
    throw new RangeError(`Invalid date (not a calendar date): ${date}`);
  }
}

export function taxRuleFor(jurisdiction: ResolvedJurisdiction, date: string): TaxRule {
  assertIsoDate(date);
  const rules = jurisdiction === "EXPORT" ? EXPORT_RULES : TAX_RULES[jurisdiction];
  const match = rules.find(
    (candidate) =>
      date >= candidate.effective_from &&
      (candidate.effective_to === null || date <= candidate.effective_to),
  );
  if (match === undefined) {
    throw new RangeError(`No tax rule for ${jurisdiction} on ${date}`);
  }
  return match;
}

function addCents(a: number, b: number): number {
  return assertCents(a + b, "total");
}

export interface TaxComponentAmount {
  kind: TaxKind;
  jurisdiction: Province | "CA";
  rate_tenths_bp: number;
  base_cents: number;
  gross_cents: number;
  rebate_cents: number;
  collected_cents: number;
}

export interface LineTax {
  tax_class: TaxClass;
  base_cents: number;
  gross_cents: number;
  rebate_cents: number;
  collected_cents: number;
  components: TaxComponentAmount[];
}

export function computeLineTax(input: {
  amount_cents: number;
  tax_class: TaxClass;
  rule: TaxRule;
}): LineTax {
  const amount_cents = assertCents(input.amount_cents, "amount_cents");
  const tax_class = input.tax_class;
  if (
    tax_class !== "book" &&
    tax_class !== "standard" &&
    tax_class !== "zero" &&
    tax_class !== "exempt"
  ) {
    throw new RangeError(`Unknown tax_class: ${String(tax_class)}`);
  }

  if (tax_class === "zero" || tax_class === "exempt") {
    return {
      tax_class,
      base_cents: amount_cents,
      gross_cents: 0,
      rebate_cents: 0,
      collected_cents: 0,
      components: [],
    };
  }

  const components: TaxComponentAmount[] = [];
  let gross_cents = 0;
  let rebate_cents = 0;
  let collected_cents = 0;

  for (const component of input.rule.components) {
    if (tax_class === "book" && component.books_exempt) continue;

    const rebate_rate = component.book_rebate_tenths_bp;
    if (
      !Number.isSafeInteger(rebate_rate) ||
      rebate_rate < 0 ||
      rebate_rate > component.rate_tenths_bp
    ) {
      throw new RangeError("book_rebate_tenths_bp must be an integer from 0 to rate_tenths_bp");
    }

    const gross_cents_component = applyRateTenthsBp(amount_cents, component.rate_tenths_bp);
    let rebate_cents_component = 0;
    let collected_cents_component = gross_cents_component;

    if (tax_class === "book" && rebate_rate > 0) {
      // Round the rebated rate directly so the customer pays the exact rounded
      // amount and gross - rebate always equals collected.
      collected_cents_component = applyRateTenthsBp(
        amount_cents,
        component.rate_tenths_bp - rebate_rate,
      );
      rebate_cents_component = gross_cents_component - collected_cents_component;
    }

    components.push({
      kind: component.kind,
      jurisdiction: component.jurisdiction,
      rate_tenths_bp: component.rate_tenths_bp,
      base_cents: amount_cents,
      gross_cents: gross_cents_component,
      rebate_cents: rebate_cents_component,
      collected_cents: collected_cents_component,
    });
    gross_cents = addCents(gross_cents, gross_cents_component);
    rebate_cents = addCents(rebate_cents, rebate_cents_component);
    collected_cents = addCents(collected_cents, collected_cents_component);
  }

  return {
    tax_class,
    base_cents: amount_cents,
    gross_cents,
    rebate_cents,
    collected_cents,
    components,
  };
}

const TAX_KINDS: readonly TaxKind[] = ["GST", "HST", "PST", "RST", "QST"];

// A store must not charge a tax it is not registered for, so drop those components and their rebates.
function withoutKinds(rule: TaxRule, not_collected: readonly TaxKind[] = []): TaxRule {
  for (const kind of not_collected) {
    if (!TAX_KINDS.includes(kind)) {
      throw new RangeError(`Unknown tax kind: ${String(kind)}`);
    }
  }
  return {
    ...rule,
    components: rule.components.filter((component) => !not_collected.includes(component.kind)),
  };
}

/**
 * Tax to refund when part of a sold line comes back: the tax on what was still held before this
 * return, less the tax on what is kept after it. Successive returns therefore add up to the
 * original tax exactly. Amounts in are positive; the result is negative, like a return line.
 *
 * A rebate rounded on its own can grow as the amount shrinks, so the line's rebate is shared out in
 * proportion instead and gross is collected plus that share. No part of a return then changes sign.
 */
export function computeReturnTax(input: {
  amount_cents: number;
  returned_before_cents?: number;
  return_cents: number;
  tax_class: TaxClass;
  rule: TaxRule;
  not_collected?: readonly TaxKind[];
}): LineTax {
  const amount_cents = assertCents(input.amount_cents, "amount_cents");
  const before_cents = assertCents(input.returned_before_cents ?? 0, "returned_before_cents");
  const return_cents = assertCents(input.return_cents, "return_cents");
  if (amount_cents < 0 || before_cents < 0 || return_cents < 0) {
    throw new RangeError("return amounts must not be negative");
  }
  if (return_cents > amount_cents - before_cents) {
    throw new RangeError("cannot return more than is left of the line");
  }

  const rule = withoutKinds(input.rule, input.not_collected);
  const tax_class = input.tax_class;
  const full = computeLineTax({ amount_cents, tax_class, rule });
  const taxStillOn = (net_cents: number): LineTax => {
    const at = computeLineTax({ amount_cents: net_cents, tax_class, rule });
    const components = at.components.map((component, index) => {
      // Half up, in integers; a line of nothing has no rebate to share.
      const rebate_cents =
        amount_cents === 0
          ? 0
          : Number(
              (2n * BigInt(full.components[index]!.rebate_cents) * BigInt(net_cents) + BigInt(amount_cents)) /
                (2n * BigInt(amount_cents)),
            );
      return { ...component, rebate_cents, gross_cents: component.collected_cents + rebate_cents };
    });
    return {
      ...at,
      components,
      gross_cents: components.reduce((sum, c) => addCents(sum, c.gross_cents), 0),
      rebate_cents: components.reduce((sum, c) => addCents(sum, c.rebate_cents), 0),
    };
  };
  const held = taxStillOn(amount_cents - before_cents);
  const kept = taxStillOn(amount_cents - before_cents - return_cents);

  return {
    tax_class,
    base_cents: kept.base_cents - held.base_cents,
    gross_cents: kept.gross_cents - held.gross_cents,
    rebate_cents: kept.rebate_cents - held.rebate_cents,
    collected_cents: kept.collected_cents - held.collected_cents,
    // Same rule and class, so both lists hold the same components in the same order.
    components: held.components.map((component, index) => {
      const left = kept.components[index]!;
      return {
        ...component,
        base_cents: left.base_cents - component.base_cents,
        gross_cents: left.gross_cents - component.gross_cents,
        rebate_cents: left.rebate_cents - component.rebate_cents,
        collected_cents: left.collected_cents - component.collected_cents,
      };
    }),
  };
}

export type ShippingTreatment = "proportional_to_goods" | "standard_rated";

export interface CartLineInput {
  id: string;
  amount_cents: number;
  tax_class: TaxClass;
  /** Delivering a gift card is taxable even though selling one is not. */
  gift_card?: boolean;
}

export interface CartTaxInput {
  destination: TaxDestination;
  date: string;
  lines: readonly CartLineInput[];
  shipping_cents?: number;
  shipping_treatment?: ShippingTreatment;
  /** Kinds of tax the store is not registered to collect. */
  not_collected?: readonly TaxKind[];
}

export interface CartTax {
  jurisdiction: ResolvedJurisdiction;
  date: string;
  lines: (LineTax & { id: string })[];
  shipping: LineTax[];
  goods_cents: number;
  shipping_cents: number;
  gross_cents: number;
  rebate_cents: number;
  tax_cents: number;
  total_cents: number;
  components: TaxComponentAmount[];
}

const SHIPPING_CLASS_ORDER: readonly TaxClass[] = ["book", "standard", "zero", "exempt"];

export function computeCartTax(input: CartTaxInput): CartTax {
  const jurisdiction = resolveJurisdiction(input.destination);
  const rule = withoutKinds(taxRuleFor(jurisdiction, input.date), input.not_collected);

  const shipping_input_cents =
    input.shipping_cents === undefined
      ? 0
      : assertCents(input.shipping_cents, "shipping_cents");
  if (shipping_input_cents < 0) {
    throw new RangeError("shipping_cents must not be negative");
  }

  const treatment = input.shipping_treatment ?? "proportional_to_goods";
  if (treatment !== "proportional_to_goods" && treatment !== "standard_rated") {
    throw new RangeError(`Unknown shipping_treatment: ${String(treatment)}`);
  }

  const lines = input.lines.map((line) => ({
    id: line.id,
    ...computeLineTax({
      amount_cents: line.amount_cents,
      tax_class: line.tax_class,
      rule,
    }),
  }));

  let shipping: LineTax[] = [];
  if (shipping_input_cents > 0) {
    if (treatment === "standard_rated") {
      shipping = [
        computeLineTax({
          amount_cents: shipping_input_cents,
          tax_class: "standard",
          rule,
        }),
      ];
    } else {
      const totals: Record<TaxClass, number> = {
        book: 0,
        standard: 0,
        zero: 0,
        exempt: 0,
      };
      lines.forEach((line, index) => {
        const tax_class = input.lines[index]!.gift_card ? "standard" : line.tax_class;
        totals[tax_class] = addCents(totals[tax_class], line.base_cents);
      });
      for (const tax_class of SHIPPING_CLASS_ORDER) {
        if (totals[tax_class] < 0) {
          throw new RangeError(
            "Cannot allocate shipping proportionally when a tax class total is negative",
          );
        }
      }
      if (SHIPPING_CLASS_ORDER.every((tax_class) => totals[tax_class] === 0)) {
        shipping = [
          computeLineTax({
            amount_cents: shipping_input_cents,
            tax_class: "standard",
            rule,
          }),
        ];
      } else {
        const shares = allocateCents(
          shipping_input_cents,
          SHIPPING_CLASS_ORDER.map((tax_class) => totals[tax_class]),
        );
        shipping = [];
        SHIPPING_CLASS_ORDER.forEach((tax_class, index) => {
          const share = shares[index] ?? 0;
          if (share !== 0) {
            shipping.push(
              computeLineTax({
                amount_cents: share,
                tax_class,
                rule,
              }),
            );
          }
        });
      }
    }
  }

  let goods_cents = 0;
  let shipping_cents = 0;
  let gross_cents = 0;
  let rebate_cents = 0;
  let tax_cents = 0;

  for (const line of lines) {
    goods_cents = addCents(goods_cents, line.base_cents);
    gross_cents = addCents(gross_cents, line.gross_cents);
    rebate_cents = addCents(rebate_cents, line.rebate_cents);
    tax_cents = addCents(tax_cents, line.collected_cents);
  }
  for (const charge of shipping) {
    shipping_cents = addCents(shipping_cents, charge.base_cents);
    gross_cents = addCents(gross_cents, charge.gross_cents);
    rebate_cents = addCents(rebate_cents, charge.rebate_cents);
    tax_cents = addCents(tax_cents, charge.collected_cents);
  }

  const components: TaxComponentAmount[] = [];
  const components_by_key = new Map<string, TaxComponentAmount>();
  const add_components = (list: readonly TaxComponentAmount[]): void => {
    for (const component of list) {
      const key = `${component.kind}|${component.jurisdiction}|${component.rate_tenths_bp}`;
      const existing = components_by_key.get(key);
      if (existing === undefined) {
        const copy = { ...component };
        components_by_key.set(key, copy);
        components.push(copy);
      } else {
        existing.base_cents = addCents(existing.base_cents, component.base_cents);
        existing.gross_cents = addCents(existing.gross_cents, component.gross_cents);
        existing.rebate_cents = addCents(existing.rebate_cents, component.rebate_cents);
        existing.collected_cents = addCents(existing.collected_cents, component.collected_cents);
      }
    }
  };
  for (const line of lines) add_components(line.components);
  for (const charge of shipping) add_components(charge.components);

  return {
    jurisdiction,
    date: input.date,
    lines,
    shipping,
    goods_cents,
    shipping_cents,
    gross_cents,
    rebate_cents,
    tax_cents,
    total_cents: addCents(addCents(goods_cents, shipping_cents), tax_cents),
    components,
  };
}
