import { DATE, DISTRIBUTOR, STORE, TIME } from "./gen.ts";

export interface AckSpec {
  code: string; qty: number; status?: string; date?: string; substitute?: [string, string]; list?: [string, string];
}

export function ack(spec: AckSpec): string[] {
  const row = new Array<string>(30).fill("");
  row[0] = "ACK";
  row[1] = spec.status ?? "IA";
  row[2] = String(spec.qty);
  row[3] = "UN";
  if (spec.date) { row[4] = "068"; row[5] = spec.date; }
  if (spec.substitute) [row[7], row[8]] = spec.substitute;
  [row[27], row[28]] = spec.list ?? ["BI", "ACK"];
  row[29] = spec.code;
  return row;
}

const parties = (role: string[]) => role.map((r) => {
  const who = r === "VN" ? DISTRIBUTOR : STORE;
  return ["N1", r, who.name, "15", who.san];
});

export interface PoaLine { isbn: string; ordered: number; acks: AckSpec[]; extra?: string[][] }

export function body855(po: string, lines: PoaLine[], purpose = "00", type = "AC"): string[][] {
  return [
    ["BAK", purpose, type, po, DATE, "", "REF-1", "", "DOC-1", DATE],
    ["CUR", "BY", "CAD"],
    ...parties(["BT", "ST", "VN"]),
    ...lines.flatMap((l, i) => [
      ["PO1", String(i + 1), String(l.ordered), "UN", "10.00", "NT", "EN", l.isbn],
      ...l.acks.map(ack),
      ...(l.extra ?? []),
    ]),
    ["CTT", String(lines.length), String(lines.reduce((n, l) => n + l.ordered, 0))],
  ];
}

export interface Carton { po: string; sscc: string; items: { isbn: string; qty: number }[] }

/** One shipment: an order loop per purchase order, a pack loop per carton. */
export function body856(ref: string, cartons: Carton[]): string[][] {
  const body: string[][] = [["BSN", "00", ref, DATE, TIME, "0001"], ["DTM", "011", DATE], ["HL", "1", "", "S"]];
  let hl = 1, units = 0;
  for (const po of new Set(cartons.map((c) => c.po))) {
    const order = ++hl;
    body.push(["HL", String(order), "1", "O"], ["PRF", po, "", "", DATE]);
    for (const carton of cartons.filter((c) => c.po === po)) {
      const pack = ++hl;
      body.push(["HL", String(pack), String(order), "P"], ["MAN", "GM", carton.sscc]);
      for (const item of carton.items) {
        body.push(["HL", String(++hl), String(pack), "I"], ["LIN", "1", "EN", item.isbn], ["SN1", "", String(item.qty), "UN"]);
        units += item.qty;
      }
    }
  }
  body.push(["CTT", String(hl), String(units)]);
  return body;
}

export interface BillLine { isbn: string; qty: number; net: string; list?: string; multiplier?: string; po?: string }
export interface Bill {
  number: string; po: string; lines: BillLine[]; tax: string; total: string; freight?: { amount: string; tax: string };
  type?: string;
}

export function body810(bill: Bill): string[][] {
  return [
    ["BIG", DATE, bill.number, "", bill.po, "", "", ...(bill.type ? [bill.type] : [])],
    ["CUR", "SE", "CAD"],
    ...parties(["BT", "ST", "VN"]),
    ["ITD", "01", "3", "", "", "", "", "30"],
    ["DTM", "011", DATE],
    ...bill.lines.flatMap((l, i) => [
      ["IT1", String(i + 1), String(l.qty), "EA", l.net, "NT", "EN", l.isbn, ...(l.po ? ["PO", l.po] : [])],
      ["CTP", "", "SLP", l.list ?? l.net, "", "", "DIS", l.multiplier ?? "1"],
    ]),
    ["TDS", bill.total],
    ["TXI", "GS", bill.tax],
    ...(bill.freight
      ? [["SAC", "C", "G830", "", "", bill.freight.amount, "", "", "", "", "", "", "06"], ["TXI", "GS", bill.freight.tax]]
      : []),
    ["CTT", String(bill.lines.length), String(bill.lines.reduce((n, l) => n + l.qty, 0))],
  ];
}
