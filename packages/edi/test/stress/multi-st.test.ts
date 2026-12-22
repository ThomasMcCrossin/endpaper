import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { acknowledgeGroup, computeSscc18, stageInterchanges, type StagedFile } from "../../src/index.ts";
import { check } from "./support/config.ts";
import { body810, body855, body856 } from "./support/documents.ts";
import { group, isbn13, latin1, st02 } from "./support/gen.ts";

type Type = "855" | "856" | "810";
const FUNCTIONAL = { "855": "PR", "856": "SH", "810": "IN" } as const;

const bodyOf = (type: Type, po: string): string[][] => {
  const isbn = isbn13(1);
  if (type === "855") return body855(po, [{ isbn, ordered: 2, acks: [{ code: "AC", qty: 2 }] }]);
  if (type === "856") return body856(`SHIP-${po}`, [{ po, sscc: computeSscc18("00000120000000001"), items: [{ isbn, qty: 2 }] }]);
  return body810({ number: `INV-${po}`, po, lines: [{ isbn, qty: 2, net: "10.00" }], tax: "1.00", total: "2100" });
};

interface GroupSpec { type: Type; pos: string[] }

/** One interchange holding several groups, spliced from single-group renders. */
function interchange(isa13: number, groups: (GroupSpec & { gs06: number })[]): string {
  const parts = groups.map((g) => group(FUNCTIONAL[g.type], g.type, g.pos.map((po) => bodyOf(g.type, po)), { isa13, gs06: g.gs06 }).split("\n"));
  const body = parts.flatMap((lines) => lines.slice(1, -2));
  return [parts[0]![0], ...body, `IEA*${groups.length}*${String(isa13).padStart(9, "0")}`, ""].join("\n");
}

const specArb = fc.array(
  fc.array(fc.record({ type: fc.constantFrom<Type>("855", "856", "810"), size: fc.integer({ min: 1, max: 4 }) }), { minLength: 1, maxLength: 3 }),
  { minLength: 1, maxLength: 3 },
);

function build(shape: { type: Type; size: number }[][]) {
  let n = 0;
  const expected: { type: Type; po: string }[] = [];
  const files = shape.map((groups, i) => interchange(i + 1, groups.map((g, j) => {
    const pos = Array.from({ length: g.size }, () => `PO-${++n}`);
    for (const po of pos) expected.push({ type: g.type, po });
    // Group and transaction controls restart in every interchange and group: legal reuse.
    return { type: g.type, pos, gs06: j + 1 };
  })));
  return { text: files.join(""), expected };
}

const read = (staged: StagedFile) => staged.transactions.map((t) => ({ type: t.st01, po: t.po_references.join(",") }));

describe("several groups and interchanges in one file", () => {
  it("keeps every transaction, its own type and its own purchase order", () => {
    check(fc.property(specArb, (shape) => {
      const { text, expected } = build(shape);
      const staged = stageInterchanges(latin1(text));
      expect(staged.ok).toBe(true);
      expect(read(staged)).toEqual(expected);
      expect(new Set(staged.transactions.map((t) => t.key)).size).toBe(expected.length);
      for (const t of staged.transactions) {
        expect(t.syntax_errors).toEqual([]);
        expect(t.document.type).toBe(t.st01);
        const findings = t.document.type === "unsupported" ? [] : t.document.value!.findings;
        expect(findings.filter((f) => f.severity === "error")).toEqual([]);
      }
    }));
  });

  it("flags a repeated interchange control from one sender without dropping either", () => {
    const one = interchange(5, [{ type: "855", pos: ["PO-1"], gs06: 1 }]);
    const staged = stageInterchanges(latin1(one + one));
    expect(staged.ok).toBe(false);
    expect(staged.findings.map((f) => f.code)).toContain("DUPLICATE_ISA13");
    expect(staged.transactions).toHaveLength(2);
    expect(staged.transactions[0]!.key).toBe(staged.transactions[1]!.key);
  });
});

describe("one damaged transaction between healthy siblings", () => {
  const DAMAGE = {
    se01: { code: "4", apply: (t: string) => t.replace(/SE\*\d+\*/, "SE*99*") },
    se02: { code: "3", apply: (t: string) => t.replace(/(SE\*\d+)\*\d+/, "$1*9999") },
    st02: { code: "7", apply: (t: string) => t.replace(/(ST\*\d+)\*\d+/, "$1*AB").replace(/(SE\*\d+)\*\d+/, "$1*AB") },
  } as const;

  it("attaches the code to that one only", () => {
    check(fc.property(fc.integer({ min: 3, max: 8 }), fc.nat(), fc.constantFrom(...Object.values(DAMAGE)), fc.constantFrom<Type>("855", "856", "810"), (size, pick, damage, type) => {
      const target = pick % size;
      const pos = Array.from({ length: size }, (_, i) => `PO-${i + 1}`);
      const sets = interchange(1, [{ type, pos, gs06: 1 }]).split(/(?=^ST\*)/m);
      sets[target + 1] = damage.apply(sets[target + 1]!);
      const staged = stageInterchanges(latin1(sets.join("")));
      expect(staged.ok).toBe(false);
      expect(staged.transactions.map((t) => t.po_references)).toEqual(pos.map((po) => [po]));
      expect(staged.transactions.map((t) => t.syntax_errors)).toEqual(pos.map((_, i) => (i === target ? [damage.code] : [])));
      const answer = acknowledgeGroup(staged.groups[0]!)!;
      expect(answer.counts).toEqual({ included: size, received: size, accepted: size - 1 });
      expect(answer.result).toBe("P");
    }));
  });

  it("keeps a content fault on its document", () => {
    const text = interchange(1, [{ type: "855", pos: ["PO-1", "PO-2", "PO-3"], gs06: 1 }]);
    const sets = text.split(/(?=^ST\*)/m);
    sets[2] = sets[2]!.replace(isbn13(1), "9780000000000");
    const staged = stageInterchanges(latin1(sets.join("")));
    expect(staged.ok).toBe(true);
    expect(staged.transactions.map((t) => t.document.type === "855" && t.document.value.findings.some((f) => f.code === "ID_INVALID"))).toEqual([false, true, false]);
  });
});

describe("wrong trailer counts", () => {
  const text = interchange(1, [{ type: "855", pos: ["PO-1", "PO-2"], gs06: 1 }, { type: "810", pos: ["PO-3"], gs06: 2 }]);
  const wrong = (n: number) => fc.integer({ min: 0, max: 50 }).filter((v) => v !== n);

  it("SE01 marks one transaction, GE01 its group, IEA01 the file; none loses a sibling", () => {
    check(fc.property(wrong(2), (ge) => {
      const staged = stageInterchanges(latin1(text.replace("GE*2*1", `GE*${ge}*1`)));
      expect(staged.groups.map((g) => g.syntax_errors)).toEqual([["5"], []]);
      expect(staged.transactions.map((t) => t.syntax_errors)).toEqual([[], [], []]);
      expect(acknowledgeGroup(staged.groups[0]!)!.counts.accepted).toBe(0);
      expect(acknowledgeGroup(staged.groups[1]!)!.result).toBe("A");
    }));
    check(fc.property(wrong(2), (iea) => {
      const staged = stageInterchanges(latin1(text.replace("IEA*2*", `IEA*${iea}*`)));
      expect(staged.ok).toBe(false);
      expect(staged.findings.map((f) => f.code)).toEqual(["IEA01"]);
      expect(staged.transactions).toHaveLength(3);
      expect(staged.groups.every((g) => g.syntax_errors.length === 0)).toBe(true);
    }));
  });

  it("reuses a control number across groups of one interchange as an error on both", () => {
    const staged = stageInterchanges(latin1(interchange(1, [{ type: "855", pos: ["PO-1"], gs06: 7 }, { type: "810", pos: ["PO-2"], gs06: 7 }])));
    expect(staged.groups.map((g) => g.syntax_errors)).toEqual([["6"], ["6"]]);
    expect(staged.transactions.map((t) => t.st02)).toEqual([st02(0), st02(0)]);
  });
});
