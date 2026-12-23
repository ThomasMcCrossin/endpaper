import { readdirSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { inspectX12, MAX_X12_BYTES, validateX12 } from "../src/index.ts";
import { bytes, sampleFiles, type SampleType } from "./x12-samples.ts";

let files: Record<SampleType, string>;
beforeAll(async () => { files = await sampleFiles(); });

const check = (text: string) => validateX12(bytes(text));
const errors = (text: string) => check(text).findings.filter((finding) => finding.severity === "error");
const codes = (text: string) => errors(text).map((finding) => finding.code);

const samples = new URL("../samples/", import.meta.url);
const sampleNames = ["good", "broken"].flatMap((folder) => readdirSync(new URL(`${folder}/`, samples)).map((name) => `${folder}/${name}`));

describe("validateX12", () => {
  it.each(sampleNames)("tells a good sample from a broken one: %s", (name) => {
    expect(validateX12(readFileSync(new URL(name, samples))).ok).toBe(name.startsWith("good/"));
  });

  it.each(["850", "855", "856", "810", "997"] as const)("passes a sound %s", (type) => {
    const result = check(files[type]);
    expect(result.findings.filter((finding) => finding.severity === "error")).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.documents.map((document) => document.type)).toEqual([type]);
  });

  it("gives each document its facts", () => {
    expect(check(files["850"]).documents[0]).toMatchObject({ po_numbers: ["PO-2026-1001"], facts: { copies_ordered: 7 } });
    expect(check(files["855"]).documents[0]!.facts).toEqual({ copies_ordered: 7, copies_shipping: 6, copies_backordered: 1, copies_cancelled: 0, copies_separate: 0 });
    expect(check(files["856"]).documents[0]!.facts).toEqual({ cartons: 1, copies_shipping: 6 });
    expect(check(files["810"]).documents[0]!.facts).toEqual({ invoice_number: "INV-PO-2026-1001", total_cents: "11708" });
    expect(check(files["997"]).documents[0]!.facts).toEqual({ result: "accepted" });
  });

  it("places a wrong SE01 on its segment and transaction", () => {
    const text = files["850"].replace(/SE\*\d+\*/, "SE*99*");
    expect(check(text).ok).toBe(false);
    expect(errors(text)).toEqual([expect.objectContaining({
      code: "SE01", offset: text.indexOf("SE*99"), segment: { index: 13, id: "SE" }, transaction: { st01: "850", st02: "0001" },
    })]);
  });

  it("fails a cut-off file, an empty file and a file that is not X12", () => {
    const cut = check(files["850"].slice(0, 200));
    expect(cut.ok).toBe(false);
    expect(cut.findings.map((finding) => finding.code)).toContain("UNTERMINATED");
    expect(cut.documents).toEqual([]);
    for (const text of ["", "title,isbn\n"]) {
      expect(check(text).ok).toBe(false);
      expect(codes(text)).toEqual(["NO_ISA"]);
    }
    expect(validateX12(new Uint8Array(MAX_X12_BYTES + 1)).findings.map((finding) => finding.code)).toEqual(["TOO_LARGE"]);
  });

  it("refuses version 005010", () => {
    const text = files["850"].replace("*00401*", "*00501*").replace("*004010\n", "*005010\n");
    expect(check(text).ok).toBe(false);
    expect(codes(text)).toEqual(["ISA12", "GS08"]);
  });

  it("refuses a document type it does not read", () => {
    const text = files["850"].replace("ST*850*", "ST*860*");
    expect(check(text).ok).toBe(false);
    expect(codes(text)).toContain("UNSUPPORTED_DOCUMENT");
  });

  it("fails an 855 with an unknown status, and says once which line it is on", () => {
    const text = files["855"].replace("*BO\n", "*ZZ\n");
    expect(text).not.toBe(files["855"]);
    const unknown = check(text).findings.filter((finding) => finding.code === "UNKNOWN_ACK29");
    expect(unknown).toHaveLength(1);
    expect(unknown[0]).toMatchObject({ severity: "warning", segment: { id: "ACK" } });
    expect(check(text).ok).toBe(false);
    expect(check(text).findings.filter((finding) => finding.code === "HELD")).toMatchObject([{ severity: "error", message: expect.stringContaining("UNKNOWN_ACK29") }]);
  });

  it("fails an 855 whose statuses cover fewer copies than were ordered", () => {
    const text = files["855"].replace(/ACK\*IA\*1\*(.*\*BO\n)/, "ACK*IA*0*$1");
    expect(text).not.toBe(files["855"]);
    expect(check(text).ok).toBe(false);
    expect(check(text).findings.map((finding) => finding.code)).toEqual(expect.arrayContaining(["ACK_SUM", "HELD"]));
  });

  it("counts copies sent separately", () => {
    expect(check(files["855"].replace("*BO\n", "*WI\n")).documents[0]!.facts).toMatchObject({ copies_shipping: 6, copies_backordered: 0, copies_separate: 1 });
  });

  it.each([["blank lines", "\n\n"], ["another terminator and blank lines", "~\r\n\r\n"], ["another terminator and a space", "~ "]])(
    "keeps positions right with %s between segments", (_, end) => {
      const text = files["850"].replace(/SE\*\d+\*/, "SE*99*").replaceAll("\n", end);
      const [finding] = errors(text);
      expect(finding).toMatchObject({ code: "SE01", segment: { index: 13, id: "SE" }, transaction: { st01: "850", st02: "0001" } });
      const view = inspectX12(bytes(text));
      expect(view.segment_total).toBe(15);
      expect(view.envelopes[0]!.groups[0]!.transactions).toHaveLength(1);
    });

  it("does not repeat what the 855 summary and parser both say", () => {
    const text = files["855"].replace(/CTT\*2\*7/, "CTT*9*7");
    expect(check(text).findings.filter((finding) => finding.code === "CTT01")).toHaveLength(1);
  });

  it("says a person must decide how freight tax is covered, without failing the file", () => {
    const result = check(files["810"]);
    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([expect.objectContaining({
      severity: "warning", code: "TAX_COVERAGE", message: expect.stringContaining("A person must decide whether the freight tax of $0.63"),
    })]);
  });

  it("asks nothing about a freight tax of zero", () => {
    const text = files["810"].replace("TXI*GS*0.63", "TXI*GS*0.00");
    expect(text).not.toBe(files["810"]);
    expect(check(text)).toMatchObject({ ok: true, findings: [] });
  });

  it("accepts a total that reads the freight tax as charged on top", () => {
    const text = files["810"].replace("TDS*11708", "TDS*11771");
    expect(check(text).ok).toBe(true);
    expect(check(text).findings.map((finding) => finding.code)).toEqual(["TAX_COVERAGE"]);
  });

  it("fails an 810 total that no reading of the freight tax gives", () => {
    const text = files["810"].replace("TDS*11708", "TDS*11800");
    expect(check(text).ok).toBe(false);
    expect(errors(text)).toEqual([expect.objectContaining({ code: "ROUNDING_RESIDUAL", message: expect.stringContaining("The invoice total is $118.00") })]);
    expect(errors(text)[0]!.message).toContain("Inside, the total would be $117.08; on top, $117.71.");
  });

  it.each([
    ["no GST on the invoice", "TXI*GS*6.66", "TXI*GS*0", "13310", "$133.73"],
    ["less GST than the freight tax", "TXI*GS*6.66", "TXI*GS*0.50", "13360", "$134.23"],
    ["no tax of the freight tax's type", "TXI*GS*0.63", "TXI*SP*0.63", "13976", "$140.39"],
  ])("does not say the freight tax could be inside: %s", (_, from, to, total, onTop) => {
    const invoice = readFileSync(new URL("good/810-invoice-freight-gst.edi", samples), "utf8");
    const error = errors(invoice.replace(from, to).replace("TDS*13976", `TDS*${total}`)).find((finding) => finding.code === "ROUNDING_RESIDUAL")!;
    expect(error.message).toContain(`it would be ${onTop}, and the invoice does not state enough tax of the same type`);
    expect(error.message).not.toContain("Inside");
  });

  it("fails a wrong total on an invoice with no freight", () => {
    // Without the charge and its tax the lines and GST come to 117.08 less the 12.50 freight.
    const plain = files["810"].replace(/SAC\*[^\n]*\nTXI\*[^\n]*\n/, "").replace(/SE\*(\d+)/, (_, n) => `SE*${Number(n) - 2}`);
    expect(codes(plain.replace("TDS*11708", "TDS*10458"))).toEqual([]);
    expect(errors(plain)).toEqual([expect.objectContaining({
      code: "ROUNDING_RESIDUAL", message: "The invoice total is $117.08, but its lines, charges and taxes add up to $104.58.",
    })]);
  });

  it("reports a carton code with a bad check digit", () => {
    const text = files["856"].replace(/MAN\*GM\*(\d{17})(\d)/, (_, head, last) => `MAN*GM*${head}${(Number(last) + 1) % 10}`);
    expect(check(text).ok).toBe(false);
    expect(errors(text)).toEqual([expect.objectContaining({ code: "SSCC", segment: expect.objectContaining({ id: "MAN" }) })]);
  });
});
