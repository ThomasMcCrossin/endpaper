// Trusted tills, names and PINs, against the whole Worker: what a till may reach, who it acts as, and what
// it takes to act as someone else.
import { cashRound } from "@endpaper/domain";
import * as posSale from "@endpaper/pos/sale";
import type { SaleDocument } from "@endpaper/pos/sale";
import { makeStoredValueTender } from "@endpaper/pos/stored-value";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashKey, setOwnerKeyHash } from "../src/auth.ts";
import { exportBackup, restoreBackup } from "../src/backup.ts";
import { MIGRATIONS, migrate } from "../src/db/migrations.ts";
import { Sql } from "../src/db/sql.ts";
import { createStaff, setStaffActive, setStaffPermissions, updateStaff } from "../src/staff.ts";
import { lock, makePin, removeTill, resetPin, savePinStep, setPinByOwner, setTillSettings, tillSession, tillSettings, trustTill, unlock as unlockTill } from "../src/till.ts";
import { type Deployment, deploy, ok, type Reply, ringUp, PROFILE, type Store } from "./support/deployment.ts";
import { NodeSqlDriver, testTenant } from "./support/tenant.ts";

const ORIGIN = "https://northern-leaf.test";
const ISBN = "9780000001009";
/** Unusual enough that finding it anywhere means the PIN itself was written there. */
const PIN = "739154", OTHER_PIN = "284613", CASHIER_PIN = "905271", NOBODYS = "111111";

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
/** Posts a till request whose body finishes only after `during` has changed the till, mirroring a slow upload. */
async function streamedTillPost(on: Till, path: string, body: unknown, during: () => Promise<void>): Promise<Reply> {
  const encoded = new TextEncoder().encode(JSON.stringify(body));
  const split = Math.min(20, Math.floor(encoded.length / 2));
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let started!: () => void;
  const readingStarted = new Promise<void>((resolve) => { started = resolve; });
  let signalled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      c.enqueue(encoded.subarray(0, split));
    },
    pull() {
      if (!signalled) {
        signalled = true;
        started();
      }
    },
  });
  const pending = app.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { cookie: on.cookie, origin: ORIGIN, "content-type": "application/json" },
    body: stream,
    duplex: "half",
  } as RequestInit);
  await readingStarted;
  await during();
  controller.enqueue(encoded.subarray(split));
  controller.close();
  return pending;
}

const approval = (pin: string): Headers => ({ "x-approver-pin": pin });
const unlock = (on: Till, pin: string) => on.post("/api/till/unlock", { pin });
const signedIn = async (on: Till): Promise<string | null> => ok(await on.get("/api/till/state")).signed_in?.id ?? null;
const setPin = async (id: string, pin: string) => ok(await store.post(`/staff/${id}/pin`, { pin }));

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
  await setPin(manager.id, PIN);
  await setPin(cashier.id, CASHIER_PIN);
  till = await newTill("Front counter");
  sale = ringUp(ok(await till.get("/api/pos/catalogue")), ISBN);
}, 60_000);
afterAll(() => app.dispose());

describe("a trusted till", () => {
  it("does till work and nothing else", async () => {
    expect((await till.get("/api/till/state")).status).toBe(200);
    for (const path of ["/api/edi/orders", "/api/tills", "/api/receiving/open"]) expect((await till.get(path)).status).toBe(401);
    expect((await till.post("/api/staff", { name: "x", email: "x@example.com", role: "owner" })).status).toBe(401);
    expect((await till.post("/api/tills", { name: "Another" })).status).toBe(403);
    expect((await till.get("/admin/staff")).status).toBeGreaterThanOrEqual(300);
    // Even with the owner signed in.
    await setPin("owner", OTHER_PIN);
    ok(await unlock(till, OTHER_PIN));
    expect((await till.get("/api/tills")).status).toBe(401);
    expect((await till.post("/api/tills", { name: "Another" })).status).toBe(403);
    expect((await call("/api/till-settings", till.cookie, { pins: false })).status).toBe(401);
    expect((await call(`/api/staff/${manager.id}/pin`, till.cookie, { pin: NOBODYS })).status).toBe(401);
    ok(await till.post("/api/till/lock", {}));
  });

  it("refuses a request from another site", async () => {
    const crossed = await till.post("/api/till/unlock", { pin: PIN }, { origin: "https://elsewhere.test" });
    expect(codeOf(crossed)).toEqual([403, "cross_origin"]);
  });

  it("knows who is there from the PIN alone, and forgets them when locked", async () => {
    expect(ok(await unlock(till, PIN)).signed_in).toEqual({ id: manager.id, name: "Sam", may_approve: true });
    expect(await signedIn(till)).toBe(manager.id);
    expect(ok(await till.post("/api/till/lock", {})).signed_in).toBeNull();
    expect((await till.post("/api/till/unlock", { pin: PIN, staff_id: manager.id })).status).toBe(422);
    expect((await till.get("/api/till/names")).status).toBe(404);
  });

  it("needs a PIN before money moves, and keeps a sale under the person who rang it", async () => {
    const fresh = await newTill("Back counter");
    expect(codeOf(await refund(fresh))).toEqual([409, "locked"]);
    expect(codeOf(await fresh.post("/api/pos/drawers", {}))).toEqual([409, "locked"]);
    ok(await unlock(till, PIN));
    // Rung by the cashier, sent after the manager unlocked the till.
    ok(await till.post("/api/pos/sales", sale, { "idempotency-key": sale.sale_id, "x-till-staff": cashier.id }));
    expect(await app.sql(store, "SELECT actor_id, actor_name FROM sales WHERE command_id = ?", sale.sale_id))
      .toEqual([{ actor_id: cashier.id, actor_name: "Kit" }]);
    // A PIN entered while offline: the server still holds Sam, and records nothing more under them.
    expect(codeOf(await refund(till, { "x-till-staff": cashier.id }))).toEqual([409, "locked"]);
  });

  it("still accepts sales from a locked till, including gift card and store credit sales rung before the lock", async () => {
    const issued = ok(await store.post("/pos/stored-value/issue", {
      command_id: "gc-locked-sale", kind: "gift_card", amount_cents: 10000, reason: "Test stock",
    }));
    const giftCode = issued.slip.code as string;
    const customer = ok(await store.post("/pos/customers", { name: "Locked Sale Customer" })).customer;
    ok(await store.post("/pos/stored-value/issue", {
      command_id: "sc-locked-sale", kind: "store_credit", customer_id: customer.source_id, amount_cents: 10000, reason: "Test stock",
    }));

    const lockedTill = await newTill("Locked sale counter");
    ok(await unlock(lockedTill, CASHIER_PIN));
    const catalogue = ok(await lockedTill.get("/api/pos/catalogue"));
    const item = catalogue.items.find((entry: { isbn?: string }) => entry.isbn === ISBN);
    const lookedUp = ok(await lockedTill.post("/api/pos/stored-value/lookup", { code: giftCode }));
    const credit = ok(await lockedTill.post("/api/pos/stored-value/lookup", { customer_id: customer.source_id }));
    const sold_at = new Date();
    let serial = 0;
    const build = (cart: posSale.Cart): SaleDocument => {
      serial += 1;
      const built = posSale.buildSale(cart, {
        sale_id: crypto.randomUUID(), register_id: "R1", receipt_number: `LS-${serial}`,
        sold_at, store: catalogue.store,
      });
      if (!built.ok) throw new Error(JSON.stringify(built.error));
      return built.sale;
    };
    const totalsOf = (cart: posSale.Cart) =>
      posSale.cartTotals(cart, catalogue.store.province, posSale.storeDate(sold_at, catalogue.store.time_zone)).total_cents;
    let giftLineCart = posSale.addGiftCardLine(posSale.emptyCart(), 2500);
    giftLineCart = posSale.addCashTender(giftLineCart, 2500);
    const giftLineSale = build(giftLineCart);
    let giftSpendCart = posSale.addItem(posSale.emptyCart(), {
      sku: item.sku, isbn: item.isbn ?? null, barcode: item.barcode ?? null,
      title: item.title, unit_cents: item.price_cents, tax_class: item.tax_class,
    });
    giftSpendCart = posSale.addStoredValueTender(
      giftSpendCart,
      makeStoredValueTender(lookedUp.account, totalsOf(giftSpendCart), lookedUp.code_token),
    );
    const giftSpendSale = build(giftSpendCart);
    let creditSpendCart = posSale.addItem(posSale.emptyCart(), {
      sku: item.sku, isbn: item.isbn ?? null, barcode: item.barcode ?? null,
      title: item.title, unit_cents: item.price_cents, tax_class: item.tax_class,
    });
    creditSpendCart = posSale.addStoredValueTender(
      creditSpendCart,
      makeStoredValueTender(credit.account, totalsOf(creditSpendCart)),
    );
    const creditSpendSale = build(creditSpendCart);

    // All three sales were rung before the lock and are sent after it.
    ok(await lockedTill.post("/api/till/lock", {}));
    for (const doc of [giftLineSale, giftSpendSale, creditSpendSale]) {
      const sent = await lockedTill.post("/api/pos/sales", doc, {
        "idempotency-key": doc.sale_id, "x-till-staff": cashier.id,
      });
      expect(sent.status).toBe(201);
      expect(sent.body.sale_id).toBe(doc.sale_id);
    }
    const rows = await app.sql(store, "SELECT command_id, actor_id, actor_name FROM sales WHERE command_id IN (?, ?, ?)",
      giftLineSale.sale_id, giftSpendSale.sale_id, creditSpendSale.sale_id);
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).toMatchObject({ actor_id: cashier.id, actor_name: "Kit" });
    const entries = await app.sql(store,
      "SELECT sale_id, entry_type, actor_id, actor_name FROM stored_value_entries WHERE sale_id IN (?, ?, ?) ORDER BY sale_id, seq",
      giftLineSale.sale_id, giftSpendSale.sale_id, creditSpendSale.sale_id);
    expect(entries.map((row) => [row.sale_id, row.entry_type]).sort()).toEqual([
      [creditSpendSale.sale_id, "redeem"],
      [giftLineSale.sale_id, "issue"],
      [giftSpendSale.sale_id, "redeem"],
    ].sort());
    for (const row of entries) expect(row).toMatchObject({ actor_id: cashier.id, actor_name: "Kit" });
  });

  it("does not refuse till state, unlock, lock or pin because the person signed in when the request arrived has gone", async () => {
    const t = await newTill("Control race counter");
    ok(await unlock(t, PIN));

    // Unlock arrives as Sam, then the till locks before the PIN body finishes.
    const racedUnlock = await streamedTillPost(t, "/api/till/unlock", { pin: CASHIER_PIN }, async () => {
      ok(await t.post("/api/till/lock", {}));
    });
    expect(racedUnlock.status).toBe(200);
    expect(ok(racedUnlock).signed_in.id).toBe(cashier.id);

    // Lock arrives as Kit, then someone else unlocks before the body finishes.
    const racedLock = await streamedTillPost(t, "/api/till/lock", { seq: ok(await t.get("/api/till/state")).seq }, async () => {
      ok(await unlock(t, PIN));
    });
    expect(racedLock.status).toBe(200);
    expect(ok(racedLock).signed_in.id).toBe(manager.id);

    // PIN change arrives as Sam, then the till locks; the right old PIN still changes it.
    const newPin = "550123";
    const racedPin = await streamedTillPost(t, "/api/till/pin", { old_pin: PIN, pin: newPin }, async () => {
      ok(await t.post("/api/till/lock", {}));
    });
    expect(racedPin.status).toBe(200);
    expect(codeOf(await t.post("/api/till/pin", { old_pin: PIN, pin: CASHIER_PIN }))).toEqual([409, "pin_wrong"]);
    ok(await unlock(t, newPin));
    expect(ok(await t.get("/api/till/state")).signed_in.id).toBe(manager.id);
    await setPin(manager.id, PIN);

    // A locked till still reads its state, and a removed till is still refused.
    ok(await t.post("/api/till/lock", {}));
    expect((await t.get("/api/till/state")).status).toBe(200);
    const removed = await newTill("Control removed counter");
    const { items } = ok(await store.get("/tills"));
    ok(await store.post(`/tills/${items.find((entry: { name: string }) => entry.name === "Control removed counter").id}/remove`, {}));
    expect((await removed.get("/api/till/state")).status).toBe(401);
  });

  it("still accepts a sale when the till locks while the sale body is uploading, keeping the arriving actor", async () => {
    const uploading = await newTill("Upload counter");
    ok(await unlock(uploading, PIN));
    const midSale = {
      ...ringUp(ok(await uploading.get("/api/pos/catalogue")), ISBN),
      sale_id: crypto.randomUUID(),
      receipt_number: "U1-1",
    };
    const encoded = new TextEncoder().encode(JSON.stringify(midSale));
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    let bodyReading!: () => void;
    const readingStarted = new Promise<void>((r) => { bodyReading = r; });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        controller.enqueue(encoded.subarray(0, 20));
      },
      pull() {
        bodyReading();
      },
    });
    const salePromise = app.fetch(`${ORIGIN}/api/pos/sales`, {
      method: "POST",
      headers: {
        cookie: uploading.cookie,
        origin: ORIGIN,
        "content-type": "application/json",
        "idempotency-key": midSale.sale_id,
      },
      body,
      duplex: "half",
    } as RequestInit);
    // Wait until the server has authenticated the request and begun reading the body.
    await readingStarted;
    ok(await uploading.post("/api/till/lock", {}));
    streamController.enqueue(encoded.subarray(20));
    streamController.close();
    const res = await salePromise;
    expect(res.status).toBe(201);
    expect(await app.sql(store, "SELECT actor_id, actor_name FROM sales WHERE command_id = ?", midSale.sale_id))
      .toEqual([{ actor_id: manager.id, actor_name: "Sam" }]);

    // Removing the till mid-upload still fails with 401.
    const doomed = await newTill("Removed mid-upload");
    const { items } = ok(await store.get("/tills"));
    const doomedId = items.find((t: { name: string }) => t.name === "Removed mid-upload").id;
    const doomedSale = {
      ...ringUp(ok(await doomed.get("/api/pos/catalogue")), ISBN),
      sale_id: crypto.randomUUID(),
      receipt_number: "U1-2",
    };
    const doomedEncoded = new TextEncoder().encode(JSON.stringify(doomedSale));
    let doomedController!: ReadableStreamDefaultController<Uint8Array>;
    let doomedReading!: () => void;
    const doomedReadingStarted = new Promise<void>((r) => { doomedReading = r; });
    const doomedBody = new ReadableStream<Uint8Array>({
      start(controller) {
        doomedController = controller;
        controller.enqueue(doomedEncoded.subarray(0, 20));
      },
      pull() {
        doomedReading();
      },
    });
    const doomedPromise = app.fetch(`${ORIGIN}/api/pos/sales`, {
      method: "POST",
      headers: {
        cookie: doomed.cookie,
        origin: ORIGIN,
        "content-type": "application/json",
        "idempotency-key": doomedSale.sale_id,
      },
      body: doomedBody,
      duplex: "half",
    } as RequestInit);
    await doomedReadingStarted;
    ok(await store.post(`/tills/${doomedId}/remove`, {}));
    doomedController.enqueue(doomedEncoded.subarray(20));
    doomedController.close();
    const removedRes = await doomedPromise;
    expect(removedRes.status).toBe(401);
  });

  it("stops working when the owner removes it", async () => {
    const gone = await newTill("Stall");
    const { items } = ok(await store.get("/tills"));
    ok(await store.post(`/tills/${items.find((t: { name: string }) => t.name === "Stall").id}/remove`, {}));
    for (const path of ["/api/till/state", "/api/pos/catalogue"]) expect((await gone.get(path)).status).toBe(401);
    expect((await refund(gone)).status).toBe(401);
  });

  it("keeps a slow hash of each active PIN for when it is offline, and drops a removed person's", async () => {
    const add = ok(await store.post("/staff", { name: "Noor", email: "noor@example.com", role: "associate" }));
    await setPin(add.staff.id, "482190");
    const held = async () => ok(await till.get("/api/till/state")).offline as { staff_id: string; salt: string; hash: string }[];
    const mine = (await held()).find((p) => p.staff_id === add.staff.id)!;
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("482190"), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(mine.salt), iterations: 100_000 }, key, 256);
    expect(Buffer.from(bits).toString("hex")).toBe(mine.hash);
    ok(await store.post(`/staff/${add.staff.id}/deactivate`, {}));
    expect((await held()).map((p) => p.staff_id)).not.toContain(add.staff.id);
  });
});

describe("PINs", () => {
  it("mean nothing away from a trusted till", async () => {
    expect((await call("/api/till/unlock", "", { pin: PIN })).status).toBe(401);
    expect((await call("/api/till/state", "__Host-endpaper-till=made-up")).status).toBe(401);
    const session = await signIn(cashier.key);
    expect((await call("/api/till/unlock", session, { pin: PIN })).status).toBe(403);
    expect((await call("/api/till/pin", session, { old_pin: CASHIER_PIN, pin: NOBODYS })).status).toBe(403);
  });

  it("are the store's length, and unique among active people", async () => {
    for (const pin of ["7391", "7391540", "abcdef"]) expect((await store.post(`/staff/${second.id}/pin`, { pin })).status).toBe(422);
    expect(codeOf(await store.post(`/staff/${second.id}/pin`, { pin: PIN }))).toEqual([409, "pin_taken"]);
    // Setting your own again is not a clash.
    await setPin(manager.id, PIN);
  });

  it("are changed at the till with the old one", async () => {
    expect(codeOf(await till.post("/api/till/pin", { old_pin: NOBODYS, pin: "550123" }))[1]).toBe("pin_wrong");
    expect(codeOf(await till.post("/api/till/pin", { old_pin: CASHIER_PIN, pin: PIN }))[1]).toBe("pin_taken");
    ok(await till.post("/api/till/pin", { old_pin: CASHIER_PIN, pin: "550123" }));
    expect(codeOf(await unlock(till, CASHIER_PIN))[1]).toBe("pin_wrong");
    expect(ok(await unlock(till, "550123")).signed_in.id).toBe(cashier.id);
    ok(await till.post("/api/till/pin", { old_pin: "550123", pin: CASHIER_PIN }));
  });

  it("let approval be turned on once one approver has one", async () => {
    await setPin("owner", OTHER_PIN);
    ok(await store.post("/staff/owner/pin/reset", {}));
    ok(await store.post(`/staff/${manager.id}/pin/reset`, {}));
    expect(codeOf(await store.post("/approvals", { refunds: true }))).toEqual([409, "pin_needed"]);
    await setPin(manager.id, PIN);
    ok(await store.post("/approvals", { refunds: true }));
    expect(ok(await store.get("/approvals")).without_pin).toEqual(["Owner", "Alex"]);
  });

  it("approve a refund only for someone who may approve, and answer every wrong one alike", async () => {
    ok(await unlock(till, CASHIER_PIN));
    for (const pin of [NOBODYS, CASHIER_PIN, "12", "x".repeat(40)]) expect(codeOf(await refund(till, approval(pin)))).toEqual([409, "pin_wrong"]);
    expect(codeOf(await refund(till))).toEqual([409, "approval_needed"]);
    // A signed-in key cannot pass a PIN along.
    const made = refundOf();
    const byKey = await app.fetch(`${ORIGIN}/api/pos/refunds`, {
      method: "POST",
      headers: { authorization: `Bearer ${cashier.key}`, "content-type": "application/json", "idempotency-key": made.id, ...approval(PIN) },
      body: JSON.stringify(made.body),
    });
    expect(codeOf(byKey)).toEqual([409, "approval_needed"]);
    const done = await refund(till, approval(PIN));
    expect(done.status).toBe(201);
    expect(done.body.refund).toMatchObject({ actor_name: "Kit", approved_by_name: "Sam" });
  });

  it("make the pad wait after five wrong, longer after each further one, however they are sent", async () => {
    const other = await newTill("Third counter");
    ok(await unlock(other, CASHIER_PIN));
    const tries = await Promise.all(Array.from({ length: 12 }, () => unlock(other, NOBODYS)));
    expect(tries.filter((r) => codeOf(r)[1] === "pin_wrong")).toHaveLength(5);
    // The one that starts the wait says how long, and the ones before it do not.
    expect(tries.map((r) => r.body.error.fields?.seconds).filter(Boolean)).toEqual(expect.arrayContaining(["30"]));
    expect(tries.filter((r) => r.status === 429)).toHaveLength(7);
    expect(codeOf(await unlock(other, PIN))).toEqual([429, "pin_wait"]);
    expect((await refund(other, approval(PIN))).status).toBe(429);
    // Whoever is signed in carries on, and another till is not held up.
    expect(await signedIn(other)).toBe(cashier.id);
    ok(await unlock(till, PIN));
    const state = () => app.sql(store, "SELECT fails, wait_until FROM pin_tries WHERE device_id = (SELECT id FROM till_devices WHERE name = 'Third counter')");
    const waitedOut = () => app.sql(store, "UPDATE pin_tries SET wait_until = NULL");
    const seconds = async () => Math.round((Date.parse((await state())[0]!.wait_until as string) - Date.now()) / 1000);
    expect(await seconds()).toBeLessThanOrEqual(30);
    await waitedOut();
    await unlock(other, NOBODYS);
    expect(await seconds()).toBeGreaterThan(30);
    await waitedOut();
    ok(await unlock(other, PIN));
    expect(await state()).toEqual([{ fails: 0, wait_until: null }]);
  });

  it("say how long with the wrong approver PIN that starts the wait", async () => {
    const other = await newTill("Eighth counter");
    ok(await unlock(other, CASHIER_PIN));
    for (let i = 0; i < 4; i += 1) expect((await refund(other, approval(NOBODYS))).headers.get("retry-after")).toBeNull();
    const fifth = await refund(other, approval(NOBODYS));
    expect([fifth.status, fifth.headers.get("retry-after")]).toEqual([409, "30"]);
  });

  it("also wait after twenty wrong in an hour, which a right PIN does not clear", async () => {
    const other = await newTill("Fourth counter");
    // Four guesses and then a PIN one knows, over and over.
    for (let round = 0; round < 5; round += 1) {
      for (let i = 0; i < 4; i += 1) expect(codeOf(await unlock(other, NOBODYS))[1]).toBe("pin_wrong");
      ok(await unlock(other, CASHIER_PIN));
    }
    expect(codeOf(await unlock(other, NOBODYS))[1]).toBe("pin_wrong");
    expect(codeOf(await unlock(other, CASHIER_PIN))).toEqual([429, "pin_wait"]);
  });

  it("can be made for someone, and shown once", async () => {
    const made = ok(await store.post(`/staff/${second.id}/pin/make`, {}));
    expect(made.pin).toMatch(/^\d{6}$/);
    expect(ok(await unlock(till, made.pin)).signed_in.id).toBe(second.id);
  });

  it("are never written anywhere readable", async () => {
    await app.sql(store, "DELETE FROM pin_tries");
    const replies = [
      await unlock(till, PIN),
      await till.post("/api/till/unlock", { pin: PIN, extra: PIN }),
      await unlock(till, `${PIN}0`),
      await refund(till, approval(PIN)),
      await store.post(`/staff/${second.id}/pin`, { pin: PIN }),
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

describe("changing a PIN at the till", () => {
  it("cannot be used to look for other people's PINs without waiting", async () => {
    const other = await newTill("Fifth counter");
    let mine = CASHIER_PIN, refused: [number, string] | null = null, changes = 0;
    while (!refused && changes < 12) {
      const next = `66000${changes}`.slice(0, 6);
      const reply = await other.post("/api/till/pin", { old_pin: mine, pin: next });
      if (reply.status === 200) { mine = next; changes += 1; } else refused = codeOf(reply);
    }
    expect([changes, refused]).toEqual([5, [429, "pin_wait"]]);
    await setPin(cashier.id, CASHIER_PIN);
  });
});

describe("who a request counts as", () => {
  it("shows a locked till no customers or receipts", async () => {
    const locked = await newTill("Sixth counter");
    for (const path of ["/api/pos/customers", "/api/pos/sales/lookup?receipt_number=R1-1", "/api/pos/drawers/current?register_id=R1"]) {
      expect(codeOf(await locked.get(path))).toEqual([409, "locked"]);
    }
    expect((await locked.get("/api/pos/catalogue")).status).toBe(200);
    ok(await unlock(locked, CASHIER_PIN));
    ok(await locked.get("/api/pos/customers"));
  });

  it("leaves nobody signed in once they are deactivated, even if they come back", async () => {
    const add = ok(await store.post("/staff", { name: "Rae", email: "rae@example.com", role: "associate" }));
    await setPin(add.staff.id, "730218");
    const on = await newTill("Seventh counter");
    ok(await unlock(on, "730218"));
    ok(await store.post(`/staff/${add.staff.id}/deactivate`, {}));
    ok(await store.post(`/staff/${add.staff.id}/activate`, {}));
    expect(await signedIn(on)).toBeNull();
  });
});

describe("the store's choices", () => {
  it("refuses a request whose person locked the till while it was arriving, or whose owner key was replaced", async () => {
    const ctx = testTenant();
    await setPinByOwner(ctx, "owner", { pin: PIN });
    const made = await trustTill(ctx, { name: "Front counter" });
    const hash = await hashKey(made.token);
    const at = () => ({ ...ctx, device: made, actor: tillSession(ctx, hash)!.actor });
    await unlockTill(at(), { pin: PIN });
    const slow = tillSession(ctx, hash)!;
    expect(slow.current()?.id).toBe("owner");
    lock(at());
    expect(slow.current()).toBeNull();
    await unlockTill(at(), { pin: PIN });
    setOwnerKeyHash(ctx, "another");
    expect(tillSession(ctx, hash)!.actor.locked).toBe(true);
  });

  it("removes no PIN when the owner is signed out while the setup step is being saved", async () => {
    const base = testTenant();
    let signedIn = true;
    const ctx = { ...base, current: () => (signedIn ? base.actor : null) };
    await setPinByOwner(ctx, "owner", { pin: PIN });
    const saving = savePinStep(ctx, { pin_length: 4, confirm_new_pins: true, pin: "1234" });
    signedIn = false;
    await expect(saving).rejects.toThrow();
    expect([tillSettings(base).pin_length, base.sql.all("SELECT staff_id FROM staff_pins /* every row */").length]).toEqual([6, 1]);
  });

  it("removes no PIN when the setup step is refused", async () => {
    const ctx = testTenant();
    await setPinByOwner(ctx, "owner", { pin: PIN });
    await expect(savePinStep(ctx, { pin_length: 4, confirm_new_pins: true, pin: PIN })).rejects.toThrow("Use 4 digits.");
    expect(ctx.sql.all("SELECT staff_id FROM staff_pins /* every row */")).toEqual([{ staff_id: "owner" }]);
  });

  it("turn PINs on in a new store and leave one that already exists as it was", async () => {
    const fresh = await app.store("Southern Leaf Books", "southern-leaf.test");
    expect(ok(await fresh.get("/setup")).pins).toEqual({ pins: true, pin_length: 6, lock_minutes: 30, owner_has_pin: false, any_pin: false });
    const sql = new Sql(new NodeSqlDriver());
    for (const statement of MIGRATIONS.slice(0, 15).flat()) sql.run(statement);
    sql.run("CREATE TABLE schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)");
    sql.run("INSERT INTO schema_version (id, version) VALUES (1, 15)");
    sql.run("INSERT INTO settings (key, value, updated_at) VALUES ('tenant', '{}', '2026-12-01T00:00:00.000Z')");
    migrate(sql);
    expect(sql.get("SELECT value FROM settings WHERE key = 'till.pins'")).toEqual({ value: "false" });
  });

  it("ask before a new length removes every PIN", async () => {
    const ctx = testTenant();
    await setPinByOwner(ctx, "owner", { pin: PIN });
    expect(() => setTillSettings(ctx, { pin_length: 4 })).toThrow("everyone needs a new one");
    expect(setTillSettings(ctx, { pin_length: 4, confirm_new_pins: true }).pin_length).toBe(4);
    expect(ctx.sql.all("SELECT * FROM staff_pins /* every row */")).toEqual([]);
    expect((await makePin(ctx, "owner")).pin).toMatch(/^\d{4}$/);
    for (const lock_minutes of [0, 61, 1.5]) expect(() => setTillSettings(ctx, { lock_minutes })).toThrow();
  });

  it("give a reactivated person no PIN that is now someone else's", async () => {
    const ctx = testTenant();
    const add = async (name: string) => (await createStaff(ctx, { name, email: `${name.toLowerCase()}@example.com`, role: "associate" })).staff.id;
    const first = await add("Ana"), next = await add("Ben");
    await setPinByOwner(ctx, first, { pin: PIN });
    await setStaffActive(ctx, first, false);
    await setPinByOwner(ctx, next, { pin: PIN });
    await setStaffActive(ctx, first, true);
    expect(ctx.sql.all("SELECT staff_id FROM staff_pins /* every row */")).toEqual([{ staff_id: next }]);
  });

  it("with PINs off, sells and refunds under the till alone, and approval still takes a PIN", async () => {
    ok(await store.post("/approvals", { refunds: false }));
    ok(await store.post("/till-settings", { pins: false }));
    const plain = await newTill("Kiosk");
    expect(ok(await plain.get("/api/till/state"))).toMatchObject({ pins: false, signed_in: null, offline: [] });
    expect(codeOf(await unlock(plain, PIN))[1]).toBe("pins_off");
    const id = crypto.randomUUID();
    ok(await plain.post("/api/pos/sales", { ...ringUp(ok(await plain.get("/api/pos/catalogue")), ISBN), sale_id: id, receipt_number: "R1-9" }, { "idempotency-key": id }));
    expect(await app.sql(store, "SELECT actor_name FROM sales WHERE command_id = ?", id)).toEqual([{ actor_name: "Kiosk" }]);
    ok(await store.post("/approvals", { refunds: true }));
    expect(codeOf(await refund(plain))).toEqual([409, "approval_needed"]);
    ok(await store.post("/till-settings", { pins: true }));
  });
});

describe("a backup", () => {
  it("does not change the PIN length under PINs already set here", async () => {
    const from = testTenant();
    setTillSettings(from, { pin_length: 4 });
    const here = testTenant();
    await setPinByOwner(here, "owner", { pin: PIN });
    await restoreBackup(here, (await exportBackup(from)).chunks, { confirm: "Endpaper" });
    expect(tillSettings(here).pin_length).toBe(6);
  });

  it("carries no device token, PIN or lookup key, and a restore keeps the ones in place", async () => {
    const ctx = testTenant();
    const made = await createStaff(ctx, { name: "Sam", email: "sam@example.com", role: "manager" });
    await setPinByOwner(ctx, made.staff.id, { pin: PIN });
    const device = await trustTill(ctx, { name: "Front counter" });
    const rows = () => ["staff_pins", "pin_key", "till_devices"].map((name) => ctx.sql.all<Record<string, string>>(`SELECT * FROM ${name} /* every row */`));
    const before = rows();
    const [[pin], [key], [held]] = before as [[Record<string, string>], [Record<string, string>], [Record<string, string>]];
    const { chunks } = await exportBackup(ctx);
    const text = new TextDecoder().decode(Buffer.concat(chunks));
    for (const secret of [pin.hash!, pin.lookup!, key.key!, held.token_hash!, device.token]) expect(text).not.toContain(secret);
    await restoreBackup(ctx, chunks, { confirm: "Endpaper" });
    expect(rows()).toEqual(before);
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
    expect((await call("/api/till/state", cookie)).body.till).toBe("Window");
    expect((await call("/admin/staff", session)).status).toBe(303);
  });

  it("set and make PINs, and switch approval off and on", async () => {
    const session = await signIn(store.owner_key);
    expect((await form("/admin/staff/owner/pin", session, { pin: "12" })).headers.get("location")).toBe("/admin/staff");
    expect((await form("/admin/staff/owner/pin", session, { pin: OTHER_PIN })).status).toBe(303);
    const made = await form(`/admin/staff/${second.id}/pin/make`, session, {});
    expect([made.status, /<code class="pin-shown">\d{6}<\/code>/.test(made.text)]).toEqual([200, true]);
    // Every box unticked switches every area off.
    expect((await form("/admin/approvals", session, {})).status).toBe(303);
    expect(ok(await store.get("/approvals")).settings).toEqual({ refunds: false, stored_value: false, drawer: false });
    expect((await form("/admin/till-settings", session, { pins: "on", pin_length: "6", lock_minutes: "5" })).status).toBe(303);
    expect(ok(await store.get("/setup")).pins).toMatchObject({ pins: true, pin_length: 6, lock_minutes: 5 });
    const page = (await call("/admin/staff", session)).text;
    for (const text of ["Use this computer as a till", "Save approval settings", "You have a PIN.", "I know everyone will need a new PIN"]) expect(page).toContain(text);
    expect(page).not.toContain(OTHER_PIN);
  });
});

describe("till change numbers (seq)", () => {
  const rowOf = async (id: string) =>
    (await app.sql(store, "SELECT seq, unlock_seq, staff_id FROM till_devices WHERE id = ?", id))[0] as { seq: number; unlock_seq: number; staff_id: string | null };

  it("includes till_id and seq in state and stamps x-till-id and x-till-seq on every /api response to a till, errors included", async () => {
    const t = await newTill("Header counter");
    const state = await t.get("/api/till/state");
    expect(state.status).toBe(200);
    const id = state.body.till_id as string;
    const seq = state.body.seq as number;
    expect(id).toMatch(/^till_/);
    expect(Number.isInteger(seq)).toBe(true);
    expect(state.headers.get("x-till-id")).toBe(id);
    expect(state.headers.get("x-till-seq")).toBe(String(seq));

    const checkHeaders = (reply: Reply, expectedSeq: number) => {
      expect(reply.headers.get("x-till-id")).toBe(id);
      expect(reply.headers.get("x-till-seq")).toBe(String(expectedSeq));
    };

    // 200 non-state /api/pos/* read
    checkHeaders(await t.get("/api/pos/catalogue"), seq);
    // 409 locked
    const lockedRead = await t.get("/api/pos/customers");
    expect(codeOf(lockedRead)).toEqual([409, "locked"]);
    checkHeaders(lockedRead, seq);
    // 409 wrong PIN
    const badPin = await unlock(t, NOBODYS);
    expect(codeOf(badPin)[0]).toBe(409);
    checkHeaders(badPin, seq);
    // 403 cross_origin
    const crossed = await t.post("/api/till/unlock", { pin: PIN }, { origin: "https://elsewhere.test" });
    expect(codeOf(crossed)).toEqual([403, "cross_origin"]);
    checkHeaders(crossed, seq);
    // 405 method not allowed on /api/till/lock
    const wrongMethod = await t.get("/api/till/lock");
    expect(wrongMethod.status).toBe(405);
    checkHeaders(wrongMethod, seq);
    // 403 forbidden on /api/tills (outside till cookie paths, so not authenticated as a till)
    const make = await t.post("/api/tills", { name: "Nope" });
    expect(codeOf(make)).toEqual([403, "forbidden"]);
    expect(make.headers.get("x-till-id")).toBeNull();
    expect(make.headers.get("x-till-seq")).toBeNull();
    // 404 unknown /api/pos/* route
    const missing = await t.get("/api/pos/no-such-route");
    expect(missing.status).toBe(404);
    checkHeaders(missing, seq);

    // Non-till API responses do not carry till headers.
    const adminRes = await store.get("/tills");
    expect(adminRes.headers.get("x-till-id")).toBeNull();
    expect(adminRes.headers.get("x-till-seq")).toBeNull();

    // Unlock and lock responses match headers and body.
    const unlocked = await unlock(t, PIN);
    expect(unlocked.status).toBe(200);
    expect(unlocked.body.till_id).toBe(id);
    expect(unlocked.body.seq).toBe(seq + 1);
    checkHeaders(unlocked, seq + 1);

    // Late lock leaves state and seq unchanged and stamps current headers.
    const staleLock = await t.post("/api/till/lock", { seq });
    expect(staleLock.status).toBe(200);
    expect(staleLock.body.signed_in.id).toBe(manager.id);
    expect(staleLock.body.seq).toBe(seq + 1);
    checkHeaders(staleLock, seq + 1);

    // Applied lock bumps seq and stamps updated headers.
    const appliedLock = await t.post("/api/till/lock", { seq: seq + 1 });
    expect(appliedLock.status).toBe(200);
    expect(appliedLock.body.signed_in).toBeNull();
    expect(appliedLock.body.seq).toBe(seq + 2);
    checkHeaders(appliedLock, seq + 2);

    // Removing the till mid-upload returns 401 with till headers still attached.
    const doomed = await newTill("Header removed mid-upload");
    const doomedState = ok(await doomed.get("/api/till/state"));
    const doomedId = doomedState.till_id as string;
    const doomedSeq = doomedState.seq as number;
    const doomedSale = {
      ...ringUp(ok(await doomed.get("/api/pos/catalogue")), ISBN),
      sale_id: crypto.randomUUID(),
      receipt_number: "H1-1",
    };
    const encoded = new TextEncoder().encode(JSON.stringify(doomedSale));
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let started!: () => void;
    const readingStarted = new Promise<void>((resolve) => { started = resolve; });
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        c.enqueue(encoded.subarray(0, 20));
      },
      pull() {
        started();
      },
    });
    const pending = app.fetch(`${ORIGIN}/api/pos/sales`, {
      method: "POST",
      headers: {
        cookie: doomed.cookie,
        origin: ORIGIN,
        "content-type": "application/json",
        "idempotency-key": doomedSale.sale_id,
      },
      body,
      duplex: "half",
    } as RequestInit);
    await readingStarted;
    ok(await store.post(`/tills/${doomedId}/remove`, {}));
    controller.enqueue(encoded.subarray(20));
    controller.close();
    const removedReply = await pending;
    expect(removedReply.status).toBe(401);
    expect(removedReply.headers.get("x-till-id")).toBe(doomedId);
    expect(removedReply.headers.get("x-till-seq")).toBe(String(doomedSeq + 1));
  });

  it("ignores a late lock when unlock_seq > seq, and locks for matching, newer, missing, or non-integer seq", async () => {
    const t = await newTill("Lock race counter");
    const initial = ok(await t.get("/api/till/state"));
    const id = initial.till_id as string;
    expect(await rowOf(id)).toEqual({ seq: 0, unlock_seq: 0, staff_id: null });

    // Unlock sets both seq and unlock_seq to 1.
    const u1 = ok(await unlock(t, PIN));
    expect(u1).toMatchObject({ till_id: id, seq: 1, signed_in: { id: manager.id } });
    expect(await rowOf(id)).toEqual({ seq: 1, unlock_seq: 1, staff_id: manager.id });

    // Late lock with seq=0 is ignored.
    const late0 = ok(await t.post("/api/till/lock", { seq: 0 }));
    expect(late0).toMatchObject({ till_id: id, seq: 1, signed_in: { id: manager.id } });
    expect(await rowOf(id)).toEqual({ seq: 1, unlock_seq: 1, staff_id: manager.id });

    // Person change bumps both seq and unlock_seq to 2.
    const u2 = ok(await unlock(t, CASHIER_PIN));
    expect(u2).toMatchObject({ till_id: id, seq: 2, signed_in: { id: cashier.id } });
    expect(await rowOf(id)).toEqual({ seq: 2, unlock_seq: 2, staff_id: cashier.id });

    // A store-wide bump advances seq to 3 while unlock_seq remains 2.
    ok(await store.post("/till-settings", { lock_minutes: 15 }));
    expect(await rowOf(id)).toEqual({ seq: 3, unlock_seq: 2, staff_id: cashier.id });

    // Lock with seq=1 (< unlock_seq=2) is still ignored.
    const late1 = ok(await t.post("/api/till/lock", { seq: 1 }));
    expect(late1).toMatchObject({ till_id: id, seq: 3, signed_in: { id: cashier.id } });

    // Lock with seq=2 (== unlock_seq=2) applies and bumps seq to 4.
    const applied2 = ok(await t.post("/api/till/lock", { seq: 2 }));
    expect(applied2).toMatchObject({ till_id: id, seq: 4, signed_in: null });
    expect(await rowOf(id)).toEqual({ seq: 4, unlock_seq: 2, staff_id: null });

    // Unlock again (seq=5, unlock_seq=5) then lock with newer seq=99 applies.
    ok(await unlock(t, PIN));
    expect(await rowOf(id)).toEqual({ seq: 5, unlock_seq: 5, staff_id: manager.id });
    const appliedNewer = ok(await t.post("/api/till/lock", { seq: 99 }));
    expect(appliedNewer).toMatchObject({ till_id: id, seq: 6, signed_in: null });

    // Missing or non-integer/negative seq values all lock (safe side).
    const unsafeValues: unknown[] = [undefined, null, "1", 1.5, -1, true, {}];
    let expectedSeq = 6;
    for (const seqValue of unsafeValues) {
      ok(await unlock(t, PIN));
      expectedSeq += 1;
      const body = seqValue === undefined ? {} : { seq: seqValue };
      const locked = ok(await t.post("/api/till/lock", body));
      expectedSeq += 1;
      expect(locked).toMatchObject({ till_id: id, seq: expectedSeq, signed_in: null });
    }

    // Restore lock_minutes default for cleanliness.
    ok(await store.post("/till-settings", { lock_minutes: 30 }));
  });

  it("bumps seq on every required per-till and all-till change", async () => {
    const ctx = testTenant();
    const a = await trustTill(ctx, { name: "Till A" });
    const b = await trustTill(ctx, { name: "Till B" });
    const seqs = () => [a.id, b.id].map((id) => ctx.sql.get<{ seq: number; unlock_seq: number }>("SELECT seq, unlock_seq FROM till_devices WHERE id = ?", id)!);
    const expectBumpBoth = (before: { seq: number; unlock_seq: number }[], fn: () => unknown) =>
      Promise.resolve(fn()).then(() => {
        const after = seqs();
        expect(after[0]!.seq).toBeGreaterThan(before[0]!.seq);
        expect(after[1]!.seq).toBeGreaterThan(before[1]!.seq);
        return after;
      });
    const expectUnchanged = (before: { seq: number; unlock_seq: number }[]) => {
      expect(seqs()).toEqual(before);
    };

    const staff1 = (await createStaff(ctx, { name: "Pat", email: "pat@example.com", role: "associate" })).staff.id;
    const staff2 = (await createStaff(ctx, { name: "Lee", email: "lee@example.com", role: "manager" })).staff.id;
    const hashA = await hashKey(a.token);
    const asA = () => ({ ...ctx, device: a, actor: tillSession(ctx, hashA)!.actor });

    let cur = seqs();
    expect(cur).toEqual([{ seq: 0, unlock_seq: 0 }, { seq: 0, unlock_seq: 0 }]);

    // setPinByOwner bumps both tills.
    cur = await expectBumpBoth(cur, () => setPinByOwner(ctx, staff1, { pin: PIN }));
    // makePin bumps both tills.
    const madePin = (await makePin(ctx, staff2)).pin;
    expect(seqs()[0]!.seq).toBeGreaterThan(cur[0]!.seq);
    expect(seqs()[1]!.seq).toBeGreaterThan(cur[1]!.seq);
    cur = seqs();

    // unlock bumps only till A and sets unlock_seq = seq.
    const unlocked = await unlockTill(asA(), { pin: PIN });
    expect(unlocked.till_id).toBe(a.id);
    expect(unlocked.seq).toBe(cur[0]!.seq + 1);
    expect(seqs()).toEqual([{ seq: cur[0]!.seq + 1, unlock_seq: cur[0]!.seq + 1 }, cur[1]!]);
    cur = seqs();

    // person change via unlock bumps only till A and updates unlock_seq.
    await unlockTill(asA(), { pin: madePin });
    expect(seqs()).toEqual([{ seq: cur[0]!.seq + 1, unlock_seq: cur[0]!.seq + 1 }, cur[1]!]);
    cur = seqs();

    // lock bumps only till A and leaves unlock_seq unchanged.
    lock(asA(), { seq: cur[0]!.seq });
    expect(seqs()).toEqual([{ seq: cur[0]!.seq + 1, unlock_seq: cur[0]!.unlock_seq }, cur[1]!]);
    cur = seqs();

    // changePin at till bumps both tills.
    const { changePin } = await import("../src/till.ts");
    cur = await expectBumpBoth(cur, () => changePin(asA(), { old_pin: PIN, pin: OTHER_PIN }));

    // resetPin bumps both tills.
    cur = await expectBumpBoth(cur, () => resetPin(ctx, staff1));

    // Till settings change (lock_minutes) bumps both tills; unchanged value does not.
    cur = await expectBumpBoth(cur, () => { setTillSettings(ctx, { lock_minutes: 10 }); });
    setTillSettings(ctx, { lock_minutes: 10 });
    expectUnchanged(cur);

    // Till settings change (pins on/off) bumps both tills.
    cur = await expectBumpBoth(cur, () => { setTillSettings(ctx, { pins: false }); });
    cur = await expectBumpBoth(cur, () => { setTillSettings(ctx, { pins: true }); });

    // Till settings change (pin_length) bumps both tills.
    cur = await expectBumpBoth(cur, () => { setTillSettings(ctx, { pin_length: 4, confirm_new_pins: true }); });
    cur = await expectBumpBoth(cur, () => { setTillSettings(ctx, { pin_length: 6, confirm_new_pins: true }); });

    // savePinStep with owner PIN bumps both tills.
    cur = await expectBumpBoth(cur, () => savePinStep(ctx, { pin: CASHIER_PIN }));

    // Staff email-only update does not bump; name change bumps both; role change bumps both.
    updateStaff(ctx, staff1, { email: "pat2@example.com" });
    expectUnchanged(cur);
    cur = await expectBumpBoth(cur, () => { updateStaff(ctx, staff1, { name: "Patty" }); });
    cur = await expectBumpBoth(cur, () => { updateStaff(ctx, staff1, { role: "manager" }); });

    // Staff permission change bumps both; unchanged permission does not.
    cur = await expectBumpBoth(cur, () => { setStaffPermissions(ctx, staff1, { may_approve: false }); });
    setStaffPermissions(ctx, staff1, { may_approve: false });
    expectUnchanged(cur);

    // Staff deactivation and reactivation both bump both tills.
    cur = await expectBumpBoth(cur, () => setStaffActive(ctx, staff1, false));
    cur = await expectBumpBoth(cur, () => setStaffActive(ctx, staff1, true));

    // Owner key change bumps both tills.
    cur = await expectBumpBoth(cur, () => { setOwnerKeyHash(ctx, "new-owner-key-hash"); });

    // Removing till A bumps only till A.
    removeTill(ctx, a.id);
    expect(seqs()).toEqual([{ seq: cur[0]!.seq + 1, unlock_seq: cur[0]!.unlock_seq }, cur[1]!]);
  });
});
