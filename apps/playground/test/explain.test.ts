import { readFileSync, readdirSync } from "node:fs";
import { inspectX12 } from "@endpaper/edi";
import { describe, expect, it } from "vitest";
import { cents, dollars, explainSegment } from "../src/explain.ts";

const samples = new URL("../../../packages/edi/samples/", import.meta.url);
const files = ["good", "broken"].flatMap((folder) =>
  readdirSync(new URL(`${folder}/`, samples)).filter((name) => name.endsWith(".edi")).map((name) => `${folder}/${name}`));

/** A segment from its line of X12, with `*` between elements. */
const explain = (line: string, transaction?: string): string => {
  const [id = "", ...values] = line.split("*");
  return explainSegment({ id, elements: values.map((value) => ({ value })) }, { transaction });
};

describe("explainSegment", () => {
  it("has a real sentence for every segment of every sample", () => {
    expect(files.length).toBeGreaterThanOrEqual(13);
    for (const file of files) {
      for (const segment of inspectX12(readFileSync(new URL(file, samples)), { limit: 500 }).segments) {
        const sentence = explainSegment(segment, { transaction: file.split("/")[1]!.slice(0, 3) });
        expect(sentence, `${file} ${segment.id}`).toMatch(/^[A-Z0-9].*\.$/);
        // The one sample with an unknown status code says so.
        if (!(file.includes("855-unknown") && segment.id === "ACK"))
          expect(sentence, `${file} ${segment.id}`).not.toMatch(/no further explanation|not given|unstated|not a code|not one this page|not a /);
      }
    }
  });

  it.each([
    ["PO1*1*4*UN*25.00*SR*EN*9780000000019", "Line 1: 4 copies at $25.00 list price, ISBN 9780000000019."],
    ["IT1*2*1*UN*19.5*NT*EN*9780000000026", "Line 2: 1 copy at $19.50 net price, ISBN 9780000000026."],
    ["GS*PO*S1000012*S2000024*20261015*1430*1*X*004010", "Opens group 1 of purchase orders from S1000012 to S2000024."],
    ["ST*810*0004", "Starts document 0004: an invoice (810)."],
    ["SE*15*0001", "Ends document 0001, which says it has 15 segments."],
    ["GE*2*2", "Ends group 2, which says it holds 2 documents."],
    ["IEA*1*000000002", "Closes envelope 000000002, which says it holds 1 group."],
    ["BEG*00*SA*PO-2026-1001**20261015**AC", "New purchase order PO-2026-1001, dated 2026-10-15."],
    ["CUR*SE*CAD", "Amounts are in Canadian dollars (CAD)."],
    ["CSH*N", "Backorder rule: do not backorder."],
    ["DTM*001*20261101", "Cancel anything not shipped by 2026-11-01."],
    ["N1*BT*Northern Leaf Books*15*1000012", "Bill to: Northern Leaf Books, SAN 1000012."],
    ["CTP**SLP*25.00***DIS*0.60", "List price $25.00, multiplied by 0.60 (a 40% discount)."],
    ["CTP**SLP*25.00***DIS*.575", "List price $25.00, multiplied by .575 (a 42.5% discount)."],
    ["ACK*IA*1*UN*068*20261022**********************BI*ACK*BO", "For 1 copy: Owed: none in stock (code BO). Ship date 2026-10-22."],
    ["HL*3*2*P", "Level 3 is a carton, inside level 2."],
    ["MAN*GM*000000001202610158", "Barcode on this carton or pallet (SSCC): 000000001202610158."],
    ["SN1**4*UN", "4 copies shipped."],
    ["ITD*01*3*****30", "Payment is due 30 days after the invoice date."],
    ["TDS*13976", "Invoice total: $139.76."],
    ["TXI*GS*6.66", "GST or HST: $6.66."],
    ["SAC*C*G830***1250*******06", "Charge for freight: $12.50."],
    ["AK2*850*0001", "About document 0001, a purchase order (850)."],
    ["AK5*R", "That document was rejected."],
    ["AK5*E", "That document was accepted, with errors noted."],
    ["AK9*P*3*3*2", "The whole group was partly accepted: 2 of 3 documents received were accepted."],
    ["BIG*20261015*CR-1**PO-1***CR*00", 'Invoice, credit or cancellation (type "CR", purpose "00") CR-1, dated 2026-10-15, for purchase order PO-1.'],
    ["BSN*01*S1*20261015", 'Ship notice S1, made 2026-10-15. It is not marked as a new notice (purpose "01").'],
    ["CTP**NET*15.00", 'Price of type "NET": $15.00.'],
    ["IT1*1*4*UN*15*NT*PO*PO-9*EN*9780000000019", "Line 1: 4 copies at $15.00 net price, ISBN 9780000000019, for purchase order PO-9."],
    ["MAN*GM*000000001202610158**CP*1Z999", 'Barcode on this carton or pallet (SSCC): 000000001202610158. Mark on this carton or pallet: 1Z999, of type "CP".'],
    ["DTM*011*20260231", 'Shipped on "20260231" (not a real date).'],
    ["AK9*A*1*1*1", "The whole group was accepted: 1 of 1 document received was accepted."],
  ])("%s", (line, sentence) => {
    expect(explain(line)).toBe(sentence);
  });

  it("counts what an 856 CTT counts", () => {
    expect(explain("CTT*6*8", "856")).toBe("Check totals: 6 shipment levels and 8 copies.");
    expect(explain("CTT*3*9", "850")).toBe("Check totals: 3 order lines and 9 copies.");
  });

  it("says when a value is missing or unknown instead of guessing", () => {
    expect(explain("PO1")).toBe("Line not given: an unstated number of copies with no price given, no book number given.");
    expect(explain("PO1*1*four*CA*abc*ZZ*XX*123")).toBe('Line 1: quantity four (unit "CA") at "abc" (not a readable amount) price (type "ZZ"), item number 123 (type "XX").');
    expect(explain("TDS*1.5")).toBe('Invoice total: "1.5" (not a whole number of cents).');
    expect(explain("ACK*IA*1*UN*068*20261022**********************XX*ACK*BO")).toContain('Status code "BO" is not one this page knows.');
    expect(explain("GS*constructor")).toContain('document group "constructor" (not a code this page knows)');
  });

  it("falls back to the label for a segment it does not explain", () => {
    expect(explainSegment({ id: "N3", label: "Street address", elements: [] })).toBe("Street address. This page has no further explanation for it.");
    expect(explainSegment({ id: "toString", elements: [] })).toBe('Segment "toString". This page has no further explanation for it.');
  });

  it("never throws on empty or hostile values", () => {
    const ids = ["ISA", "GS", "ST", "SE", "GE", "IEA", "BEG", "CUR", "CSH", "REF", "DTM", "N1", "PO1", "PID", "CTP", "CTT", "BAK", "ACK", "SCH",
      "BSN", "HL", "TD1", "TD5", "PRF", "MAN", "LIN", "SN1", "BIG", "ITD", "IT1", "TDS", "TXI", "SAC", "CAD", "ISS", "AK1", "AK2", "AK3", "AK4", "AK5", "AK9"];
    const hostile = ["", "constructor", "__proto__", "<img src=x>", "-1", "9".repeat(5000), "\u0000\u202e\n", "1e999", "."];
    for (const id of ids) {
      for (const value of hostile) {
        for (const elements of [[], Array.from({ length: 30 }, () => ({ value }))]) {
          const sentence = explainSegment({ id, elements }, {});
          expect(sentence.length, id).toBeGreaterThan(5);
          expect(sentence.length, id).toBeLessThan(600);
          expect(sentence, id).not.toMatch(/undefined|\[object|NaN|function |no further explanation|[\u0000-\u001f\u202e]/);
        }
      }
    }
  });

  it("formats money from text, without floating point", () => {
    expect(cents("5")).toBe("$0.05");
    expect(cents("-100")).toBe("-$1.00");
    expect(cents("900719925474099312")).toBe("$9007199254740993.12");
    expect(dollars("25")).toBe("$25.00");
    expect(dollars(".5")).toBe("$0.50");
    expect(dollars("0.125")).toBe("$0.125");
    expect(dollars("-007.1")).toBe("-$7.10");
  });
});
