import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ISA_LENGTH, MAX_X12_BYTES, MAX_X12_SEGMENT_BYTES, MAX_X12_SEGMENTS, PUBNET_DELIMITERS, parse810, parse850, parse855,
  parse856, parse997, parseX12, renderX12Group, stageInterchanges, summarize855, transactionText, X12RenderError,
  type X12Delimiters, type X12ParseResult,
} from "../../src/index.ts";
import { check, elapsed } from "./support/config.ts";
import { bodyFor, delimiters, envelope, group, latin1, looseTx, st02 } from "./support/gen.ts";
import { wellFormed } from "./support/oracle.ts";

const errorCodes = (r: X12ParseResult) => r.findings.filter((f) => f.severity === "error").map((f) => f.code);

const sample = (d: X12Delimiters = PUBNET_DELIMITERS) =>
  group("PO", "850", [[["REF", "PD", "A1"], ["CSH", "O"]], [["DTM", "001", "20260201"]]], { delimiters: d });

const fileArb = delimiters.chain((d) =>
  fc.record({ d: fc.constant(d), bodies: fc.array(bodyFor(d), { minLength: 1, maxLength: 5 }), wrap: fc.constantFrom("", "\r", "\n", "\r\n") }));

/** Line wrapping after each terminator, which the parser must skip (never after a newline one). */
function wrapped(wire: string, d: X12Delimiters, wrap: string): string {
  const safe = d.segment === "\n" || d.segment === "\r" ? "" : wrap;
  return wire.split(d.segment).join(d.segment + safe);
}

describe("round trip", () => {
  it("returns what was rendered, with offsets that slice back to the exact bytes", () => {
    check(fc.property(fileArb, ({ d, bodies, wrap }) => {
      const wire = wrapped(group("PO", "850", bodies, { delimiters: d }), d, wrap);
      const parsed = parseX12(latin1(wire));
      expect(errorCodes(parsed)).toEqual([]);
      const ic = parsed.interchanges[0]!;
      expect(ic.delimiters).toEqual(d);
      expect(wire.slice(ic.start, ic.end).startsWith("ISA")).toBe(true);
      expect(wire.slice(ic.end).replace(/[\r\n]/g, "")).toBe("");
      const g = ic.groups[0]!;
      expect(wire.slice(g.start, g.start + 2)).toBe("GS");
      expect(wire.slice(g.start, g.end).endsWith(d.segment)).toBe(true);
      expect(g.transactions.map((t) => t.segments.slice(1, -1).map((s) => [s.id, ...s.elements]))).toEqual(bodies);
      for (const tx of g.transactions) {
        for (const s of tx.segments) expect(wire.slice(s.start, s.end)).toBe([s.id, ...s.elements].join(d.element) + d.segment);
        expect(transactionText(wire, tx)).toBe(wire.slice(tx.segments[0]!.start, tx.segments.at(-1)!.end));
      }
      expect(wellFormed(wire)).toBe(true);
    }), 300);
  });

  it("keeps high and control bytes in elements, byte for byte", () => {
    const byte = fc.integer({ min: 0, max: 255 }).map((n) => String.fromCharCode(n)).filter((c) => !"*>\n".includes(c));
    check(fc.property(fc.string({ unit: byte, minLength: 1, maxLength: 40 }), (value) => {
      const wire = sample().replace("A1", () => value);
      const parsed = parseX12(latin1(wire));
      expect(errorCodes(parsed)).toEqual([]);
      const ref = parsed.interchanges[0]!.groups[0]!.transactions[0]!.segments[1]!;
      expect(ref.elements[1]).toBe(value);
      expect(wire.slice(ref.start, ref.end)).toBe(`REF*PD*${value}\n`);
    }));
  });

  it.each(["\r", "\n", "\r\n", "\r\n\r\n  \t"])("accepts trailing %j after the last interchange", (suffix) => {
    expect(errorCodes(parseX12(sample({ element: "*", component: ">", segment: "~" }) + suffix))).toEqual([]);
  });

  it("refuses values that carry a delimiter", () => {
    check(fc.property(delimiters.filter((d) => /[\x20-\x7e]/.test(d.element + d.component + d.segment)), (d) => {
      const used = [d.element, d.component, d.segment].find((c) => /[\x20-\x7e]/.test(c))!;
      expect(() => group("PO", "850", [[["REF", "PD", `A${used}B`]]], { delimiters: d })).toThrow(X12RenderError);
    }));
  });
});

describe("damage", () => {
  const files = [sample(), sample({ element: "|", component: "^", segment: "~" })];

  it("never accepts a truncation", () => {
    for (const wire of files) {
      for (let n = 0; n < wire.length; n++) expect(parseX12(wire.slice(0, n)).ok, `cut at ${n}`).toBe(false);
    }
    // Only the wrapping may be cut from a wrapped file.
    const d = { element: "*", component: ">", segment: "~" };
    const wire = wrapped(sample(d), d, "\r\n");
    for (let n = 0; n < wire.lastIndexOf("~") + 1; n++) expect(parseX12(wire.slice(0, n)).ok, `cut at ${n}`).toBe(false);
  });

  const audit = (wire: string, where: string) => {
    const parsed = parseX12(latin1(wire));
    if (parsed.ok) expect(wellFormed(wire), where).toBe(true);
    else expect(errorCodes(parsed).length, where).toBeGreaterThan(0);
    stageInterchanges(latin1(wire));
  };

  it("reports, or leaves a well-formed file, after any single byte change", () => {
    for (const wire of files) {
      for (let i = 0; i < wire.length; i++) {
        for (const c of ["*", ">", "~", "|", "\n", " ", "0", "7", "A", "\0"]) {
          if (wire[i] !== c) audit(wire.slice(0, i) + c + wire.slice(i + 1), `byte ${i} -> ${JSON.stringify(c)}`);
        }
      }
    }
  });

  it("does the same for random changes, insertions and deletions", () => {
    check(fc.property(fc.constantFrom(...files), fc.nat(), fc.integer({ min: 0, max: 255 }), fc.constantFrom(0, 1), fc.boolean(), (wire, at, byte, removed, insert) => {
      const i = at % wire.length;
      audit(wire.slice(0, i) + (insert ? String.fromCharCode(byte) : "") + wire.slice(i + removed), `at ${i}`);
    }), 1500);
  });

  it("never throws on random bytes, bare or behind a real ISA", () => {
    const isa = sample().slice(0, ISA_LENGTH);
    const noise = fc.oneof(
      fc.uint8Array({ maxLength: 600 }),
      fc.uint8Array({ maxLength: 600 }).map((b) => latin1(isa + String.fromCharCode(...b))),
      fc.array(fc.constantFrom("GS", "ST", "SE", "GE", "IEA", "ISA", "*", "*", "\n", "1", "0001", "850", " "), { maxLength: 200 }).map((a) => latin1(isa + a.join(""))),
    );
    check(fc.property(noise, (bytes) => {
      expect(parseX12(bytes).ok).toBe(false);
      stageInterchanges(bytes);
    }), 500);
  });

  it("never throws in a document parser on random segments", () => {
    const id = fc.constantFrom("BEG", "BAK", "BSN", "BIG", "CUR", "N1", "PO1", "ACK", "SCH", "CTP", "PID", "DTM", "HL", "PRF", "MAN", "LIN", "SN1", "IT1", "TDS", "TXI", "SAC", "ITD", "CTT", "AK1", "AK2", "AK3", "AK4", "AK5", "AK9");
    const value = fc.oneof(fc.constantFrom("", "1", "0001", "A", "00", "EN", "9780000000019", "CR", "SLP", "DIS", "20261399", "99999999999999999999", "-1", "1.5", "S", "O", "P", "I", "constructor", "\xff"), fc.string({ maxLength: 8 }));
    const rows = fc.array(fc.tuple(id, fc.array(value, { maxLength: 31 })).map(([i, v]) => [i, ...v]), { maxLength: 15 });
    check(fc.property(rows, (body) => {
      parse850(looseTx("850", body));
      summarize855(parse855(looseTx("855", body)));
      parse856(looseTx("856", body));
      parse810(looseTx("810", body));
      parse997(looseTx("997", body));
    }), 600);
  });
});

describe("limits", () => {
  it("accepts exactly the byte limit and refuses one more", () => {
    const full = sample() + " ".repeat(MAX_X12_BYTES - sample().length);
    expect(parseX12(full).ok).toBe(true);
    expect(errorCodes(parseX12(full + " "))).toEqual(["TOO_LARGE"]);
  });

  it("accepts a segment of exactly the limit, terminator aside, and refuses one more", () => {
    const withValue = (n: number) => group("PO", "850", [[["REF", "x"]]]).replace(/(REF.)x/, (_, head: string) => head + "x".repeat(n)); // the writer refuses this
    expect(parseX12(withValue(MAX_X12_SEGMENT_BYTES - 4)).ok).toBe(true);
    expect(errorCodes(parseX12(withValue(MAX_X12_SEGMENT_BYTES - 3)))).toEqual(["SEGMENT_TOO_LONG"]);
  });

  it("accepts exactly the segment limit (ISA aside) and refuses one more", () => {
    // GS, ST, SE, GE and IEA are the other five.
    const withBody = (n: number) => group("PO", "850", [Array.from({ length: n }, () => ["ZZ", "1"])]);
    expect(parseX12(withBody(MAX_X12_SEGMENTS - 5)).ok).toBe(true);
    expect(errorCodes(parseX12(withBody(MAX_X12_SEGMENTS - 4)))).toEqual(["TOO_MANY_SEGMENTS"]);
  });

  it("needs all 106 bytes of the ISA", () => {
    expect(errorCodes(parseX12(sample().slice(0, ISA_LENGTH - 1)))).toEqual(["SHORT_ISA"]);
  });

  const isa = sample().slice(0, ISA_LENGTH);
  it.each<[string, () => string]>([
    ["only spaces", () => " ".repeat(MAX_X12_BYTES)],
    ["only the letter I", () => "I".repeat(MAX_X12_BYTES)],
    ["one endless segment", () => isa + "A".repeat(MAX_X12_BYTES - ISA_LENGTH)],
    ["only terminators", () => isa + "\n".repeat(MAX_X12_BYTES - ISA_LENGTH)],
    ["thousands of interchanges", () => sample().repeat(Math.floor(MAX_X12_BYTES / 2 / sample().length))],
    ["one transaction of 100,000 segments", () => renderX12Group({ ...envelope(), functional_id: "PO", transactions: [{ st01: "850", st02: st02(0), body: Array.from({ length: 100_000 }, () => ["PID", "F", "x".repeat(20)]) }] })],
  ])("stages a large file of %s quickly", (_, input) => {
    const bytes = latin1(input());
    expect(elapsed(() => stageInterchanges(bytes))).toBeLessThan(5_000);
  }, 30_000);
});
