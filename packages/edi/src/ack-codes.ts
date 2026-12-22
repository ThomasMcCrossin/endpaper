// CBISAC ACK29 detailed line status codes, list v3.5 (the current published list: 54 supported
// codes). v3.6 adds MB/MC but is still a draft, so those two are known-but-draft and an unknown
// code is review work, never guessed into a category.
//
// `effect` is what the line means for what the buyer expects to arrive: shipping now, owed later
// (backorder), not coming (cancelled), or arriving separately. It is never a received quantity.

export type AckEffect = "shipping" | "backordered" | "cancelled" | "separate";
export interface AckCode { code: string; simple: string; meaning: string; effect: AckEffect }

const rows: [string, string, AckEffect, string][] = [
  ["AC", "AC", "shipping", "Shipping"],
  ["AH", "AH", "shipping", "Available for shipping - credit hold"],
  ["AN", "AC", "shipping", "Shipping - new edition/ISBN"],
  ["AO", "AC", "shipping", "Shipping - from other location"],
  ["AR", "AC", "shipping", "Shipping - released for shipment"],
  ["AS", "AC", "shipping", "Shipping - same ISBN"],
  ["AX", "AC", "shipping", "Shipping - free book"],
  ["BA", "BA", "backordered", "Backordered - not yet published"],
  ["BB", "BB", "backordered", "Backordered - reprint under consideration"],
  ["BC", "BA", "backordered", "Backordered - new edition/ISBN - out of stock"],
  ["BD", "BD", "backordered", "Backordered - publication delay"],
  ["BH", "BA", "backordered", "Backordered - credit hold"],
  ["BI", "BO", "backordered", "Backordered - to be re-issued"],
  ["BN", "BO", "backordered", "Backordered - closed for inventory"],
  ["BO", "BO", "backordered", "Backordered - out of stock"],
  ["BP", "BP", "backordered", "Backordered - partial shipment"],
  ["BR", "BR", "backordered", "Backordered - reprint in process"],
  ["BW", "BA", "backordered", "Backordered - awaiting cataloguing"],
  ["BX", "BA", "backordered", "Backordered - not yet published"],
  ["CA", "CA", "cancelled", "Cancelled - not yet published"],
  ["CB", "CB", "cancelled", "Cancelled - not our publication"],
  ["CC", "CC", "cancelled", "Cancelled - customer request"],
  ["CD", "CA", "cancelled", "Cancelled - publication delay"],
  ["CE", "CE", "cancelled", "Cancelled - partial shipment"],
  ["CF", "CA", "cancelled", "Cancelled - current edition unavailable"],
  ["CG", "CG", "cancelled", "Cancelled - no geographical rights"],
  ["CH", "CG", "cancelled", "Cancelled - rights no longer ours"],
  ["CI", "CO", "cancelled", "Cancelled - reprint in process"],
  ["CJ", "OP", "cancelled", "Cancelled - out of print (paper available)"],
  ["CL", "OP", "cancelled", "Cancelled - out of print (cloth available)"],
  ["CN", "CO", "cancelled", "Cancelled - closed for inventory"],
  ["CO", "CO", "cancelled", "Cancelled - out of stock"],
  ["CP", "CP", "cancelled", "Cancelled - price variance exceeded"],
  ["CQ", "CQ", "cancelled", "Cancelled - below minimum order"],
  ["CR", "CR", "cancelled", "Cancelled - reprint in process"],
  ["CU", "CB", "cancelled", "Cancelled - kits not available"],
  ["CV", "CB", "cancelled", "Cancelled - complete set must be ordered"],
  ["CW", "KM", "cancelled", "Cancelled - apply direct, not available from wholesaler"],
  ["CX", "CX", "cancelled", "Cancelled - never published"],
  ["CY", "CB", "cancelled", "Cancelled - not available as book"],
  ["IA", "AC", "shipping", "Shipping - item accepted"],
  ["IB", "BO", "backordered", "Backordered - item backordered"],
  ["IR", "IR", "cancelled", "Cancelled - item rejected"],
  ["IS", "AC", "shipping", "Shipping - item accepted - substitution"],
  ["KC", "KC", "cancelled", "Cancelled - reprint under consideration"],
  ["KH", "KH", "cancelled", "Cancelled - credit hold"],
  ["KI", "KI", "cancelled", "Cancelled - identifier inconsistency"],
  ["KK", "CB", "cancelled", "Cancelled - unknown ISBN"],
  ["KM", "KM", "cancelled", "Cancelled - restricted rights"],
  ["KP", "OP", "cancelled", "Cancelled - out of print"],
  ["KR", "OP", "cancelled", "Cancelled - remaindered"],
  ["KS", "KM", "cancelled", "Cancelled - subscription only"],
  ["OP", "OP", "cancelled", "Cancelled - out of print"],
  ["WI", "WI", "separate", "Shipping separately - non-returnable"],
];

export const CBISAC_ACK_CODES: ReadonlyMap<string, AckCode> = new Map(rows.map(([code, simple, effect, meaning]) => [code, { code, simple, meaning, effect }]));

/** Statuses that cite a credit hold on the buyer's account: shipping (AH), owed (BH) or cancelled (KH). */
export const CREDIT_HOLD_CODES: readonly string[] = ["AH", "BH", "KH"];

/** In the v3.6 draft only: known, but a profile must opt in before they mean anything. */
export const CBISAC_DRAFT_ACK_CODES: ReadonlyMap<string, string> = new Map([
  ["MB", "Managed title backordered (v3.6 draft)"],
  ["MC", "Managed title cancelled (v3.6 draft)"],
]);
