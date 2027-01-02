// What the control plane shows: the JSON API returns these shapes and the screens render them.
// Plain data only. Times are ISO 8601 UTC, money is integer cents, dates are YYYY-MM-DD.

export type DocumentType = "850" | "855" | "856" | "810" | "997";
export type Environment = "sandbox" | "production";

export interface Finding {
  severity: "error" | "warning";
  code: string;
  message: string;
  offset: number | null;
}

export interface Page<T> {
  items: T[];
  /** Pass back as `cursor` for the next page; null on the last one. */
  next_cursor: string | null;
}

// --- People and backups ---------------------------------------------------------------------------

/** Each role can do everything the ones after it can. */
export const ROLES = ["owner", "manager", "associate"] as const;
export type Role = (typeof ROLES)[number];

/** What a person may do apart from their role, and the roles that may unless the owner says otherwise. */
export const PERMISSIONS = {
  may_refund: ROLES,
  may_approve: ["owner", "manager"],
} as const satisfies Record<string, readonly Role[]>;
export type Permission = keyof typeof PERMISSIONS;
export type Permissions = Record<Permission, boolean>;

export interface StaffMember extends Permissions {
  id: string;
  name: string;
  email: string;
  role: Role;
  active: boolean;
  created_at: string;
  updated_at: string;
  last_sign_in_at: string | null;
}
/** Whether each area asks for approval from those who may not approve. */
export interface ApprovalSettings { refunds: boolean; stored_value: boolean; drawer: boolean }
/** One change to a setting (`subject_id` null) or to one person's permission. */
export interface ApprovalChange {
  at: string;
  actor_id: string;
  actor_name: string;
  subject_id: string | null;
  subject_name: string | null;
  /** An area or a permission. */
  what: string;
  old_value: boolean;
  new_value: boolean;
}
export interface ApprovalsView { settings: ApprovalSettings; changes: ApprovalChange[]; without_pin: string[] }
/** How the tills ask who is there. `pins` off: they sell with nobody signed in. */
export interface TillSettings { pins: boolean; pin_length: 4 | 6; lock_minutes: number }
/** Trusted tills and who has a PIN. Ids are staff ids, or `owner`. */
export interface TillsView extends TillSettings {
  /** Whether any PIN is stored, which a new length would remove. */
  any_pin: boolean;
  tills: { id: string; name: string; created_at: string; created_by: string }[];
  has_pin: string[];
}
/** `sign_in_key` is returned once, when it is made. Only its hash is stored. */
export interface StaffWithKey { staff: StaffMember; sign_in_key: string }

/** Who made a record, with their name at the time. Both are null on records older than staff sign-in. */
export interface Stamp { actor_id: string | null; actor_name: string | null }

/** The deployment's scheduled copies, when it has somewhere to put them. */
export interface BackupStatus {
  scheduled: boolean;
  /** Where scheduled copies are stored, e.g. "Cloudflare R2", or null when off. */
  destination: string | null;
  last_at: string | null;
  /** Size in bytes of the last good scheduled copy, or null if none yet. */
  last_size_bytes: number | null;
  last_sha256: string | null;
  last_error: string | null;
  next_at: string | null;
}

/** One backup file held in the deployment's backup storage. */
export interface StoredBackup {
  id: string;
  created_at: string;
  filename: string;
  byte_length: number;
  sha256: string | null;
}

// --- Trading partners --------------------------------------------------------------------------

export interface SftpTransportSettings {
  kind: "sftp";
  host: string;
  port: number;
  username: string;
  /** OpenSSH SHA256 fingerprint confirmed by the owner, or empty while awaiting first-use confirmation. */
  known_host_fingerprint: string;
  /** Allow older SSH ciphers/KEX/host-key algorithms for legacy supplier servers. Default off. */
  allow_legacy_ciphers?: boolean;
  folders: { inbound: string; outbound: string; archive: string; rejected?: string };
}
/** `virtual` is the built-in practice partner. `manual` means a person moves the files. */
export type TransportSettings = { kind: "virtual" } | { kind: "manual" } | SftpTransportSettings;

export type SftpCheckStatus = "ok" | "warn" | "fail" | "skipped";

export interface SftpFolderCheck {
  label: "inbound" | "outbound" | "archive" | "rejected";
  path: string;
  status: "ok" | "fail";
  detail: string;
}

export interface SftpTestResult {
  ok: boolean;
  checked_at: string;
  host: string;
  port: number;
  observed_fingerprint: string | null;
  observed_key_type: string | null;
  needs_fingerprint_confirmation: boolean;
  fingerprint_changed: boolean;
  steps: {
    reach: { status: SftpCheckStatus; detail: string };
    fingerprint: { status: SftpCheckStatus; detail: string };
    sign_in: { status: SftpCheckStatus; detail: string };
    folders: { status: SftpCheckStatus; detail: string; items: SftpFolderCheck[] };
  };
}

/** `setup` cannot send; `paused` keeps what is queued and sends nothing. */
export type PartnerStatus = "setup" | "active" | "paused";

export interface Partner {
  id: string;
  name: string;
  /** An entry in the public distributor directory, when it came from there. */
  distributor_id: string | null;
  san: string;
  /** ISA/GS mailbox id, usually the SAN with an `S` prefix. */
  mailbox_id: string;
  qualifier: string;
  environment: Environment;
  transport: TransportSettings;
  /** Whether a credential is stored for the transport. The credential itself is never returned. */
  has_credential: boolean;
  supports_multi_st: boolean;
  documents: DocumentType[];
  max_po_length: number;
  /** Answer inbound files with a 997 as soon as they are stored. */
  auto_997: boolean;
  /** Null checks the mailbox only when someone asks. */
  poll_minutes: number | null;
  /** Optional minimum order amount in CAD cents, shown on Friday Reorder. */
  min_order_cents?: number | null;
  status: PartnerStatus;
  /** When the owner confirmed the SAN with the distributor. Required before production. */
  san_confirmed_at: string | null;
  last_polled_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface DirectoryEntry {
  id: string;
  name: string;
  san: string | null;
  documents: DocumentType[] | null;
  san_source: string | null;
  /** The trading partner already set up from this entry, if any. */
  partner_id: string | null;
}

// --- Purchase orders ---------------------------------------------------------------------------

/**
 * draft -> frozen (its 850 bytes are fixed) -> sent -> acknowledged -> shipping -> invoiced -> complete (or closed when closed short).
 * Documents move an order as far as invoiced. Counting the books makes it complete; closing remaining copies short makes it closed.
 * A cancelled interchange returns its orders to draft.
 */
export type OrderStatus = "draft" | "frozen" | "sent" | "acknowledged" | "shipping" | "invoiced" | "closed" | "complete" | "rejected";

export const CLOSE_REASONS = [
  "out_of_print",
  "cancelled_by_supplier",
  "cancelled_by_us",
  "ordered_elsewhere",
  "other",
] as const;
export type CloseReason = (typeof CLOSE_REASONS)[number];

export interface OrderClosureLine {
  isbn13: string;
  quantity: number;
}

export interface OrderClosure extends Stamp {
  id: string;
  command_id: string;
  order_id: string;
  kind: "close" | "reopen";
  reason: CloseReason | "reopened";
  note: string | null;
  unit_count: number;
  lines: OrderClosureLine[];
  created_at: string;
}

export interface OrderSummary extends Stamp {
  id: string;
  partner_id: string;
  partner_name: string;
  po_number: string;
  order_date: string;
  currency: "CAD" | "USD";
  status: OrderStatus;
  line_count: number;
  unit_count: number;
  /** Copies closed short on this order, when any. */
  closed_units?: number;
  exception_count: number;
  outbound_id: string | null;
  created_at: string;
  updated_at: string;
  /** A draft that a restored backup shows as waiting, but that the supplier may already have. */
  may_have_been_sent: boolean;
}

/** Copies at each step, taken from the documents that name this order. */
export interface OrderLine {
  line_no: number;
  isbn13: string;
  description: string;
  price_basis: "SR" | "NT";
  unit_price_cents: number;
  ordered: number;
  acknowledged: number | null;
  backordered: number;
  cancelled: number;
  substituted: number;
  shipped: number;
  invoiced: number;
  /** Copies counted by hand. Never taken from a document. */
  received: number;
  /** Copies closed short by staff. */
  closed?: number;
  /** Closed copies that arrived and were counted anyway. */
  closed_received?: number;
  /** Copies still to come: ordered less counted, substituted and closed. */
  outstanding?: number;
}

export type ExceptionCode =
  | "ORDER_REJECTED" | "NOT_ACKNOWLEDGED" | "ACK_SHORT" | "BACKORDERED" | "CANCELLED" | "SUBSTITUTED"
  | "SHIPPED_OVER_ORDER" | "SHIPPED_NOT_ACKNOWLEDGED" | "COUNTED_OVER_ORDER" | "INVOICED_NOT_SHIPPED" | "INVOICED_OVER_SHIPPED"
  | "INVOICED_CLOSED" | "PRICE_ABOVE_ORDER" | "NOT_ORDERED" | "INVOICE_ARITHMETIC" | "CURRENCY_MISMATCH";

export interface OrderException {
  code: ExceptionCode;
  message: string;
  isbn13: string | null;
  transaction_id: string | null;
}

export interface OrderDocument {
  transaction_id: string;
  file_id: string;
  st01: string;
  reference: string;
  status: TransactionStatus;
  received_at: string;
  /** False for an applied 856 cancellation notice that has no shipment record. */
  has_shipment?: boolean;
}

export interface OrderDetail extends OrderSummary {
  backorder: "O" | "B" | "Y" | "N";
  promo_code: string | null;
  cancel_after: string | null;
  /** Copies the supplier's 855/later file marked cancelled that have not yet been closed by staff. */
  supplier_cancelled_open?: number;
  lines: OrderLine[];
  exceptions: OrderException[];
  documents: OrderDocument[];
  closures?: OrderClosure[];
}

// --- Outbound queue ----------------------------------------------------------------------------

/**
 * frozen    bytes fixed, waiting for someone to release it
 * queued    due to be sent now or at `next_attempt_at`
 * sending   claimed by a send in progress
 * sent      the transport accepted it
 * manual    waiting for a person to upload it and mark it delivered
 * failed    certainly not sent; retry or cancel
 * unknown   may or may not have arrived; ask the partner, then resolve it
 * cancelled never sent
 */
export type OutboundStatus = "frozen" | "queued" | "sending" | "sent" | "manual" | "failed" | "unknown" | "cancelled";
/** What the partner's 997 said. `none` until one arrives. */
export type AckStatus = "none" | "accepted" | "errors" | "partial" | "rejected" | "unreported";

export interface OutboundInterchange {
  id: string;
  partner_id: string;
  partner_name: string;
  kind: "850" | "997";
  environment: Environment;
  file_id: string;
  filename: string;
  byte_length: number;
  sha256: string;
  isa13: number;
  gs06: number;
  /** PO numbers for an 850; the group answered for a 997. */
  references: string[];
  status: OutboundStatus;
  attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  ack_status: AckStatus;
  ack_issues: string[];
  created_at: string;
  sent_at: string | null;
  acknowledged_at: string | null;
  /** This file, or an earlier try of it, may be with the supplier, so cancelling it needs their word that it is not. */
  may_have_arrived: boolean;
}

// --- Inbound files -----------------------------------------------------------------------------

/** `held` needs a person; `processed` had every transaction filed (each keeps its own status). */
export type FileStatus = "processed" | "held" | "outbound";
/** `held` was read but not applied. `superseded` repeats a document already applied. */
export type TransactionStatus = "applied" | "held" | "superseded" | "dismissed";

/** Begins the `sha256` of a file that was set aside unread, so has no contents to hash. */
export const NOT_STORED = "not-stored:";
export interface EdiFileSummary {
  id: string;
  direction: "inbound" | "outbound";
  partner_id: string | null;
  partner_name: string | null;
  filename: string;
  byte_length: number;
  sha256: string;
  source: "upload" | "transport" | "generated";
  status: FileStatus;
  hold_reason: string | null;
  sender_id: string;
  receiver_id: string;
  isa13: string;
  received_at: string;
}

export interface EdiTransactionSummary {
  id: string;
  file_id: string;
  st01: string;
  st02: string;
  gs06: string;
  status: TransactionStatus;
  hold_reason: string | null;
  /** Invoice number, shipment id, PO number or acknowledged group: whatever names the document. */
  reference: string;
  po_numbers: string[];
  findings: Finding[];
}

/** A 997 this store owes a partner, or has already sent. */
export interface AckObligation {
  id: string;
  file_id: string;
  partner_id: string;
  group_code: string;
  group_control: string;
  result: "A" | "P" | "R";
  accepted: number;
  received: number;
  status: "due" | "queued" | "sent" | "waived";
  outbound_id: string | null;
  created_at: string;
}

export interface EdiFileDetail extends EdiFileSummary {
  findings: Finding[];
  transactions: EdiTransactionSummary[];
  obligations: AckObligation[];
}

// --- Receiving expectations and invoices -------------------------------------------------------

export interface ReceivingItem {
  isbn13: string | null;
  title?: string | null;
  po_number: string | null;
  order_id?: string | null;
  quantity: number | null;
  /** False when the order it names does not list this ISBN. */
  ordered: boolean;
}
export interface ReceivingPack {
  /** HL occurrence in the 856, unique within the shipment. */
  hl: number;
  parent_hl: number | null;
  kind: "shipment" | "order" | "pallet" | "carton" | "item";
  sscc: string | null;
  items: ReceivingItem[];
}
export interface Shipment {
  transaction_id: string;
  partner_id: string;
  partner_name: string;
  environment: Environment;
  shipment_id: string;
  ship_date: string | null;
  carton_count: number;
  unit_count: number;
  received_at: string;
}
export interface ShipmentDetail extends Shipment {
  packs: ReceivingPack[];
}

export interface Invoice {
  transaction_id: string;
  file_id?: string;
  partner_id: string;
  partner_name: string;
  environment: Environment;
  invoice_number: string;
  invoice_date: string;
  currency: string | null;
  po_numbers: string[];
  /** Orders in this store that the invoice names, when known. */
  orders?: { id: string; po_number: string }[];
  total_cents: number | null;
  /** Declared total less the total worked out from lines, freight and tax. Null when it cannot be. */
  residual_cents: number | null;
  /** `matched` agrees with the order and the shipment and adds up. */
  match: "matched" | "exceptions" | "held";
  /** Plain labels for prices on this invoice that are above the linked order's or its own list price. */
  price_warnings?: string[];
  received_at: string;
}

// --- Counting deliveries into stock --------------------------------------------------------------

export interface OpenOrderLine {
  isbn13: string;
  title: string;
  /** 0 for a book that a shipping notice or a count names but the order does not. */
  ordered: number;
  acknowledged: number | null;
  backordered?: number;
  cancelled?: number;
  substituted?: number;
  /** Copies the shipping notices (856) list. A hint only: null when no notice has come for this order. */
  expected: number | null;
  /** Copies counted so far. */
  received: number;
  /** Copies closed short by staff. */
  closed?: number;
  /** Closed copies that arrived and were counted anyway. */
  closed_received?: number;
  /** Copies still to come: ordered less counted, substituted and closed. */
  outstanding: number;
  in_catalogue: boolean;
  /** The selling price: the catalogue's, else the order's Canadian list price, else null. */
  price_cents: number | null;
  /** Plain warning when a supplier document quotes this line's price above the order. */
  price_warning?: string;
}
/** A purchase order with copies still to count. */
export interface OpenOrder {
  id: string;
  partner_id: string;
  partner_name: string;
  po_number: string;
  order_date: string;
  status: OrderStatus;
  ordered: number;
  expected: number | null;
  received: number;
  /** Total copies closed short on this order. */
  closed?: number;
  /** Supplier-cancelled copies not yet closed by staff. */
  supplier_cancelled_open?: number;
  /** The lines' copies still to come, and substitutes not yet counted. */
  outstanding: number;
  shipments: { transaction_id: string; shipment_id: string; carton_count: number }[];
  /** Price differences found on this order's supplier documents. Empty or absent when none. */
  price_warnings?: OrderException[];
  lines: OpenOrderLine[];
}

export interface ReceiptLine {
  isbn13: string;
  title: string;
  quantity: number;
  /** Physical stock on the shelf right after this count. */
  on_hand: number;
  /** Copies held for online orders right after this count (0 on older receipts). */
  held?: number;
  /** Copies free to sell right after this count. */
  free?: number;
  on_order: boolean;
  /** The count put this book in the catalogue. */
  added: boolean;
  /** Not offered at the till or online until someone settles its tax class. */
  needs_review: boolean;
}
/**
 * One recorded count. What was counted never changes, so sending the same command again returns the same
 * receipt. A cancelled count took its copies back off stock; the three `voided_` fields say when and by whom.
 */
export interface Receipt extends Stamp {
  id: string;
  command_id: string;
  /** Null for a delivery without a purchase order. */
  order_id: string | null;
  po_number: string | null;
  /** The order's status right after this count. */
  order_status: OrderStatus | null;
  /** Packing slip number or a note. */
  reference: string | null;
  unit_count: number;
  lines: ReceiptLine[];
  received_at: string;
  voided_at: string | null;
  voided_by_id: string | null;
  voided_by_name: string | null;
  /** Set when it was cancelled with stock left as a later import had set it. */
  stock_kept?: boolean;
}
export interface VoidResult {
  status: "voided" | "already_voided";
  receipt: Receipt;
}
export interface ReceivingResult {
  status: "recorded" | "already_recorded";
  receipt: Receipt;
}

// --- Failure and retry queue -------------------------------------------------------------------

export type AttentionKind = "send_failed" | "send_unknown" | "manual_delivery" | "ack_overdue" | "ack_rejected" | "file_held" | "document_held" | "ack_due" | "order_exceptions"
  | "reply_overdue" | "delivery_overdue" | "tax_review" | "digest_failed" | "tax_not_set" | "sale_flagged" | "books_changed" | "mailbox_failing" | "backup_problem"
  | "shop_order_short" | "shop_order_overdue" | "shop_order_email_failed";

export interface AttentionItem {
  kind: AttentionKind;
  title: string;
  detail: string;
  /** What to open: the order for `order_exceptions` and `delivery_overdue`, the obligation for `ack_due`, the file for `file_held` and `document_held`, the sale for `sale_flagged`, the day for `books_changed`, the supplier for `mailbox_failing`, empty for `tax_review`, `digest_failed` and `tax_not_set`, else the outbound file. */
  ref_id: string;
  partner_name: string | null;
  since: string;
}

export interface SendHold {
  reason: "operator" | "restore";
  note: string;
  since: string;
}

export interface EdiOverview {
  hold: SendHold | null;
  attention: AttentionItem[];
  /** True when more items exist than are listed. */
  attention_truncated: boolean;
  partners: Partner[];
  recent_outbound: OutboundInterchange[];
  recent_inbound: EdiFileSummary[];
}

// --- Books export ------------------------------------------------------------------------------

export type JournalStatus = "draft" | "filed";
/** Whether BorealBooks was told about a filed revision. */
export interface JournalNotice { status: "sent" | "failed"; at: string; error: string | null }
export interface JournalRevision {
  business_date: string;
  revision: number;
  status: "filed";
  batch_id: string;
  payload_sha256: string;
  reason: string;
  filed_at: string;
  /** Null when no notice was attempted. */
  notice: JournalNotice | null;
}
/** The parts of a `books.posting_batch/1` the page shows. Amounts are decimal text such as "12.34". */
export interface JournalBatchView {
  payload_sha256: string;
  timezone: string;
  lines: { role: string; side: "debit" | "credit"; amount: string; category?: string | undefined; memo: string }[];
  totals: { debits: string; credits: string; balanced: boolean };
}
export interface JournalDay {
  date: string;
  /** The day is not over at the store, so more sales or refunds may come. */
  provisional: boolean;
  /** What `batch` is: the live draft, or one filed revision. */
  status: JournalStatus;
  revision: number | null;
  batch: JournalBatchView;
  /** Newest first. */
  revisions: JournalRevision[];
  /** Something is filed, and filing now would make a different journal. */
  changed_since_filed: boolean;
  /** Something late reached this day after it was filed, even if it has since cancelled out. Filing clears it. */
  listed_to_file_again?: boolean;
  sale_count: number;
  /** Online orders handed over this day. They are paid at the till, so the till sales already hold them. */
  collected_orders: { count: number; total_cents: number };
}
/** Everything the books page needs. `day` is null, with the reason, when no journal can be built. */
export interface BooksView {
  date: string;
  day: JournalDay | null;
  problem: string | null;
  /** Null when BorealBooks is not told about filings. The secret is never shown. */
  webhook_url: string | null;
}

// --- Online store orders -----------------------------------------------------------------------

export type ShopOrderStatus = "open" | "ready" | "collected" | "cancelled";
export type ShopOrderEmailKind = "order_received" | "shop_new_order" | "ready_for_pickup";
export type ShopOrderEmailStatus = "queued" | "sending" | "retry" | "sent" | "failed" | "review" | "unconfigured" | "dismissed";

export interface ShopOrderEmailSummary {
  id: string;
  kind: ShopOrderEmailKind;
  recipient: string;
  locale: string;
  status: ShopOrderEmailStatus;
  attempts: number;
  error: string | null;
  sent_at: string | null;
  updated_at: string;
}

export interface ShopOrderLine {
  isbn13: string;
  title: string;
  quantity: number;
  unit_price_cents: number;
  amount_cents: number;
  /** Copies currently held for this order (0 for special orders or closed orders). */
  held_quantity: number;
  /** Held copies no longer covered by shelf stock because shelf stock dropped. */
  short_quantity: number;
  /** True when the line had no copies held (placed as a special order). */
  special_order: boolean;
  /** Current stock figures for this title, when known. */
  stock?: { on_hand: number | null; held: number; free: number | null };
}

/** An order from the online store: collected and paid for at the till. */
export interface ShopOrder {
  id: string;
  /** What the shopper was given, such as W-12. */
  reference: string;
  status: ShopOrderStatus;
  locale: "en-CA" | "fr-CA";
  created_at: string;
  ready_at: string | null;
  closed_at: string | null;
  /** Set when shelf stock dropped below held copies for at least one line on this order. */
  stock_short_at: string | null;
  /** True when the order has been open or ready for more than 7 days. */
  overdue: boolean;
  customer: { name: string; email: string; phone?: string };
  lines: ShopOrderLine[];
  tax_cents: number;
  total_cents: number;
  emails: ShopOrderEmailSummary[];
}

// --- Raw X12 inspector -------------------------------------------------------------------------

export interface InspectorElement {
  /** Position name such as BEG03. */
  ref: string;
  value: string;
}
export interface InspectorSegment {
  /** 1-based across the whole file. */
  index: number;
  id: string;
  /** Plain-language name, when the segment is a common one. */
  label: string | null;
  start: number;
  end: number;
  depth: number;
  elements: InspectorElement[];
  findings: Finding[];
}
export interface InspectorEnvelope {
  sender: string;
  receiver: string;
  isa13: string;
  usage: string;
  created: string;
  delimiters: { element: string; component: string; segment: string };
  groups: { gs01: string; gs06: string; gs08: string; transactions: { st01: string; st02: string; first_segment: number; segment_count: number; ok: boolean }[] }[];
}
export interface InspectorView {
  /** False when the file has a framing error. */
  ok: boolean;
  byte_length: number;
  envelopes: InspectorEnvelope[];
  segments: InspectorSegment[];
  segment_total: number;
  offset: number;
  next_offset: number | null;
  /** Findings that do not fall on a segment shown on any page. */
  file_findings: Finding[];
  /** The start of the file as text when it could not be framed at all. */
  raw_preview: string | null;
}

// --- Catalogue ---------------------------------------------------------------------------------

/** An item held back from sale until someone chooses its tax class. */
export interface TaxReviewItem {
  id: number;
  key: string;
  isbn13: string | null;
  sku: string | null;
  title: string;
  contributors: string[] | null;
  publisher: string | null;
  format: string | null;
  product_type: string | null;
  price_cents: number;
  tax_class: string;
  publication_date: string | null;
  on_hand: number | null;
}

// --- Friday Reorder ----------------------------------------------------------------------------

export interface ReorderSettings {
  lookback_weeks: number;
  cover_weeks: number;
}

export type ReorderFlagKind =
  | "stock_never_counted"
  | "negative_stock"
  | "bulk_sale"
  | "partial_stock"
  | "added_recently"
  | "in_draft_order"
  | "no_price";

export interface ReorderFlag {
  kind: ReorderFlagKind;
  message: string;
}

export interface ReorderTitleRule {
  isbn13: string;
  title: string | null;
  never_suggest: boolean;
  min_stock: number | null;
  partner_id: string | null;
  partner_name: string | null;
  updated_at: string;
  updated_by_id: string | null;
  updated_by_name: string | null;
}

export type ReorderSupplierWarningKind = "bill_problem" | "late_delivery" | "cancelled_copies";

export interface ReorderSupplierWarning {
  kind: ReorderSupplierWarningKind;
  label: string;
  detail: string;
  href: string;
}

export interface ReorderLine {
  isbn13: string;
  title: string;
  publisher: string | null;
  partner_id: string | null;
  partner_source: "title_rule" | "last_ordered" | "none";
  gross_sold: number;
  returned: number;
  net_sold: number;
  on_hand: number | null;
  held: number;
  free_to_sell: number;
  on_order: number;
  min_stock: number | null;
  min_stock_by: string | null;
  suggested_qty: number;
  order_qty: number;
  skipped: boolean;
  unit_cost_cents: number | null;
  list_price_cents: number | null;
  draft_price_basis: "NT" | "SR" | null;
  draft_price_cents: number | null;
  reason: string;
  flags: ReorderFlag[];
  draft_order_id: string | null;
}

export interface ReorderDraftLink {
  partner_id: string;
  order_id: string;
  po_number: string | null;
  status: OrderStatus | "deleted";
  created_at: string;
}

export interface ReorderSupplierGroup {
  partner: Pick<Partner, "id" | "name" | "environment" | "status" | "min_order_cents">;
  lines: ReorderLine[];
  active_title_count: number;
  skipped_title_count: number;
  total_copies: number;
  known_cost_cents: number;
  unknown_cost_count: number;
  missing_price_count: number;
  warnings: ReorderSupplierWarning[];
  draft: ReorderDraftLink | null;
}

export interface ReorderRunSummary extends Stamp {
  id: string;
  lookback_weeks: number;
  cover_weeks: number;
  as_of_date: string;
  window_start_date: string;
  status: "open" | "drafted" | "closed";
  title_count: number;
  draft_count: number;
  created_at: string;
  updated_at: string;
}

export interface ReorderRun extends Stamp {
  /** Null when computed as a read-only preview before any run is saved. */
  id: string | null;
  lookback_weeks: number;
  cover_weeks: number;
  as_of_date: string;
  window_start_date: string;
  history_start_date: string | null;
  history_days: number;
  sales_count: number;
  non_isbn_sold_count: number;
  status: "preview" | "open" | "drafted" | "closed";
  created_at: string;
  updated_at: string;
  suppliers: ReorderSupplierGroup[];
  unassigned: ReorderLine[];
  total_active_titles: number;
  total_skipped_titles: number;
  total_copies: number;
  known_cost_cents: number;
  unknown_cost_count: number;
}

export interface ReorderView {
  settings: ReorderSettings;
  today: string;
  run: ReorderRun;
  partners: Pick<Partner, "id" | "name" | "environment" | "status" | "min_order_cents">[];
  rules: ReorderTitleRule[];
  recent_runs: ReorderRunSummary[];
}

// --- Setup wizard ------------------------------------------------------------------------------

export const SETUP_STEPS = ["profile", "tax", "brand", "catalogue", "providers", "suppliers", "accounting", "pins", "publish"] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

export interface StoreProfile {
  store_name: string;
  legal_name: string;
  /** Bare seven-character SAN. */
  san: string;
  mailbox_id: string;
  province: string;
  timezone: string;
  contact_email: string;
  /** Printed on receipts and shown in the online store. Null until entered. */
  street: string | null;
  city: string | null;
  postal_code: string | null;
  phone: string | null;
}
export interface TaxPreviewComponent { kind: string; jurisdiction: string; rate_percent: string; collected_cents: number }
export interface TaxPreview {
  province: string;
  date: string;
  book: { price_cents: number; tax_cents: number; rebate_cents: number; components: TaxPreviewComponent[] };
  merchandise: { price_cents: number; tax_cents: number; components: TaxPreviewComponent[] };
}
export interface TaxSettings {
  gst_hst_number: string | null;
  provincial_tax_number: string | null;
  confirmed_at: string;
  /** False: charges no GST or HST. Missing: registered. */
  gst_hst_registered?: boolean;
}
export interface BrandSettings { display_name: string; tagline: string; accent: string }
export interface CatalogueSettings { source: "empty" | "csv" | "bookmanager" | "onix" }
export interface ProviderChoice {
  kind: string;
  /** Non-secret settings, such as the environment or region. */
  settings: Record<string, string>;
  has_credential: boolean;
}
export interface ProviderSettings { payments: ProviderChoice; email: ProviderChoice; shipping: ProviderChoice }
export interface AccountingSettings {
  export: "none" | "borealbooks";
  source_tenant: string | null;
  legal_entity_ref: string | null;
  start_date: string | null;
}

export interface SetupStepState {
  step: SetupStep;
  title: string;
  required: boolean;
  complete: boolean;
}
export interface SetupState {
  steps: SetupStepState[];
  /** First required step still to do, else `publish`. */
  current: SetupStep;
  published_at: string | null;
  profile: StoreProfile | null;
  tax: TaxSettings | null;
  tax_preview: TaxPreview | null;
  brand: BrandSettings | null;
  catalogue: CatalogueSettings | null;
  providers: ProviderSettings | null;
  accounting: AccountingSettings | null;
  /** How the tills ask who is there, and whether the owner has a PIN. */
  pins: TillSettings & { owner_has_pin: boolean; any_pin: boolean };
  directory: DirectoryEntry[];
  partners: Partner[];
  /** What each provider kind needs, from the contracts package. */
  provider_options: ProviderOptions;
  /** False when the deployment has no credential key, so only practice providers can be saved. */
  credentials_available: boolean;
}
export interface ProviderField { name: string; label: string; secret: boolean; required: boolean; options?: string[] }
export interface ProviderOption { kind: string; label: string; fields: ProviderField[] }
export interface ProviderOptions { payments: ProviderOption[]; email: ProviderOption[]; shipping: ProviderOption[] }
