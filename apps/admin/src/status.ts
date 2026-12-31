import { mark, type Tone } from "./ui.ts";
import type { SafeHtml } from "./html.ts";
import type { AckStatus, FileStatus, Invoice, OrderStatus, OutboundStatus, PartnerStatus, TransactionStatus, AckObligation } from "./models.ts";

type Marks<T extends string> = Record<T, [Tone, string]>;
const marker = <T extends string>(marks: Marks<T>) => (status: T): SafeHtml => mark(marks[status][0], marks[status][1]);

export const PARTNER_STATUS: Marks<PartnerStatus> = { setup: ["wait", "Setting up"], active: ["ok", "Active"], paused: ["off", "Paused"] };
export const ORDER_STATUS: Marks<OrderStatus> = {
  draft: ["off", "Draft"],
  frozen: ["wait", "Ready to release"],
  sent: ["wait", "Sent"],
  acknowledged: ["ok", "Confirmed"],
  shipping: ["ok", "Shipping"],
  invoiced: ["ok", "Invoiced"],
  closed: ["off", "Closed short"],
  complete: ["ok", "Complete"],
  rejected: ["bad", "Rejected"],
};
export const OUTBOUND_STATUS: Marks<OutboundStatus> = {
  frozen: ["wait", "Waiting for release"],
  queued: ["wait", "Queued"],
  sending: ["wait", "Sending"],
  sent: ["ok", "Sent"],
  manual: ["warn", "Upload by hand"],
  failed: ["bad", "Not sent"],
  unknown: ["doubt", "Unknown"],
  cancelled: ["off", "Cancelled"],
};
export const ACK_STATUS: Marks<AckStatus> = {
  none: ["off", "No reply yet"],
  accepted: ["ok", "Accepted"],
  errors: ["warn", "Accepted with errors"],
  partial: ["warn", "Partly accepted"],
  rejected: ["bad", "Rejected"],
  unreported: ["doubt", "Not reported"],
};
export const FILE_STATUS: Marks<FileStatus> = { processed: ["ok", "Processed"], held: ["warn", "Held"], outbound: ["off", "Outgoing"] };
export const TRANSACTION_STATUS: Marks<TransactionStatus> = {
  applied: ["ok", "Applied"],
  held: ["warn", "Held"],
  superseded: ["off", "Repeat, ignored"],
  dismissed: ["off", "Dismissed"],
};
export const OBLIGATION_STATUS: Marks<AckObligation["status"]> = { due: ["warn", "To send"], queued: ["wait", "Queued"], sent: ["ok", "Sent"], waived: ["off", "Waived"] };
export const MATCH_STATUS: Marks<Invoice["match"]> = { matched: ["ok", "Matches"], exceptions: ["warn", "Differs"], held: ["bad", "Held"] };

export const partnerStatusMark = marker(PARTNER_STATUS);
export const orderStatusMark = marker(ORDER_STATUS);
export const outboundStatusMark = marker(OUTBOUND_STATUS);
export const ackStatusMark = marker(ACK_STATUS);
export const fileStatusMark = marker(FILE_STATUS);
export const transactionStatusMark = marker(TRANSACTION_STATUS);
export const obligationStatusMark = marker(OBLIGATION_STATUS);
export const matchStatusMark = marker(MATCH_STATUS);
