import { expect, it } from "vitest";
import { runEdiDemo, runFaultDemo, runMultiStDemo } from "../src/demo.ts";

it("runs the demos and keeps their totals and outcomes", async () => {
  const single = await runEdiDemo({ silent: true });
  expect([single.ordered, single.shipping, single.backordered, single.residual_cents]).toEqual([9, 8, 1, "0"]);
  expect(single.inbound.invoice810.declared_cents).toBe("13976");
  expect(single.settlement.inbox_empty).toBe(true);

  const batch = await runMultiStDemo({ silent: true });
  expect(batch.orders.map((entry) => [entry.po_number, entry.status]))
    .toEqual([["PO-2026-1002", "accepted"], ["PO-2026-1003", "accepted"]]);
  expect(batch.damaged.transactions.map((entry) => entry.result)).toEqual(["A", "R"]);
  expect(batch.inbox_empty).toBe(true);

  const faulty = await runFaultDemo({ silent: true });
  expect(faulty.interchanges.map((entry) => [entry.document_type, entry.outcome])).toEqual([
    ["850", "sent"], ["997", "accepted"], ["855", "accepted"], ["810", "archived"], ["810", "accepted"],
  ]);
});
