// ACK29 detailed line status codes. The codes, and the simpler code each one maps to, come from
// BookNet Canada's "Acknowledgement Code List" v3.5, the current published list of 54 supported
// codes; SOURCES.md links to it. The descriptions are Endpaper's own wording, so read BookNet's list
// for theirs. v3.6 adds MB/MC but is still a draft, so those two are known-but-draft and an unknown
// code is review work, never guessed into a category.
//
// `effect` is what the line means for what the buyer expects to arrive: shipping now, owed later
// (backorder), not coming (cancelled), or arriving separately. It is never a received quantity.

export type AckEffect = "shipping" | "backordered" | "cancelled" | "separate";
export interface AckCode { code: string; simple: string; meaning: string; effect: AckEffect }

const rows: [string, string, AckEffect, string][] = [
  ["AC", "AC", "shipping", "Will ship"],
  ["AH", "AH", "shipping", "Ready to ship once a credit hold is cleared"],
  ["AN", "AC", "shipping", "Will ship, with a newer edition or ISBN"],
  ["AO", "AC", "shipping", "Will ship from another of the supplier's locations"],
  ["AR", "AC", "shipping", "Cleared to leave the warehouse"],
  ["AS", "AC", "shipping", "Will ship under the ISBN you ordered"],
  ["AX", "AC", "shipping", "Will ship at no charge"],
  ["BA", "BA", "backordered", "Owed: the book is not out yet"],
  ["BB", "BB", "backordered", "Owed: the publisher is deciding whether to print more"],
  ["BC", "BA", "backordered", "Owed: out of stock, and a newer edition or ISBN is due"],
  ["BD", "BD", "backordered", "Owed: the release date has slipped"],
  ["BH", "BA", "backordered", "Owed: waiting for a credit hold to clear"],
  ["BI", "BO", "backordered", "Owed: a reissue is planned"],
  ["BN", "BO", "backordered", "Owed: the warehouse is closed for a stock count"],
  ["BO", "BO", "backordered", "Owed: none in stock"],
  ["BP", "BP", "backordered", "Owed: the rest of a line that ships in part"],
  ["BR", "BR", "backordered", "Owed: more copies are being printed"],
  ["BW", "BA", "backordered", "Owed: waiting for library cataloguing"],
  ["BX", "BA", "backordered", "Owed: the book is not out yet"],
  ["CA", "CA", "cancelled", "Not coming: the book is not out yet"],
  ["CB", "CB", "cancelled", "Not coming: this supplier does not publish it"],
  ["CC", "CC", "cancelled", "Not coming: the buyer asked to cancel"],
  ["CD", "CA", "cancelled", "Not coming: the release date has slipped"],
  ["CE", "CE", "cancelled", "Not coming: the rest of a line that ships in part"],
  ["CF", "CA", "cancelled", "Not coming: this edition can't be supplied"],
  ["CG", "CG", "cancelled", "Not coming: the supplier can't sell it in your territory"],
  ["CH", "CG", "cancelled", "Not coming: the supplier no longer holds the rights"],
  ["CI", "CO", "cancelled", "Not coming: more copies are being printed"],
  ["CJ", "OP", "cancelled", "Not coming: the hardcover is out of print, but a paperback is available"],
  ["CL", "OP", "cancelled", "Not coming: the paperback is out of print, but a hardcover is available"],
  ["CN", "CO", "cancelled", "Not coming: the warehouse is closed for a stock count"],
  ["CO", "CO", "cancelled", "Not coming: none in stock"],
  ["CP", "CP", "cancelled", "Not coming: the price is too far from the one ordered"],
  ["CQ", "CQ", "cancelled", "Not coming: the order is under the supplier's minimum"],
  ["CR", "CR", "cancelled", "Not coming: more copies are being printed"],
  ["CU", "CB", "cancelled", "Not coming: the supplier can't supply kits"],
  ["CV", "CB", "cancelled", "Not coming: sold only as a full set"],
  ["CW", "KM", "cancelled", "Not coming: order it from the publisher, not a wholesaler"],
  ["CX", "CX", "cancelled", "Not coming: the book never came out"],
  ["CY", "CB", "cancelled", "Not coming: it is not sold as a book"],
  ["IA", "AC", "shipping", "Accepted, and will ship"],
  ["IB", "BO", "backordered", "Accepted, but owed until later"],
  ["IR", "IR", "cancelled", "Not coming: the supplier refused the line"],
  ["IS", "AC", "shipping", "Accepted, with another book in its place"],
  ["KC", "KC", "cancelled", "Not coming: the publisher is deciding whether to print more"],
  ["KH", "KH", "cancelled", "Not coming: the account is on credit hold"],
  ["KI", "KI", "cancelled", "Not coming: the book's identifiers disagree"],
  ["KK", "CB", "cancelled", "Not coming: the supplier does not recognise the ISBN"],
  ["KM", "KM", "cancelled", "Not coming: sales of this book are restricted"],
  ["KP", "OP", "cancelled", "Not coming: no longer in print"],
  ["KR", "OP", "cancelled", "Not coming: the remaining stock was sold off"],
  ["KS", "KM", "cancelled", "Not coming: sold only to subscribers"],
  ["OP", "OP", "cancelled", "Not coming: no longer in print"],
  ["WI", "WI", "separate", "Sent on its own, and can't be returned"],
];

export const CBISAC_ACK_CODES: ReadonlyMap<string, AckCode> = new Map(rows.map(([code, simple, effect, meaning]) => [code, { code, simple, meaning, effect }]));

/** Statuses that cite a credit hold on the buyer's account: shipping (AH), owed (BH) or cancelled (KH). */
export const CREDIT_HOLD_CODES: readonly string[] = ["AH", "BH", "KH"];

/** In the v3.6 draft only: known, but a profile must opt in before they mean anything. */
export const CBISAC_DRAFT_ACK_CODES: ReadonlyMap<string, string> = new Map([
  ["MB", "Owed: a managed title (v3.6 draft)"],
  ["MC", "Not coming: a managed title (v3.6 draft)"],
]);
