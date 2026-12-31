// The drawer routes in the Workers runtime: who may call them, and what each role is told.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deploy, type Deployment, ok, PROFILE, type Store } from "../support/deployment.ts";

describe("drawer routes", () => {
  let app: Deployment, store: Store;
  const keys: Record<string, string> = {};
  const as = (who: string) => async (path: string, body?: unknown) => {
    const headers = { authorization: `Bearer ${keys[who]}`, "content-type": "application/json" };
    const reply = await app.fetch(`${store.origin}/api/pos/drawers${path}`, body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) });
    return { status: reply.status, body: JSON.parse(reply.text) };
  };

  beforeAll(async () => {
    app = await deploy();
    store = await app.store("Northern Leaf Books", "north.test");
    ok(await store.post("/setup/profile", PROFILE));
    for (const [name, role] of [["Robin", "associate"], ["Sam", "manager"]] as const) {
      keys[name] = ok(await store.post("/staff", { name: `${name} Example`, email: `${name.toLowerCase()}@example.com`, role })).sign_in_key;
    }
  }, 60_000);
  afterAll(() => app?.dispose());

  it("lets staff open, move, count and correct, and keeps the list and an open drawer's total from associates", async () => {
    const robin = as("Robin"), sam = as("Sam");
    const at = () => new Date().toISOString();
    expect((await app.fetch(`${store.origin}/api/pos/drawers`, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await robin("", { command_id: "o1", register_id: "R1", at: at(), opening_cents: 10_000 })).status).toBe(201);
    expect((await robin("/o1/movements", { command_id: "m1", kind: "in", amount_cents: 500, reason: "Coins" })).status).toBe(201);
    expect((await robin("/current?register_id=R1")).body.drawer).not.toHaveProperty("expected_cents");
    expect((await sam("/o1")).body.expected_cents).toBe(10_500);
    expect((await robin("")).status).toBe(403);
    expect((await robin("/uncounted?date=2026-12-21")).status).toBe(403);
    expect((await robin("/o1/close", { command_id: "c1", at: at(), counted_cents: 10_503, left_cents: 0 })).status).toBe(422);
    expect((await robin("/o1/close", { command_id: "c1", at: at(), counted_cents: 10_400, left_cents: 10_000 })).body.drawer.difference_cents).toBe(-100);
    expect(await robin("/o1/corrections", { command_id: "f1", counted_cents: 10_500, left_cents: 0, reason: "r" })).toMatchObject({ status: 409, body: { error: "count_locked" } });
    expect((await sam("/o1/corrections", { command_id: "f1", counted_cents: 10_500, left_cents: 0, reason: "r" })).body.drawer).toMatchObject({ difference_cents: 0, flags: ["corrected"] });
    expect((await sam("")).body.items).toHaveLength(1);
    expect((await sam("/nothing")).status).toBe(404);
  });
});
