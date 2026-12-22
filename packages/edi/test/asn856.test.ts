import { describe, expect, it } from "vitest";
import {
  computeSscc18,
  isValidSscc,
  parse856,
  type X12Segment,
  type X12Transaction,
} from "../src/index.ts";

const SSCC_A = computeSscc18("10000120000000001");
const SSCC_B = computeSscc18("10000120000000002");

function makeIsbn13(base12: string): string {
  const sum = [...base12].reduce((total, ch, index) => total + Number(ch) * (index % 2 ? 3 : 1), 0);
  return `${base12}${(10 - (sum % 10)) % 10}`;
}

const ISBN_A = makeIsbn13("978199900001");
const ISBN_B = makeIsbn13("978199900002");

function makeTx(rows: string[][], st01 = "856", st02 = "0001"): X12Transaction {
  const all = [["ST", st01, st02], ...rows, ["SE", String(rows.length + 2), st02]];
  const segments: X12Segment[] = all.map((row, index) => ({
    id: row[0]!,
    elements: row.slice(1),
    start: index * 10,
    end: index * 10 + 5,
  }));
  return { st01, st02, segments, start: 0, end: segments.length * 10 };
}

function cleanCartonRows(): string[][] {
  return [
    ["BSN", "00", "SHIP-1001", "20260115", "1030", "0001"],
    ["DTM", "011", "20260115"],
    ["HL", "1", "", "S"],
    ["N1", "ST", "Synthetic Bookstore"],
    ["N1", "SF", "Synthetic Distributor"],
    ["HL", "2", "1", "O"],
    ["PRF", "PO-1001", "", "", "20260110"],
    ["HL", "3", "2", "P"],
    ["MAN", "GM", SSCC_A],
    ["HL", "4", "3", "I"],
    ["LIN", "1", "EN", ISBN_A],
    ["SN1", "", "3", "UN"],
    ["CTT", "4", "3"],
  ];
}

function codes(tx: X12Transaction): string[] {
  return parse856(tx).findings.map((finding) => finding.code);
}

describe("isValidSscc", () => {
  it("accepts valid 18-digit SSCCs", () => {
    expect(isValidSscc(SSCC_A)).toBe(true);
    expect(isValidSscc(SSCC_B)).toBe(true);
  });

  it("rejects an invalid check digit", () => {
    const badCheck = `${SSCC_A.slice(0, 17)}${(Number(SSCC_A[17]) + 1) % 10}`;
    expect(isValidSscc(badCheck)).toBe(false);
  });

  it("rejects 17-digit and 20-digit GS1 00-prefixed values", () => {
    expect(isValidSscc(SSCC_A.slice(0, 17))).toBe(false);
    expect(isValidSscc(`00${SSCC_A}`)).toBe(false);
  });
});

describe("parse856 clean carton hierarchy", () => {
  it("maps S -> O -> P -> I with no findings and resolves the item PO from PRF", () => {
    const asn = parse856(makeTx(cleanCartonRows()));

    expect(asn.findings).toEqual([]);
    expect(asn.complete).toBe(true);
    expect(asn.nodes.map((node) => node.level)).toEqual(["S", "O", "P", "I"]);
    expect(asn.packs).toHaveLength(1);
    expect(asn.packs[0]).toMatchObject({
      kind: "carton",
      hl_occurrences: [2],
      item_occurrences: [3],
    });
    expect(asn.items).toHaveLength(1);
    expect(asn.items[0]).toMatchObject({
      isbn13: ISBN_A,
      announced_qty: 3,
      uom: "UN",
      po_number: "PO-1001",
    });
    expect(asn.ctt).toEqual({ hl_count: 4, quantity: 3 });
  });
});

describe("parse856 pallet hierarchy", () => {
  it("maps S -> O -> T -> P -> I and attaches items to both packs", () => {
    const rows = [
      ["BSN", "00", "SHIP-2002", "20260115", "1030", "0001"],
      ["DTM", "011", "20260115"],
      ["HL", "1", "", "S"],
      ["HL", "2", "1", "O"],
      ["PRF", "PO-2002", "", "", "20260110"],
      ["HL", "3", "2", "T"],
      ["MAN", "GM", SSCC_B],
      ["HL", "4", "3", "P"],
      ["MAN", "GM", SSCC_A],
      ["HL", "5", "4", "I"],
      ["LIN", "1", "EN", ISBN_A],
      ["SN1", "", "2", "UN"],
      ["CTT", "5", "2"],
    ];

    const asn = parse856(makeTx(rows));

    expect(asn.findings).toEqual([]);
    expect(asn.complete).toBe(true);
    expect(asn.packs).toHaveLength(2);
    const pallet = asn.packs.find((pack) => pack.kind === "pallet");
    const carton = asn.packs.find((pack) => pack.kind === "carton");
    expect(pallet?.hl_occurrences).toEqual([2]);
    expect(pallet?.item_occurrences).toEqual([4]);
    expect(carton?.hl_occurrences).toEqual([3]);
    expect(carton?.item_occurrences).toEqual([4]);
  });
});

describe("parse856 MAN qualifier interpretation", () => {
  it("treats MAN CA as opaque by default and validates it as SSCC when requested", () => {
    const rows = cleanCartonRows().map((row) =>
      row[0] === "MAN" ? ["MAN", "CA", SSCC_A] : row,
    );
    const byDefault = parse856(makeTx(rows));
    expect(byDefault.findings).toEqual([]);
    const packNode = byDefault.nodes.find((node) => node.level === "P")!;
    expect(packNode.aliases[0]).toMatchObject({
      qualifier: "CA",
      value: SSCC_A,
      interpretation: "opaque",
      sscc_valid: null,
    });

    const validated = parse856(makeTx(rows), { ca_is_sscc: true });
    expect(validated.findings).toEqual([]);
    const validatedNode = validated.nodes.find((node) => node.level === "P")!;
    expect(validatedNode.aliases[0]).toMatchObject({
      qualifier: "CA",
      value: SSCC_A,
      interpretation: "sscc",
      sscc_valid: true,
    });

    const badSscc = `${SSCC_A.slice(0, 17)}${(Number(SSCC_A[17]) + 1) % 10}`;
    const badRows = rows.map((row) => (row[0] === "MAN" ? ["MAN", "CA", badSscc] : row));
    expect(codes(makeTx(badRows))).not.toContain("SSCC");
    expect(parse856(makeTx(badRows), { ca_is_sscc: true }).findings.map((f) => f.code)).toContain("SSCC");
  });
});

describe("parse856 multi-PO shipment", () => {
  it("resolves each item PO from its order PRF or LIN PO override", () => {
    const rows = [
      ["BSN", "00", "SHIP-3003", "20260115", "1030", "0001"],
      ["DTM", "011", "20260115"],
      ["HL", "1", "", "S"],
      ["HL", "2", "1", "O"],
      ["PRF", "PO-1001", "", "", "20260110"],
      ["HL", "3", "2", "I"],
      ["LIN", "1", "EN", ISBN_A],
      ["SN1", "", "1", "UN"],
      ["HL", "4", "1", "O"],
      ["PRF", "PO-2002", "", "", "20260110"],
      ["HL", "5", "4", "I"],
      ["LIN", "1", "EN", ISBN_B, "PO", "PO-OVERRIDE"],
      ["SN1", "", "1", "UN"],
      ["CTT", "5", "2"],
    ];

    const asn = parse856(makeTx(rows));

    expect(asn.findings).toEqual([]);
    expect(asn.complete).toBe(true);
    expect(asn.nodes.filter((node) => node.level === "O")).toHaveLength(2);
    expect(asn.items.map((item) => item.po_number)).toEqual(["PO-1001", "PO-OVERRIDE"]);
    expect(asn.packs).toEqual([]);
  });
});

describe("parse856 reused pack alias", () => {
  it("groups repeated pack aliases into one AsnPack and emits REUSED_PACK_ALIAS", () => {
    const rows = [
      ["BSN", "00", "SHIP-4004", "20260115", "1030", "0001"],
      ["DTM", "011", "20260115"],
      ["HL", "1", "", "S"],
      ["HL", "2", "1", "O"],
      ["PRF", "PO-1001", "", "", "20260110"],
      ["HL", "3", "2", "P"],
      ["MAN", "GM", SSCC_A],
      ["HL", "4", "3", "I"],
      ["LIN", "1", "EN", ISBN_A],
      ["SN1", "", "1", "UN"],
      ["HL", "5", "2", "P"],
      ["MAN", "GM", SSCC_A],
      ["HL", "6", "5", "I"],
      ["LIN", "1", "EN", ISBN_B],
      ["SN1", "", "1", "UN"],
      ["CTT", "6", "2"],
    ];

    const asn = parse856(makeTx(rows));

    expect(asn.findings.map((finding) => finding.code)).toContain("REUSED_PACK_ALIAS");
    expect(asn.packs).toHaveLength(1);
    expect(asn.packs[0]).toMatchObject({
      kind: "carton",
      hl_occurrences: [2, 4],
      item_occurrences: [3, 5],
    });
  });
});

describe("parse856 fault detection", () => {
  it("reports a missing BSN", () => {
    const rows = cleanCartonRows().filter((row) => row[0] !== "BSN");
    expect(codes(makeTx(rows))).toContain("MISSING_BSN");
  });

  it("reports a missing shipped date DTM 011", () => {
    const rows = cleanCartonRows().map((row) =>
      row[0] === "DTM" ? ["DTM", "001", "20260115"] : row,
    );
    expect(codes(makeTx(rows))).toContain("MISSING_SHIP_DATE");
  });

  it("reports a cyclic HL chain", () => {
    const rows = [
      ["BSN", "00", "SHIP-5005", "20260115", "1030", "0001"],
      ["DTM", "011", "20260115"],
      ["HL", "1", "2", "S"],
      ["HL", "2", "1", "O"],
      ["PRF", "PO-1001", "", "", "20260110"],
      ["CTT", "2", "0"],
    ];
    expect(codes(makeTx(rows))).toContain("CYCLIC_HL");
  });

  it("reports a disconnected HL", () => {
    const rows = [
      ...cleanCartonRows().slice(0, -1),
      ["HL", "5", "", "O"],
      ["PRF", "PO-2002", "", "", "20260110"],
      ["CTT", "5", "3"],
    ];
    expect(codes(makeTx(rows))).toContain("DISCONNECTED_HL");
  });

  it("reports an invalid parent/child hierarchy", () => {
    const rows = [
      ["BSN", "00", "SHIP-6006", "20260115", "1030", "0001"],
      ["DTM", "011", "20260115"],
      ["HL", "1", "", "S"],
      ["HL", "2", "1", "P"],
      ["MAN", "GM", SSCC_A],
      ["HL", "3", "2", "I"],
      ["LIN", "1", "EN", ISBN_A],
      ["SN1", "", "1", "UN"],
      ["CTT", "3", "1"],
    ];
    expect(codes(makeTx(rows))).toContain("HL_STRUCTURE");
  });

  it("reports cross-dock N1 FS", () => {
    const rows = cleanCartonRows();
    rows.splice(3, 0, ["N1", "FS", "Synthetic Dock"]);
    expect(codes(makeTx(rows))).toContain("CROSS_DOCK");
  });

  it("reports a missing PRF on an order HL", () => {
    const rows = cleanCartonRows().filter((row) => row[0] !== "PRF");
    expect(codes(makeTx(rows))).toContain("MISSING_PO");
  });

  it("reports a missing MAN on a pack HL", () => {
    const rows = cleanCartonRows().filter((row) => row[0] !== "MAN");
    expect(codes(makeTx(rows))).toContain("MISSING_MAN");
  });

  it("reports an invalid SSCC", () => {
    const badSscc = `${SSCC_A.slice(0, 17)}${(Number(SSCC_A[17]) + 1) % 10}`;
    const rows = cleanCartonRows().map((row) =>
      row[0] === "MAN" ? ["MAN", "GM", badSscc] : row,
    );
    const asn = parse856(makeTx(rows));
    expect(asn.findings.map((finding) => finding.code)).toContain("SSCC");
    const packNode = asn.nodes.find((node) => node.level === "P")!;
    expect(packNode.aliases[0]).toMatchObject({ interpretation: "sscc", sscc_valid: false });
  });

  it("reports a mismatched CTT", () => {
    const rows = cleanCartonRows().map((row) =>
      row[0] === "CTT" ? ["CTT", "5", "4"] : row,
    );
    expect(codes(makeTx(rows))).toContain("CTT");
  });

  it("reports a non-single-copy UOM", () => {
    const rows = cleanCartonRows().map((row) =>
      row[0] === "SN1" ? ["SN1", "", "3", "CS"] : row,
    );
    expect(codes(makeTx(rows))).toContain("UNIT");
  });

  it("reports an invalid book identity", () => {
    const badIsbn = `${ISBN_A.slice(0, 12)}${(Number(ISBN_A[12]) + 1) % 10}`;
    const rows = cleanCartonRows().map((row) =>
      row[0] === "LIN" ? ["LIN", "1", "EN", badIsbn] : row,
    );
    expect(codes(makeTx(rows))).toContain("BOOK_IDENTITY");
  });
});

describe("parse856 repeated HL numbers", () => {
  const item = (id: string, parent: string, ...ids: string[]) => [
    ["HL", id, parent, "I"],
    ["LIN", "1", "EN", ISBN_A, ...ids],
    ["SN1", "", "1", "UN"],
  ];
  const order = (id: string, po: string) => [["HL", id, "1", "O"], ["PRF", po]];
  const parse = (body: string[][]) => {
    const rows = [["BSN", "00", "SHIP-1001", "20260115", "1030", "0001"], ["DTM", "011", "20260115"], ["HL", "1", "", "S"], ...body];
    const hls = rows.filter((row) => row[0] === "HL").length;
    const qty = rows.filter((row) => row[0] === "SN1").length;
    return parse856(makeTx([...rows, ["CTT", String(hls), String(qty)]]));
  };
  const pos = (asn: ReturnType<typeof parse>) => asn.items.map((i) => i.po_number);
  const packed = (asn: ReturnType<typeof parse>) => asn.packs.flatMap((p) => p.item_occurrences);

  it("resolves no PO through a repeated order number", () => {
    const asn = parse([...order("2", "PO-1"), ...order("2", "PO-2"), ...item("3", "2"), ...item("4", "2")]);
    expect(pos(asn)).toEqual([null, null]);
    expect(asn.findings.map((f) => f.code)).toEqual(["DUPLICATE_HL", "UNRESOLVED_PO"]);
  });

  it("still reports wrong totals when hundreds of items are under a repeated number", () => {
    const rows = [["BSN", "00", "SHIP-1001", "20260115", "1030", "0001"], ["DTM", "011", "20260115"], ["HL", "1", "", "S"],
      ...order("2", "PO-1"), ...order("2", "PO-2"), ...Array.from({ length: 250 }, (_, i) => item(String(i + 3), "2")).flat(), ["CTT", "253", "999"]];
    expect(codes(makeTx(rows))).toEqual(["DUPLICATE_HL", "UNRESOLVED_PO", "CTT"]);
  });

  const cartons = (po2: string, ...ids: string[]) => parse([
    ...order("2", "PO-1"), ["HL", "3", "2", "P"], ["MAN", "GM", SSCC_A], ...item("4", "3", ...ids),
    ...order("5", po2), ["HL", "3", "5", "P"], ["MAN", "GM", SSCC_B], ...item("6", "3", ...ids),
  ]);

  it("resolves neither PO nor pack through a repeated carton number", () => {
    const asn = cartons("PO-2");
    expect(pos(asn)).toEqual([null, null]);
    expect(packed(asn)).toEqual([]);
  });

  it("lets a LIN PO override decide", () => {
    const asn = cartons("PO-2", "PO", "PO-9");
    expect(pos(asn)).toEqual(["PO-9", "PO-9"]);
    expect(packed(asn)).toEqual([]);
  });

  it("uses the only PO the orders name", () => {
    const asn = cartons("PO-1");
    expect(pos(asn)).toEqual(["PO-1", "PO-1"]);
    expect(packed(asn)).toEqual([]);
  });

  it("keeps each PO when only item numbers repeat", () => {
    const asn = parse([...order("2", "PO-1"), ...item("3", "2"), ...order("4", "PO-2"), ...item("3", "4")]);
    expect(pos(asn)).toEqual(["PO-1", "PO-2"]);
    expect(asn.findings.map((f) => f.code)).toEqual(["DUPLICATE_HL"]);
  });
});
