// Each test here failed against the code as it stood before the matching fix.
import { describe, expect, it } from "vitest";
import {
  acknowledgeGroup, correlate997, isValidIsbn13, MAX_X12_FINDINGS, normalizeIsbn, parse810, parse855, parseX12,
  renderX12Group, stageInterchanges, summarize855, X12RenderError, type StagedGroup, type StagedTransaction,
} from "../../src/index.ts";
import { ack } from "./support/documents.ts";
import { elapsed } from "./support/config.ts";
import { envelope, latin1, looseTx } from "./support/gen.ts";

// Linear code does each of these in well under a tenth of its bound; the quadratic code overran it.
const LIMIT = 2_500;

const rows = (n: number, row: (i: number) => string[]) => Array.from({ length: n }, (_, i) => row(i));
const manyTransactions = (n: number) => renderX12Group({
  ...envelope(), functional_id: "PO",
  transactions: Array.from({ length: n }, (_, i) => ({ st01: "850", st02: String(i + 1000), body: [] })),
});

describe("quadratic paths", () => {
  it("parses a group of 60,000 transactions (ST02 uniqueness)", () => {
    const wire = manyTransactions(60_000);
    expect(elapsed(() => expect(parseX12(wire).ok).toBe(true))).toBeLessThan(LIMIT);
  });

  it("parses and stages 40,000 empty groups (GS06 uniqueness)", () => {
    const isa = manyTransactions(1).split("\n")[0];
    const groups = rows(40_000, (i) => [String(i + 1)]).map(([n]) => `GS*PO*S1*S2*20260115*1200*${n}*X*004010\nGE*0*${n}\n`).join("");
    const wire = latin1(`${isa}\n${groups}IEA*40000*000000001\n`);
    expect(elapsed(() => expect(stageInterchanges(wire).groups).toHaveLength(40_000))).toBeLessThan(LIMIT);
  });

  it("stages 40,000 transactions with as many framing errors as are reported", () => {
    let seen = 0;
    const wire = latin1(manyTransactions(40_000).replace(/^SE\*2\*/gm, (se) => (++seen % 40 === 0 ? "SE*9*" : se)));
    expect(elapsed(() => {
      const { findings, transactions } = stageInterchanges(wire);
      expect(findings).toHaveLength(MAX_X12_FINDINGS);
      expect(transactions).toHaveLength(40_000);
      expect(transactions.at(-1)!.syntax_errors).toEqual(["4"]);
      expect(transactions.at(-2)!.syntax_errors).toEqual([]);
    })).toBeLessThan(LIMIT);
  });

  it("stops at the findings limit when 40,000 transactions each carry a framing error", () => {
    const wire = latin1(manyTransactions(40_000).replace(/^SE\*2\*/gm, "SE*9*"));
    expect(elapsed(() => {
      const { ok, findings, groups } = stageInterchanges(wire);
      expect([ok, findings.length, findings.at(-1)!.code, groups]).toEqual([false, MAX_X12_FINDINGS + 1, "TOO_MANY_ISSUES", []]);
    })).toBeLessThan(LIMIT);
  });

  it("acknowledges and correlates 40,000 transactions", () => {
    const staged: StagedGroup = stageInterchanges(latin1(manyTransactions(40_000))).groups[0]!;
    expect(elapsed(() => expect(acknowledgeGroup(staged)!.result).toBe("A"))).toBeLessThan(LIMIT);
    const body = acknowledgeGroup(staged)!;
    const sent = [{ sender_id: "A1", receiver_id: "B1", gs01: "PO", gs06: "1", transactions: body.transactions! }];
    const reply = {
      st01: "997", syntax_errors: [],
      document: { type: "997", value: { ...body, status: "accepted", syntax_errors: [], findings: [] } },
    } as unknown as StagedTransaction;
    expect(elapsed(() => expect(correlate997(reply, { gs02: "B1", gs03: "A1" }, sent).issues).toEqual([]))).toBeLessThan(LIMIT);
  });

  it("reads 40,000 distinct TXI and SAC segments on an 810", () => {
    const tax = looseTx("810", rows(40_000, (i) => ["TXI", `T${i}`, "1"]));
    const sac = looseTx("810", rows(40_000, (i) => ["SAC", "C", `S${i}`, "", "", "1"]));
    expect(elapsed(() => parse810(tax))).toBeLessThan(LIMIT);
    expect(elapsed(() => parse810(sac))).toBeLessThan(LIMIT);
  });

  it("summarizes 40,000 distinct unknown 855 status codes", () => {
    const poa = parse855(looseTx("855", [
      ["PO1", "1", "40000", "UN", "1.00", "NT", "EN", "9780000000019"],
      ...rows(40_000, (i) => ack({ code: `z${i}`, qty: 1 })),
    ]));
    expect(elapsed(() => expect(summarize855(poa).held).toBe(true))).toBeLessThan(LIMIT);
  });
});

describe("979-0 is ISMN, not ISBN", () => {
  it("rejects a 9790 EAN as an ISBN-13", () => {
    expect(isValidIsbn13("9790000000001")).toBe(false);
    expect(normalizeIsbn("979-0-0000-0000-1")).toBeNull();
    expect(isValidIsbn13("9791000000008")).toBe(true);
  });
});

describe("illegal writer delimiters", () => {
  const body = { functional_id: "PO", transactions: [{ st01: "850", st02: "0001", body: [["REF", "PD", "A"]] }] };
  it.each([
    ["element equals segment", "*", ">", "*"],
    ["space element", " ", ">", "~"],
  ])("refuses %s instead of writing a file the parser rejects", (_, element, component, segment) => {
    expect(() => renderX12Group({ ...envelope(), ...body, delimiters: { element, component, segment } })).toThrow(X12RenderError);
  });
});

describe("damaged EAN with an add-on", () => {
  it("never reads the first ten digits of a bad 978 barcode as an ISBN-10 for another book", () => {
    expect(normalizeIsbn("978000000300012")).toBeNull();
    expect(normalizeIsbn("978000000001912")).toBe("9780000000019");
  });

  it("does the same for a 978 barcode cut to 12 digits", () => {
    expect(normalizeIsbn("978000000300")).toBeNull();
  });

  it("does not read an unspaced UPC-A as an ISBN-10 with a two-digit add-on", () => {
    expect(normalizeIsbn("012345678905")).toBeNull();
    expect(normalizeIsbn("0123456789 05")).toBe("9780123456786");
  });
});

describe("body segments the parser would reject", () => {
  const write = (body: string[][]) => renderX12Group({ ...envelope(), functional_id: "PO", transactions: [{ st01: "850", st02: "0001", body }] });
  it.each(["ISA", "GS", "ST", "SE", "GE", "IEA"])("refuses an envelope segment %s inside a body", (id) => {
    expect(() => write([[id, "1", "0001"]])).toThrow(X12RenderError);
  });
  it("refuses a segment over 4,096 bytes and accepts one at the limit", () => {
    expect(() => write([["MSG", "A".repeat(4_093)]])).toThrow(X12RenderError);
    expect(parseX12(write([["MSG", "A".repeat(4_092)]])).ok).toBe(true);
  });
});
