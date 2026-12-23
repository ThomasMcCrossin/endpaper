// Example supplier documents, as body segments, and the envelope that carries them.
import { renderX12Group, type X12GroupInput } from "../../src/index.ts";

export const DATE = "20260115";
export const TIME = "1030";
export const STORE = { name: "Northern Leaf Books", san: "1000012", mailbox: "S1000012" };
export const DISTRIBUTOR = { name: "Maple Book Distribution", san: "2000024", mailbox: "S2000024" };

/** One group holding a transaction per body, numbered 0001 upwards. */
export function group(functional_id: string, st01: string, bodies: string[][][], over: Partial<X12GroupInput> = {}): string {
  return renderX12Group({
    sender_id: STORE.mailbox, receiver_id: DISTRIBUTOR.mailbox, isa13: 1, gs06: 1, usage: "T", date: DATE, time: TIME,
    ...over, functional_id,
    transactions: bodies.map((body, i) => ({ st01, st02: String(i + 1).padStart(4, "0"), body })),
  });
}

const parties = ["BT", "ST", "VN"].map((role) => {
  const who = role === "VN" ? DISTRIBUTOR : STORE;
  return ["N1", role, who.name, "15", who.san];
});

/** An acknowledgement that every copy of each book is accepted. */
export function body855(po: string, lines: { isbn: string; qty: number }[], purpose = "00"): string[][] {
  return [
    ["BAK", purpose, "AC", po, DATE, "", "REF-1", "", "DOC-1", DATE],
    ["CUR", "BY", "CAD"],
    ...parties,
    ...lines.flatMap(({ isbn, qty }, i) => [
      ["PO1", String(i + 1), String(qty), "UN", "10.00", "NT", "EN", isbn],
      ["ACK", "IA", String(qty), "UN", ...new Array<string>(23).fill(""), "BI", "ACK", "AC"],
    ]),
    ["CTT", String(lines.length), String(lines.reduce((n, l) => n + l.qty, 0))],
  ];
}

/** A shipment of one carton holding one book. */
export function body856(ref: string, { po, sscc, isbn, qty }: { po: string; sscc: string; isbn: string; qty: number }): string[][] {
  return [
    ["BSN", "00", ref, DATE, TIME, "0001"], ["DTM", "011", DATE],
    ["HL", "1", "", "S"],
    ["HL", "2", "1", "O"], ["PRF", po, "", "", DATE],
    ["HL", "3", "2", "P"], ["MAN", "GM", sscc],
    ["HL", "4", "3", "I"], ["LIN", "1", "EN", isbn], ["SN1", "", String(qty), "UN"],
    ["CTT", "4", String(qty)],
  ];
}

/** An invoice for one line, which may name its own order. */
export function body810(bill: {
  number: string; po: string; line: { isbn: string; qty: number; net: string; po: string }; tax: string; total: string;
}): string[][] {
  const { isbn, qty, net, po } = bill.line;
  return [
    ["BIG", DATE, bill.number, "", bill.po, "", ""],
    ["CUR", "SE", "CAD"],
    ...parties,
    ["ITD", "01", "3", "", "", "", "", "30"],
    ["DTM", "011", DATE],
    ["IT1", "1", String(qty), "EA", net, "NT", "EN", isbn, "PO", po],
    ["CTP", "", "SLP", net, "", "", "DIS", "1"],
    ["TDS", bill.total],
    ["TXI", "GS", bill.tax],
    ["CTT", "1", String(qty)],
  ];
}
