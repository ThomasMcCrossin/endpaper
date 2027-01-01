// What `GET /api/pos/permissions` answers for the signed-in person.
export type ApprovalArea = "refunds" | "stored_value" | "drawer";
export interface PosPermissions {
  may_refund: boolean;
  may_approve: boolean;
  /** True when the area's setting is on and this person may not approve. */
  areas: Record<ApprovalArea, { needs_approval: boolean }>;
}
