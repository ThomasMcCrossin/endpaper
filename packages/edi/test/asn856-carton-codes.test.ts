import { describe, expect, it } from "vitest";
import { computeSscc18, isValidSscc, normalizeSscc, parse856, type X12Segment, type X12Transaction } from "../src/index.ts";

const SSCC = computeSscc18("10000120000000001");
const LONG = `00${SSCC}`;
const BAD_CHECK = `${SSCC.slice(0, 17)}${(Number(SSCC.slice(17)) + 1) % 10}`;

/** One order with one carton loop per entry; each entry is that carton's MAN elements. */
function parse(cartons: string[][], profile: { ca_is_sscc?: boolean } = {}) {
  const rows = [
    ["ST", "856", "0001"],
    ["BSN", "00", "SHIP-1", "20260115", "1030", "0001"],
    ["DTM", "011", "20260115"],
    ["HL", "1", "", "S"],
    ["HL", "2", "1", "O"],
    ["PRF", "PO-1"],
    ...cartons.flatMap((man, i) => [
      ["HL", String(3 + i * 2), "2", "P"],
      ["MAN", ...man],
      ["HL", String(4 + i * 2), String(3 + i * 2), "I"],
      ["LIN", "1", "EN", "9780000000019"],
      ["SN1", "", "1", "UN"],
    ]),
    ["CTT", String(2 + cartons.length * 2), String(cartons.length)],
    ["SE", "0", "0001"],
  ];
  const segments: X12Segment[] = rows.map(([id = "", ...elements], i) => ({ id, elements, start: i * 10, end: i * 10 + 5 }));
  const tx: X12Transaction = { st01: "856", st02: "0001", segments, start: 0, end: segments.length * 10 };
  return parse856(tx, profile);
}

const aliases = (asn: ReturnType<typeof parse>) => asn.nodes.flatMap((n) => n.aliases);
const codes = (asn: ReturnType<typeof parse>) => asn.findings.map((f) => f.code);

describe("normalizeSscc", () => {
  it("returns the 18-digit form, or null", () => {
    expect(normalizeSscc(SSCC)).toBe(SSCC);
    expect(normalizeSscc(LONG)).toBe(SSCC);
    for (const bad of [`01${SSCC}`, `0${SSCC}`, BAD_CHECK, `00${BAD_CHECK}`, ""]) expect(normalizeSscc(bad), bad).toBeNull();
    expect(isValidSscc(LONG)).toBe(false);
  });
});

describe("carton codes on MAN", () => {
  it.each(["GM", "AA"])("reads %s with its application identifier as the 18-digit SSCC", (q) => {
    const asn = parse([[q, LONG]]);
    expect(asn.findings).toEqual([]);
    expect(aliases(asn)[0]).toMatchObject({ qualifier: q, value: SSCC, raw: LONG, interpretation: "sscc", sscc_valid: true });
  });

  it("normalizes CA only when CA is read as an SSCC", () => {
    expect(aliases(parse([["CA", LONG]], { ca_is_sscc: true }))[0]).toMatchObject({ value: SSCC, raw: LONG, sscc_valid: true });
    expect(aliases(parse([["CA", LONG]]))[0]).toMatchObject({ value: LONG, raw: LONG, interpretation: "opaque", sscc_valid: null });
  });

  it("keeps CP as an opaque code without a finding", () => {
    const asn = parse([["CP", "BOX-7"]]);
    expect(asn.findings).toEqual([]);
    expect(aliases(asn)[0]).toMatchObject({ qualifier: "CP", value: "BOX-7", raw: "BOX-7", interpretation: "opaque", sscc_valid: null });
  });

  it.each([`01${SSCC}`, `0${SSCC}`, BAD_CHECK, `00${BAD_CHECK}`])("holds %s as sent", (v) => {
    const asn = parse([["GM", v]]);
    expect(codes(asn)).toEqual(["SSCC"]);
    expect(aliases(asn)[0]).toMatchObject({ value: v, raw: v, sscc_valid: false });
  });

  it.each([["GM", "GM"], ["GM", "AA"]])("groups an 18-digit %s and a 20-digit %s of one SSCC as one pack", (first, second) => {
    const asn = parse([[first, SSCC], [second, LONG]]);
    expect(codes(asn)).toEqual(["REUSED_PACK_ALIAS"]);
    expect(asn.packs.map((p) => p.hl_occurrences)).toEqual([[2, 4]]);
  });

  it("does not call two forms on one carton a reused code", () => {
    const asn = parse([["GM", SSCC, "", "AA", LONG]]);
    expect(asn.findings).toEqual([]);
    expect(asn.packs.map((p) => p.hl_occurrences)).toEqual([[2]]);
  });
});
