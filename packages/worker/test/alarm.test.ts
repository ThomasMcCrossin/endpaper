import { describe, expect, it, vi } from "vitest";
import { Sql } from "../src/db/sql.ts";
import { BusinessDO } from "../src/tenant/business-do.ts";
import { NodeSqlDriver } from "./support/tenant.ts";

const state = vi.hoisted(() => ({ calls: [] as string[] }));

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));
vi.mock("../src/edi/outbound.ts", () => ({
  flushOutbound: vi.fn(async () => {
    state.calls.push("sending");
    return { sent: 0, retried: 0, failed: 0, unknown: 0 };
  }),
  nextWake: () => null,
}));
vi.mock("../src/edi/inbound.ts", () => ({
  duePolls: () => ["partner-1"],
  pollPartner: vi.fn(async () => {
    state.calls.push("mailbox checks");
    return { fetched: 0, duplicates: 0, held: 0, errors: [] };
  }),
}));

function durableObject() {
  const driver = new NodeSqlDriver();
  let alarm: number | null = null;
  const storage = {
    sql: { exec: (query: string, ...bindings: never[]) => driver.exec(query, ...bindings) },
    transactionSync: <T,>(fn: () => T): T => driver.transaction(fn),
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => { alarm = at; },
    deleteAlarm: async () => { alarm = null; },
    deleteAll: async () => undefined,
  };
  const object = new BusinessDO({ storage } as never, {} as never);
  new Sql(driver).run(
    "INSERT INTO settings (key, value, updated_at) VALUES ('tenant', ?, '2026-12-21T15:00:00.000Z')",
    JSON.stringify({ tenant_id: "tenant_test", name: "Northern Leaf Books", status: "active" }),
  );
  return object;
}

describe("the store alarm", () => {
  it("sends queued files before checking supplier mailboxes", async () => {
    state.calls.length = 0;
    await durableObject().alarm();
    expect(state.calls).toEqual(["sending", "mailbox checks"]);
  });
});
