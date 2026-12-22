// The migration importer against this store's tables. A preview writes only the plan; applying it checks
// every record again as it writes, because the till keeps selling while an import runs.
import {
  applyPlan, ApplyRefused, buildReport, changedFields, fieldsOf, IMPORT_KINDS, planImport, PROFILE_NAMES,
  type ApplyResult, type CreditEntry, type CustomerRecord, type Delimiter, type FileInput, type ImportKind, type ImportSink,
  type InventoryEntry, type Operation, type Plan, type PlanOptions, type Report, type Snapshot,
} from "@endpaper/migration";
import { nowIso, type TenantContext } from "../context.ts";
import type { Sql } from "../db/sql.ts";
import { putBytes, readBytes } from "../db/store.ts";
import { AppError, conflict, notFound } from "../errors.ts";
import { allItems, getItem, putItem, putStock, toRecord } from "./items.ts";

const PAGE = 2_000;
const CUSTOMER_COLUMNS = ["source_id", "card_code", "name", "email", "phone", "address", "city", "province", "postal_code", "marketing_consent"] as const;
const CUSTOMERS = `SELECT ${CUSTOMER_COLUMNS.join(", ")} FROM customers`;
const INVENTORY = "SELECT item, location, on_hand, unit_cost_cents FROM inventory";
const CREDIT = "SELECT customer, balance_cents FROM store_credit";

type CustomerRow = Omit<CustomerRecord, "marketing_consent"> & { marketing_consent: number | null };
const toCustomer = (row: CustomerRow): CustomerRecord => ({ ...row, marketing_consent: row.marketing_consent === null ? null : row.marketing_consent === 1 });

/** Every row of a table, a page at a time. `next` reads the page after the given row. */
function pages<T>(next: (last: T | null) => T[]): T[] {
  const all: T[] = [];
  for (let last: T | null = null; ;) {
    const rows: T[] = next(last);
    for (const row of rows) all.push(row);
    if (rows.length < PAGE) return all;
    last = rows[rows.length - 1]!;
  }
}

function snapshot(sql: Sql): Snapshot {
  return {
    catalogue: Array.from(allItems(sql), toRecord),
    inventory: pages<InventoryEntry>((last) =>
      sql.all<InventoryEntry>(`${INVENTORY} WHERE (item, location) > (?, ?) ORDER BY item, location LIMIT ?`, last?.item ?? "", last?.location ?? "", PAGE)),
    customers: pages<CustomerRecord>((last) =>
      sql.all<CustomerRow>(`${CUSTOMERS} WHERE source_id > ? ORDER BY source_id LIMIT ?`, last?.source_id ?? "", PAGE).map(toCustomer)),
    store_credit: pages<CreditEntry>((last) => sql.all<CreditEntry>(`${CREDIT} WHERE customer > ? ORDER BY customer LIMIT ?`, last?.customer ?? "", PAGE)),
  };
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
      return sql.get<CreditEntry>(`${CREDIT} WHERE customer = ?`, op.key);
  }
}

function write(sql: Sql, op: Operation): void {
  switch (op.entity) {
    case "catalogue": return putItem(sql, op.key, op.after);
    case "inventory": return putStock(sql, op.after);
    case "customers": {
      const consent = op.after.marketing_consent;
      return sql.run(
        `INSERT INTO customers (${CUSTOMER_COLUMNS.join(", ")}) VALUES (${CUSTOMER_COLUMNS.map(() => "?").join(", ")})
         ON CONFLICT (source_id) DO UPDATE SET ${CUSTOMER_COLUMNS.slice(1).map((c) => `${c} = excluded.${c}`).join(", ")}`,
        ...CUSTOMER_COLUMNS.map((c) => (c === "marketing_consent" ? (consent === null ? null : Number(consent)) : op.after[c])),
      );
    }
    case "store_credit":
      return sql.run(
        "INSERT INTO store_credit (customer, balance_cents) VALUES (?, ?) ON CONFLICT (customer) DO UPDATE SET balance_cents = excluded.balance_cents",
        op.after.customer, op.after.balance_cents,
      );
  }
}

export function importSink(ctx: TenantContext): ImportSink {
  const { sql } = ctx;
  return {
    async readSnapshot() {
      return snapshot(sql);
    },
    async appliedKeys(plan_id) {
      return sql.all<{ idempotency_key: string }>("SELECT idempotency_key FROM import_batches WHERE plan_id = ?", plan_id).map((row) => row.idempotency_key);
    },
    async writeBatch(batch) {
      sql.tx(() => {
        if (sql.get("SELECT 1 FROM import_batches WHERE plan_id = ? AND idempotency_key = ?", batch.plan_id, batch.idempotency_key)) return;
        for (const op of batch.operations) {
          const now = current(sql, op);
          const same = now === null || op.before === null ? now === op.before : Object.keys(changedFields(now, op.before)).length === 0;
          if (!same) throw conflict("import_conflict", "The store's data changed while the import ran. Preview the import again.");
          write(sql, op);
        }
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

async function readUpload(form: FormData): Promise<{ files: Partial<Record<ImportKind, FileInput>>; options: PlanOptions }> {
  const uploads: [ImportKind, File][] = [];
  const text: Record<string, string> = {};
  const mappings: Partial<Record<ImportKind, Record<string, string>>> = {};
  for (const [name, value] of form.entries() as Iterable<[string, string | File]>) {
    // A browser sends untouched inputs as blank text or an empty file.
    if (typeof value === "string" ? value.trim() === "" : value.size === 0) continue;
    if (isKind(name)) {
      if (typeof value === "string") throw badField(name, "Choose a file.");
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
  for (const [kind, file] of uploads) {
    files[kind] = {
      data: new Uint8Array(await file.arrayBuffer()),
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
  const plan = await planImport({ files, options, existing: await importSink(ctx).readSnapshot() });
  const { creates: _creates, updates: _updates, ...stored } = plan;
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

  const stored = JSON.parse(new TextDecoder().decode(readBytes(sql, planBytes(plan_id)))) as Omit<Plan, "creates" | "updates">;
  const plan: Plan = {
    ...stored,
    creates: stored.operations.filter((op) => op.action === "create"),
    updates: stored.operations.filter((op) => op.action === "update"),
  };
  let result: ApplyResult;
  try {
    result = await applyPlan(plan, importSink(ctx), { confirm_plan_id: plan_id, skip_bad_rows: skip_bad_rows === true });
  } catch (error) {
    if (error instanceof ApplyRefused) throw conflict(error.code, error.message);
    throw error;
  }
  sql.tx(() => {
    sql.run("UPDATE import_plans SET status = 'applied', applied_at = ?, result = ? WHERE id = ?", nowIso(ctx), JSON.stringify(result), plan_id);
    sql.run("DELETE FROM blob_chunks WHERE owner_id = ?", planBytes(plan_id));
  });
  return { ...result, plan_id, already_applied: false };
}
