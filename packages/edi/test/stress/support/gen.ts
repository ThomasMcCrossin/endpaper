import fc from "fast-check";
import { computeSanCheckDigit, renderX12Group, type X12Delimiters, type X12GroupInput, type X12Transaction } from "../../../src/index.ts";

export const DATE = "20260115";
export const TIME = "1030";
export const STORE = { name: "Northern Leaf Books", san: "1000012", mailbox: "S1000012" };
export const DISTRIBUTOR = { name: "Maple Book Distribution", san: "2000024", mailbox: "S2000024" };

export const latin1 = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));

export function ean13Check(twelve: string): string {
  const sum = [...twelve].reduce((n, c, i) => n + Number(c) * (i % 2 ? 3 : 1), 0);
  return String((10 - (sum % 10)) % 10);
}
export const isbn13 = (n: number, prefix = "978"): string => {
  const core = prefix + String(n).padStart(12 - prefix.length, "0");
  return core + ean13Check(core);
};
export const san = (n: number): string => String(n).padStart(6, "0") + computeSanCheckDigit(String(n).padStart(6, "0"));

export const digits = (length: number) =>
  fc.array(fc.integer({ min: 0, max: 9 }), { minLength: length, maxLength: length }).map((d) => d.join(""));

export function envelope(over: Partial<X12GroupInput> = {}): Omit<X12GroupInput, "transactions" | "functional_id"> {
  return { sender_id: STORE.mailbox, receiver_id: DISTRIBUTOR.mailbox, isa13: 1, gs06: 1, usage: "T", date: DATE, time: TIME, ...over };
}

export const st02 = (i: number): string => String(i + 1).padStart(4, "0");

export function group(functional_id: string, st01: string, bodies: string[][][], over: Partial<X12GroupInput> = {}): string {
  return renderX12Group({
    ...envelope(over), functional_id,
    transactions: bodies.map((body, i) => ({ st01, st02: st02(i), body })),
  });
}

/** Every character the parser allows as a delimiter: any byte that is not a letter, digit or space. */
export const DELIMITER_CHARS: string[] = Array.from({ length: 256 }, (_, i) => String.fromCharCode(i))
  .filter((c) => !/[A-Za-z0-9 ]/.test(c));

export const delimiters: fc.Arbitrary<X12Delimiters> = fc
  .uniqueArray(fc.oneof(fc.constantFrom(..."*~>|^\n\r\t\x1c\x1d\x1e\x1f\x85"), fc.constantFrom(...DELIMITER_CHARS)), { minLength: 3, maxLength: 3 })
  .map(([element, component, segment]) => ({ element: element!, component: component!, segment: segment! }));

const PRINTABLE = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));

/** Body segments whose values avoid the delimiters and whose last element is not empty. */
export function bodyFor(d: X12Delimiters): fc.Arbitrary<string[][]> {
  const chars = PRINTABLE.filter((c) => c !== d.element && c !== d.component && c !== d.segment);
  const value = fc.string({ unit: fc.constantFrom(...chars), maxLength: 12 });
  const last = fc.string({ unit: fc.constantFrom(...chars), minLength: 1, maxLength: 12 });
  const segment = fc
    .tuple(fc.constantFrom("REF", "DTM", "N1", "PID", "ZZ", "PO1"), fc.array(value, { maxLength: 6 }), last)
    .map(([id, middle, end]) => [id, ...middle, end]);
  return fc.array(segment, { maxLength: 6 });
}

/** A transaction built without the wire, for feeding a document parser directly. */
export function looseTx(st01: string, rows: string[][]): X12Transaction {
  const all = [["ST", st01, "0001"], ...rows, ["SE", String(rows.length + 2), "0001"]];
  return { st01, st02: "0001", start: 0, end: all.length, segments: all.map((r, i) => ({ id: r[0]!, elements: r.slice(1), start: i, end: i + 1 })) };
}
