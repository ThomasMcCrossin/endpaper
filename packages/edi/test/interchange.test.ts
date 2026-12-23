import { describe, expect, it } from "vitest";
import {
  acknowledgeGroup, check855Envelope, correlate997, parseX12, render997, sentGroups, stageInterchanges,
  type AckSegmentError, type FunctionalAckBody, type SentGroup, type X12GroupInput,
} from "../src/index.ts";
import { body810, body855, body856, DATE, DISTRIBUTOR, group, STORE, TIME } from "./support/documents.ts";

const latin1 = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));
const stage = (text: string) => stageInterchanges(latin1(text));
const FROM_SUPPLIER = { sender_id: DISTRIBUTOR.mailbox, receiver_id: STORE.mailbox };
const ENVELOPE = { ...FROM_SUPPLIER, isa13: 2, gs06: 2, usage: "T" as const, date: DATE, time: TIME, st02: "0001" };

/** A group of `count` minimal transactions, numbered 0001 upwards. */
const sets = (count: number, over: Partial<X12GroupInput> = {}, functionalId = "PO", st01 = "850") =>
  group(functionalId, st01, Array.from({ length: count }, () => [["REF", "PD", "A"]]), over);

/** Splice the groups of several single-group files into the first one's interchange. */
function oneInterchange(...files: string[]): string {
  const lines = files.map((file) => file.split("\n"));
  const trailer = lines[0]!.at(-2)!.replace("IEA*1*", `IEA*${files.length}*`);
  return [lines[0]![0], ...lines.flatMap((file) => file.slice(1, -2)), trailer, ""].join("\n");
}

const line = (isbn: string) => ({ isbn, qty: 1 });
const append = (body: string[][], id: string, ...extra: string[]) => body.map((row) => (row[0] === id ? [...row, ...extra] : row));

describe("staging one file", () => {
  it("yields every transaction with its own type, key and purchase orders", () => {
    const book = "9780000000019";
    const acks = group("PR", "855", [
      append(body855("PO-1", [line(book)]), "PO1", "PO", "PO-2"),
      body855("PO-3", [line(book)]),
    ], FROM_SUPPLIER);
    const notice = group("SH", "856", [append(body856("SHIP-1",
      { po: "PO-4", sscc: "000001200000000018", isbn: book, qty: 1 }), "LIN", "PO", "PO-5")], { ...FROM_SUPPLIER, gs06: 2 });
    const invoice = group("IN", "810", [
      body810({ number: "INV-1", po: "PO-6", line: { isbn: book, qty: 1, net: "10.00", po: "PO-7" }, tax: "0.50", total: "1050" }),
    ], { ...FROM_SUPPLIER, isa13: 2 });
    const staged = stage(oneInterchange(acks, notice) + invoice);

    expect(staged.ok).toBe(true);
    expect(staged.transactions.map((t) => [t.key, t.document.type, t.po_references, t.syntax_errors])).toEqual([
      ["S2000024/S1000012/000000001/PR/1/0001", "855", ["PO-1", "PO-2"], []],
      ["S2000024/S1000012/000000001/PR/1/0002", "855", ["PO-3"], []],
      ["S2000024/S1000012/000000001/SH/2/0001", "856", ["PO-4", "PO-5"], []],
      ["S2000024/S1000012/000000002/IN/1/0001", "810", ["PO-6", "PO-7"], []],
    ]);
  });

  it("marks only the transactions with a wrong or missing SE trailer", () => {
    const staged = stage(sets(5)
      .replace("SE*3*0002", "SE*9*0002")
      .replace("SE*3*0003", "SE*3*9999")
      .replace("SE*3*0004\n", ""));
    expect(staged.ok).toBe(false);
    expect(staged.transactions.map((t) => t.syntax_errors)).toEqual([[], ["4"], ["3"], ["2"], []]);
    expect(acknowledgeGroup(staged.groups[0]!)!.counts).toEqual({ included: 5, received: 5, accepted: 2 });
  });

  it("rejects alone a transaction that is unsupported or does not belong in its group", () => {
    const staged = stage(sets(3, {}, "PR", "855").replace("ST*855*0002", "ST*810*0002").replace("ST*855*0003", "ST*999*0003"));
    expect(staged.ok).toBe(false);
    expect(staged.transactions.map((t) => t.syntax_errors)).toEqual([[], ["6"], ["1"]]);
    expect(staged.transactions[2]!.document).toEqual({ type: "unsupported", value: null });
    expect(acknowledgeGroup(staged.groups[0]!)!.counts.accepted).toBe(1);
  });

  it("marks both transactions that share an ST02", () => {
    const staged = stage(sets(3).replaceAll("*0002\n", "*0001\n"));
    expect(staged.transactions.map((t) => t.syntax_errors)).toEqual([["23"], ["23"], []]);
    const answer = acknowledgeGroup(staged.groups[0]!)!;
    expect(answer.counts).toEqual({ included: 3, received: 3, accepted: 1 });
    expect(answer.transactions!.map((t) => [t.st02, t.result])).toEqual([["0001", "R"], ["0003", "A"]]);
  });

  it("rejects both groups that share a control number", () => {
    const staged = stage(oneInterchange(sets(1, { gs06: 7 }), sets(1, { gs06: 7 })));
    expect(staged.groups.map((g) => g.syntax_errors)).toEqual([["6"], ["6"]]);
    expect(staged.groups.map((g) => acknowledgeGroup(g)!.result)).toEqual(["R", "R"]);
  });

  it("rejects a group whole, with AK9 codes, for a wrong GE01 or GE02", () => {
    const file = oneInterchange(sets(2), sets(1, { gs06: 2 }), sets(1, { gs06: 3 }));
    const staged = stage(file.replace("GE*2*1", "GE*9*1").replace("GE*1*2", "GE*1*8"));
    expect(staged.groups.map((g) => acknowledgeGroup(g)!)).toMatchObject([
      { result: "R", counts: { included: 9, received: 2, accepted: 0 }, syntax_errors: ["5"] },
      { result: "R", counts: { included: 1, received: 1, accepted: 0 }, syntax_errors: ["4"] },
      { result: "A", counts: { included: 1, received: 1, accepted: 1 } },
    ]);
    const unreadable = stage(sets(2).replace("GE*2*", "GE*x*"));
    expect(acknowledgeGroup(unreadable.groups[0]!)!.counts).toEqual({ included: 2, received: 2, accepted: 0 });
  });

  it("flags an interchange control number repeated by the same sender", () => {
    const repeated = stage(sets(1) + sets(1));
    expect(repeated.ok).toBe(false);
    expect(repeated.findings.map((f) => f.code)).toEqual(["DUPLICATE_ISA13"]);
    expect(repeated.transactions).toHaveLength(2);
    expect(stage(sets(1) + sets(1, FROM_SUPPLIER)).ok).toBe(true);
  });

  it("stages only the groups that closed when a file is cut off", () => {
    const whole = oneInterchange(sets(1), sets(2, { gs06: 2 }));
    const staged = stage(whole.slice(0, whole.lastIndexOf("SE*3*0002")));
    expect(staged.ok).toBe(false);
    expect(staged.groups.map((g) => g.group.gs06)).toEqual(["1"]);
    expect(staged.transactions).toHaveLength(1);
  });

  it("keeps a content fault on its document, not as a syntax error", () => {
    const staged = stage(group("PR", "855", [body855("PO-1", [line("9780000000019")], "99")], FROM_SUPPLIER));
    expect(staged.ok).toBe(true);
    const tx = staged.transactions[0]!;
    expect(tx.syntax_errors).toEqual([]);
    expect(tx.document.type === "855" && tx.document.value.findings.map((f) => f.code)).toContain("BAK01");
    expect(acknowledgeGroup(staged.groups[0]!)!.result).toBe("A");
  });

  it("takes several 855s in one group only for a partner set up for that", () => {
    const check = (st01: string, multi_st: boolean) =>
      check855Envelope(parseX12(sets(2, FROM_SUPPLIER, "PR", st01)).interchanges[0]!,
        { mailbox_id: STORE.mailbox, environment: "sandbox", multi_st });
    expect(check("855", true)).toEqual([]);
    expect(check("855", false)).toHaveLength(1);
    expect(check("810", true)).toHaveLength(1);
  });
});

describe("answering a group", () => {
  it("accepts a sound group transaction by transaction", () => {
    expect(acknowledgeGroup(stage(sets(2)).groups[0]!)).toEqual({
      group_code: "PO",
      group_control: "1",
      result: "A",
      counts: { included: 2, received: 2, accepted: 2 },
      transactions: [
        { st01: "850", st02: "0001", result: "A", syntax_errors: [], segments: [] },
        { st01: "850", st02: "0002", result: "A", syntax_errors: [], segments: [] },
      ],
    });
  });

  it("applies the caller's rejections, with at most five AK5 codes", () => {
    const staged = stage(sets(3)).groups[0]!;
    const segment: AckSegmentError = { segment: "PO1", position: "2", loop: "PO1", code: "8", elements: [] };
    const answer = acknowledgeGroup(staged, new Map([
      ["0001", { syntax_errors: [], segments: [segment] }],
      ["0002", { syntax_errors: ["5", "8", "1", "2", "9", "7"] }],
    ]))!;
    expect(answer.result).toBe("P");
    expect(answer.counts).toEqual({ included: 3, received: 3, accepted: 1 });
    expect(answer.transactions).toEqual([
      { st01: "850", st02: "0001", result: "R", syntax_errors: [], segments: [segment] },
      { st01: "850", st02: "0002", result: "R", syntax_errors: ["5", "8", "1", "2", "9"], segments: [] },
      { st01: "850", st02: "0003", result: "A", syntax_errors: [], segments: [] },
    ]);
    expect(() => acknowledgeGroup(staged, new Map([["9999", { syntax_errors: ["5"] }]]))).toThrow("not in group");
    expect(() => acknowledgeGroup(staged, new Map([["0001", { syntax_errors: [] }]]))).toThrow("no syntax errors");
  });

  it("never answers a 997 or a group it cannot refer to", () => {
    const answer = (text: string) => acknowledgeGroup(stage(text).groups[0]!);
    expect(answer(sets(1, {}, "FA", "997"))).toBeNull();
    expect(answer(sets(1).replace("GS*PO*", "GS*P*"))).toBeNull();
    expect(answer(sets(1).replace("*1030*1*X*", "*1030*A*X*"))).toBeNull();
    expect(answer(sets(1).replace(/ST\*[\s\S]*SE\*3\*0001\n/, "").replace("GE*1*", "GE*0*"))).toBeNull();
  });

  it("counts a transaction it cannot name as received but not accepted", () => {
    const text = sets(3)
      .replace("ST*850*0002", "ST*850*12").replace("SE*3*0002", "SE*3*12")
      .replace("ST*850*0003", "ST*8X0*0003");
    const staged = stage(text);
    expect(staged.transactions.map((t) => t.syntax_errors)).toEqual([[], ["7"], ["6"]]);
    const answer = acknowledgeGroup(staged.groups[0]!)!;
    expect(answer.result).toBe("P");
    expect(answer.counts).toEqual({ included: 3, received: 3, accepted: 1 });
    expect(answer.transactions!.map((t) => t.st02)).toEqual(["0001"]);
  });
});

const sentGroup = (gs06: string): SentGroup => ({
  sender_id: STORE.mailbox, receiver_id: DISTRIBUTOR.mailbox, gs01: "PO", gs06,
  transactions: ["0001", "0002", "0003"].map((st02) => ({ st01: "850", st02 })),
});
const SENT = [sentGroup("5"), sentGroup("6")];

function correlate(text: string, sent: readonly SentGroup[] = SENT) {
  const staged = stage(text);
  return correlate997(staged.transactions[0]!, staged.groups[0]!.group, sent);
}

const detail = (st02: string, result: string, codes: string[] = [], st01 = "850") =>
  ({ st01, st02, result, syntax_errors: codes, segments: [] });
const ack = (result: string, [included, received, accepted]: [number, number, number], over: Partial<FunctionalAckBody> = {}) =>
  render997(ENVELOPE, { group_code: "PO", group_control: "5", result, counts: { included, received, accepted }, ...over });
const statuses = (text: string) => correlate(text).transactions.map((t) => t.status);

describe("matching a 997 to what was sent", () => {
  it("puts accepted, errored and rejected results on the right sent order", () => {
    const transactions = [detail("0001", "A"), detail("0002", "E", ["5"]), detail("0003", "M", ["4"])];
    const result = correlate(ack("P", [3, 3, 2], { group_control: "6", transactions }));
    expect(result.matched?.gs06).toBe("6");
    expect(result.issues).toEqual([]);
    expect(result.transactions.map((t) => [t.st02, t.status, t.syntax_errors])).toEqual([
      ["0001", "accepted", []],
      ["0002", "errors", ["5"]],
      ["0003", "rejected", ["4"]],
    ]);
    for (const code of ["R", "W", "X"])
      expect(statuses(ack("P", [3, 3, 2], { transactions: [detail("0002", code, ["4"])] })), code).toContain("rejected");
  });

  it("applies a group result with no AK2 to every transaction", () => {
    expect(statuses(ack("A", [3, 3, 3]))).toEqual(["accepted", "accepted", "accepted"]);
    expect(statuses(ack("R", [3, 3, 0]))).toEqual(["rejected", "rejected", "rejected"]);
    expect(statuses(ack("E", [3, 3, 3]))).toEqual(["errors", "errors", "errors"]);
  });

  it("leaves unnamed transactions of a partial result unreported unless the counts prove them", () => {
    const rejected = { transactions: [detail("0002", "R")] };
    expect(statuses(ack("P", [3, 3, 2]))).toEqual(["unreported", "unreported", "unreported"]);
    expect(statuses(ack("P", [3, 3, 2], rejected))).toEqual(["accepted", "rejected", "accepted"]);
    expect(statuses(ack("P", [3, 3, 1], rejected))).toEqual(["unreported", "rejected", "unreported"]);
    expect(statuses(ack("P", [3, 2, 1], rejected))).toEqual(["unreported", "rejected", "unreported"]);
  });

  it("ignores leading zeros in the group control number", () => {
    expect(correlate(ack("A", [3, 3, 3], { group_control: "005" })).matched?.gs06).toBe("5");
  });

  it("matches nothing for another direction, document type or group", () => {
    const accepted = ack("A", [3, 3, 3]);
    const unmatched = [
      correlate(accepted, [{ ...sentGroup("5"), sender_id: "S9999999" }]),
      correlate(accepted, [{ ...sentGroup("5"), receiver_id: "S9999999" }]),
      correlate(ack("A", [3, 3, 3], { group_code: "PR" })),
      correlate(ack("A", [3, 3, 3], { group_control: "99" })),
      correlate(accepted, [sentGroup("5"), sentGroup("5")]),
    ];
    for (const result of unmatched) {
      expect(result.matched).toBeNull();
      expect(result.transactions).toEqual([]);
      expect(result.issues).toHaveLength(1);
    }
  });

  it("does not act on an AK2 for something that was never sent", () => {
    for (const stray of [detail("9999", "A"), detail("0002", "A", [], "855")]) {
      const result = correlate(ack("A", [3, 3, 3], { transactions: [detail("0001", "A"), stray] }));
      expect(result.transactions.map((t) => t.status)).toEqual(["accepted", "unreported", "unreported"]);
      expect(result.issues).toHaveLength(1);
    }
  });

  it("never reads a group result as covering all when its counts do not fit what was sent", () => {
    for (const text of [ack("A", [2, 2, 2]), ack("R", [3, 4, 0])]) {
      expect(statuses(text)).toEqual(["unreported", "unreported", "unreported"]);
      expect(correlate(text).issues).toHaveLength(1);
    }
  });

  it("matches nothing from a damaged 997 or a document that is not one", () => {
    const badContent = group("FA", "997", [[["AK1", "PO", "5"], ["AK9", "A", "3", "3", "2"]]], FROM_SUPPLIER);
    const badFraming = ack("A", [3, 3, 3]).replace("GS*FA*", "GS*PO*");
    for (const text of [badContent, badFraming, sets(1, FROM_SUPPLIER)]) {
      expect(correlate(text)).toMatchObject({ matched: null, status: null, transactions: [] });
    }
  });

  it("tells the sender exactly what the receiver decided", () => {
    const sent = sets(3);
    const received = stage(sent.replace("SE*3*0002", "SE*9*0002"));
    const reply = render997(ENVELOPE, acknowledgeGroup(received.groups[0]!)!);
    const result = correlate(reply, sentGroups(latin1(sent)));
    expect(result.status).toBe("partial");
    expect(result.issues).toEqual([]);
    expect(result.transactions.map((t) => [t.st02, t.status, t.syntax_errors])).toEqual([
      ["0001", "accepted", []],
      ["0002", "rejected", ["4"]],
      ["0003", "accepted", []],
    ]);
  });
});
