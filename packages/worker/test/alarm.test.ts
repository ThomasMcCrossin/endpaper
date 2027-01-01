import { describe, expect, it, vi } from "vitest";
import { Sql } from "../src/db/sql.ts";
import { BusinessDO } from "../src/tenant/business-do.ts";
import { NodeSqlDriver } from "./support/tenant.ts";

const state = vi.hoisted(() => ({ calls: [] as string[], duringPoll: null as (() => void) | null }));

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
    state.duringPoll?.();
    return { fetched: 0, duplicates: 0, held: 0, errors: [] };
  }),
}));
vi.mock("../src/notifications/digest.ts", () => ({
  sendDigest: vi.fn(async () => { state.calls.push("daily email"); }),
  nextDigestAt: () => null,
}));
vi.mock("../src/notifications/order-emails.ts", () => ({
  flushOrderEmails: vi.fn(async () => { state.calls.push("order emails"); }),
  nextOrderEmailAt: () => null,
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
  const sql = new Sql(driver);
  sql.run(
    "INSERT INTO settings (key, value, updated_at) VALUES ('tenant', ?, '2026-12-21T15:00:00.000Z')",
    JSON.stringify({ tenant_id: "tenant_test", name: "Northern Leaf Books", status: "active" }),
  );
  return { object, sql };
}

describe("the store alarm", () => {
  it("sends queued files before checking supplier mailboxes", async () => {
    state.calls.length = 0;
    await durableObject().object.alarm();
    expect(state.calls).toEqual(["sending", "mailbox checks", "daily email", "order emails"]);
  });

  it("stops daily and order emails when the store is suspended during a mailbox check", async () => {
    state.calls.length = 0;
    const { object, sql } = durableObject();
    state.duringPoll = () => {
      sql.run(
        "UPDATE settings SET value = ? WHERE key = 'tenant'",
        JSON.stringify({ tenant_id: "tenant_test", name: "Northern Leaf Books", status: "suspended" }),
      );
    };
    try {
      await object.alarm();
    } finally {
      state.duringPoll = null;
    }
    expect(state.calls).toEqual(["sending", "mailbox checks"]);
    expect(state.calls).not.toContain("daily email");
    expect(state.calls).not.toContain("order emails");
  });
});
