// Customer lookup and creation on top of the existing `customers` table (from migration V2).
// Store credit always belongs to a named customer.
import type { Page } from "@endpaper/admin";
import { PROVINCES } from "@endpaper/domain";
import type { CustomerSummary } from "@endpaper/pos/stored-value";
import { z } from "zod";
import { nowIso, type TenantContext } from "../context.ts";
import { type PageRequest, pageLimit } from "../db/store.ts";
import { AppError, conflict, notFound } from "../errors.ts";

const singleLine = (max: number) => z.string().trim().max(max).regex(/^[^\u0000-\u001f\u007f]*$/);
const commandIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const customerIdSchema = z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f\u007f]*$/);

const createCustomerSchema = z.strictObject({
  command_id: commandIdSchema.optional(),
  name: singleLine(200).min(1),
  email: singleLine(200).refine((v) => v === "" || /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(v)).optional(),
  phone: singleLine(64).optional(),
  address: singleLine(400).optional(),
  city: singleLine(120).optional(),
  province: z.enum(PROVINCES as [string, ...string[]]).optional(),
  postal_code: singleLine(32).optional(),
  marketing_consent: z.boolean().optional(),
});

interface CustomerRow {
  source_id: string;
  card_code: string | null;
  name: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  city: string | null;
  province: string | null;
  postal_code: string | null;
  marketing_consent: number | null;
}

export interface CustomerRecordView extends CustomerSummary {
  address: string | null;
  city: string | null;
  province: string | null;
  postal_code: string | null;
  marketing_consent: boolean | null;
}

function attachCredit(ctx: TenantContext, row: CustomerRow): CustomerRecordView {
  const credit = ctx.sql.get<{ id: string; balance_cents: number }>(
    "SELECT id, balance_cents FROM stored_value_accounts WHERE kind = 'store_credit' AND customer_id = ?",
    row.source_id,
  );
  return {
    source_id: row.source_id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    card_code: row.card_code,
    address: row.address,
    city: row.city,
    province: row.province,
    postal_code: row.postal_code,
    marketing_consent: row.marketing_consent === null ? null : row.marketing_consent === 1,
    store_credit_account_id: credit?.id ?? null,
    store_credit_cents: credit?.balance_cents ?? 0,
  };
}

/** Looks up a customer row by `source_id` or throws 404. */
export function requireNamedCustomer(ctx: TenantContext, customerId: string): { source_id: string; name: string } {
  const id = customerId.trim();
  if (!customerIdSchema.safeParse(id).success) {
    throw new AppError(422, "bad_customer", "That customer identifier is not valid.");
  }
  const row = ctx.sql.get<{ source_id: string; name: string | null }>(
    "SELECT source_id, name FROM customers WHERE source_id = ?",
    id,
  );
  if (!row) throw notFound("That customer");
  const name = row.name?.trim() ?? "";
  if (!name) {
    throw new AppError(422, "customer_name_required", "Store credit requires a named customer. Add the customer's name first.");
  }
  return { source_id: row.source_id, name };
}

export function createCustomer(
  ctx: TenantContext,
  input: unknown,
): { status: 200 | 201; body: { status: "accepted" | "already_accepted"; customer: CustomerRecordView } } {
  const parsed = createCustomerSchema.safeParse(input);
  if (!parsed.success) {
    const path = parsed.error.issues[0]!.path.join(".") || "the request";
    throw new AppError(422, "bad_customer", `This customer could not be saved. Check "${path}".`);
  }
  const data = parsed.data;
  const normalizedRequest = JSON.stringify(["customer_create", data]);

  return ctx.sql.tx(() => {
    if (data.command_id) {
      const stored = ctx.sql.get<{ request: string; response: string }>(
        "SELECT request, response FROM stored_value_commands WHERE command_id = ?",
        data.command_id,
      );
      if (stored) {
        if (stored.request !== normalizedRequest) {
          throw conflict("idempotency_conflict", "Something else is already recorded under this command ID.");
        }
        const { source_id } = JSON.parse(stored.response) as { source_id: string };
        return {
          status: 200 as const,
          body: { status: "already_accepted" as const, customer: getCustomer(ctx, source_id) },
        };
      }
    }

    const source_id = ctx.id("cust");
    const email = data.email?.trim() || null;
    const phone = data.phone?.trim() || null;
    const address = data.address?.trim() || null;
    const city = data.city?.trim() || null;
    const province = data.province ?? null;
    const postal_code = data.postal_code?.trim() || null;
    const consent = data.marketing_consent === undefined ? 0 : Number(data.marketing_consent);

    ctx.sql.run(
      `INSERT INTO customers (source_id, card_code, name, email, phone, address, city, province, postal_code, marketing_consent)
       VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      source_id, data.name, email, phone, address, city, province, postal_code, consent,
    );
    if (data.command_id) {
      ctx.sql.run(
        "INSERT INTO stored_value_commands (command_id, kind, request, response, created_at) VALUES (?, 'customer_create', ?, ?, ?)",
        data.command_id, normalizedRequest, JSON.stringify({ source_id }), nowIso(ctx),
      );
    }
    return {
      status: 201 as const,
      body: { status: "accepted" as const, customer: getCustomer(ctx, source_id) },
    };
  });
}

export function getCustomer(ctx: TenantContext, sourceId: string): CustomerRecordView {
  const row = ctx.sql.get<CustomerRow>(
    "SELECT source_id, card_code, name, email, phone, address, city, province, postal_code, marketing_consent FROM customers WHERE source_id = ?",
    sourceId,
  );
  if (!row) throw notFound("That customer");
  return attachCredit(ctx, row);
}

/**
 * Search or paginate customers without ever scanning the whole table:
 * - `query` containing `@`: exact case-insensitive email match via `customers_email`.
 * - other `query`: case-insensitive name prefix match via `customers_name`, plus exact `card_code` / `source_id`.
 * - no `query`: keyset pagination over `source_id`.
 */
export function listCustomers(
  ctx: TenantContext,
  options: PageRequest & { query?: string | null } = {},
): Page<CustomerSummary> {
  const limit = pageLimit(options);
  const q = options.query?.trim() ?? "";

  if (q) {
    const byId = new Map<string, CustomerRow>();
    const take = (rows: CustomerRow[]) => {
      for (const row of rows) if (!byId.has(row.source_id)) byId.set(row.source_id, row);
    };
    const exactId = ctx.sql.get<CustomerRow>(
      "SELECT source_id, card_code, name, email, phone, address, city, province, postal_code, marketing_consent FROM customers WHERE source_id = ?",
      q,
    );
    if (exactId) take([exactId]);
    take(ctx.sql.all<CustomerRow>(
      "SELECT source_id, card_code, name, email, phone, address, city, province, postal_code, marketing_consent FROM customers WHERE card_code = ? LIMIT ?",
      q, limit,
    ));
    if (q.includes("@")) {
      take(ctx.sql.all<CustomerRow>(
        "SELECT source_id, card_code, name, email, phone, address, city, province, postal_code, marketing_consent FROM customers WHERE email = ? COLLATE NOCASE LIMIT ?",
        q, limit,
      ));
    } else {
      const upper = `${q}\uffff`;
      take(ctx.sql.all<CustomerRow>(
        "SELECT source_id, card_code, name, email, phone, address, city, province, postal_code, marketing_consent FROM customers WHERE name >= ? COLLATE NOCASE AND name < ? COLLATE NOCASE ORDER BY name COLLATE NOCASE, source_id LIMIT ?",
        q, upper, limit,
      ));
    }
    const items = [...byId.values()].slice(0, limit).map((row) => {
      const full = attachCredit(ctx, row);
      return {
        source_id: full.source_id,
        name: full.name,
        email: full.email,
        phone: full.phone,
        card_code: full.card_code,
        store_credit_account_id: full.store_credit_account_id,
        store_credit_cents: full.store_credit_cents,
      };
    });
    return { items, next_cursor: null };
  }

  const after = options.cursor ?? "";
  const rows = ctx.sql.all<CustomerRow>(
    "SELECT source_id, card_code, name, email, phone, address, city, province, postal_code, marketing_consent FROM customers WHERE source_id > ? ORDER BY source_id LIMIT ?",
    after, limit + 1,
  );
  const slice = rows.slice(0, limit);
  const items: CustomerSummary[] = slice.map((row) => {
    const full = attachCredit(ctx, row);
    return {
      source_id: full.source_id,
      name: full.name,
      email: full.email,
      phone: full.phone,
      card_code: full.card_code,
      store_credit_account_id: full.store_credit_account_id,
      store_credit_cents: full.store_credit_cents,
    };
  });
  return {
    items,
    next_cursor: rows.length > limit ? slice[slice.length - 1]!.source_id : null,
  };
}
