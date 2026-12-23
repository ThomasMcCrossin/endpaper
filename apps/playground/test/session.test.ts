import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pastedBytes, tooLarge } from "../src/input.ts";
import { PAGE_SIZE, PROBLEM_PAGE, createHandler, openSession } from "../src/session.ts";

const sample = (path: string): Buffer => readFileSync(new URL(`../../../packages/edi/samples/${path}`, import.meta.url));
const good = sample("good/850-purchase-order.edi").toString("utf8");
const encode = (text: string) => new TextEncoder().encode(text);

describe("openSession", () => {
  it("summarises a good file", () => {
    const { summary, lines } = openSession(sample("good/855-one-backordered.edi"));
    expect(summary.sound).toBe(true);
    expect(summary.verdict).toBe("Sound, with 4 notes to read");
    expect(summary.documents[0]).toMatchObject({ title: "Order acknowledgement (855)" });
    expect(summary.documents[0]!.facts).toContainEqual(["Copies backordered", "1"]);
    expect(summary.about).toContainEqual(["Marked as", "test data"]);
    expect(lines(0).lines).toHaveLength(25);
  });

  it("puts an invoice total that does not match beside the total", () => {
    const session = openSession(sample("broken/810-total-does-not-match.edi"));
    expect(session.summary.verdict).toBe("1 problem found");
    expect(session.problems(0).items[0]).toMatchObject({ code: "ROUNDING_RESIDUAL", segment: { id: "TDS", index: 20 } });
    expect(session.lines(0).lines[19]!.problems).toHaveLength(1);
  });

  it("says in words what a cut 997 is missing", () => {
    expect(openSession(sample("broken/997-missing-ak9.edi")).problems(0).items[0]!.message).toBe("The result for the whole group (AK9) is missing.");
  });

  it("leaves nothing out of the summary without saying so", () => {
    const facts = (path: string, from: string, to: string) => openSession(encode(sample(path).toString("utf8").replace(from, to))).summary.documents[0]!.facts;
    expect(facts("good/855-one-backordered.edi", "", "").map(([label]) => label)).not.toContain("Copies sent separately");
    expect(facts("good/855-one-backordered.edi", "BI*ACK*AC", "BI*ACK*WI")).toContainEqual(["Copies sent separately", "4"]);
    expect(facts("good/997-order-accepted.edi", "AK9*A", "AK9*E")).toContainEqual(["Result", "accepted, with errors noted"]);

    const live = good.replace("*T*>", "*P*>").replaceAll("000000001", "000000009");
    expect(openSession(encode(good + live)).summary.about).toEqual(expect.arrayContaining([["Envelopes", "2"], ["Marked as", "test data and live data"]]));

    const notice = sample("good/856-one-carton.edi").toString("utf8");
    const orders = [2, 3, 4, 5, 6, 7].map((n) => `HL*9${n}*1*O\nPRF*PO-${n}\n`).join("");
    expect(openSession(encode(notice.replace("CTT*", `${orders}CTT*`))).summary.documents[0]!.facts)
      .toContainEqual(["Purchase orders", "PO-2026-1001, PO-2, PO-3, PO-4, PO-5 and 2 more"]);
  });

  it("does not let text from the file reorder the words around it", () => {
    const session = openSession(encode(good.replace("PO-2026-1001", "\u202ePO-1")));
    expect(JSON.stringify([session.summary, session.problems(0)])).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/);
  });

  it("shows UTF-8 text as written", () => {
    const session = openSession(encode(good.replace("THE WINTER HARBOUR", "L'ÉTÉ")));
    const line = session.lines(0).lines.find((l) => l.id === "PID")!;
    expect(line.sentence).toBe("Title or description: L'ÉTÉ.");
    expect(line.raw).toBe("PID*F****L'ÉTÉ");
  });

  it("hands out large files a page at a time", () => {
    const session = openSession(encode(good.replace("CTT*", `${"PO1*x\n".repeat(450)}CTT*`)));
    expect(session.lines(0).lines).toHaveLength(PAGE_SIZE);
    expect(session.lines(400).lines[0]!.index).toBe(401);
    expect(session.problems(0).items).toHaveLength(PROBLEM_PAGE);
    expect(session.problems(0).total).toBeGreaterThan(450);
  });

  it("shows the start of something that is not EDI", () => {
    const { summary, lines, problems } = openSession(encode("hello\n"));
    expect(summary.sound).toBe(false);
    expect(summary.preview).toContain("hello");
    expect(lines(0).total).toBe(0);
    expect(problems(0).total).toBeGreaterThan(0);
  });

  it("answers the page's requests", () => {
    const handle = createHandler();
    expect(handle({ kind: "lines", offset: 0 })).toEqual({ kind: "failed" });
    expect(handle({ kind: "open", bytes: encode(good) })).toMatchObject({ kind: "open", lines: { total: 19 } });
    expect(handle({ kind: "lines", offset: -1 })).toEqual({ kind: "failed" });
    expect(handle({ kind: "problems", from: 0 })).toMatchObject({ kind: "problems", problems: { total: 0 } });
  });
});

describe("pastedBytes", () => {
  const sound = (text: string, hadCr = false) => openSession(pastedBytes(text, hadCr).bytes).summary.verdict;

  it("keeps a pasted sample valid with Windows line endings, and says so", () => {
    const crlf = good.replaceAll("\n", "\r\n");
    expect(sound(crlf)).toBe("Sound: no problems found");
    expect(pastedBytes(crlf).bytes).toEqual(encode(good));
    expect(pastedBytes(crlf).notes[0]).toContain("Windows");
    // A text box has already removed the carriage returns, so the clipboard is what tells.
    expect(pastedBytes(good, true).notes).toHaveLength(1);
  });

  it("restores a last line break that copying dropped", () => {
    const cut = good.replace(/\n$/, "");
    expect(sound(cut)).toBe("Sound: no problems found");
    expect(pastedBytes(cut).notes[0]).toContain("line break was added");
    expect(pastedBytes(good)).toEqual({ bytes: encode(good), notes: [] });
  });

  it("says that a paste cannot show how accented text is stored", () => {
    expect(pastedBytes(good.replace("THE WINTER HARBOUR", "L'ÉTÉ")).notes[0]).toContain("open the file itself");
  });

  it("has a size limit", () => {
    expect(tooLarge(8_000_000)).toBe(false);
    expect(tooLarge(8_000_001)).toBe(true);
  });
});
