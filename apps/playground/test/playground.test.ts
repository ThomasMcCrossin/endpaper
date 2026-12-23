import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { explainSegment } from "../src/explain.ts";
import { pastedBytes, tooLarge } from "../src/input.ts";
import { openSession } from "../src/session.ts";

const sample = (path: string) =>
  readFileSync(new URL(`../../../packages/edi/samples/${path}`, import.meta.url), "utf8");
const order = sample("good/850-purchase-order.edi");
const open = (text: string) => openSession(new TextEncoder().encode(text));

describe("playground", () => {
  it("summarises a good file", () => {
    const { summary, lines } = open(sample("good/810-invoice-freight-gst.edi"));
    expect(summary.sound).toBe(true);
    expect(summary.documents).toEqual([{
      title: "Invoice (810)",
      facts: [["Invoice number", "INV-PO-2026-1001"], ["Purchase order", "PO-2026-1001"], ["Invoice total", "$139.76"]],
    }]);
    expect(lines(0).lines.find((line) => line.id === "TDS")!.sentence).toBe("Invoice total: $139.76.");
  });

  it("shows a wrong invoice total beside the total", () => {
    const session = open(sample("broken/810-total-does-not-match.edi"));
    expect(session.summary.sound).toBe(false);
    expect(session.problems(0).items[0]).toMatchObject({ code: "ROUNDING_RESIDUAL", segment: { index: 20, id: "TDS" } });
    expect(session.lines(0).lines[19]!.problems).toMatchObject([{ code: "ROUNDING_RESIDUAL" }]);
  });

  it("keeps markup as text and strips bidi controls from its own sentences", () => {
    const session = open(order.replace("PO-2026-1001", "\u202ePO-1").replace("THE WINTER HARBOUR", "<img src=x>\u2066"));
    const lines = session.lines(0).lines;
    expect(lines.find((line) => line.id === "PID")!.sentence).toContain("<img src=x>");
    const sentences = lines.map((line) => line.sentence);
    // The file is read a byte at a time, so the controls must go after UTF-8 is decoded.
    const shown = JSON.stringify([session.summary, session.problems(0), sentences]);
    expect(shown).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/);
  });

  it("shows something that is not EDI instead of throwing", () => {
    const { summary, problems } = open("hello\n");
    expect(summary.sound).toBe(false);
    expect(summary.preview).toContain("hello");
    expect(problems(0).total).toBeGreaterThan(0);
  });

  it("keeps a paste with Windows line endings valid, and says it changed them", () => {
    const pasted = pastedBytes(order.replaceAll("\n", "\r\n"));
    expect(openSession(pasted.bytes).summary.sound).toBe(true);
    expect(pasted.notes).toHaveLength(1);
  });

  it("reads files up to 8 MB", () => {
    expect(tooLarge(8_000_000)).toBe(false);
    expect(tooLarge(8_000_001)).toBe(true);
  });

  it("explains any segment with empty or hostile values without throwing", () => {
    const ids = ("ISA GS ST SE GE IEA BEG CUR CSH REF DTM N1 PO1 PID CTP CTT BAK ACK SCH BSN HL TD1 TD5 PRF MAN LIN "
      + "SN1 BIG ITD IT1 TDS TXI SAC CAD ISS AK1 AK2 AK3 AK4 AK5 AK9 constructor").split(" ");
    for (const id of ids) {
      for (const value of ["", "constructor", "__proto__", "9".repeat(5000), "\u0000\u202e\n", "1e999"]) {
        for (const elements of [[], Array.from({ length: 30 }, () => ({ value }))]) {
          const sentence = explainSegment({ id, elements });
          expect(sentence.length, id).toBeLessThan(600);
          expect(sentence, id).not.toMatch(/undefined|\[object|NaN|function |[\u0000-\u001f\u202e]/);
        }
      }
    }
  });
});
