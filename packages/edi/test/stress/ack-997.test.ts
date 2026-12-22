import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  acknowledgeGroup, correlate997, render997, sentGroups, stageInterchanges, type FunctionalAckBody,
} from "../../src/index.ts";
import { check } from "./support/config.ts";
import { DATE, DISTRIBUTOR, STORE, TIME, group, latin1, st02 } from "./support/gen.ts";

type Damage = "none" | "se01" | "se02" | "rename" | "duplicate" | "bad_st02" | "refused";
type GroupDamage = "none" | "ge01" | "ge02";

const BODY = [["REF", "PD", "A"]];
const original = (n: number) => group("PO", "850", Array.from({ length: n }, () => BODY), { gs06: 9 });

/** The file as the receiver got it: what was sent, with damage done on the way. */
function damaged(damage: Damage[], whole: GroupDamage): string {
  const sets = original(damage.length).split(/(?=^ST\*|^GE\*)/m);
  damage.forEach((kind, i) => {
    const set = sets[i + 1];
    const control = (value: string) => set!.replace(/(ST\*850)\*\d+/, `$1*${value}`).replace(/(SE\*\d+)\*\d+/, `$1*${value}`);
    if (kind === "se01") sets[i + 1] = set!.replace(/SE\*\d+/, "SE*99");
    if (kind === "se02") sets[i + 1] = set!.replace(/(SE\*\d+)\*\d+/, "$1*9999");
    if (kind === "rename") sets[i + 1] = control("8888" + i);
    if (kind === "duplicate") sets[i + 1] = control(st02((i + 1) % damage.length));
    if (kind === "bad_st02") sets[i + 1] = control("A" + i);
  });
  let text = sets.join("");
  if (whole === "ge01") text = text.replace(/^GE\*\d+/m, `GE*${damage.length + 1}`);
  if (whole === "ge02") text = text.replace(/^(GE\*\d+)\*9/m, "$1*8");
  return text;
}

/** Stage, answer, send the 997 back and match it to what was sent. */
function roundTrip(damage: Damage[], whole: GroupDamage) {
  const [received] = stageInterchanges(latin1(damaged(damage, whole))).groups;
  const refused = new Map(received!.transactions
    .filter((_, i) => damage[i] === "refused")
    .map((t) => [t.st02, { syntax_errors: ["5"] }]));
  const answer = acknowledgeGroup(received!, refused)!;
  const wire = render997({ sender_id: DISTRIBUTOR.mailbox, receiver_id: STORE.mailbox, isa13: 2, gs06: 2, usage: "T", date: DATE, time: TIME, st02: "0001" }, answer);
  const back = stageInterchanges(latin1(wire));
  expect(back.ok).toBe(true);
  const [ack] = back.transactions;
  return { answer, ack, back, result: correlate997(ack!, back.groups[0]!.group, sentGroups(latin1(original(damage.length)))) };
}

const damageArb = fc.array(
  fc.oneof({ weight: 4, arbitrary: fc.constant<Damage>("none") }, fc.constantFrom<Damage>("se01", "se02", "rename", "duplicate", "bad_st02", "refused")),
  { minLength: 2, maxLength: 7 },
  // A duplicate must collide: taking a number its owner no longer carries is a renumbering no 997 can see.
).filter((damage) => damage.every((kind, i) => kind !== "duplicate" || damage[(i + 1) % damage.length] === "none"));

describe("997 round trip", () => {
  it("gives the sender the same decision the receiver made, or says unreported", () => {
    check(fc.property(damageArb, fc.constantFrom<GroupDamage>("none", "none", "ge01", "ge02"), (damage, whole) => {
      const { answer, ack, result } = roundTrip(damage, whole);
      expect(ack!.document.type === "997" && ack!.document.value.findings).toEqual([]);
      expect(ack!.document.type === "997" && ack!.document.value.counts).toEqual(answer.counts);
      expect(result.matched).not.toBeNull();
      const named = new Map((answer.transactions ?? []).map((t) => [t.st02, t.result]));
      result.transactions.forEach((t, i) => {
        const kind = damage[i];
        const decision = named.get(t.st02);
        // A 997 that includes a different count than was sent cannot speak for unnamed ones.
        if (whole === "ge01") return expect(t.status).toBe("unreported");
        if (whole === "ge02") return expect(t.status).toBe("rejected");
        if (decision) expect(t.status).toBe(decision === "A" ? "accepted" : "rejected");
        else expect(["rejected", "unreported"]).toContain(t.status);
        if (kind !== "none") expect(t.status).not.toBe("accepted");
      });
      // An intact transaction that nothing collided with is accepted.
      if (whole === "none") {
        damage.forEach((kind, i) => {
          const collided = damage[(i + damage.length - 1) % damage.length] === "duplicate";
          if (kind === "none" && !collided) expect(result.transactions[i]!.status).toBe("accepted");
        });
      }
    }), 250);
  });

  it("reports control numbers that were never sent", () => {
    const { result } = roundTrip(["none", "rename", "none"], "none");
    expect(result.issues.join()).toContain("88881");
    expect(result.transactions.map((t) => t.status)).toEqual(["accepted", "unreported", "accepted"]);
  });

  it("matches nothing for an unknown group control", () => {
    const [received] = stageInterchanges(latin1(damaged(["none"], "none"))).groups;
    const answer: FunctionalAckBody = { ...acknowledgeGroup(received!)!, group_control: "10" };
    const wire = render997({ sender_id: DISTRIBUTOR.mailbox, receiver_id: STORE.mailbox, isa13: 2, gs06: 2, usage: "T", date: DATE, time: TIME, st02: "0001" }, answer);
    const back = stageInterchanges(latin1(wire));
    const result = correlate997(back.transactions[0]!, back.groups[0]!.group, sentGroups(latin1(original(1))));
    expect(result).toMatchObject({ matched: null, transactions: [] });
    expect(result.issues).toHaveLength(1);
  });

  it("gives the same answer when the 997 is delivered twice", () => {
    const first = roundTrip(["none", "se01"], "none");
    const second = roundTrip(["none", "se01"], "none");
    expect(second.ack!.key).toBe(first.ack!.key);
    expect(second.result).toEqual(first.result);
  });

  it("never acknowledges a 997", () => {
    check(fc.property(damageArb, (damage) => {
      expect(acknowledgeGroup(roundTrip(damage, "none").back.groups[0]!)).toBeNull();
    }), 40);
  });
});
