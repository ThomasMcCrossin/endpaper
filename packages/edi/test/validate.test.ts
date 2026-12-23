import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { validateX12 } from "../src/index.ts";

const sample = (path: string) => readFileSync(new URL(`../samples/${path}`, import.meta.url), "utf8");
const check = (text: string) => validateX12(new TextEncoder().encode(text));
const errors = (text: string) => check(text).findings.filter((finding) => finding.severity === "error");
const order = sample("good/850-purchase-order.edi");
const invoice = sample("good/810-invoice-freight-gst.edi");

describe("validateX12", () => {
  it.each([
    ["850", "850-purchase-order"], ["855", "855-one-backordered"], ["856", "856-one-carton"],
    ["810", "810-invoice-freight-gst"], ["997", "997-order-accepted"],
  ])("passes a sound %s", (type, name) => {
    const result = check(sample(`good/${name}.edi`));
    expect(result.ok).toBe(true);
    expect(result.documents.map((document) => document.type)).toEqual([type]);
  });

  it("places a wrong SE01 on its segment and document", () => {
    expect(errors(sample("broken/850-wrong-segment-count.edi"))).toEqual([expect.objectContaining({
      code: "SE01", offset: 476, segment: { index: 17, id: "SE" }, transaction: { st01: "850", st02: "0001" },
    })]);
  });

  it("fails a cut-off file, an empty file and a file that is not X12", () => {
    for (const [text, code] of [[order.slice(0, 200), "UNTERMINATED"], ["", "NO_ISA"], ["title,isbn\n", "NO_ISA"]]) {
      const result = check(text!);
      expect(result.ok).toBe(false);
      expect(result.findings.map((finding) => finding.code)).toContain(code);
    }
  });

  it("fails a document type it cannot read", () => {
    expect(errors(order.replace("ST*850*", "ST*860*"))).toMatchObject([{ code: "UNSUPPORTED_DOCUMENT" }]);
  });

  it("counts copies sent separately apart from those shipping", () => {
    const [document] = check(sample("good/855-one-backordered.edi").replace("*ACK*BO", "*ACK*WI")).documents;
    expect(document!.facts).toMatchObject({ copies_ordered: 9, copies_shipping: 8, copies_backordered: 0, copies_separate: 1 });
  });

  it("fails an 855 that covers fewer copies than were ordered", () => {
    const short = sample("good/855-one-backordered.edi").replace("ACK*IA*4*", "ACK*IA*3*");
    expect(check(short).ok).toBe(false);
    expect(check(short).findings.map((finding) => finding.code)).toContain("ACK_SUM");
  });

  it("fails an 855 that changes an earlier answer, which a person must compare", () => {
    const change = sample("good/855-one-backordered.edi").replace("BAK*00*", "BAK*04*");
    expect(check(change).ok).toBe(false);
    expect(errors(change)).toMatchObject([{ code: "CHANGE_855" }]);
  });

  it("fails a wrong 810 total, with freight tax or without", () => {
    expect(errors(invoice.replace("TDS*13976", "TDS*14076"))).toMatchObject([{ code: "ROUNDING_RESIDUAL" }]);
    // Without the freight charge and its tax, the lines and GST come to $127.26.
    const plain = invoice.replace(/SAC\*[^\n]*\nTXI\*[^\n]*\n/, "").replace("SE*23*", "SE*21*");
    expect(errors(plain)).toMatchObject([{ code: "ROUNDING_RESIDUAL" }]);
    expect(errors(plain.replace("TDS*13976", "TDS*12726"))).toEqual([]);
  });

  it("asks a person about freight tax without failing either reading of it", () => {
    for (const total of ["13976", "14039"]) {
      const result = check(invoice.replace("TDS*13976", `TDS*${total}`));
      expect(result.ok).toBe(true);
      expect(result.findings).toMatchObject([{ severity: "warning", code: "TAX_COVERAGE" }]);
    }
  });
});
