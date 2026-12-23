import { describe, expect, it } from "vitest";
import { parse856, parseX12, renderX12 } from "../src/index.ts";

const BOOK = "9780000000019";
const OTHER = "9780000000026";
const SSCC = "100001200000000017";
const SSCC_2 = "100001200000000024";

const HEAD = [["BSN", "00", "SHIP-1", "20260115", "1030", "0001"], ["DTM", "011", "20260115"], ["HL", "1", "", "S"]];
const order = (id: string, po: string) => [["HL", id, "1", "O"], ["PRF", po]];
const pack = (id: string, parent: string, ...man: string[]) => [["HL", id, parent, "P"], ["MAN", ...man]];
const item = (id: string, parent: string, isbn = BOOK, qty = 1) =>
  [["HL", id, parent, "I"], ["LIN", "1", "EN", isbn], ["SN1", "", String(qty), "UN"]];
/** One order, one carton, one item of three copies. */
const carton = (...man: string[]) =>
  [...HEAD, ...order("2", "PO-1"), ...pack("3", "2", ...man), ...item("4", "3", BOOK, 3)];

function parse(rows: string[][], profile: { ca_is_sscc?: boolean; ctt?: string[] } = {}) {
  const hls = rows.filter((row) => row[0] === "HL").length;
  const copies = rows.filter((row) => row[0] === "SN1").reduce((n, row) => n + Number(row[2]), 0);
  const parsed = parseX12(renderX12({
    sender_id: "S2000024",
    receiver_id: "S1000012",
    isa13: 1,
    gs06: 1,
    usage: "T",
    date: "20260115",
    time: "1030",
    functional_id: "SH",
    transaction: { st01: "856", st02: "0001", body: [...rows, profile.ctt ?? ["CTT", String(hls), String(copies)]] },
  }));
  return parse856(parsed.interchanges[0]!.groups[0]!.transactions[0]!, profile);
}

const codes = (asn: ReturnType<typeof parse>) => asn.findings.map((finding) => finding.code);
const alias = (asn: ReturnType<typeof parse>) => asn.nodes.flatMap((node) => node.aliases)[0]!;

describe("856 hierarchy", () => {
  it("reads shipment, order, carton and item with PO, SSCC and quantity", () => {
    const asn = parse(carton("GM", SSCC));

    expect(asn.findings).toEqual([]);
    expect(asn.nodes.map((node) => node.level)).toEqual(["S", "O", "P", "I"]);
    expect(asn.items).toEqual([expect.objectContaining({ isbn13: BOOK, announced_qty: 3, po_number: "PO-1" })]);
    expect(asn.packs).toEqual([expect.objectContaining({ kind: "carton", item_occurrences: [3] })]);
    expect(alias(asn).value).toBe(SSCC);
  });

  it("puts an item on both its carton and its pallet", () => {
    const asn = parse([
      ...HEAD, ...order("2", "PO-1"), ["HL", "3", "2", "T"], ["MAN", "GM", SSCC_2],
      ...pack("4", "3", "GM", SSCC), ...item("5", "4"),
    ]);

    expect(asn.findings).toEqual([]);
    expect(asn.packs.map((p) => [p.kind, p.item_occurrences])).toEqual([["pallet", [4]], ["carton", [4]]]);
  });

  it("gives each item the PO of its order, or the one it names itself", () => {
    const asn = parse([
      ...HEAD, ...order("2", "PO-1"), ...item("3", "2"), ...order("4", "PO-2"), ...item("5", "4", OTHER),
    ]);

    expect(asn.findings).toEqual([]);
    expect(asn.items.map((i) => [i.isbn13, i.po_number])).toEqual([[BOOK, "PO-1"], [OTHER, "PO-2"]]);

    const named = parse(carton("GM", SSCC).map((row) => (row[0] === "LIN" ? [...row, "PO", "PO-9"] : row)));
    expect(named.items[0]!.po_number).toBe("PO-9");
  });

  it("resolves no PO or pack through a repeated HL number", () => {
    const orders = parse([...HEAD, ...order("2", "PO-1"), ...order("2", "PO-2"), ...item("3", "2")]);
    const cartons = parse([
      ...HEAD, ...order("2", "PO-1"), ...pack("3", "2", "GM", SSCC), ...item("4", "3"),
      ...pack("3", "2", "GM", SSCC_2), ...item("5", "3"),
    ]);

    expect(codes(orders)).toEqual(["DUPLICATE_HL", "UNRESOLVED_PO"]);
    expect(orders.items[0]!.po_number).toBeNull();
    expect(codes(cartons)).toContain("DUPLICATE_HL");
    // Both cartons are on the one order, so there is no doubt about the PO.
    expect(cartons.items.map((i) => i.po_number)).toEqual(["PO-1", "PO-1"]);
    expect(cartons.packs.flatMap((p) => p.item_occurrences)).toEqual([]);
  });

  it("reports a cycle, an HL cut off from the shipment and one under the wrong parent", () => {
    const cycle = parse([...HEAD.slice(0, 2), ["HL", "1", "2", "S"], ...order("2", "PO-1")]);
    const orphan = parse([...carton("GM", SSCC), ["HL", "5", "", "O"], ["PRF", "PO-2"]]);

    expect(codes(cycle)).toContain("CYCLIC_HL");
    expect(codes(orphan)).toEqual(expect.arrayContaining(["DISCONNECTED_HL", "HL_ROOT"]));
    expect(codes(parse([...HEAD, ...order("2", "PO-1"), ...pack("3", "1", "GM", SSCC)]))).toContain("HL_STRUCTURE");
  });

  it("reports a missing BSN, ship date, PRF or MAN", () => {
    for (const [id, code] of [["BSN", "MISSING_BSN"], ["DTM", "MISSING_SHIP_DATE"], ["PRF", "MISSING_PO"], ["MAN", "MISSING_MAN"]]) {
      expect(codes(parse(carton("GM", SSCC).filter((row) => row[0] !== id)))).toContain(code);
    }
  });

  it("reports a shipment that goes to another address first", () => {
    const rows = carton("GM", SSCC);
    const at = rows.findIndex((row) => row[0] === "PRF") + 1;
    expect(codes(parse([...rows.slice(0, at), ["N1", "FS", "", "15", "2000024"], ...rows.slice(at)]))).toContain("CROSS_DOCK");
  });
});

describe("856 carton labels", () => {
  it("reads an SSCC sent after 00 as the 18-digit form", () => {
    const asn = parse(carton("GM", `00${SSCC}`));

    expect(asn.findings).toEqual([]);
    expect(alias(asn)).toMatchObject({ value: SSCC, raw: `00${SSCC}`, sscc_valid: true });
  });

  it("reports a bad SSCC check digit and keeps the code as sent", () => {
    const asn = parse(carton("GM", "100001200000000018"));

    expect(codes(asn)).toEqual(["SSCC"]);
    expect(alias(asn)).toMatchObject({ value: "100001200000000018", sscc_valid: false });
  });

  it("counts one SSCC sent in both forms as one pack", () => {
    const asn = parse([
      ...HEAD, ...order("2", "PO-1"), ...pack("3", "2", "GM", SSCC), ...item("4", "3"),
      ...pack("5", "2", "AA", `00${SSCC}`), ...item("6", "5"),
    ]);

    expect(codes(asn)).toEqual(["REUSED_PACK_ALIAS"]);
    expect(asn.packs).toEqual([expect.objectContaining({ hl_occurrences: [2, 4], item_occurrences: [3, 5] })]);
  });

  it("keeps CP and CA codes opaque unless the partner sends SSCCs under CA", () => {
    for (const qualifier of ["CP", "CA"]) {
      const asn = parse(carton(qualifier, "BOX-7"));

      expect(asn.findings).toEqual([]);
      expect(alias(asn)).toMatchObject({ value: "BOX-7", interpretation: "opaque", sscc_valid: null });
    }
    expect(codes(parse(carton("CA", "BOX-7"), { ca_is_sscc: true }))).toEqual(["SSCC"]);
  });
});

describe("856 checks", () => {
  it("reports CTT totals that disagree with the HL or copy count", () => {
    expect(codes(parse(carton("GM", SSCC), { ctt: ["CTT", "5", "3"] }))).toEqual(["CTT"]);
    expect(codes(parse(carton("GM", SSCC), { ctt: ["CTT", "4", "4"] }))).toEqual(["CTT"]);
  });

  it("reports a unit other than single copies, a bad ISBN and two different ones", () => {
    const cases = carton("GM", SSCC).map((row) => (row[0] === "SN1" ? ["SN1", "", "3", "CS"] : row));
    const badBook = parse([...HEAD, ...order("2", "PO-1"), ...item("3", "2", "9780000000018")]);

    expect(codes(parse(cases))).toEqual(["UNIT"]);
    expect(codes(badBook)).toContain("BOOK_IDENTITY");
    expect(badBook.items[0]!.isbn13).toBeNull();
    const twoBooks = parse(carton("GM", SSCC).map((row) => (row[0] === "LIN" ? [...row, "EN", OTHER] : row)));
    expect(codes(twoBooks)).toEqual(["BOOK_IDENTITY"]);
  });
});
