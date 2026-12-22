import { describe, expect, it } from "vitest";
import { runFaultDemo, runMultiStDemo } from "../src/demo.ts";

describe("runMultiStDemo", () => {
  it("ties every transaction in the multi-ST files to its own order", async () => {
    const result = await runMultiStDemo({ silent: true });
    expect(result.orders).toEqual([
      { st02: "0001", po_number: "PO-2026-1002", status: "accepted" },
      { st02: "0002", po_number: "PO-2026-1003", status: "accepted" },
    ]);
    expect(result.received.map((doc) => [doc.document_type, doc.st02, doc.po_number])).toEqual([
      ["855", "0001", "PO-2026-1002"], ["855", "0002", "PO-2026-1003"],
      ["856", "0001", "PO-2026-1002"], ["856", "0002", "PO-2026-1003"],
      ["810", "0001", "PO-2026-1002"], ["810", "0002", "PO-2026-1003"],
    ]);
    expect(result.acknowledged).toEqual([
      { group_code: "PR", result: "A", accepted: 2, received: 2 },
      { group_code: "SH", result: "A", accepted: 2, received: 2 },
      { group_code: "IN", result: "A", accepted: 2, received: 2 },
    ]);
    expect(result.inbox_empty).toBe(true);
  });

  it("rejects only the damaged transaction", async () => {
    const { damaged } = await runMultiStDemo({ silent: true });
    expect(damaged).toEqual({
      result: "P",
      transactions: [
        { st02: "0001", result: "A", syntax_errors: [] },
        { st02: "0002", result: "R", syntax_errors: ["4"] },
      ],
    });
  });

  it("matches distributor names and leaves an unlisted one unmatched", async () => {
    const { distributors } = await runMultiStDemo({ silent: true });
    expect(distributors.map((d) => d.name)).toEqual(["Raincoast Books", "Simon & Schuster Canada", "Nimbus Publishing", null]);
  });
});

describe("runFaultDemo", () => {
  it("injects all four faults and settles every reply", async () => {
    const record = await runFaultDemo({ silent: true });
    expect(record.interchanges.map((item) => [item.document_type, item.isa15, item.outcome])).toEqual([
      ["850", "T", "sent"], ["997", "P", "accepted"], ["855", "P", "accepted"],
      ["810", "P", "archived"], ["810", "P", "accepted"],
    ]);
    expect(Object.values(record.faults).every((fault) => fault.enabled && fault.injections.length > 0)).toBe(true);
  });
});
