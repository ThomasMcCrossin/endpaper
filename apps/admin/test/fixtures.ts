import { SETUP_STEPS } from "../src/models.ts";
import type {
  EdiFileDetail, EdiOverview, InspectorView, OpenOrder, OrderDetail, OutboundInterchange, Partner, Receipt, Role, SetupState, Shell,
} from "../src/index.ts";

export const shell: Shell = { store_name: "Northern Leaf Books", path: "/admin/edi", published: true, attention_count: 0, actor: { name: "Owner", role: "owner" } };
export const as = (role: Role): Shell => ({ ...shell, actor: { name: "Robin Example", role } });
export const noForm = { values: {}, errors: {} };
export const AT = "2026-12-21T14:05:00Z";
export const posts = (page: string) => [...page.matchAll(/<form method="post" action="([^"]*)"/g)].map((m) => m[1]!).filter((target) => target !== "/admin/logout");
export const formFor = (page: string, target: string) => new RegExp(`<form method="post" action="${target}"[\\s\\S]*?</form>`).exec(page)?.[0] ?? "";

export const partner = (over: Partial<Partner> = {}): Partner => ({
  id: "p1", name: "Maple Book Distribution", distributor_id: null, san: "2000024", mailbox_id: "S2000024", qualifier: "ZZ", environment: "production",
  transport: { kind: "sftp", host: "sftp.example.test", port: 22, username: "leaf", known_host_fingerprint: "SHA256:x", folders: { inbound: "/out", outbound: "/in", archive: "/done" } },
  has_credential: true, supports_multi_st: true, documents: ["850"], max_po_length: 22, auto_997: true, poll_minutes: 30, status: "active",
  san_confirmed_at: AT, last_polled_at: AT, last_error: null, created_at: AT, updated_at: AT, ...over,
});

export const outbound = (over: Partial<OutboundInterchange> = {}): OutboundInterchange => ({
  id: "o1", partner_id: "p1", partner_name: "Maple Book Distribution", kind: "850", environment: "production", file_id: "f1", filename: "po.x12", byte_length: 912,
  sha256: "ab".repeat(32), isa13: 42, gs06: 42, references: ["NL-1042"], status: "frozen", attempts: 0, next_attempt_at: null, last_error: null,
  ack_status: "none", ack_issues: [], created_at: AT, sent_at: null, acknowledged_at: null, may_have_arrived: false, ...over,
});

export const order = (over: Partial<OrderDetail> = {}): OrderDetail => ({
  id: "r1", partner_id: "p1", partner_name: "Maple Book Distribution", po_number: "NL-1042", order_date: "2026-12-14", currency: "CAD", actor_id: "st1",
  actor_name: "Robin Example", status: "draft", line_count: 1, unit_count: 6, exception_count: 1, outbound_id: "o1", created_at: AT, updated_at: AT,
  may_have_been_sent: false, backorder: "O", promo_code: null, cancel_after: null,
  lines: [{ line_no: 1, isbn13: "9780000000019", description: "Small Harbours", price_basis: "SR", unit_price_cents: 2499, ordered: 6, acknowledged: 6, backordered: 0, cancelled: 0, substituted: 0, shipped: 6, invoiced: 6, received: 0 }],
  exceptions: [{ code: "BACKORDERED", message: "1 copy is backordered.", isbn13: "9780000000019", transaction_id: "t1" }],
  documents: [{ transaction_id: "t1", file_id: "f2", st01: "855", reference: "NL-1042", status: "applied", received_at: AT }],
  ...over,
});

export const file = (over: Partial<EdiFileDetail> = {}): EdiFileDetail => ({
  id: "f2", direction: "inbound", partner_id: "p1", partner_name: "Maple Book Distribution", filename: "855.x12", byte_length: 640, sha256: "cd".repeat(32),
  source: "transport", status: "processed", hold_reason: null, sender_id: "S2000024", receiver_id: "S1000012", isa13: "000000017", received_at: AT, findings: [],
  transactions: [{ id: "t1", file_id: "f2", st01: "855", st02: "0001", gs06: "17", status: "applied", hold_reason: null, reference: "NL-1042", po_numbers: ["NL-1042"], findings: [] }],
  obligations: [{ id: "a1", file_id: "f2", partner_id: "p1", group_code: "PR", group_control: "17", result: "A", accepted: 1, received: 1, status: "due", outbound_id: null, created_at: AT }],
  ...over,
});

export const view = (over: Partial<InspectorView> = {}): InspectorView => ({
  ok: true, byte_length: 640, segment_total: 2, offset: 0, next_offset: null, file_findings: [], raw_preview: null,
  envelopes: [{
    sender: "S2000024", receiver: "S1000012", isa13: "000000017", usage: "T", created: "2026-12-15", delimiters: { element: "*", component: ">", segment: "~" },
    groups: [{ gs01: "PR", gs06: "17", gs08: "004010", transactions: [{ st01: "855", st02: "0001", first_segment: 1, segment_count: 2, ok: false }] }],
  }],
  segments: [
    { index: 1, id: "ST", label: "Transaction header", start: 0, end: 9, depth: 2, findings: [], elements: [{ ref: "ST01", value: "855" }] },
    { index: 2, id: "ACK", label: "Line status", start: 10, end: 19, depth: 2, findings: [{ severity: "warning", code: "BACKORDER", message: "1 copy is short.", offset: 10 }], elements: [] },
  ],
  ...over,
});

export const overview = (over: Partial<EdiOverview> = {}): EdiOverview => ({
  hold: null,
  attention: [{ kind: "ack_due", title: "Send a receipt", detail: "", ref_id: "a1", partner_name: null, since: AT }],
  attention_truncated: false,
  partners: [partner(), partner({ id: "p2", name: "Harbour Supplier" })],
  recent_outbound: [outbound({ status: "sent" })],
  recent_inbound: [file()],
  ...over,
});

export const toCount = (over: Partial<OpenOrder> = {}): OpenOrder => ({
  id: "r1", partner_id: "p1", partner_name: "Maple Book Distribution", po_number: "NL-1042", order_date: "2026-12-14", status: "shipping",
  ordered: 8, expected: 5, received: 1, outstanding: 7, shipments: [{ transaction_id: "t2", shipment_id: "SHP-7781", carton_count: 2 }],
  lines: [
    { isbn13: "9780000000019", title: "Small Harbours", ordered: 6, acknowledged: 6, expected: 5, received: 1, outstanding: 5, in_catalogue: true, price_cents: 2499 },
    { isbn13: "9780000000026", title: "Winter Birds", ordered: 2, acknowledged: null, expected: 0, received: 0, outstanding: 2, in_catalogue: false, price_cents: 3200 },
  ],
  ...over,
});

export const receipt = (over: Partial<Receipt> = {}): Receipt => ({
  id: "rc1", command_id: "c1", order_id: "r1", po_number: "NL-1042", order_status: "shipping", reference: null, unit_count: 3, received_at: AT,
  actor_id: "st1", actor_name: "Robin Example", voided_at: null, voided_by_id: null, voided_by_name: null,
  lines: [{ isbn13: "9780000000019", title: "Small Harbours", quantity: 3, on_hand: 7, on_order: true, added: false, needs_review: false }],
  ...over,
});

export const setup = (over: Partial<SetupState> = {}): SetupState => ({
  steps: SETUP_STEPS.map((step) => ({ step, title: step, required: ["profile", "tax", "publish"].includes(step), complete: false })),
  current: "profile", published_at: null, profile: null, tax: null, tax_preview: null, brand: null, catalogue: null, providers: null, accounting: null,
  directory: [{ id: "maple", name: "Maple Book Distribution", san: "2000024", documents: ["850"], san_source: "Public list", partner_id: null }],
  partners: [], pins: { pins: true, pin_length: 6, lock_minutes: 30, owner_has_pin: false, any_pin: false }, credentials_available: false,
  provider_options: {
    payments: [
      { kind: "mock", label: "Practice payments", fields: [] },
      { kind: "cardco", label: "Card processor", fields: [{ name: "secret_key", label: "Secret key", secret: true, required: true }] },
    ],
    email: [{ kind: "mock", label: "Practice email", fields: [] }],
    shipping: [{ kind: "mock", label: "Practice shipping", fields: [] }],
  },
  ...over,
});
