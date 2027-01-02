// Per-tenant schema. Append a migration; never edit one that has shipped. The version check reads
// one row, so waking an up-to-date object does no schema work.
import type { Sql } from "./sql.ts";

const V1 = [
  // Small singleton documents: store profile, setup steps, send hold.
  `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL) WITHOUT ROWID`,
  // AES-GCM sealed credentials. See vault.ts.
  `CREATE TABLE credentials (name TEXT PRIMARY KEY, iv BLOB NOT NULL, ciphertext BLOB NOT NULL, updated_at TEXT NOT NULL) WITHOUT ROWID`,
  `CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, created_at TEXT NOT NULL, expires_at TEXT NOT NULL) WITHOUT ROWID`,
  `CREATE INDEX sessions_expiry ON sessions (expires_at)`,
  // Control numbers and sandbox sequences. A number is taken once and never reused.
  `CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID`,

  `CREATE TABLE partners (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, distributor_id TEXT, san TEXT NOT NULL, mailbox_id TEXT NOT NULL,
    qualifier TEXT NOT NULL, environment TEXT NOT NULL, transport TEXT NOT NULL, supports_multi_st INTEGER NOT NULL,
    documents TEXT NOT NULL, max_po_length INTEGER NOT NULL, auto_997 INTEGER NOT NULL, poll_minutes INTEGER,
    status TEXT NOT NULL, san_confirmed_at TEXT, last_polled_at TEXT, next_poll_at TEXT, last_error TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) WITHOUT ROWID`,
  // One partner per mailbox and environment, so an inbound sender names exactly one.
  `CREATE UNIQUE INDEX partners_mailbox ON partners (mailbox_id, environment)`,
  `CREATE INDEX partners_poll ON partners (next_poll_at) WHERE next_poll_at IS NOT NULL`,

  `CREATE TABLE orders (
    id TEXT PRIMARY KEY, partner_id TEXT NOT NULL, po_number TEXT NOT NULL, order_date TEXT NOT NULL,
    currency TEXT NOT NULL, backorder TEXT NOT NULL, promo_code TEXT, cancel_after TEXT, status TEXT NOT NULL,
    line_count INTEGER NOT NULL, unit_count INTEGER NOT NULL, exception_count INTEGER NOT NULL DEFAULT 0,
    exceptions TEXT NOT NULL DEFAULT '[]', outbound_id TEXT, st02 TEXT, ack_result TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) WITHOUT ROWID`,
  `CREATE UNIQUE INDEX orders_po ON orders (po_number)`,
  // id is time-ordered, so it is also the page key.
  `CREATE INDEX orders_status ON orders (status, id)`,
  `CREATE INDEX orders_partner ON orders (partner_id, id)`,
  `CREATE INDEX orders_partner_status ON orders (partner_id, status, id)`,
  `CREATE INDEX orders_outbound ON orders (outbound_id) WHERE outbound_id IS NOT NULL`,
  `CREATE INDEX orders_exceptions ON orders (id) WHERE exception_count > 0`,
  // The ones still open, for the queue of work. The overview repeats this condition exactly.
  `CREATE INDEX orders_to_check ON orders (id) WHERE exception_count > 0 AND status NOT IN ('complete', 'rejected')`,
  `CREATE TABLE order_lines (
    order_id TEXT NOT NULL, line_no INTEGER NOT NULL, isbn13 TEXT NOT NULL, description TEXT NOT NULL,
    qty INTEGER NOT NULL, price_basis TEXT NOT NULL, unit_price_cents INTEGER NOT NULL,
    PRIMARY KEY (order_id, line_no)
  ) WITHOUT ROWID`,

  // Every interchange in or out, stored before anything reads it. Bytes live in blob_chunks.
  `CREATE TABLE files (
    id TEXT PRIMARY KEY, direction TEXT NOT NULL, partner_id TEXT, filename TEXT NOT NULL, byte_length INTEGER NOT NULL,
    sha256 TEXT NOT NULL, source TEXT NOT NULL, transport_object_id TEXT, status TEXT NOT NULL, hold_reason TEXT,
    sender_id TEXT NOT NULL, receiver_id TEXT NOT NULL, isa13 TEXT NOT NULL, findings TEXT NOT NULL, received_at TEXT NOT NULL
  ) WITHOUT ROWID`,
  `CREATE UNIQUE INDEX files_inbound_sha ON files (sha256) WHERE direction = 'inbound'`,
  `CREATE INDEX files_direction ON files (direction, id)`,
  `CREATE INDEX files_held ON files (id) WHERE status = 'held'`,
  `CREATE TABLE blob_chunks (owner_id TEXT NOT NULL, seq INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (owner_id, seq)) WITHOUT ROWID`,

  `CREATE TABLE transactions (
    id TEXT PRIMARY KEY, file_id TEXT NOT NULL, partner_id TEXT, wire_key TEXT NOT NULL, st01 TEXT NOT NULL,
    st02 TEXT NOT NULL, gs06 TEXT NOT NULL, status TEXT NOT NULL, hold_reason TEXT, reference TEXT NOT NULL,
    po_numbers TEXT NOT NULL, findings TEXT NOT NULL, received_at TEXT NOT NULL
  ) WITHOUT ROWID`,
  `CREATE INDEX transactions_file ON transactions (file_id)`,
  `CREATE INDEX transactions_held ON transactions (id) WHERE status = 'held'`,
  // A wire key is applied at most once, whichever file brings it.
  `CREATE UNIQUE INDEX transactions_wire ON transactions (wire_key) WHERE status = 'applied'`,
  // So is a supplier's own document number.
  `CREATE UNIQUE INDEX transactions_reference ON transactions (partner_id, st01, reference) WHERE status = 'applied' AND st01 IN ('810', '856')`,
  `CREATE TABLE transaction_orders (
    order_id TEXT NOT NULL, transaction_id TEXT NOT NULL, PRIMARY KEY (order_id, transaction_id)
  ) WITHOUT ROWID`,
  `CREATE INDEX transaction_orders_tx ON transaction_orders (transaction_id)`,

  // What applied documents say about an order, one row per document line. Reconciliation reads only these.
  `CREATE TABLE order_facts (
    order_id TEXT NOT NULL, transaction_id TEXT NOT NULL, ordinal INTEGER NOT NULL, st01 TEXT NOT NULL,
    isbn13 TEXT, shipping INTEGER NOT NULL DEFAULT 0, backordered INTEGER NOT NULL DEFAULT 0,
    cancelled INTEGER NOT NULL DEFAULT 0, substituted INTEGER NOT NULL DEFAULT 0, shipped INTEGER NOT NULL DEFAULT 0,
    invoiced INTEGER NOT NULL DEFAULT 0, net_numerator TEXT, net_denominator TEXT,
    list_numerator TEXT, list_denominator TEXT, currency TEXT,
    PRIMARY KEY (order_id, transaction_id, ordinal)
  ) WITHOUT ROWID`,

  `CREATE TABLE shipments (
    transaction_id TEXT PRIMARY KEY, partner_id TEXT NOT NULL, shipment_id TEXT NOT NULL, ship_date TEXT,
    carton_count INTEGER NOT NULL, unit_count INTEGER NOT NULL, received_at TEXT NOT NULL
  ) WITHOUT ROWID`,
  // The 856 pack graph as receiving will scan it.
  `CREATE TABLE shipment_packs (
    transaction_id TEXT NOT NULL, hl INTEGER NOT NULL, parent_hl INTEGER, kind TEXT NOT NULL, sscc TEXT,
    PRIMARY KEY (transaction_id, hl)
  ) WITHOUT ROWID`,
  `CREATE INDEX shipment_packs_sscc ON shipment_packs (sscc) WHERE sscc IS NOT NULL`,
  `CREATE TABLE shipment_items (
    transaction_id TEXT NOT NULL, hl INTEGER NOT NULL, ordinal INTEGER NOT NULL, isbn13 TEXT, po_number TEXT,
    quantity INTEGER, ordered INTEGER NOT NULL, PRIMARY KEY (transaction_id, hl, ordinal)
  ) WITHOUT ROWID`,

  `CREATE TABLE invoices (
    transaction_id TEXT PRIMARY KEY, partner_id TEXT NOT NULL, invoice_number TEXT NOT NULL, invoice_date TEXT NOT NULL,
    currency TEXT, po_numbers TEXT NOT NULL, total_cents INTEGER, residual_cents INTEGER, match TEXT NOT NULL, received_at TEXT NOT NULL
  ) WITHOUT ROWID`,

  `CREATE TABLE outbound (
    id TEXT PRIMARY KEY, partner_id TEXT NOT NULL, kind TEXT NOT NULL, environment TEXT NOT NULL, file_id TEXT NOT NULL,
    filename TEXT NOT NULL, byte_length INTEGER NOT NULL, sha256 TEXT NOT NULL, isa13 INTEGER NOT NULL, gs06 INTEGER NOT NULL,
    refs TEXT NOT NULL, sent_group TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT, last_error TEXT, ack_status TEXT NOT NULL DEFAULT 'none', ack_issues TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL, sent_at TEXT, acknowledged_at TEXT
  ) WITHOUT ROWID`,
  `CREATE UNIQUE INDEX outbound_isa ON outbound (partner_id, isa13)`,
  `CREATE UNIQUE INDEX outbound_group ON outbound (partner_id, kind, gs06)`,
  `CREATE INDEX outbound_due ON outbound (next_attempt_at) WHERE status = 'queued'`,
  // Pausing a partner clears these rows' next_attempt_at; resuming sets it again.
  `CREATE INDEX outbound_queued_partner ON outbound (partner_id) WHERE status = 'queued'`,
  `CREATE INDEX outbound_open ON outbound (status, id) WHERE status IN ('frozen', 'sending', 'manual', 'failed', 'unknown')`,
  // 850s that went out and have not been answered.
  `CREATE INDEX outbound_unacked ON outbound (sent_at) WHERE kind = '850' AND status = 'sent' AND ack_status = 'none'`,
  `CREATE INDEX outbound_ack_bad ON outbound (acknowledged_at) WHERE ack_status IN ('errors', 'unreported')`,

  `CREATE TABLE ack_obligations (
    id TEXT PRIMARY KEY, file_id TEXT NOT NULL, partner_id TEXT NOT NULL, group_code TEXT NOT NULL, group_control TEXT NOT NULL,
    result TEXT NOT NULL, accepted INTEGER NOT NULL, received INTEGER NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL,
    outbound_id TEXT, created_at TEXT NOT NULL
  ) WITHOUT ROWID`,
  `CREATE INDEX ack_obligations_file ON ack_obligations (file_id)`,
  `CREATE INDEX ack_obligations_due ON ack_obligations (id) WHERE status = 'due'`,
  `CREATE INDEX ack_obligations_outbound ON ack_obligations (outbound_id) WHERE outbound_id IS NOT NULL`,

  // The practice partner's mailbox. Bytes live in blob_chunks.
  `CREATE TABLE sandbox_inbox (
    id TEXT PRIMARY KEY, partner_id TEXT NOT NULL, filename TEXT NOT NULL, document_type TEXT, byte_length INTEGER NOT NULL,
    received_at TEXT NOT NULL, settled_at TEXT
  ) WITHOUT ROWID`,
  `CREATE INDEX sandbox_inbox_pending ON sandbox_inbox (partner_id, id) WHERE settled_at IS NULL`,
];

const V2 = [
  // `key` is the importer's: the ISBN-13, or `sku:` and the SKU. Only a count changes it, once, from SKU to ISBN. `on_hand` is the sum of
  // the item's inventory rows, or null when its stock has never been counted.
  `CREATE TABLE catalogue_items (
    id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, isbn13 TEXT, sku TEXT, title TEXT NOT NULL, contributors TEXT,
    publisher TEXT, format TEXT, product_type TEXT, price_cents INTEGER NOT NULL, tax_class TEXT NOT NULL,
    publication_date TEXT, on_hand INTEGER, in_stock INTEGER GENERATED ALWAYS AS (coalesce(on_hand, 0) > 0) VIRTUAL
  )`,
  // The online store lists items with an ISBN whose tax class is settled, books on the shelf first.
  `CREATE INDEX catalogue_listed ON catalogue_items (in_stock DESC, publication_date DESC, id DESC, isbn13) WHERE isbn13 IS NOT NULL AND tax_class <> 'needs_review'`,
  `CREATE INDEX catalogue_review ON catalogue_items (id) WHERE tax_class = 'needs_review'`,
  // Listed items only, so its match count is the shopper's result count. rowid is catalogue_items.id.
  `CREATE VIRTUAL TABLE catalogue_search USING fts5 (title, contributors, publisher, tokenize = 'unicode61 remove_diacritics 2')`,
  `CREATE TABLE inventory (
    item TEXT NOT NULL, location TEXT NOT NULL, on_hand INTEGER NOT NULL, unit_cost_cents INTEGER, PRIMARY KEY (item, location)
  ) WITHOUT ROWID`,
  `CREATE TABLE customers (
    source_id TEXT PRIMARY KEY, card_code TEXT, name TEXT, email TEXT, phone TEXT, address TEXT, city TEXT, province TEXT,
    postal_code TEXT, marketing_consent INTEGER
  ) WITHOUT ROWID`,
  `CREATE TABLE store_credit (customer TEXT PRIMARY KEY, balance_cents INTEGER NOT NULL) WITHOUT ROWID`,

  // A previewed import. The plan itself is in blob_chunks until it is applied or replaced.
  `CREATE TABLE import_plans (
    id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TEXT NOT NULL, applied_at TEXT, result TEXT
  ) WITHOUT ROWID`,
  `CREATE INDEX import_plans_open ON import_plans (id) WHERE status = 'planned'`,
  `CREATE TABLE import_batches (plan_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, PRIMARY KEY (plan_id, idempotency_key)) WITHOUT ROWID`,

  // One row per till sale, keyed by the till's own sale id. `body` is the exact document it sent.
  `CREATE TABLE sales (
    command_id TEXT PRIMARY KEY, register_id TEXT NOT NULL, receipt_number TEXT NOT NULL, sold_at TEXT NOT NULL,
    business_date TEXT NOT NULL, tax_cents INTEGER NOT NULL, total_cents INTEGER NOT NULL, body TEXT NOT NULL, received_at TEXT NOT NULL
  )`,
  // Orders placed in the online store. `command_id` is the checkout form's key.
  `CREATE TABLE shop_orders (
    id TEXT PRIMARY KEY, command_id TEXT NOT NULL UNIQUE, reference TEXT NOT NULL, status TEXT NOT NULL,
    body TEXT NOT NULL, created_at TEXT NOT NULL, closed_at TEXT
  )`,
  `CREATE INDEX shop_orders_open ON shop_orders (id) WHERE status = 'open'`,
];

const V3 = [
  // One row per physical count. `body` is the command as it was understood, `result` the receipt it returned.
  `CREATE TABLE receipts (
    id TEXT PRIMARY KEY, command_id TEXT NOT NULL UNIQUE, order_id TEXT, body TEXT NOT NULL, result TEXT NOT NULL, received_at TEXT NOT NULL
  ) WITHOUT ROWID`,
  // Copies counted against an order. Kept apart from order_facts, which holds only what documents say.
  `CREATE TABLE order_received (order_id TEXT NOT NULL, isbn13 TEXT NOT NULL, received INTEGER NOT NULL, PRIMARY KEY (order_id, isbn13)) WITHOUT ROWID`,
  // 1 once nothing is left to count, which a billing difference can keep from being complete.
  `ALTER TABLE orders ADD COLUMN counted INTEGER NOT NULL DEFAULT 0`,
  // Orders with books still to count. The open-order list repeats this condition exactly.
  `CREATE INDEX orders_receivable ON orders (id) WHERE counted = 0 AND status IN ('sent', 'acknowledged', 'shipping', 'invoiced')`,
];

const V4 = [
  // One day's sales, for its journal.
  `CREATE INDEX sales_day ON sales (business_date)`,
  `CREATE INDEX shop_orders_collected ON shop_orders (closed_at) WHERE status = 'collected'`,
  // Daily journals as filed. `body` is the exact JSON served; a correction is the next revision.
  `CREATE TABLE journal_filings (
    business_date TEXT NOT NULL, revision INTEGER NOT NULL, command_id TEXT NOT NULL UNIQUE, batch_id TEXT NOT NULL,
    payload_sha256 TEXT NOT NULL, reason TEXT NOT NULL, filed_at TEXT NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY (business_date, revision)
  ) WITHOUT ROWID`,
  `CREATE TRIGGER journal_filings_fixed BEFORE UPDATE ON journal_filings BEGIN SELECT RAISE(ABORT, 'A filed journal never changes.'); END`,
  // The last attempt to tell BorealBooks about each revision.
  `CREATE TABLE journal_notices (
    business_date TEXT NOT NULL, revision INTEGER NOT NULL, status TEXT NOT NULL, at TEXT NOT NULL, error TEXT,
    PRIMARY KEY (business_date, revision)
  ) WITHOUT ROWID`,
];

const V5 = [
  // People who sign in with their own key. Nobody is deleted, so a record's actor can always be looked up.
  // `key_hash` is null for someone who has no working key.
  `CREATE TABLE staff (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL COLLATE NOCASE UNIQUE, role TEXT NOT NULL, active INTEGER NOT NULL,
    key_hash TEXT UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_sign_in_at TEXT
  ) WITHOUT ROWID`,
  // Null is the owner key.
  `ALTER TABLE sessions ADD COLUMN staff_id TEXT`,
  `CREATE INDEX sessions_staff ON sessions (staff_id) WHERE staff_id IS NOT NULL`,
  // Who wrote each record, with their name as it was then. Null on records from before staff sign-in.
  ...["orders", "receipts", "sales"].flatMap((table) => [`ALTER TABLE ${table} ADD COLUMN actor_id TEXT`, `ALTER TABLE ${table} ADD COLUMN actor_name TEXT`]),
];

const V6 = [
  // Why a till sale was accepted but needs a look, or null. `own_rates`: it adds up, but not at this version's tax rates.
  // `store_settings`: the till went by another province or registration than the store has. `future_dated`: its clock was ahead.
  `ALTER TABLE sales ADD COLUMN flag TEXT`,
  `CREATE INDEX sales_flagged ON sales (received_at) WHERE flag IS NOT NULL`,
  // A count taken back. The receipt stays as it was recorded.
  ...["voided_at", "voided_by_id", "voided_by_name"].map((column) => `ALTER TABLE receipts ADD COLUMN ${column} TEXT`),
  `CREATE INDEX receipts_order ON receipts (order_id, id) WHERE order_id IS NOT NULL`,
  // One row per order made with a `command_id`, so sending it again makes no second order. `body` is the command as understood.
  `CREATE TABLE order_commands (command_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, body TEXT NOT NULL) WITHOUT ROWID`,
  // Finds a book imported with its ISBN as the SKU, however that was punctuated. Queries repeat this expression exactly.
  `CREATE INDEX catalogue_bare_sku ON catalogue_items (replace(replace(upper(sku), '-', ''), ' ', '')) WHERE isbn13 IS NULL AND sku IS NOT NULL`,
];

const V7 = [
  // When an import last set stock, for imports applied before that was recorded, so that cancelling an earlier count
  // asks first. A recorded time stays. The plans do not say whether their file had stock in it, and asking when it had
  // none does no harm. An interrupted import may have set stock at a time nobody knows, so it counts as now.
  `INSERT INTO settings (key, value, updated_at)
    SELECT 'stock.imported_at', json_quote(at), strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM (
      SELECT max(CASE
        WHEN status = 'applied' THEN applied_at
        WHEN EXISTS (SELECT 1 FROM import_batches WHERE plan_id = import_plans.id) THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      END) AS at FROM import_plans /* every row */
    ) WHERE at IS NOT NULL
    ON CONFLICT (key) DO NOTHING`,
];

const V8 = [
  // Look up a stored sale by its printed receipt number to start a refund.
  `CREATE INDEX sales_receipt ON sales (receipt_number)`,
  // One row per refund, keyed by the till's idempotency key (`command_id`). `request_body` is the request
  // for replay comparison; `body` is the stored RefundDocument JSON.
  `CREATE TABLE refunds (
    command_id TEXT PRIMARY KEY, refund_number TEXT NOT NULL UNIQUE, sale_id TEXT NOT NULL, receipt_number TEXT NOT NULL,
    refunded_at TEXT NOT NULL, business_date TEXT NOT NULL, tax_cents INTEGER NOT NULL, total_cents INTEGER NOT NULL,
    reason TEXT NOT NULL, request_body TEXT NOT NULL, body TEXT NOT NULL, received_at TEXT NOT NULL,
    actor_id TEXT, actor_name TEXT
  )`,
  // All refunds against one sale, for computing what is still refundable.
  `CREATE INDEX refunds_sale ON refunds (sale_id)`,
  // One day's refunds, for its journal and filing.
  `CREATE INDEX refunds_day ON refunds (business_date, received_at)`,
];

const V9 = [
  // The till a refund was made on, and the drawer its cash came out of. Null on refunds from before drawers.
  `ALTER TABLE refunds ADD COLUMN register_id TEXT`,
  `ALTER TABLE refunds ADD COLUMN drawer_id TEXT`,
  `CREATE INDEX refunds_drawer ON refunds (drawer_id) WHERE drawer_id IS NOT NULL`,
  // A till's sales by the time they were rung up, for finding a drawer's sales. See pos/drawers.ts.
  `CREATE INDEX sales_drawer ON sales (register_id, sold_at)`,
  // One row per drawer, as it stands now. `starts_at` and `ends_at` are by the till's clock, `business_date`
  // is the day it was counted. See pos/drawers.ts.
  `CREATE TABLE drawers (
    id TEXT PRIMARY KEY, drawer_number TEXT NOT NULL UNIQUE, register_id TEXT NOT NULL, starts_at TEXT NOT NULL, ends_at TEXT,
    opening_cents INTEGER NOT NULL, counted_cents INTEGER, left_cents INTEGER, business_date TEXT, previous_id TEXT,
    clock_off INTEGER NOT NULL, late_at TEXT
  )`,
  `CREATE UNIQUE INDEX drawers_open ON drawers (register_id) WHERE ends_at IS NULL`,
  `CREATE INDEX drawers_till ON drawers (register_id, starts_at)`,
  `CREATE INDEX drawers_day ON drawers (business_date) WHERE business_date IS NOT NULL`,
  // Every open, cash in or out, count and correction, as sent. Rows are only ever added.
  `CREATE TABLE drawer_events (
    command_id TEXT PRIMARY KEY, drawer_id TEXT NOT NULL, kind TEXT NOT NULL, cents INTEGER NOT NULL, left_cents INTEGER,
    opening_cents INTEGER, reason TEXT NOT NULL, business_date TEXT NOT NULL, received_at TEXT NOT NULL,
    actor_id TEXT, actor_name TEXT, request TEXT NOT NULL
  )`,
  `CREATE INDEX drawer_events_drawer ON drawer_events (drawer_id)`,
  `CREATE INDEX drawer_events_moved ON drawer_events (business_date) WHERE kind IN ('in', 'out')`,
];

const V10 = [
  // One unified stored-value ledger for gift cards and named customer store credit.
  `CREATE TABLE stored_value_accounts (
    id TEXT PRIMARY KEY,
    account_number TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('gift_card', 'store_credit')),
    status TEXT NOT NULL CHECK (status IN ('active', 'replaced')),
    customer_id TEXT,
    code_hash TEXT UNIQUE,
    code_last4 TEXT,
    balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
    replaced_by TEXT,
    replaces_id TEXT,
    restore_flagged INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX sv_accounts_customer ON stored_value_accounts (customer_id) WHERE kind = 'store_credit'`,
  `CREATE INDEX sv_accounts_kind ON stored_value_accounts (kind, id)`,
  `CREATE INDEX sv_accounts_open_all ON stored_value_accounts (id) WHERE balance_cents > 0`,
  `CREATE INDEX sv_accounts_open ON stored_value_accounts (kind, id) WHERE balance_cents > 0`,
  `CREATE INDEX sv_accounts_restore ON stored_value_accounts (id) WHERE restore_flagged = 1`,
  `CREATE INDEX sv_accounts_restore_kind ON stored_value_accounts (kind, id) WHERE restore_flagged = 1`,

  // Append-only ledger: every balance change records who, when, why, and the sale or refund behind it.
  `CREATE TABLE stored_value_entries (
    id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL UNIQUE,
    command_id TEXT NOT NULL,
    entry_index INTEGER NOT NULL DEFAULT 0,
    account_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('gift_card', 'store_credit')),
    entry_type TEXT NOT NULL,
    delta_cents INTEGER NOT NULL,
    balance_after_cents INTEGER NOT NULL CHECK (balance_after_cents >= 0),
    business_date TEXT NOT NULL,
    created_at TEXT NOT NULL,
    actor_id TEXT,
    actor_name TEXT,
    reason TEXT NOT NULL,
    sale_id TEXT,
    line_id TEXT,
    refund_id TEXT,
    register_id TEXT,
    drawer_id TEXT,
    related_account_id TEXT,
    flagged INTEGER NOT NULL DEFAULT 0,
    cash_paid_cents INTEGER,
    cash_rounding_cents INTEGER
  )`,
  `CREATE UNIQUE INDEX sv_entries_cmd ON stored_value_entries (command_id, entry_index)`,
  `CREATE INDEX sv_entries_account ON stored_value_entries (account_id, seq)`,
  `CREATE INDEX sv_entries_day ON stored_value_entries (business_date, seq)`,
  `CREATE INDEX sv_entries_sale ON stored_value_entries (sale_id) WHERE sale_id IS NOT NULL`,
  `CREATE INDEX sv_entries_refund ON stored_value_entries (refund_id) WHERE refund_id IS NOT NULL`,
  `CREATE INDEX sv_entries_flagged ON stored_value_entries (seq) WHERE flagged = 1`,
  `CREATE INDEX sv_entries_drawer ON stored_value_entries (drawer_id) WHERE drawer_id IS NOT NULL`,
  `CREATE TRIGGER sv_entries_fixed BEFORE UPDATE ON stored_value_entries BEGIN SELECT RAISE(ABORT, 'Stored value ledger entries never change.'); END`,

  // Idempotency store for standalone stored-value and customer commands.
  `CREATE TABLE stored_value_commands (
    command_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    request TEXT NOT NULL,
    response TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) WITHOUT ROWID`,

  // Maintained totals per kind so summary reads visit two rows instead of scanning the table.
  `CREATE TABLE stored_value_summary (
    kind TEXT PRIMARY KEY,
    active_count INTEGER NOT NULL DEFAULT 0,
    open_count INTEGER NOT NULL DEFAULT 0,
    balance_cents INTEGER NOT NULL DEFAULT 0,
    flagged_count INTEGER NOT NULL DEFAULT 0,
    restore_flagged_count INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID`,
  `INSERT INTO stored_value_summary (kind) VALUES ('gift_card')`,
  `INSERT INTO stored_value_summary (kind) VALUES ('store_credit')`,

  // Indexed lookups on the existing customers table for store credit at the till.
  `CREATE INDEX customers_name ON customers (name COLLATE NOCASE, source_id) WHERE name IS NOT NULL`,
  `CREATE INDEX customers_email ON customers (email COLLATE NOCASE) WHERE email IS NOT NULL`,
  `CREATE INDEX customers_card ON customers (card_code) WHERE card_code IS NOT NULL`,

  // Migrate any pre-V10 imported store_credit balances into the unified ledger.
  `INSERT INTO stored_value_accounts (
     id, account_number, kind, status, customer_id, balance_cents, created_at, updated_at
   )
   SELECT
     'sv_mig_' || row_number() OVER (ORDER BY customer),
     'SC-' || row_number() OVER (ORDER BY customer),
     'store_credit',
     'active',
     customer,
     balance_cents,
     strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
     strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
   FROM store_credit /* every row */
   WHERE balance_cents >= 0`,

  `INSERT INTO stored_value_entries (
     id, seq, command_id, entry_index, account_id, kind, entry_type, delta_cents, balance_after_cents,
     business_date, created_at, reason
   )
   SELECT
     'sve_mig_' || row_number() OVER (ORDER BY customer_id),
     row_number() OVER (ORDER BY customer_id),
     'mig:store_credit:' || customer_id,
     0,
     id,
     'store_credit',
     'import',
     balance_cents,
     balance_cents,
     substr(created_at, 1, 10),
     created_at,
     'Imported store credit balance'
   FROM stored_value_accounts /* every row */
   WHERE kind = 'store_credit' AND balance_cents > 0`,

  `INSERT INTO counters (name, value)
   SELECT 'sv_store_credit', n FROM (SELECT count(*) AS n FROM stored_value_accounts /* every row */ WHERE kind = 'store_credit') WHERE n > 0
   ON CONFLICT (name) DO UPDATE SET value = max(value, excluded.value)`,

  `INSERT INTO counters (name, value)
   SELECT 'sv_entry', n FROM (SELECT count(*) AS n FROM stored_value_entries /* every row */) WHERE n > 0
   ON CONFLICT (name) DO UPDATE SET value = max(value, excluded.value)`,

  `UPDATE stored_value_summary
   SET active_count = (SELECT count(*) FROM stored_value_accounts /* every row */ WHERE kind = 'store_credit' AND status = 'active'),
       open_count = (SELECT count(*) FROM stored_value_accounts /* every row */ WHERE kind = 'store_credit' AND balance_cents > 0),
       balance_cents = COALESCE((SELECT sum(balance_cents) FROM stored_value_accounts /* every row */ WHERE kind = 'store_credit'), 0)
   WHERE kind = 'store_credit'`,
];

const V11 = [
  // Append-only record of copies closed short or reopened on a sent supplier order.
  `CREATE TABLE order_closures (
    id TEXT PRIMARY KEY,
    command_id TEXT NOT NULL UNIQUE,
    order_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('close', 'reopen')),
    reason TEXT NOT NULL,
    note TEXT,
    unit_count INTEGER NOT NULL CHECK (unit_count > 0),
    lines TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL,
    actor_id TEXT,
    actor_name TEXT
  ) WITHOUT ROWID`,
  `CREATE INDEX order_closures_order ON order_closures (order_id, id)`,
  // Current closed-short copies per order and ISBN. Kept apart from order_facts and order_received.
  `CREATE TABLE order_closed (
    order_id TEXT NOT NULL,
    isbn13 TEXT NOT NULL,
    closed INTEGER NOT NULL CHECK (closed > 0),
    PRIMARY KEY (order_id, isbn13)
  ) WITHOUT ROWID`,
  // Indexed lookup of open supplier orders for a given ISBN (on-order / reorder figures).
  `CREATE INDEX order_lines_isbn ON order_lines (isbn13, order_id)`,
  // Closed-short orders without unsettled differences leave the open-differences queue.
  `DROP INDEX orders_to_check`,
  `CREATE INDEX orders_to_check ON orders (id) WHERE exception_count > 0 AND status NOT IN ('complete', 'closed', 'rejected')`,
  // Supplier-cancelled copies used to count as settled. On finished orders they are all recorded as closed short,
  // whether or not some arrived anyway, so that nothing reopens them. Staff can see and undo each record. Other
  // orders still short of such copies have them to come again.
  `CREATE TABLE upgrade_closed (order_id TEXT NOT NULL, isbn13 TEXT NOT NULL, closed INTEGER NOT NULL, short INTEGER NOT NULL, finished INTEGER NOT NULL)`,
  `INSERT INTO upgrade_closed (order_id, isbn13, closed, short, finished)
   WITH answers AS (
     SELECT f.order_id, f.isbn13, f.cancelled, f.substituted,
       rank() OVER (PARTITION BY f.order_id, f.isbn13 ORDER BY coalesce(t.received_at, '') DESC, f.transaction_id DESC) AS age
     FROM order_facts f LEFT JOIN transactions t ON t.id = f.transaction_id
     WHERE f.st01 = '855' AND f.isbn13 IS NOT NULL AND f.order_id IN (SELECT id FROM orders WHERE counted = 1 /* every row */)
   ), standing AS (
     SELECT order_id, isbn13, sum(cancelled) AS cancelled, sum(substituted) AS substituted
     FROM answers WHERE age = 1 GROUP BY order_id, isbn13
   )
   SELECT s.order_id, s.isbn13, min(s.cancelled, l.qty - min(s.substituted, l.qty)),
     coalesce(r.received, 0) < l.qty - min(s.substituted, l.qty),
     (SELECT status = 'complete' FROM orders o WHERE o.id = s.order_id)
   FROM standing s /* every row */
   JOIN (SELECT order_id, isbn13, sum(qty) AS qty FROM order_lines GROUP BY order_id, isbn13) l ON l.order_id = s.order_id AND l.isbn13 = s.isbn13
   LEFT JOIN order_received r ON r.order_id = s.order_id AND r.isbn13 = s.isbn13
   WHERE min(s.cancelled, l.qty - min(s.substituted, l.qty)) > 0`,
  `INSERT INTO order_closed (order_id, isbn13, closed) SELECT order_id, isbn13, closed FROM upgrade_closed /* every row */ WHERE finished`,
  `INSERT INTO order_closures (id, command_id, order_id, kind, reason, note, unit_count, lines, body, created_at)
   SELECT 'cl_0_' || o.id, 'upgrade-' || o.id, o.id, 'close', 'cancelled_by_supplier',
     'Recorded on upgrade: the order was already finished.', sum(c.closed),
     json_group_array(json_object('isbn13', c.isbn13, 'quantity', c.closed)), '{}', o.updated_at
   FROM upgrade_closed c /* every row */ JOIN orders o ON o.id = c.order_id WHERE c.finished GROUP BY o.id`,
  `UPDATE orders SET
     status = CASE WHEN id IN (SELECT order_id FROM upgrade_closed /* every row */ WHERE short AND finished) THEN 'closed' ELSE status END,
     exceptions = (SELECT json_group_array(json(e.value)) FROM json_each(orders.exceptions) e WHERE json_extract(e.value, '$.code') <> 'CANCELLED'),
     exception_count = (SELECT count(*) FROM json_each(orders.exceptions) e WHERE json_extract(e.value, '$.code') <> 'CANCELLED')
   WHERE id IN (SELECT order_id FROM upgrade_closed /* every row */ WHERE finished)`,
  `UPDATE orders SET counted = 0 WHERE id IN (SELECT order_id FROM upgrade_closed /* every row */ WHERE short AND NOT finished)`,
  `DROP TABLE upgrade_closed`,
];

const V12 = [
  // Online order stock holds, readiness, shortage flags, and transactional emails.
  `ALTER TABLE catalogue_items ADD COLUMN held INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE catalogue_items ADD COLUMN available_in_stock INTEGER GENERATED ALWAYS AS (coalesce(on_hand, 0) - held > 0) VIRTUAL`,
  `CREATE INDEX catalogue_listed_available ON catalogue_items (available_in_stock DESC, publication_date DESC, id DESC, isbn13) WHERE isbn13 IS NOT NULL AND tax_class <> 'needs_review'`,

  `ALTER TABLE shop_orders ADD COLUMN ready_at TEXT`,
  `ALTER TABLE shop_orders ADD COLUMN stock_short_at TEXT`,
  `CREATE INDEX shop_orders_active ON shop_orders (id) WHERE status IN ('open', 'ready')`,
  `CREATE INDEX shop_orders_active_created ON shop_orders (created_at, id) WHERE status IN ('open', 'ready')`,
  `CREATE INDEX shop_orders_flagged ON shop_orders (id) WHERE status IN ('open', 'ready') AND stock_short_at IS NOT NULL`,

  `CREATE TABLE shop_order_holds (
    order_id TEXT NOT NULL,
    item_key TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    short_qty INTEGER NOT NULL DEFAULT 0 CHECK (short_qty >= 0),
    created_at TEXT NOT NULL,
    PRIMARY KEY (order_id, item_key)
  ) WITHOUT ROWID`,
  `CREATE INDEX shop_order_holds_item ON shop_order_holds (item_key, created_at, order_id)`,
  // Orders already open get holds too, oldest first. A line the shelf covers only in part is held whole,
  // with the rest recorded as short. A line it covers not at all stays a special order.
  `INSERT INTO shop_order_holds (order_id, item_key, quantity, short_qty, created_at)
   WITH wanted AS (
     SELECT o.id AS order_id, json_extract(l.value, '$.isbn13') AS item_key, sum(json_extract(l.value, '$.quantity')) AS quantity, o.created_at
     FROM shop_orders AS o /* every row */, json_each(o.body, '$.lines') AS l
     WHERE o.status = 'open' AND json_extract(l.value, '$.kind') = 'book'
     GROUP BY o.id, item_key
   ), queued AS (
     SELECT *, coalesce(sum(quantity) OVER (PARTITION BY item_key ORDER BY created_at, order_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS ahead
     FROM wanted
   )
   SELECT order_id, item_key, quantity, max(0, quantity - (on_hand - ahead)), queued.created_at
   FROM queued JOIN catalogue_items ON key = item_key WHERE on_hand - ahead > 0`,
  `UPDATE catalogue_items SET held = (SELECT sum(quantity) FROM shop_order_holds WHERE item_key = key)
   WHERE key IN (SELECT item_key FROM shop_order_holds /* every row */)`,
  `UPDATE shop_orders SET stock_short_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
   WHERE id IN (SELECT order_id FROM shop_order_holds /* every row */ WHERE short_qty > 0)`,

  `CREATE TABLE shop_order_emails (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('order_received', 'shop_new_order', 'ready_for_pickup')),
    recipient TEXT NOT NULL,
    locale TEXT NOT NULL,
    service TEXT,
    status TEXT NOT NULL CHECK (status IN ('queued', 'sending', 'retry', 'sent', 'failed', 'review', 'unconfigured', 'dismissed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    maybe_sent INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    message_json TEXT NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    sent_at TEXT
  ) WITHOUT ROWID`,
  `CREATE UNIQUE INDEX shop_order_emails_once ON shop_order_emails (order_id, kind)`,
  `CREATE INDEX shop_order_emails_due ON shop_order_emails (next_attempt_at) WHERE status IN ('queued', 'retry', 'sending')`,
  `CREATE INDEX shop_order_emails_failed ON shop_order_emails (updated_at, id) WHERE status IN ('failed', 'review')`,
];

const V13 = [
  // Optional supplier minimum order in cents (CAD), shown on Friday Reorder when stored.
  `ALTER TABLE partners ADD COLUMN min_order_cents INTEGER`,
  // When a catalogue item was first added, when known (null for items from before this step).
  `ALTER TABLE catalogue_items ADD COLUMN created_at TEXT`,
  // Indexed range scan of non-voided delivery counts in a lookback window.
  `CREATE INDEX receipts_received ON receipts (received_at) WHERE voided_at IS NULL`,
  // Per-title standing reorder rules: never suggest, always keep at least N, or preferred supplier.
  `CREATE TABLE reorder_rules (
    isbn13 TEXT PRIMARY KEY,
    never_suggest INTEGER NOT NULL DEFAULT 0 CHECK (never_suggest IN (0, 1)),
    min_stock INTEGER CHECK (min_stock IS NULL OR min_stock > 0),
    partner_id TEXT,
    updated_at TEXT NOT NULL,
    updated_by_id TEXT,
    updated_by_name TEXT,
    CHECK (NOT (never_suggest = 1 AND min_stock IS NOT NULL))
  ) WITHOUT ROWID`,
  `CREATE INDEX reorder_rules_min_stock ON reorder_rules (isbn13) WHERE min_stock IS NOT NULL`,
  `CREATE INDEX reorder_rules_never ON reorder_rules (isbn13) WHERE never_suggest = 1`,
  // One row per Friday Reorder run. `command_id` keeps starting a run idempotent.
  `CREATE TABLE reorder_runs (
    id TEXT PRIMARY KEY,
    command_id TEXT UNIQUE,
    lookback_weeks INTEGER NOT NULL CHECK (lookback_weeks BETWEEN 1 AND 52),
    cover_weeks INTEGER NOT NULL CHECK (cover_weeks BETWEEN 1 AND 52),
    as_of_date TEXT NOT NULL,
    window_start_date TEXT NOT NULL,
    history_start_date TEXT,
    sales_count INTEGER NOT NULL DEFAULT 0,
    non_isbn_sold_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('open', 'drafted', 'closed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    actor_id TEXT,
    actor_name TEXT
  ) WITHOUT ROWID`,
  `CREATE INDEX reorder_runs_open ON reorder_runs (id) WHERE status = 'open'`,
  // Suggested titles in a run, their exact formula inputs, user edits, and one-run skips.
  `CREATE TABLE reorder_run_lines (
    run_id TEXT NOT NULL,
    isbn13 TEXT NOT NULL,
    title TEXT NOT NULL,
    publisher TEXT,
    partner_id TEXT,
    partner_source TEXT NOT NULL CHECK (partner_source IN ('title_rule', 'last_ordered', 'none')),
    gross_sold INTEGER NOT NULL,
    returned INTEGER NOT NULL,
    net_sold INTEGER NOT NULL,
    on_hand INTEGER,
    held INTEGER NOT NULL DEFAULT 0,
    free_to_sell INTEGER NOT NULL,
    on_order INTEGER NOT NULL,
    min_stock INTEGER,
    min_stock_by TEXT,
    suggested_qty INTEGER NOT NULL,
    order_qty INTEGER NOT NULL,
    skipped INTEGER NOT NULL DEFAULT 0 CHECK (skipped IN (0, 1)),
    unit_cost_cents INTEGER,
    list_price_cents INTEGER,
    draft_price_basis TEXT CHECK (draft_price_basis IN ('NT', 'SR')),
    draft_price_cents INTEGER,
    flags TEXT NOT NULL DEFAULT '[]',
    draft_order_id TEXT,
    PRIMARY KEY (run_id, isbn13)
  ) WITHOUT ROWID`,
  // At most one draft order per supplier per run, so drafting twice never orders twice.
  `CREATE TABLE reorder_run_drafts (
    run_id TEXT NOT NULL,
    partner_id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (run_id, partner_id)
  ) WITHOUT ROWID`,
];

const V14 = [
  // The replacement ISBNs an 855 names, separated by spaces. Null when it names none, and on facts filed before this.
  `ALTER TABLE order_facts ADD COLUMN substitute_isbns TEXT`,
];

const V15 = [
  // One row where the owner overrode a person's role default. A new permission name needs no migration.
  `CREATE TABLE staff_permissions (
    staff_id TEXT NOT NULL,
    permission TEXT NOT NULL,
    allowed INTEGER NOT NULL CHECK (allowed IN (0, 1)),
    PRIMARY KEY (staff_id, permission)
  ) WITHOUT ROWID`,
  // Append-only: who changed an approval setting or someone's permission. subject_id is null for a store setting.
  `CREATE TABLE approval_changes (
    id TEXT PRIMARY KEY,
    at TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    actor_name TEXT NOT NULL,
    subject_id TEXT,
    subject_name TEXT,
    what TEXT NOT NULL,
    old_value INTEGER NOT NULL,
    new_value INTEGER NOT NULL
  ) WITHOUT ROWID`,
  // Who approved a manual stored-value entry or a count correction; null where nobody had to.
  `ALTER TABLE stored_value_entries ADD COLUMN approved_by_id TEXT`,
  `ALTER TABLE stored_value_entries ADD COLUMN approved_by_name TEXT`,
  `ALTER TABLE drawer_events ADD COLUMN approved_by_id TEXT`,
  `ALTER TABLE drawer_events ADD COLUMN approved_by_name TEXT`,
];

const V16 = [
  // A browser the owner trusts as a till. staff_id is who is signed in on it, or null while it is locked.
  `CREATE TABLE till_devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_by TEXT NOT NULL,
    removed_at TEXT,
    staff_id TEXT,
    seq INTEGER NOT NULL DEFAULT 0,
    unlock_seq INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID`,
  `CREATE UNIQUE INDEX till_devices_token ON till_devices (token_hash)`,
  // staff_id is 'owner' for the owner. lookup is a keyed hash that finds the person a PIN belongs to.
  `CREATE TABLE staff_pins (
    staff_id TEXT PRIMARY KEY,
    salt TEXT NOT NULL,
    hash TEXT NOT NULL,
    lookup TEXT NOT NULL,
    set_at TEXT NOT NULL
  ) WITHOUT ROWID`,
  `CREATE INDEX staff_pins_lookup ON staff_pins (lookup)`,
  `CREATE TABLE pin_key (id INTEGER PRIMARY KEY CHECK (id = 1), key TEXT NOT NULL)`,
  // Wrong PINs on one till: in a row, and the times of those in the last hour.
  `CREATE TABLE pin_tries (
    device_id TEXT PRIMARY KEY,
    fails INTEGER NOT NULL,
    wait_until TEXT,
    recent TEXT NOT NULL,
    seq INTEGER NOT NULL
  ) WITHOUT ROWID`,
  // PINs are on in a new store. A store that already exists keeps working as it did: only it has its own
  // record when this runs.
  `INSERT INTO settings (key, value, updated_at) SELECT 'till.pins', 'false', updated_at FROM settings WHERE key = 'tenant'`,
];

const V17 = [
  // Finds an item with an ISBN whose SKU is a scanned barcode, however punctuated. Queries repeat this expression exactly.
  `CREATE INDEX catalogue_isbn_bare_sku ON catalogue_items (replace(replace(upper(sku), '-', ''), ' ', '')) WHERE isbn13 IS NOT NULL AND sku IS NOT NULL`,
  // Matches imported rows to stored items by SKU during import preview and apply without scanning the catalogue.
  `CREATE INDEX catalogue_sku ON catalogue_items (sku) WHERE sku IS NOT NULL`,
];

export const MIGRATIONS: readonly (readonly string[])[] = [V1, V2, V3, V4, V5, V6, V7, V8, V9, V10, V11, V12, V13, V14, V15, V16, V17];

export function migrate(sql: Sql): void {
  sql.run("CREATE TABLE IF NOT EXISTS schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)");
  const current = sql.get<{ version: number }>("SELECT version FROM schema_version WHERE id = 1")?.version ?? 0;
  if (current > MIGRATIONS.length) throw new Error(`Database schema ${current} is newer than this code (${MIGRATIONS.length}).`);
  if (current === MIGRATIONS.length) return;
  sql.tx(() => {
    for (const statements of MIGRATIONS.slice(current)) for (const statement of statements) sql.run(statement);
    sql.run("INSERT INTO schema_version (id, version) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version", MIGRATIONS.length);
  });
}
