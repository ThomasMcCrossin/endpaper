// Trusted tills, names and PINs, against the whole Worker: what a till may reach, who it acts as, and what
// it takes to act as someone else.
import { cashRound } from "@endpaper/domain";
import type { SaleDocument } from "@endpaper/pos/sale";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exportBackup, restoreBackup } from "../src/backup.ts";
import { MIGRATIONS, migrate } from "../src/db/migrations.ts";
import { Sql } from "../src/db/sql.ts";
import { createStaff, updateStaff } from "../src/staff.ts";
import { approversWithoutPin, setPinByOwner, trustTill } from "../src/till.ts";
import { type Deployment, deploy, ok, type Reply, ringUp, PROFILE, type Store } from "./support/deployment.ts";
import { NodeSqlDriver, testTenant } from "./support/tenant.ts";

const ORIGIN = "https://northern-leaf.test";
const ISBN = "9780000001009";
/** Unusual enough that finding it anywhere means the PIN itself was written there. */
const PIN = "739154", OTHER_PIN = "284613";

let app: Deployment;
let store: Store;
let manager: { id: string; key: string };
let second: { id: string; key: string };
let cashier: { id: string; key: string };
let sale: SaleDocument;
let till: Till;

type Headers = Record<string, string>;
interface Till {
  get(path: string, headers?: Headers): Promise<Reply>;
  post(path: string, body: unknown, headers?: Headers): Promise<Reply>;
  cookie: string;
}

const call = (path: string, cookie: string, body?: unknown, headers: Headers = {}): Promise<Reply> =>
  app.fetch(`${ORIGIN}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { cookie, origin: ORIGIN, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const cookieNamed = (reply: Reply, name: string): string => new RegExp(`${name}=[^;,]*`).exec(reply.headers.get("set-cookie") ?? "")![0];
/** The till's money routes give the code alone, the others an object. */
const codeOf = (reply: Reply): [number, string] => [reply.status, reply.body.error?.code ?? reply.body.error];
const signIn = async (key: string): Promise<string> => cookieNamed(await call("/api/auth/sign-in", "", { key }), "__Host-endpaper");

/** The owner signs in on a computer and makes it a till, which signs them out there. */
async function newTill(name: string): Promise<Till> {
  const session = await signIn(store.owner_key);
  const made = await call("/api/tills", session, { name });
  expect(made.status).toBe(201);
  const cookie = cookieNamed(made, "__Host-endpaper-till");
  expect((await call("/api/staff", session, { name: "x", email: "x@example.com", role: "owner" })).status).toBe(401);
  return { cookie, get: (path, headers) => call(path, cookie, undefined, headers), post: (path, body, headers) => call(path, cookie, body, headers) };
}

const refundOf = (id: string = crypto.randomUUID()) => ({
  id,
  body: {
    schema: "endpaper.pos_refund_request/1", refund_id: id, register_id: "R1", sale_id: sale.sale_id, receipt_number: sale.receipt_number,
    lines: [{ line_id: "L1", quantity: 1, restock_quantity: 1 }], tenders: [{ kind: "cash", amount_cents: cashRound(sale.totals.total_cents) }], reason: "Changed mind",
  },
});
const refund = (on: Till, headers: Headers = {}, made = refundOf()) => on.post("/api/pos/refunds", made.body, { "idempotency-key": made.id, ...headers });
const approval = (id: string, pin: string): Headers => ({ "x-approver": id, "x-approver-pin": pin });

beforeAll(async () => {
  app = await deploy();
  store = await app.store(PROFILE.store_name, "northern-leaf.test");
  ok(await store.post("/setup/profile", PROFILE));
  ok(await store.post("/setup/tax", { confirmed: true, gst_hst_number: "123456782RT0001" }));
  ok(await store.post("/receiving", { command_id: "stock", lines: [{ isbn13: ISBN, quantity: 50, title: "The Glass Orchard", price_cents: 1999, tax_class: "book" }] }));
  const add = async (name: string, role: string) => {
    const made = ok(await store.post("/staff", { name, email: `${name.toLowerCase()}@example.com`, role }));
    return { id: made.staff.id as string, key: made.sign_in_key as string };
  };
  manager = await add("Sam", "manager");
  second = await add("Alex", "manager");
  cashier = await add("Kit", "associate");
  // Most of these are about a store that asks no PIN when the person changes; a new store asks.
  ok(await store.post("/till-settings", { pin_to_pick: false }));
  till = await newTill("Front counter");
  sale = ringUp(ok(await till.get("/api/pos/catalogue")), ISBN);
}, 60_000);
afterAll(() => app.dispose());

describe("a trusted till", () => {
  it("does till work and nothing else", async () => {
    expect((await till.get("/api/till/names")).status).toBe(200);
    for (const path of ["/api/edi/orders", "/api/tills", "/api/receiving/open"]) expect((await till.get(path)).status).toBe(401);
    expect((await till.post("/api/staff", { name: "x", email: "x@example.com", role: "owner" })).status).toBe(401);
    expect((await till.post("/api/tills", { name: "Another" })).status).toBe(403);
    expect((await till.get("/admin/staff")).status).toBeGreaterThanOrEqual(300);
    // Even with the owner picked.
    ok(await till.post("/api/till/pick", { staff_id: "owner" }));
    expect((await till.get("/api/tills")).status).toBe(401);
    expect((await till.post("/api/tills", { name: "Another" })).status).toBe(403);
    expect((await call("/api/till-settings", till.cookie, { pin_to_pick: true })).status).toBe(401);
  });

  it("refuses a request from another site", async () => {
    const crossed = await till.post("/api/till/pick", { staff_id: cashier.id }, { origin: "https://elsewhere.test" });
    expect(codeOf(crossed)).toEqual([403, "cross_origin"]);
  });

  it("needs a name before money moves, and keeps a sale under the name that rang it", async () => {
    const fresh = await newTill("Back counter");
    expect(codeOf(await refund(fresh))).toEqual([409, "pick_name"]);
    expect(codeOf(await fresh.post("/api/pos/drawers", {}))).toEqual([409, "pick_name"]);
    ok(await till.post("/api/till/pick", { staff_id: manager.id }));
    // Rung by the cashier, sent after the manager was picked.
    ok(await till.post("/api/pos/sales", sale, { "idempotency-key": sale.sale_id, "x-till-staff": cashier.id }));
    expect(await app.sql(store, "SELECT actor_id, actor_name FROM sales WHERE command_id = ?", sale.sale_id))
      .toEqual([{ actor_id: cashier.id, actor_name: "Kit" }]);
  });

  it("stops working when the owner removes it", async () => {
    const gone = await newTill("Stall");
    const { items } = ok(await store.get("/tills"));
    ok(await store.post(`/tills/${items.find((t: { name: string }) => t.name === "Stall").id}/remove`, {}));
    for (const path of ["/api/till/names", "/api/pos/catalogue"]) expect((await gone.get(path)).status).toBe(401);
    expect((await refund(gone)).status).toBe(401);
  });
});

describe("PINs", () => {
  it("are chosen at the till only by someone who may not approve", async () => {
    expect(codeOf(await till.post("/api/till/pin", { staff_id: manager.id, pin: PIN }))).toEqual([409, "pin_owner_sets"]);
    ok(await till.post("/api/till/pin", { staff_id: cashier.id, pin: PIN }));
    // Changing it takes the old one.
    expect(codeOf(await till.post("/api/till/pin", { staff_id: cashier.id, pin: OTHER_PIN }))[1]).toBe("pin_needed");
    expect(codeOf(await till.post("/api/till/pin", { staff_id: cashier.id, pin: OTHER_PIN, old_pin: "0000" }))[1]).toBe("pin_wrong");
    ok(await till.post("/api/till/pin", { staff_id: cashier.id, pin: PIN, old_pin: PIN }));
  });

  it("mean nothing away from a trusted till", async () => {
    const pick = await call("/api/till/pick", "", { staff_id: cashier.id, pin: PIN });
    expect(pick.status).toBe(401);
    expect((await call("/api/till/names", "__Host-endpaper-till=made-up")).status).toBe(401);
    // A signed-in person cannot name an approver this way either.
    const session = await signIn(cashier.key);
    expect((await call("/api/till/pick", session, { staff_id: manager.id, pin: PIN })).status).toBe(403);
    expect((await call("/api/till/pin", session, { staff_id: cashier.id, pin: PIN })).status).toBe(403);
  });

  it("let approval be turned on once one approver has one", async () => {
    expect(codeOf(await store.post("/approvals", { refunds: true }))).toEqual([409, "pin_needed"]);
    ok(await store.post(`/staff/${manager.id}/pin`, { pin: PIN }));
    ok(await store.post("/approvals", { refunds: true }));
    // The manager with none is still tapped without one, and is asked for approval like anyone.
    const names = ok(await till.post("/api/till/pick", { staff_id: second.id }));
    expect(names.people.find((p: { id: string }) => p.id === second.id)).toMatchObject({ may_approve: true, has_pin: false, needs_pin: false });
    expect(ok(await till.get("/api/pos/permissions")).areas.refunds).toEqual({ needs_approval: true });
    expect(codeOf(await refund(till))).toEqual([409, "approval_needed"]);
  });

  it("are asked of an approver, whose name alone approves nothing", async () => {
    expect(codeOf(await till.post("/api/till/pick", { staff_id: manager.id }))).toEqual([409, "pin_needed"]);
    expect(codeOf(await till.post("/api/till/pick", { staff_id: manager.id, pin: OTHER_PIN }))).toEqual([409, "pin_wrong"]);
    ok(await till.post("/api/till/pick", { staff_id: manager.id, pin: PIN }));
    expect(ok(await till.get("/api/pos/permissions")).areas.refunds).toEqual({ needs_approval: false });
  });

  it("approve a refund only when right, and only for someone who may approve", async () => {
    ok(await till.post("/api/till/pick", { staff_id: cashier.id }));
    expect(codeOf(await refund(till, approval(manager.id, OTHER_PIN)))).toEqual([409, "pin_wrong"]);
    expect(codeOf(await refund(till, approval(cashier.id, PIN)))).toEqual([409, "approval_needed"]);
    expect(codeOf(await refund(till, approval(second.id, PIN)))).toEqual([409, "pin_not_set"]);
    // A signed-in key cannot pass a PIN along.
    const made = refundOf();
    const byKey = await app.fetch(`${ORIGIN}/api/pos/refunds`, {
      method: "POST",
      headers: { authorization: `Bearer ${cashier.key}`, "content-type": "application/json", "idempotency-key": made.id, ...approval(manager.id, PIN) },
      body: JSON.stringify(made.body),
    });
    expect(codeOf(byKey)).toEqual([409, "approval_needed"]);
    const done = await refund(till, approval(manager.id, PIN));
    expect(done.status).toBe(201);
    expect(done.body.refund).toMatchObject({ actor_name: "Kit", approved_by_name: "Sam" });
  });

  it("make a name wait a minute after five wrong tries, however they are sent", async () => {
    const other = await newTill("Third counter");
    const tries = await Promise.all(Array.from({ length: 12 }, () => other.post("/api/till/pick", { staff_id: manager.id, pin: OTHER_PIN })));
    expect(tries.filter((r) => codeOf(r)[1] === "pin_wrong")).toHaveLength(5);
    expect(tries.filter((r) => r.status === 429)).toHaveLength(7);
    // The right PIN waits too, here, as a pick or as an approval. Another till is not held up.
    expect((await other.post("/api/till/pick", { staff_id: manager.id, pin: PIN })).status).toBe(429);
    ok(await other.post("/api/till/pick", { staff_id: cashier.id }));
    expect((await refund(other, approval(manager.id, PIN))).status).toBe(429);
    ok(await till.post("/api/till/pick", { staff_id: manager.id, pin: PIN }));
    await app.sql(store, "UPDATE pin_tries SET locked_until = '2000-01-01T00:00:00.000Z' WHERE staff_id = ?", manager.id);
    ok(await other.post("/api/till/pick", { staff_id: manager.id, pin: PIN }));
  });

  it("are never written anywhere", async () => {
    const replies = [
      await till.post("/api/till/pick", { staff_id: manager.id, pin: `${PIN}x` }),
      await till.post("/api/till/pick", { staff_id: manager.id, pin: PIN, extra: PIN }),
      await till.post("/api/till/pick", { staff_id: cashier.id, pin: "0000" }),
      await refund(till, approval(manager.id, PIN)),
      await store.post(`/staff/${manager.id}/pin`, { pin: PIN, extra: 1 }),
    ];
    for (const reply of replies) expect(reply.text).not.toContain(PIN);
    const tables = await app.sql(store, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf%'");
    expect(tables.length).toBeGreaterThan(20);
    for (const { name } of tables) {
      expect(JSON.stringify(await app.sql(store, `SELECT * FROM "${name}"`)), String(name)).not.toContain(PIN);
    }
  });
});

describe("a store that asks for a PIN when the person changes", () => {
  it("is every new store, while one that already exists is left as it was", async () => {
    const fresh = await app.store("Southern Leaf Books", "southern-leaf.test");
    expect(ok(await fresh.get("/setup")).pins).toEqual({ pin_to_pick: true, owner_has_pin: false });
    const sql = new Sql(new NodeSqlDriver());
    for (const statement of MIGRATIONS.slice(0, 15).flat()) sql.run(statement);
    sql.run("CREATE TABLE schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)");
    sql.run("INSERT INTO schema_version (id, version) VALUES (1, 15)");
    sql.run("INSERT INTO settings (key, value, updated_at) VALUES ('tenant', '{}', '2026-12-01T00:00:00.000Z')");
    migrate(sql);
    expect(sql.get("SELECT value FROM settings WHERE key = 'till.pin_to_pick'")).toEqual({ value: "false" });
  });

  it("asks when the person changes, and not again of the one picked", async () => {
    ok(await store.post("/till-settings", { pin_to_pick: true }));
    const on = await newTill("Fourth counter");
    // Alex may approve and has no PIN yet, so is not held up.
    ok(await on.post("/api/till/pick", { staff_id: second.id }));
    const add = ok(await store.post("/staff", { name: "Noor", email: "noor@example.com", role: "associate" }));
    expect(codeOf(await on.post("/api/till/pick", { staff_id: add.staff.id }))[1]).toBe("pin_not_set");
    ok(await on.post("/api/till/pin", { staff_id: add.staff.id, pin: "4821" }));
    expect(codeOf(await on.post("/api/till/pin", { staff_id: add.staff.id, pin: "123456789", old_pin: "4821" }))[0]).toBe(422);
    expect(codeOf(await on.post("/api/till/pick", { staff_id: add.staff.id }))[1]).toBe("pin_needed");
    ok(await on.post("/api/till/pick", { staff_id: add.staff.id, pin: "4821" }));
    const again = ok(await on.post("/api/till/pick", { staff_id: add.staff.id }));
    expect(again.picked).toBe(add.staff.id);
    ok(await store.post("/till-settings", { pin_to_pick: false }));
  });

  it("marks a sale rung under a name picked offline, and records nothing else under the person before", async () => {
    ok(await till.post("/api/till/pick", { staff_id: cashier.id }));
    // The till switched to Alex while it was offline; the server still holds Kit.
    const offline = ringUp(ok(await till.get("/api/pos/catalogue")), ISBN);
    const id = crypto.randomUUID();
    ok(await till.post("/api/pos/sales", { ...offline, sale_id: id, receipt_number: "R1-2" },
      { "idempotency-key": id, "x-till-staff": second.id, "x-till-without-pin": "1" }));
    expect(await app.sql(store, "SELECT actor_name, without_pin FROM sales WHERE command_id = ?", id)).toEqual([{ actor_name: "Alex", without_pin: 1 }]);
    expect(codeOf(await refund(till, { "x-till-staff": second.id }))).toEqual([409, "pick_name"]);
  });
});

describe("a PIN chosen at a till", () => {
  it("stops counting once its owner may approve", async () => {
    const ctx = testTenant();
    const made = await createStaff(ctx, { name: "Kit", email: "kit@example.com", role: "associate" });
    ctx.sql.run("INSERT INTO staff_pins (staff_id, salt, hash, set_at_till, set_at) VALUES (?, 's', 'h', 1, ?)", made.staff.id, ctx.now().toISOString());
    expect(approversWithoutPin(ctx)).toEqual(["Owner"]);
    updateStaff(ctx, made.staff.id, { role: "manager" });
    expect(approversWithoutPin(ctx)).toEqual(["Owner", "Kit"]);
  });
});

describe("a backup", () => {
  it("carries no device token or PIN, and a restore keeps the ones in place", async () => {
    const ctx = testTenant();
    const made = await createStaff(ctx, { name: "Sam", email: "sam@example.com", role: "manager" });
    await setPinByOwner(ctx, made.staff.id, { pin: PIN });
    const device = await trustTill(ctx, { name: "Front counter" });
    const pins = () => ctx.sql.all<{ staff_id: string; hash: string }>("SELECT staff_id, hash FROM staff_pins /* every row */");
    const tills = () => ctx.sql.all("SELECT id, token_hash FROM till_devices /* every row */");
    const before = { pins: pins(), tills: tills() };
    const { chunks } = await exportBackup(ctx);
    const text = new TextDecoder().decode(Buffer.concat(chunks));
    for (const secret of [before.pins[0]!.hash, (before.tills[0] as { token_hash: string }).token_hash, device.token]) expect(text).not.toContain(secret);
    await restoreBackup(ctx, chunks, { confirm: "Endpaper" });
    expect({ pins: pins(), tills: tills() }).toEqual(before);
  });
});

describe("the office pages", () => {
  const form = (path: string, cookie: string, fields: Record<string, string>) =>
    app.fetch(`${ORIGIN}${path}`, { method: "POST", headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });

  it("make this computer a till, signed out of the office", async () => {
    const session = await signIn(store.owner_key);
    const made = await form("/admin/tills", session, { name: "Window" });
    expect([made.status, made.headers.get("location")]).toEqual([303, "/pos/"]);
    const cookie = cookieNamed(made, "__Host-endpaper-till");
    expect((await call("/api/till/names", cookie)).body.till).toBe("Window");
    expect((await call("/admin/staff", session)).status).toBe(303);
  });

  it("set PINs and switch approval off and on", async () => {
    const session = await signIn(store.owner_key);
    ok(await store.post(`/staff/${manager.id}/pin`, { pin: PIN }));
    expect((await form("/admin/staff/owner/pin", session, { pin: "12" })).headers.get("location")).toBe("/admin/staff");
    expect((await form("/admin/staff/owner/pin", session, { pin: OTHER_PIN })).status).toBe(303);
    // Every box unticked switches every area off.
    expect((await form("/admin/approvals", session, {})).status).toBe(303);
    expect(ok(await store.get("/approvals")).settings).toEqual({ refunds: false, stored_value: false, drawer: false });
    const page = (await call("/admin/staff", session)).text;
    for (const text of ["Use this computer as a till", "Save approval settings", "You have a PIN."]) expect(page).toContain(text);
    expect(page).not.toContain(OTHER_PIN);
    expect((await call("/admin/my-pin", await signIn(cashier.key))).status).toBe(200);
  });
});
