import { SETUP_STEPS } from "../src/models.ts";
import type {
  EdiFileDetail, EdiOverview, InspectorView, OrderDetail, OutboundInterchange, Partner, SetupState, Shell, ShopOrder, DirectoryEntry,
} from "../src/index.ts";

export const shell: Shell = { store_name: "Northern Leaf Books", path: "/admin/edi", published: true, attention_count: 0, actor: { name: "Owner", role: "owner" } };
const AT = "2026-12-21T14:05:00Z";

export const partner = (over: Partial<Partner> = {}): Partner => ({
  id: "p1", name: "Maple Book Distribution", distributor_id: null, san: "2000024", mailbox_id: "S2000024", qualifier: "ZZ",
  environment: "production",
  transport: { kind: "sftp", host: "sftp.example.test", port: 22, username: "northernleaf", known_host_fingerprint: "SHA256:synthetic", folders: { inbound: "/out", outbound: "/in", archive: "/done" } },
  has_credential: true, supports_multi_st: true, documents: ["850", "855", "856", "810", "997"], max_po_length: 22, auto_997: true,
  poll_minutes: 30, status: "active", san_confirmed_at: AT, last_polled_at: AT, last_error: null, created_at: AT, updated_at: AT, ...over,
});

export const outbound = (over: Partial<OutboundInterchange> = {}): OutboundInterchange => ({
  id: "o1", partner_id: "p1", partner_name: "Maple Book Distribution", kind: "850", environment: "production", file_id: "f1",
  filename: "po-NL-1042.x12", byte_length: 912, sha256: "ab".repeat(32), isa13: 42, gs06: 42, references: ["NL-1042"], status: "frozen",
  attempts: 0, next_attempt_at: null, last_error: null, ack_status: "none", ack_issues: [], created_at: AT, sent_at: null, acknowledged_at: null, may_have_arrived: false, ...over,
});

export const order = (over: Partial<OrderDetail> = {}): OrderDetail => ({
  id: "r1", partner_id: "p1", partner_name: "Maple Book Distribution", po_number: "NL-1042", order_date: "2026-12-14", currency: "CAD",
  actor_id: "st1", actor_name: "Robin Example", status: "shipping", line_count: 3, unit_count: 12, exception_count: 2, outbound_id: "o1", created_at: AT, updated_at: AT, may_have_been_sent: false,
  backorder: "O", promo_code: null, cancel_after: "2027-01-15",
  lines: [
    { line_no: 1, isbn13: "9780000000019", description: "The Lighthouse Keeper's Almanac", price_basis: "SR", unit_price_cents: 2499, ordered: 6, acknowledged: 6, backordered: 0, cancelled: 0, substituted: 0, shipped: 6, invoiced: 6, received: 0 },
    { line_no: 2, isbn13: "9780000000026", description: "Winter Birds of the Boreal Shield: A Field Guide for Patient People", price_basis: "SR", unit_price_cents: 3200, ordered: 4, acknowledged: 3, backordered: 1, cancelled: 0, substituted: 0, shipped: 3, invoiced: 4, received: 0 },
    { line_no: 3, isbn13: "9780000000033", description: "Small Harbours", price_basis: "NT", unit_price_cents: 1450, ordered: 2, acknowledged: 2, backordered: 0, cancelled: 0, substituted: 0, shipped: 2, invoiced: 2, received: 0 },
  ],
  exceptions: [
    { code: "BACKORDERED", message: "1 copy is backordered: out of stock at the supplier.", isbn13: "9780000000026", transaction_id: "t1" },
    { code: "INVOICED_OVER_SHIPPED", message: "Billed for 4 copies but the shipping notice lists 3. Ask for a credit of 1 copy.", isbn13: "9780000000026", transaction_id: "t3" },
  ],
  documents: [
    { transaction_id: "t2", file_id: "f3", st01: "856", reference: "SHP-7781", status: "applied", received_at: "2026-12-18T10:00:00Z" },
    { transaction_id: "t1", file_id: "f2", st01: "855", reference: "NL-1042", status: "applied", received_at: "2026-12-15T09:30:00Z" },
    { transaction_id: "t3", file_id: "f4", st01: "810", reference: "INV-5520", status: "held", received_at: "2026-12-19T16:45:00Z" },
  ],
  ...over,
});

export const overview = (over: Partial<EdiOverview> = {}): EdiOverview => ({
  hold: null,
  attention: [
    { kind: "send_unknown", title: "Purchase order NL-1043 may not have arrived", detail: "The connection dropped while sending. Ask before resending.", ref_id: "o2", partner_name: "Maple Book Distribution", since: AT },
    { kind: "file_held", title: "A file from an unknown sender is held", detail: "The sender ID does not match any supplier.", ref_id: "f9", partner_name: null, since: AT },
    { kind: "ack_due", title: "Send a receipt for 2 documents", detail: "They are waiting for your 997.", ref_id: "a1", partner_name: "Maple Book Distribution", since: AT },
    { kind: "order_exceptions", title: "Order NL-1042 differs from what was billed", detail: "Billed for 4 copies, shipped 3.", ref_id: "r1", partner_name: "Maple Book Distribution", since: AT },
  ],
  attention_truncated: false,
  partners: [partner(), partner({ id: "p2", name: "Harbour Practice Supplier", environment: "sandbox", transport: { kind: "virtual" }, status: "setup", last_polled_at: null })],
  recent_outbound: [outbound({ status: "sent", sent_at: AT }), outbound({ id: "o2", status: "unknown", references: ["NL-1043"] })],
  recent_inbound: [{ id: "f2", direction: "inbound", partner_id: "p1", partner_name: "Maple Book Distribution", filename: "855-20261215.x12", byte_length: 640, sha256: "cd".repeat(32), source: "transport", status: "processed", hold_reason: null, sender_id: "S2000024", receiver_id: "S1000012", isa13: "000000017", received_at: AT }],
  ...over,
});

export const view = (over: Partial<InspectorView> = {}): InspectorView => {
  const seg = (index: number, id: string, label: string, depth: number, values: string[], findings: InspectorView["file_findings"] = []) => ({
    index, id, label, start: index * 40, end: index * 40 + 39, depth, findings,
    elements: values.map((value, i) => ({ ref: `${id}${String(i + 1).padStart(2, "0")}`, value })),
  });
  return {
    ok: true, byte_length: 640, segment_total: 9, offset: 0, next_offset: null, file_findings: [], raw_preview: null,
    envelopes: [{ sender: "S2000024       ", receiver: "S1000012       ", isa13: "000000017", usage: "T", created: "2026-12-15 09:30", delimiters: { element: "*", component: ">", segment: "~" },
      groups: [{ gs01: "PR", gs06: "17", gs08: "004010", transactions: [{ st01: "855", st02: "0001", first_segment: 3, segment_count: 5, ok: false }] }] }],
    segments: [
      seg(1, "ISA", "Interchange header", 0, ["00", "          ", "00", "          ", "ZZ", "S2000024       ", "ZZ", "S1000012       ", "261215", "0930", "U", "00401", "000000017", "0", "T", ">"]),
      seg(2, "GS", "Group header", 1, ["PR", "S2000024", "S1000012", "20261215", "0930", "17", "X", "004010"]),
      seg(3, "ST", "Transaction header", 2, ["855", "0001"]),
      seg(4, "BAK", "Order reply heading", 2, ["00", "AC", "NL-1042", "20261214"]),
      seg(5, "PO1", "Order line", 2, ["1", "4", "UN", "32.00", "SR", "EN", "9780000000026"]),
      seg(6, "ACK", "Line status", 2, ["IB", "1", "UN"], [{ severity: "warning", code: "BACKORDER", message: "1 copy is backordered.", offset: 240 }]),
      seg(7, "SE", "Transaction trailer", 2, ["5", "0001"]),
      seg(8, "GE", "Group trailer", 1, ["1", "17"]),
      seg(9, "IEA", "Interchange trailer", 0, ["1", "000000017"]),
    ],
    ...over,
  };
};

export const file = (over: Partial<EdiFileDetail> = {}): EdiFileDetail => ({
  id: "f2", direction: "inbound", partner_id: "p1", partner_name: "Maple Book Distribution", filename: "855-20261215.x12", byte_length: 640, sha256: "cd".repeat(32),
  source: "transport", status: "processed", hold_reason: null, sender_id: "S2000024", receiver_id: "S1000012", isa13: "000000017", received_at: AT, findings: [],
  transactions: [{ id: "t1", file_id: "f2", st01: "855", st02: "0001", gs06: "17", status: "applied", hold_reason: null, reference: "NL-1042", po_numbers: ["NL-1042"], findings: [] }],
  obligations: [{ id: "a1", file_id: "f2", partner_id: "p1", group_code: "PR", group_control: "17", result: "A", accepted: 1, received: 1, status: "due", outbound_id: null, created_at: AT }],
  ...over,
});

export const shopOrder = (over: Partial<ShopOrder> = {}): ShopOrder => ({
  id: "w1", reference: "W-12", status: "open", created_at: AT, closed_at: null,
  customer: { name: "Robin Reader", email: "robin@example.test", phone: "555-010-0142" },
  lines: [{ isbn13: "9780000000019", title: "The Lighthouse Keeper's Almanac", quantity: 2, unit_price_cents: 2499, amount_cents: 4998 }],
  tax_cents: 250, total_cents: 5248, ...over,
});

export const directory: DirectoryEntry[] = [
  { id: "maple", name: "Maple Book Distribution", san: "2000024", documents: ["850", "855", "856"], san_source: "Synthetic public list", partner_id: null },
  { id: "cedar", name: "Cedar Ridge Books", san: null, documents: null, san_source: null, partner_id: null },
];

const STEP_TITLES = ["Store profile", "Sales tax", "Your brand", "Catalogue", "Payments, email, shipping", "Suppliers", "Bookkeeping", "Publish"];

export const setup = (over: Partial<SetupState> = {}): SetupState => ({
  steps: SETUP_STEPS.map((step, i) => ({ step, title: STEP_TITLES[i]!, required: ["profile", "tax", "publish"].includes(step), complete: false })),
  current: "profile", published_at: null, profile: null, tax: null, tax_preview: null, brand: null, catalogue: null, providers: null, accounting: null,
  directory, partners: [], credentials_available: false,
  provider_options: {
    payments: [
      { kind: "mock", label: "Practice payments", fields: [] },
      { kind: "cardco", label: "Card processor", fields: [{ name: "environment", label: "Environment", secret: false, required: true, options: ["test", "live"] }, { name: "secret_key", label: "Secret key", secret: true, required: true }] },
      { kind: "cardco_connect", label: "Card processor, connected account", fields: [{ name: "secret_key", label: "Secret key", secret: true, required: true }, { name: "account_id", label: "Account ID", secret: false, required: true }] },
    ],
    email: [{ kind: "mock", label: "Practice email", fields: [] }],
    shipping: [{ kind: "mock", label: "Practice shipping", fields: [] }],
  },
  ...over,
});
