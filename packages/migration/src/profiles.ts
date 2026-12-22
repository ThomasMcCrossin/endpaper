import type { Finding, ImportKind } from "./finding.ts";

export type ProfileName = "bookmanager" | "wordstock" | "generic";
export const PROFILE_NAMES: readonly ProfileName[] = ["bookmanager", "wordstock", "generic"];

export const PROFILE_CAVEAT =
  "Presets are lists of likely header names. They are not taken from vendor documentation and do not describe any vendor's export format. Check the column mapping before you rely on a plan.";

/** Field name to likely header aliases. */
const GENERIC: Record<ImportKind, Record<string, readonly string[]>> = {
  catalogue: {
    isbn: ["isbn", "isbn13", "ean", "barcode", "upc"],
    sku: ["sku", "item code", "item number", "product code"],
    title: ["title", "product name"],
    contributors: ["contributors", "contributor", "author", "authors"],
    publisher: ["publisher", "imprint"],
    format: ["format", "binding"],
    product_type: ["product type", "item type"],
    price: ["price", "list price", "retail price", "selling price"],
    publication_date: ["publication date", "pub date", "release date", "on sale date"],
  },
  inventory: {
    isbn: ["isbn", "isbn13", "ean", "barcode", "upc"],
    sku: ["sku", "item code", "item number", "product code"],
    on_hand: ["on hand", "quantity on hand", "qty on hand", "quantity", "qty", "stock"],
    location: ["location", "section", "shelf"],
    unit_cost: ["unit cost", "cost", "average cost"],
  },
  customers: {
    source_id: ["customer id", "customer number", "account number", "id"],
    card_code: ["card code", "card number", "loyalty card"],
    name: ["name", "full name", "customer name"],
    first_name: ["first name", "given name"],
    last_name: ["last name", "surname", "family name"],
    email: ["email", "email address"],
    phone: ["phone", "phone number", "telephone"],
    address: ["address", "street address", "address line 1"],
    city: ["city", "town"],
    province: ["province", "prov", "state"],
    postal_code: ["postal code", "postcode", "zip"],
    marketing_consent: ["marketing consent", "email consent", "email opt in", "newsletter"],
  },
  store_credit: {
    customer_id: ["customer id", "customer number", "account number"],
    card_code: ["card code", "card number", "loyalty card"],
    balance: ["balance", "credit balance", "store credit"],
  },
};

type Extra = Partial<Record<ImportKind, Record<string, readonly string[]>>>;

const EXTRAS: Record<ProfileName, Extra> = {
  generic: {},
  bookmanager: {
    catalogue: { isbn: ["isbn ean"], price: ["cdn price", "our price"], format: ["bind"], contributors: ["author artist"] },
    inventory: { isbn: ["isbn ean"], on_hand: ["on hand qty", "oh"] },
    customers: { source_id: ["account"] },
    store_credit: { customer_id: ["account"], balance: ["gift balance", "account credit"] },
  },
  wordstock: {
    catalogue: { sku: ["stock code"], price: ["retail"], publisher: ["pub"], format: ["cover"] },
    inventory: { sku: ["stock code"], on_hand: ["units on hand", "onhand"] },
    customers: { source_id: ["cust no"] },
    store_credit: { customer_id: ["cust no"], balance: ["credit amount"] },
  },
};

interface Requirement {
  anyOf: readonly string[];
}

const REQUIRED: Record<ImportKind, readonly Requirement[]> = {
  catalogue: [{ anyOf: ["isbn", "sku"] }, { anyOf: ["title"] }, { anyOf: ["price"] }],
  inventory: [{ anyOf: ["isbn", "sku"] }, { anyOf: ["on_hand"] }],
  customers: [{ anyOf: ["source_id"] }, { anyOf: ["name", "first_name", "last_name", "email"] }],
  store_credit: [{ anyOf: ["customer_id", "card_code"] }, { anyOf: ["balance"] }],
};

export function fieldsOf(kind: ImportKind): string[] {
  return Object.keys(GENERIC[kind]);
}

export function aliasesOf(profile: ProfileName, kind: ImportKind, field: string): string[] {
  return [...(GENERIC[kind][field] ?? []), ...(EXTRAS[profile][kind]?.[field] ?? [])];
}

export function normalizeHeader(header: string): string {
  return header
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

/** Field name to header text, for one kind. */
export type MappingOverride = Readonly<Record<string, string>>;

export interface ColumnMapping {
  ok: boolean;
  /** Field to column index. */
  columns: Record<string, number>;
  mapped: Record<string, string>;
  unmapped: string[];
  findings: Finding[];
}

export function mapColumns(
  kind: ImportKind,
  headers: readonly string[],
  profile: ProfileName = "generic",
  override: MappingOverride = {},
): ColumnMapping {
  const findings: Finding[] = [];
  const fail = (code: string, message: string, fix: string, column?: string) =>
    findings.push({ severity: "error", code, message, fix, file: kind, line: 1, fatal: true, ...(column === undefined ? {} : { column }) });
  const normalized = headers.map(normalizeHeader);
  const columns: Record<string, number> = {};
  const taken = new Set<number>();
  const matching = (name: string) => {
    const wanted = normalizeHeader(name);
    return normalized.flatMap((h, i) => (h !== "" && h === wanted ? [i] : []));
  };

  for (const [field, header] of Object.entries(override)) {
    if (!fieldsOf(kind).includes(field)) {
      fail("unknown_field", `"${field}" is not a ${kind} field.`, `Use one of: ${fieldsOf(kind).join(", ")}.`);
      continue;
    }
    const hits = matching(header);
    if (hits.length !== 1) {
      fail(
        hits.length === 0 ? "override_column_missing" : "duplicate_column",
        hits.length === 0 ? `No column is named "${header}".` : `More than one column is named "${header}".`,
        "Name a column that appears exactly once in the header.",
        header,
      );
      continue;
    }
    columns[field] = hits[0]!;
    taken.add(hits[0]!);
  }

  for (const field of fieldsOf(kind)) {
    if (Object.hasOwn(override, field)) continue;
    const hits = [...new Set(aliasesOf(profile, kind, field).flatMap(matching))].filter((i) => !taken.has(i));
    if (hits.length > 1) {
      const names = hits.sort((a, b) => a - b).map((i) => `"${headers[i]}"`);
      fail("duplicate_column", `Columns ${names.join(" and ")} both look like ${field}.`, `Choose one with a mapping override for ${field}.`);
    } else if (hits.length === 1) {
      columns[field] = hits[0]!;
    }
  }

  // A field already reported as ambiguous is not also reported as missing.
  if (findings.length === 0) {
    for (const { anyOf } of REQUIRED[kind]) {
      if (!anyOf.some((field) => columns[field] !== undefined)) {
        fail(
          "missing_column",
          `The ${kind} file has no column for ${anyOf.join(" or ")}, so it was not imported.`,
          "Add the column or set a mapping override.",
        );
      }
    }
  }

  const used = new Set(Object.values(columns));
  return {
    ok: findings.length === 0,
    columns,
    mapped: Object.fromEntries(Object.entries(columns).map(([field, i]) => [field, headers[i]!])),
    unmapped: headers.filter((_, i) => !used.has(i)),
    findings,
  };
}
