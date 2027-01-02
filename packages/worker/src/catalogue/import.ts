// The migration importer against this store's tables. A preview writes only the plan; applying it checks
// every record again as it writes, because the till keeps selling while an import runs.
import { isValidIsbn13 } from "@endpaper/edi";
import {
  applyPlan, ApplyRefused, buildReport, changedFields, fieldsOf, IMPORT_KINDS, inventoryKey, planImport, PROFILE_NAMES,
  type ApplyResult, type CreditEntry, type CustomerRecord, type Delimiter, type FileInput, type ImportKind, type ImportSink,
  type InventoryEntry, type Operation, type Plan, type PlanOptions, type Report, type Snapshot, type Wanted,
} from "@endpaper/migration";
import { nowIso, type TenantContext } from "../context.ts";
import type { Sql } from "../db/sql.ts";
import { putBytes, readBytes, writeSetting } from "../db/store.ts";
import { AppError, conflict, notFound } from "../errors.ts";
import { readForm } from "../http.ts";
import { importStoreCreditBalance } from "../pos/stored-value.ts";
import { allItems, type CatalogueItem, getItem, putItem, putStock, selectItems, STOCK_IMPORTED, toRecord } from "./items.ts";

const PAGE = 2_000;
/** Stay under SQLite / Durable Object's 100-parameter binding limit per statement. */
const IN_CHUNK = 90;

function* chunks<T>(values: Iterable<T>, size = IN_CHUNK): Generator<T[]> {
  let batch: T[] = [];
  for (const value of values) {
    batch.push(value);
    if (batch.length >= size) { yield batch; batch = []; }
  }
  if (batch.length) yield batch;
}
const placeholders = (n: number): string => Array(n).fill("?").join(", ");
// A Durable Object has 128 MB for everything it is doing, and planning holds every record several times over,
// so both the upload and its rows are bounded. Measure with a capped heap before raising either.
export const MAX_IMPORT_BYTES = 4_000_000;
export const MAX_IMPORT_ROWS = 25_000;
const CUSTOMER_COLUMNS = ["source_id", "card_code", "name", "email", "phone", "address", "city", "province", "postal_code", "marketing_consent"] as const;
const CUSTOMERS = `SELECT ${CUSTOMER_COLUMNS.join(", ")} FROM customers`;
const INVENTORY = "SELECT item, location, on_hand, unit_cost_cents FROM inventory";
const CREDIT = "SELECT customer_id AS customer, balance_cents FROM stored_value_accounts WHERE kind = 'store_credit'";

type CustomerRow = Omit<CustomerRecord, "marketing_consent"> & { marketing_consent: number | null };
const toCustomer = (row: CustomerRow): CustomerRecord => ({ ...row, marketing_consent: row.marketing_consent === null ? null : row.marketing_consent === 1 });

/** The rows of a table that pass `keep`, read a page at a time. `next` reads the page after the given row. */
function pages<T>(next: (last: T | null) => T[], keep: (row: T) => boolean): T[] {
  const kept: T[] = [];
  for (let last: T | null = null; ;) {
    const rows: T[] = next(last);
    for (const row of rows) if (keep(row)) kept.push(row);
    if (rows.length < PAGE) return kept;
    last = rows[rows.length - 1]!;
  }
}

/**
 * With `wanted`, only the records those identifiers can match, so memory and rows read follow the files and
 * not the size of the store. Items with an ISBN are keyed by that ISBN (`key`), SKU lookups use `catalogue_sku`,
 * and inventory, customers and store credit use their existing indexes.
 */
function snapshot(sql: Sql, wanted?: Wanted): Snapshot {
  if (!wanted) {
    const catalogue = [...allItems(sql)].map(toRecord);
    const inventory = pages<InventoryEntry>((last) =>
      sql.all<InventoryEntry>(`${INVENTORY} WHERE (item, location) > (?, ?) ORDER BY item, location LIMIT ?`, last?.item ?? "", last?.location ?? "", PAGE),
    () => true);
    const customers = pages<CustomerRow>((last) => sql.all<CustomerRow>(`${CUSTOMERS} WHERE source_id > ? ORDER BY source_id LIMIT ?`, last?.source_id ?? "", PAGE),
      () => true).map(toCustomer);
    const store_credit = pages<CreditEntry>((last) => sql.all<CreditEntry>(`${CREDIT} AND customer_id > ? ORDER BY customer_id LIMIT ?`, last?.customer ?? "", PAGE),
      () => true);
    return { catalogue, inventory, customers, store_credit };
  }

  const wantedIds = new Set(wanted.items);
  const catalogueMap = new Map<number, CatalogueItem>();
  // Stored items with an ISBN are always keyed by that ISBN (`key = isbn13`), so the unique `key` index finds them.
  for (const batch of chunks([...wantedIds].filter(isValidIsbn13))) {
    for (const item of selectItems(sql, `WHERE key IN (${placeholders(batch.length)}) AND isbn13 = key`, ...batch)) {
      catalogueMap.set(item.id, item);
    }
  }
  for (const batch of chunks(wantedIds)) {
    for (const item of selectItems(sql, `INDEXED BY catalogue_sku WHERE sku IS NOT NULL AND sku IN (${placeholders(batch.length)})`, ...batch)) {
      catalogueMap.set(item.id, item);
    }
  }
  const matchedItems = [...catalogueMap.values()].sort((a, b) => a.id - b.id);
  const catalogue = matchedItems.map(toRecord);
  const items = new Set(matchedItems.map((item) => item.key));

  const inventory: InventoryEntry[] = [];
  for (const batch of chunks(items)) {
    inventory.push(...sql.all<InventoryEntry>(`${INVENTORY} WHERE item IN (${placeholders(batch.length)})`, ...batch));
  }
  const customerMap = new Map<string, CustomerRecord>();
  for (const batch of chunks(new Set(wanted.customers))) {
    for (const row of sql.all<CustomerRow>(`${CUSTOMERS} WHERE source_id IN (${placeholders(batch.length)})`, ...batch)) {
      customerMap.set(row.source_id, toCustomer(row));
    }
  }
  for (const batch of chunks(new Set(wanted.cards))) {
    for (const row of sql.all<CustomerRow>(`${CUSTOMERS} WHERE card_code IS NOT NULL AND card_code IN (${placeholders(batch.length)})`, ...batch)) {
      customerMap.set(row.source_id, toCustomer(row));
    }
  }
  const customers = [...customerMap.values()];
  const creditIds = new Set<string>([...customerMap.keys(), ...wanted.customers]);
  const store_credit: CreditEntry[] = [];
  for (const batch of chunks(creditIds)) {
    store_credit.push(...sql.all<CreditEntry>(`${CREDIT} AND customer_id IN (${placeholders(batch.length)})`, ...batch));
  }
  return { catalogue, inventory, customers, store_credit };
}

function current(sql: Sql, op: Operation): object | null {
  switch (op.entity) {
    case "catalogue": {
      const item = getItem(sql, op.key);
      return item && toRecord(item);
    }
    case "inventory":
      return sql.get<InventoryEntry>(`${INVENTORY} WHERE item = ? AND location = ?`, op.after.item, op.after.location);
    case "customers": {
      const row = sql.get<CustomerRow>(`${CUSTOMERS} WHERE source_id = ?`, op.key);
      return row && toCustomer(row);
    }
    case "store_credit":
      return sql.get<CreditEntry>(`${CREDIT} AND customer_id = ?`, op.key);
  }
}

function write(ctx: TenantContext, op: Operation, planId: string): void {
  const { sql } = ctx;
  switch (op.entity) {
    case "catalogue": return putItem(sql, op.key, op.after, nowIso(ctx));
    case "inventory": return putStock(sql, op.after, nowIso(ctx));
    case "customers": {
      const consent = op.after.marketing_consent;
      return sql.run(
        `INSERT INTO customers (${CUSTOMER_COLUMNS.join(", ")}) VALUES (${CUSTOMER_COLUMNS.map(() => "?").join(", ")})
         ON CONFLICT (source_id) DO UPDATE SET ${CUSTOMER_COLUMNS.slice(1).map((c) => `${c} = excluded.${c}`).join(", ")}`,
        ...CUSTOMER_COLUMNS.map((c) => (c === "marketing_consent" ? (consent === null ? null : Number(consent)) : op.after[c])),
      );
    }
    case "store_credit":
      return importStoreCreditBalance(ctx, op.after.customer, op.after.balance_cents, planId);
  }
}

const changed = () => conflict("import_conflict", "The store's data changed while the import ran. Preview the import again.");
const same = (now: object | null, then: object | null): boolean => (now === null || then === null ? now === then : Object.keys(changedFields(now, then)).length === 0);

/**
 * A count at a location the file does not name would be counted twice, so a plan keeps those rows of the items
 * it restocks as they were at preview.
 */
function otherStock(operations: readonly Operation[], inventory: readonly InventoryEntry[]): InventoryEntry[] {
  const written = new Set<string>(), items = new Set<string>();
  for (const op of operations) {
    if (op.entity !== "inventory") continue;
    written.add(op.key);
    items.add(op.after.item);
  }
  return inventory.filter((row) => items.has(row.item) && !written.has(inventoryKey(row.item, row.location)));
}

/** Says whether an item's rows that the plan does not write are still as `others` has them. */
export function stockGuard(operations: readonly Operation[], others: readonly InventoryEntry[]): (sql: Sql, item: string) => boolean {
  const written = new Set(operations.flatMap((op) => (op.entity === "inventory" ? [op.key] : [])));
  const kept = new Map(others.map((row) => [inventoryKey(row.item, row.location), row]));
  const counts = new Map<string, number>();
  for (const row of others) counts.set(row.item, (counts.get(row.item) ?? 0) + 1);
  return (sql, item) => {
    const rows = sql.all<InventoryEntry>(`${INVENTORY} WHERE item = ?`, item)
      .filter((row) => !written.has(inventoryKey(row.item, row.location)));
    return rows.length === (counts.get(item) ?? 0) && rows.every((row) => same(row, kept.get(inventoryKey(row.item, row.location)) ?? null));
  };
}

/** Without a guard no stock is written. Without `wanted` the snapshot is the whole store. */
export function importSink(ctx: TenantContext, guard?: ReturnType<typeof stockGuard>, wanted?: Wanted): ImportSink {
  const { sql } = ctx;
  return {
    async readSnapshot() {
      return snapshot(sql, wanted);
    },
    async appliedKeys(plan_id) {
      return sql.all<{ idempotency_key: string }>("SELECT idempotency_key FROM import_batches WHERE plan_id = ?", plan_id).map((row) => row.idempotency_key);
    },
    async writeBatch(batch) {
      sql.tx(() => {
        if (sql.get("SELECT 1 FROM import_batches WHERE plan_id = ? AND idempotency_key = ?", batch.plan_id, batch.idempotency_key)) return;
        for (const op of batch.operations) {
          if (!same(current(sql, op), op.before) || (op.entity === "inventory" && !guard?.(sql, op.after.item))) throw changed();
          write(ctx, op, batch.plan_id);
        }
        // So that cancelling an earlier delivery count asks before it takes copies off what the import set.
        if (batch.operations.some((op) => op.entity === "inventory")) writeSetting(ctx, STOCK_IMPORTED, nowIso(ctx));
        sql.run("INSERT INTO import_batches (plan_id, idempotency_key) VALUES (?, ?)", batch.plan_id, batch.idempotency_key);
      });
    },
  };
}

/**
 * One preview or import at a time. Both await hashing between their reads and writes, and other requests
 * run in those gaps. Till sales may; a second import must not.
 */
async function alone<T>(ctx: TenantContext, run: () => Promise<T>): Promise<T> {
  if (ctx.running.has("import")) throw conflict("import_running", "Another import is running. Try again when it has finished.");
  ctx.running.add("import");
  try { return await run(); } finally { ctx.running.delete("import"); }
}

/** What a preview keeps: the plan, what it looked up, and the stock rows it relies on without writing them. */
type StoredPlan = Omit<Plan, "creates" | "updates"> & { other_stock: InventoryEntry[]; wanted: Wanted };

// --- Preview -----------------------------------------------------------------------------------

const DELIMITERS: Record<string, Delimiter> = { comma: ",", semicolon: ";", tab: "\t", pipe: "|" };
const CHOICES: Record<string, readonly string[]> = {
  profile: PROFILE_NAMES,
  locale: ["en-CA", "fr-CA"],
  date_order: ["mdy", "dmy"],
  delimiter: Object.keys(DELIMITERS),
  allow_existing_balances: ["true", "on"],
};

const badField = (name: string, message: string) => new AppError(422, "invalid", "Check the import form.", { [name]: message });
const isKind = (name: string): name is ImportKind => (IMPORT_KINDS as readonly string[]).includes(name);
const planBytes = (planId: string): string => `import:${planId}`;

const tooLarge = (size: string) => new AppError(413, "too_large",
  `${size} Split the files and import them in parts: titles before their stock, customers before their credit, and all of one title's stock lines in the same part.`);

/** The preview's form, refused as soon as it is known to be too large. */
export async function readImportForm(request: Request): Promise<FormData> {
  try {
    return await readForm(request, MAX_IMPORT_BYTES);
  } catch (error) {
    if (error instanceof AppError && error.code === "too_large") throw tooLarge(`The import is larger than ${MAX_IMPORT_BYTES / 1_000_000} MB.`);
    throw error;
  }
}

/** Line ends of every sort, mixed or not and a CR LF pair as one, counted without decoding the file. */
function lineCount(data: Uint8Array): number {
  // A UTF-16 byte order mark: then a line end is a whole 16-bit unit, never one byte of another character.
  const little = data[0] === 0xff && data[1] === 0xfe, big = data[0] === 0xfe && data[1] === 0xff;
  const width = little || big ? 2 : 1;
  const start = width === 2 ? 2 : (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf ? 3 : 0);
  const unit = (i: number) => (width === 1 ? data[i] : little ? data[i]! | (data[i + 1]! << 8) : (data[i]! << 8) | data[i + 1]!);
  let ends = 0;
  let last: number | undefined;
  for (let i = start; i + width <= data.length; i += width) {
    const at = unit(i);
    last = at;
    if (at === 10 || (at === 13 && (i + width * 2 > data.length || unit(i + width) !== 10))) ends += 1;
  }
  // A non-empty file without a trailing line break still has one final line.
  if (last !== undefined && last !== 10 && last !== 13) ends += 1;
  return ends;
}

async function readUpload(form: FormData): Promise<{ files: Partial<Record<ImportKind, FileInput>>; options: PlanOptions }> {
  const uploads: [ImportKind, File][] = [];
  const seenKinds = new Set<ImportKind>();
  const text: Record<string, string> = {};
  const mappings: Partial<Record<ImportKind, Record<string, string>>> = {};
  for (const [name, value] of form.entries() as Iterable<[string, string | File]>) {
    // A browser sends untouched inputs as blank text or an empty file.
    if (typeof value === "string" ? value.trim() === "" : value.size === 0) continue;
    if (isKind(name)) {
      if (typeof value === "string") throw badField(name, "Choose a file.");
      if (seenKinds.has(name)) throw badField(name, "Choose only one file.");
      seenKinds.add(name);
      uploads.push([name, value]);
      continue;
    }
    const [prefix, kind = "", field = "", ...rest] = name.split(".");
    if (typeof value === "string" && prefix === "map" && rest.length === 0 && isKind(kind) && fieldsOf(kind).includes(field)) {
      (mappings[kind] ??= {})[field] = value;
    } else if (typeof value === "string" && Object.hasOwn(CHOICES, name)) {
      if (!CHOICES[name]!.includes(value)) throw badField(name, `Use one of: ${CHOICES[name]!.join(", ")}.`);
      text[name] = value;
    } else {
      throw badField(name, "The import does not have this setting.");
    }
  }
  if (uploads.length === 0) throw new AppError(422, "no_files", "Choose at least one file to import.", { catalogue: "Choose a file." });

  const delimiter = text.delimiter === undefined ? undefined : DELIMITERS[text.delimiter];
  const files: Partial<Record<ImportKind, FileInput>> = {};
  let lines = 0;
  for (const [kind, file] of uploads) {
    const data = new Uint8Array(await file.arrayBuffer());
    lines += lineCount(data);
    // One heading line a file is free.
    if (lines > MAX_IMPORT_ROWS + uploads.length) throw tooLarge(`The files have more than ${MAX_IMPORT_ROWS.toLocaleString("en-CA")} lines between them.`);
    files[kind] = {
      data,
      name: file.name || kind,
      ...(delimiter === undefined ? {} : { delimiter }),
      ...(mappings[kind] ? { mapping: mappings[kind] } : {}),
    };
  }
  return {
    files,
    options: {
      profile: (text.profile ?? "generic") as NonNullable<PlanOptions["profile"]>,
      ...(text.locale ? { locale: text.locale as NonNullable<PlanOptions["locale"]> } : {}),
      ...(text.date_order ? { date_order: text.date_order as NonNullable<PlanOptions["date_order"]> } : {}),
      allow_existing_balances: text.allow_existing_balances !== undefined,
    },
  };
}

/** Plan the uploaded files and keep that one plan. Nothing in the store changes. */
export const previewImport = (ctx: TenantContext, form: FormData): Promise<Report & { apply: { ready: boolean } }> => alone(ctx, () => preview(ctx, form));

async function preview(ctx: TenantContext, form: FormData): Promise<Report & { apply: { ready: boolean } }> {
  const { files, options } = await readUpload(form);
  let wanted!: Wanted, inventory!: InventoryEntry[];
  const plan = await planImport({
    files, options,
    existing: (asked) => {
      const found = snapshot(ctx.sql, wanted = asked);
      inventory = found.inventory;
      return found;
    },
  });
  const { creates: _creates, updates: _updates, ...kept } = plan;
  const stored: StoredPlan = { ...kept, wanted, other_stock: otherStock(plan.operations, inventory) };
  const bytes = new TextEncoder().encode(JSON.stringify(stored));
  const { sql } = ctx;
  sql.tx(() => {
    for (const { id } of sql.all<{ id: string }>("SELECT id FROM import_plans WHERE status = 'planned' ORDER BY id LIMIT ?", PAGE)) {
      sql.run("DELETE FROM blob_chunks WHERE owner_id = ?", planBytes(id));
      sql.run("DELETE FROM import_batches WHERE plan_id = ?", id);
      sql.run("DELETE FROM import_plans WHERE id = ?", id);
    }
    // An id names files and the data they were planned on. Seeing one again means the data is back as it was
    // before that plan was applied, so an earlier run of it no longer counts.
    sql.run("DELETE FROM import_plans WHERE id = ?", plan.plan_id);
    sql.run("DELETE FROM import_batches WHERE plan_id = ?", plan.plan_id);
    sql.run("INSERT INTO import_plans (id, status, created_at) VALUES (?, 'planned', ?)", plan.plan_id, nowIso(ctx));
    putBytes(sql, planBytes(plan.plan_id), bytes);
  });
  return { ...buildReport(plan), apply: { ready: !plan.findings.some((f) => f.fatal) } };
}

// --- Apply -------------------------------------------------------------------------------------

type Applied = ApplyResult & { plan_id: string; already_applied: boolean };

/** Apply a previewed plan. Calling again with the same plan finishes an interrupted run. */
export const applyImport = (ctx: TenantContext, input: Record<string, unknown>): Promise<Applied> => alone(ctx, () => apply(ctx, input));

async function apply(ctx: TenantContext, input: Record<string, unknown>): Promise<Applied> {
  const { plan_id, skip_bad_rows } = input;
  if (typeof plan_id !== "string") throw badField("plan_id", "Preview the import first.");
  if (skip_bad_rows !== undefined && typeof skip_bad_rows !== "boolean") throw badField("skip_bad_rows", "Use true or false.");
  const { sql } = ctx;
  const row = sql.get<{ status: string; result: string | null }>("SELECT status, result FROM import_plans WHERE id = ?", plan_id);
  if (!row) throw notFound("The import preview");
  if (row.status === "applied") return { ...JSON.parse(row.result!) as ApplyResult, plan_id, already_applied: true };

  const { other_stock, wanted, ...stored } = JSON.parse(new TextDecoder().decode(readBytes(sql, planBytes(plan_id)))) as StoredPlan;
  // Previewed under older rules, which did not keep these.
  if (!other_stock || !wanted) throw changed();
  const plan: Plan = {
    ...stored,
    creates: stored.operations.filter((op) => op.action === "create"),
    updates: stored.operations.filter((op) => op.action === "update"),
  };
  let result: ApplyResult;
  try {
    result = await applyPlan(plan, importSink(ctx, stockGuard(plan.operations, other_stock), wanted), { confirm_plan_id: plan_id, skip_bad_rows: skip_bad_rows === true });
  } catch (error) {
    if (error instanceof ApplyRefused) throw conflict(error.code, error.message);
    throw error;
  }
  sql.tx(() => {
    // A file that names the stock already there writes nothing, but it has set that stock all the same.
    if (plan.unchanged.some((row) => row.entity === "inventory")) writeSetting(ctx, STOCK_IMPORTED, nowIso(ctx));
    sql.run("UPDATE import_plans SET status = 'applied', applied_at = ?, result = ? WHERE id = ?", nowIso(ctx), JSON.stringify(result), plan_id);
    sql.run("DELETE FROM blob_chunks WHERE owner_id = ?", planBytes(plan_id));
  });
  return { ...result, plan_id, already_applied: false };
}
