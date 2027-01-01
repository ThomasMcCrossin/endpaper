import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canAutoLock,
  checkOfflinePin,
  createPinKeyBuffer,
  derivePinHash,
  isAutoLockDue,
  matchOfflinePin,
  nextOfflineTries,
  parseTillError,
  parseTillHeaders,
  parseTillState,
  remainingWaitSeconds,
  sameHex,
  type OfflinePinTries,
} from "../src/pin-pad.ts";
import { createRefundClient, emptyRefundDraft, refundableState, type RefundRequest } from "../src/refund.ts";
import { createRefundDesk, NEEDS_APPROVAL } from "../src/refund-desk.ts";
import * as sale from "../src/sale.ts";
import { openStore } from "../src/store.ts";
import { createSync, httpTransport } from "../src/sync.ts";
import type { TillState } from "../src/till-state.ts";
import { fakeIsbn, syntheticCatalogue } from "./support/catalogue.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const makeTillState = async (overrides: Partial<TillState> = {}): Promise<TillState> => {
  const iterations = 1_000;
  const hashA = await derivePinHash("246810", "salt-alpha", iterations);
  const hashB = await derivePinHash("135790", "salt-bravo", iterations);
  return {
    till_id: "t_1",
    seq: 1,
    till: "Front counter",
    pins: true,
    pin_length: 6,
    lock_minutes: 15,
    signed_in: null,
    iterations,
    offline: [
      { staff_id: "s_1", name: "Casey", may_approve: false, salt: "salt-alpha", hash: hashA },
      { staff_id: "s_2", name: "Robin", may_approve: true, salt: "salt-bravo", hash: hashB },
    ],
    ...overrides,
  };
};

describe("till state and error parsing", () => {
  it("parses valid TillState replies and rejects malformed payloads", async () => {
    const valid = await makeTillState();
    expect(parseTillState(valid)).toEqual(valid);
    expect(parseTillState(null)).toBeNull();
    expect(parseTillState({ ...valid, till_id: undefined })).toBeNull();
    expect(parseTillState({ ...valid, till_id: "" })).toBeNull();
    expect(parseTillState({ ...valid, seq: undefined })).toBeNull();
    expect(parseTillState({ ...valid, seq: -1 })).toBeNull();
    expect(parseTillState({ ...valid, seq: 1.5 })).toBeNull();
    expect(parseTillState({ till: "Counter", pins: true, pin_length: 5 })).toBeNull();
    expect(parseTillState({ ...valid, lock_minutes: 0 })).toBeNull();
    expect(parseTillState({ ...valid, signed_in: { id: "s_1" } })).toBeNull();
  });

  it("parses x-till-id and x-till-seq response headers", () => {
    expect(parseTillHeaders(new Headers({ "x-till-id": "t_1", "x-till-seq": "42" }))).toEqual({
      till_id: "t_1",
      seq: 42,
    });
    expect(parseTillHeaders(new Headers({ "X-Till-Id": " t_2 ", "X-Till-Seq": "0" }))).toEqual({
      till_id: "t_2",
      seq: 0,
    });
    expect(parseTillHeaders(new Headers({ "x-till-seq": "-1" }))).toEqual({ till_id: null, seq: null });
    expect(parseTillHeaders(new Headers({ "x-till-seq": "abc" }))).toEqual({ till_id: null, seq: null });
    expect(parseTillHeaders(new Headers())).toEqual({ till_id: null, seq: null });
  });

  it("parses both /api/till/* and /api/pos/* error shapes including pin_wait seconds", () => {
    expect(
      parseTillError(409, { error: { code: "pin_wrong", message: "That PIN is not right.", fields: {} } }),
    ).toEqual({ code: "pin_wrong", message: "That PIN is not right." });

    expect(
      parseTillError(429, { error: { code: "pin_wait", message: "Too many wrong PINs. Wait 27 seconds.", fields: { seconds: "27" } } }),
    ).toEqual({ code: "pin_wait", message: "Too many wrong PINs. Wait 27 seconds.", waitSeconds: 27 });

    expect(
      parseTillError(429, { error: "pin_wait", message: "Too many wrong PINs. Wait 19 seconds." }),
    ).toEqual({ code: "pin_wait", message: "Too many wrong PINs. Wait 19 seconds.", waitSeconds: 19 });

    expect(
      parseTillError(429, { error: "pin_wait", message: "Slow down." }, "42"),
    ).toEqual({ code: "pin_wait", message: "Slow down.", waitSeconds: 42 });
  });
});

describe("offline PBKDF2 verification and wrong-try waits", () => {
  it("matches PINs using PBKDF2-SHA256 with UTF-8 salt bytes and hex output", async () => {
    const state = await makeTillState();
    expect(sameHex("abcd", "abcd")).toBe(true);
    expect(sameHex("abcd", "abce")).toBe(false);
    expect(sameHex("ab", "abc")).toBe(false);

    expect(await checkOfflinePin("246810", state)).toEqual({ id: "s_1", name: "Casey", may_approve: false });
    expect(await checkOfflinePin("135790", state)).toEqual({ id: "s_2", name: "Robin", may_approve: true });
    expect(await matchOfflinePin("246810", state)).toEqual({
      person: { id: "s_1", name: "Casey", may_approve: false },
      hash: state.offline[0]!.hash,
    });
    expect(await checkOfflinePin("999999", state)).toBeNull();
    expect(await checkOfflinePin("2468", state)).toBeNull();
  });

  it("enforces 5-in-a-row (30s then 60s) and >20-in-an-hour (60s) waits and clears only in-a-row on match", () => {
    const start = Date.parse("2027-01-01T12:00:00Z");
    let tries: OfflinePinTries | undefined;

    for (let i = 1; i <= 4; i += 1) {
      const step = nextOfflineTries(tries, start + i * 1000, false);
      expect(step.blocked).toBe(false);
      tries = step.tries;
      expect(tries.fails).toBe(i);
      expect(tries.wait_until).toBeNull();
    }

    // 5th wrong try triggers 30s wait.
    const fifth = nextOfflineTries(tries, start + 5000, false);
    expect(fifth.blocked).toBe(false);
    tries = fifth.tries;
    expect(remainingWaitSeconds(tries, start + 5000)).toBe(30);

    // During wait, further tries are blocked without changing counts.
    const blocked = nextOfflineTries(tries, start + 10_000, false);
    expect(blocked.blocked).toBe(true);
    if (blocked.blocked) expect(blocked.waitSeconds).toBe(25);

    // After wait, 6th wrong try triggers 60s wait.
    const sixth = nextOfflineTries(tries, start + 36_000, false);
    expect(sixth.blocked).toBe(false);
    tries = sixth.tries;
    expect(remainingWaitSeconds(tries, start + 36_000)).toBe(60);

    // Right PIN after wait clears fails and wait_until, keeping recent hourly tries.
    const ok = nextOfflineTries(tries, start + 97_000, true);
    expect(ok.blocked).toBe(false);
    expect(ok.tries.fails).toBe(0);
    expect(ok.tries.wait_until).toBeNull();
    expect(ok.tries.recent).toHaveLength(6);

    // 20 wrong tries in an hour: 21st triggers a 60s wait even if fails === 1.
    const twenty: OfflinePinTries = {
      fails: 0,
      wait_until: null,
      recent: Array.from({ length: 20 }, (_, i) => new Date(start + i * 1000).toISOString()),
    };
    const twentyFirst = nextOfflineTries(twenty, start + 30_000, false);
    expect(twentyFirst.blocked).toBe(false);
    expect(twentyFirst.tries.fails).toBe(1);
    expect(twentyFirst.tries.recent).toHaveLength(21);
    expect(remainingWaitSeconds(twentyFirst.tries, start + 30_000)).toBe(60);
  });
});

describe("auto-lock rules", () => {
  it("locks after lock_minutes of inactivity unless a card, part payment, or refund step is on screen", () => {
    const base = Date.parse("2027-01-01T14:00:00Z");
    expect(isAutoLockDue(undefined, 15, base)).toBe(false);
    expect(isAutoLockDue(base, 15, base + 14 * 60_000)).toBe(false);
    expect(isAutoLockDue(base, 15, base + 15 * 60_000)).toBe(true);

    expect(canAutoLock({ cardOpen: false, hasPartPayment: false, unfinishedRefundOnScreen: false })).toBe(true);
    expect(canAutoLock({ cardOpen: true, hasPartPayment: false, unfinishedRefundOnScreen: false })).toBe(false);
    expect(canAutoLock({ cardOpen: false, hasPartPayment: true, unfinishedRefundOnScreen: false })).toBe(false);
    expect(canAutoLock({ cardOpen: false, hasPartPayment: false, unfinishedRefundOnScreen: true })).toBe(false);
  });
});

describe("PIN key buffer and barcode scanner rejection", () => {
  it("submits automatically on the last tapped digit and supports backspace", () => {
    const seen: string[] = [];
    const submitted: string[] = [];
    const blocked: number[] = [];
    const buffer = createPinKeyBuffer({
      onDigits: (d) => seen.push(d),
      onSubmit: (p) => submitted.push(p),
      onBarcodeBlocked: () => blocked.push(1),
    });
    buffer.reset(4);
    buffer.tapDigit("1");
    buffer.tapDigit("2");
    buffer.backspace();
    buffer.tapDigit("3");
    buffer.tapDigit("4");
    buffer.tapDigit("5");
    expect(submitted).toEqual(["1345"]);
    expect(blocked).toEqual([]);
  });

  it("ignores rapid barcode digit bursts so a scanned ISBN never submits as a PIN", () => {
    vi.useFakeTimers();
    let clock = 1000;
    const submitted: string[] = [];
    const blocked: number[] = [];
    const buffer = createPinKeyBuffer({
      now: () => clock,
      settleMs: 80,
      maxGapMs: 50,
      onDigits: () => {},
      onSubmit: (p) => submitted.push(p),
      onBarcodeBlocked: () => blocked.push(1),
    });
    buffer.reset(6);

    for (const ch of "9780000000019") {
      clock += 10;
      buffer.typeDigit(ch);
    }
    clock += 10;
    buffer.noteKey("Enter");
    vi.advanceTimersByTime(200);

    expect(submitted).toEqual([]);
    expect(blocked.length).toBeGreaterThan(0);
    expect(buffer.value).toBe("");
    vi.useRealTimers();
  });

  it("accepts a tap or a key after the burst gap once a scanner burst ends without Enter", () => {
    let clock = 1000;
    const submitted: string[] = [];
    const blocked: number[] = [];
    const buffer = createPinKeyBuffer({
      now: () => clock,
      settleMs: 80,
      maxGapMs: 50,
      onDigits: () => {},
      onSubmit: (p) => submitted.push(p),
      onBarcodeBlocked: () => blocked.push(1),
    });
    buffer.reset(4);
    for (const ch of "9780000000019") {
      clock += 10;
      buffer.typeDigit(ch);
    }
    expect(blocked.length).toBeGreaterThan(0);
    expect(buffer.value).toBe("");

    // A tap after the burst is accepted again and completes the PIN.
    buffer.tapDigit("1");
    buffer.tapDigit("2");
    buffer.tapDigit("3");
    buffer.tapDigit("4");
    expect(submitted).toEqual(["1234"]);

    // A keyed digit after the usual burst gap is accepted again too.
    buffer.reset(4);
    for (const ch of "9780000000019") {
      clock += 10;
      buffer.typeDigit(ch);
    }
    expect(buffer.value).toBe("");
    clock += 60;
    buffer.typeDigit("7");
    expect(buffer.value).toBe("7");
  });

  it("submits a human-paced physical keyboard PIN after the settle delay", () => {
    vi.useFakeTimers();
    let clock = 1000;
    const submitted: string[] = [];
    const buffer = createPinKeyBuffer({
      now: () => clock,
      settleMs: 80,
      maxGapMs: 50,
      onDigits: () => {},
      onSubmit: (p) => submitted.push(p),
      onBarcodeBlocked: () => {},
    });
    buffer.reset(4);
    for (const ch of "4829") {
      clock += 180;
      buffer.typeDigit(ch);
    }
    expect(submitted).toEqual([]);
    vi.advanceTimersByTime(85);
    expect(submitted).toEqual(["4829"]);
    vi.useRealTimers();
  });
});

describe("outbox staff_id, headers, and zero-PIN storage guarantees", () => {
  it("records staff_id in the outbox (not the sale JSON) and sends X-Till-Staff during sync", async () => {
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const idb = new IDBFactory();
    const store = await openStore({ factory: idb });
    await store.replaceCatalogue({ ...syntheticCatalogue(), generated_at: "2027-01-01T12:00:00Z" });
    await store.updateCart((cart) =>
      sale.addCashTender(
        sale.addItem(cart, {
          sku: "NL-1001", isbn: fakeIsbn(1), barcode: null, title: "Example Book", unit_cents: 1000, tax_class: "book",
        }),
        1050,
      ),
    );
    const done = await store.completeSale({
      rev: 1,
      sale_id: "00000000-0000-4000-8000-000000000099",
      sold_at: new Date("2027-01-01T12:05:00Z"),
      staff_id: "s_42",
    });
    expect(done.ok).toBe(true);
    if (!done.ok) return;

    const stored = await store.getSale(done.sale.sale_id);
    expect(stored?.staff_id).toBe("s_42");
    expect(JSON.parse(stored!.body)).not.toHaveProperty("staff_id");

    const seenHeaders: Record<string, string>[] = [];
    const sync = createSync({
      store,
      transport: httpTransport({
        fetch: async (_input, init) => {
          seenHeaders.push({ ...(init?.headers as Record<string, string>) });
          return new Response(JSON.stringify({ sale_id: done.sale.sale_id, status: "accepted" }), {
            status: 201,
            headers: { "Content-Type": "application/json" },
          });
        },
      }),
    });
    await sync.drain({ ignoreBackoff: true });
    expect(seenHeaders).toHaveLength(1);
    expect(seenHeaders[0]?.["X-Till-Staff"]).toBe("s_42");
  });

  it("persists till state, locked_here, offline tries, and last activity, and deletes them on clearTillState", async () => {
    const idb = new IDBFactory();
    const store = await openStore({ factory: idb });
    const state = await makeTillState();
    const tries: OfflinePinTries = { fails: 3, wait_until: null, recent: ["2027-01-01T12:00:00Z"] };

    expect(await store.loadLockedHere()).toBe(false);
    await store.saveTillState(state);
    await store.setLockedHere(true);
    await store.saveOfflinePinTries(tries);
    await store.saveLastActivity(1_700_000_000_000);

    expect(await store.loadTillState()).toEqual(state);
    expect(await store.loadLockedHere()).toBe(true);
    expect(await store.loadOfflinePinTries()).toEqual(tries);
    expect(await store.loadLastActivity()).toBe(1_700_000_000_000);

    await store.saveTillStateAndLocked({ ...state, seq: 2 }, false);
    expect(await store.loadLockedHere()).toBe(false);
    expect((await store.loadTillState())?.seq).toBe(2);

    await store.setLockedHere(true);
    await store.clearTillState();
    expect(await store.loadTillState()).toBeUndefined();
    expect(await store.loadLockedHere()).toBe(false);
    expect(await store.loadOfflinePinTries()).toBeUndefined();
    expect(await store.loadLastActivity()).toBeUndefined();
  });

  it("sends X-Till-Staff and X-Approver-PIN only as headers and never stores the typed PIN in IndexedDB", async () => {
    const secretPin = "739152";
    const idb = new IDBFactory();
    const store = await openStore({ factory: idb });
    const state = await makeTillState();
    await store.saveTillState(state);

    let cart = sale.addItem(sale.emptyCart(), {
      sku: "NL-1001", isbn: fakeIsbn(1), barcode: null, title: "Example Book", unit_cents: 1000, tax_class: "book",
    });
    cart = sale.addCashTender(cart, 1050);
    const built = sale.buildSale(cart, {
      sale_id: "00000000-0000-4000-8000-000000000011",
      register_id: "TEST",
      receipt_number: "TEST-000001",
      sold_at: new Date("2027-01-01T12:00:00Z"),
      store: syntheticCatalogue().store,
    });
    if (!built.ok) throw new Error(built.error.kind);

    const requests: { url: string; headers: Record<string, string>; body?: string }[] = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = { ...(init?.headers as Record<string, string> | undefined) };
      requests.push({ url, headers, ...(typeof init?.body === "string" ? { body: init.body } : {}) });
      const reply = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
      if (url.startsWith("/api/pos/permissions")) {
        return reply(200, { may_refund: true, may_approve: false, areas: { refunds: { needs_approval: true } } });
      }
      if (url.startsWith("/api/pos/sales/lookup")) {
        return reply(200, {
          sale: built.sale,
          sale_meta: { received_at: built.sale.sold_at, actor_id: "s_1", actor_name: "Casey", flag: null },
          refunds: [],
          refundable: refundableState(built.sale, []),
        });
      }
      if (url.startsWith("/api/pos/refunds") && init?.method === "POST") {
        const req = JSON.parse(String(init.body)) as RefundRequest;
        if (headers["X-Approver-PIN"] !== secretPin) {
          return reply(409, { error: "pin_wrong", message: "That PIN is not right." });
        }
        return reply(201, {
          refund_id: req.refund_id,
          status: "accepted",
          refund: {
            schema: "endpaper.pos_refund/1",
            refund_id: req.refund_id,
            refund_number: "R-1",
            sale_id: built.sale.sale_id,
            receipt_number: built.sale.receipt_number,
            register_id: "TEST",
            refunded_at: "2027-01-01T12:10:00Z",
            business_date: "2027-01-01",
            sale_business_date: built.sale.business_date,
            currency: "CAD",
            store: built.sale.store,
            reason: req.reason,
            actor_id: "s_1",
            actor_name: "Casey",
            approved_by_id: "s_2",
            approved_by_name: "Robin",
            card_money_as_cash_cents: 0,
            lines: [{ line_id: "L1", sku: "NL-1001", isbn: fakeIsbn(1), barcode: null, title: "Example Book", quantity: 1, restock_quantity: 1, unit_cents: 1000, net_cents: -1000, tax_class: "book", tax_cents: -50 }],
            totals: { subtotal_cents: -1000, tax_cents: -50, total_cents: -1050, cash_rounding_cents: 0, tax_components: [], tax_breakdown: [] },
            tenders: [{ kind: "cash", amount_cents: 1050 }],
          },
        });
      }
      return reply(404, { error: "not_found" });
    };

    const desk = createRefundDesk({
      store,
      money: (c) => `$${(c / 100).toFixed(2)}`,
      online: () => true,
      fetch: fetchMock,
      staffId: () => "s_1",
      isTrustedTill: () => true,
      isOfflinePin: () => false,
    });

    expect(await desk.start()).toBeNull();
    expect(desk.needsApproval).toBe(true);
    expect(await desk.find(built.sale.receipt_number)).toBeNull();
    expect(await desk.choose(refundableState(built.sale, []).lines[0]!, 1, 0)).toBeNull();
    expect(await desk.toPay("Changed mind")).toBeNull();

    // Wrong approver PIN returns pin_wrong and keeps the draft.
    expect(await desk.record("000000")).toBe("That PIN is not right.");
    expect(desk.lastPinError?.code).toBe("pin_wrong");
    expect(desk.open?.sent).toBeNull();

    // Right approver PIN succeeds and sends X-Approver-PIN only as a header.
    expect(await desk.record(secretPin)).toBeNull();
    expect(desk.step).toBe("done");

    const permissionsReq = requests.find((r) => r.url.startsWith("/api/pos/permissions"))!;
    expect(permissionsReq.headers["X-Till-Staff"]).toBeUndefined();
    const lookupReq = requests.find((r) => r.url.startsWith("/api/pos/sales/lookup"))!;
    expect(lookupReq.headers["X-Till-Staff"]).toBe("s_1");
    const refundPost = requests.filter((r) => r.url.startsWith("/api/pos/refunds")).at(-1)!;
    expect(refundPost.headers["X-Till-Staff"]).toBe("s_1");
    expect(refundPost.headers["X-Approver-PIN"]).toBe(secretPin);
    expect(refundPost.body ?? "").not.toContain(secretPin);
    expect(refundPost.url).not.toContain(secretPin);

    // Dump every record from every IndexedDB object store and prove neither typed PIN appears anywhere.
    const dump: unknown[] = [];
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = idb.open("endpaper-pos");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    for (const name of Array.from(db.objectStoreNames)) {
      const rows = await new Promise<unknown[]>((resolve, reject) => {
        const tx = db.transaction(name, "readonly");
        const req = tx.objectStore(name).getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      dump.push(...rows);
    }
    const serialized = JSON.stringify(dump);
    expect(serialized).not.toContain(secretPin);
    expect(serialized).not.toContain("000000");
    db.close();
  });

  it("refuses refunds on an offline PIN, asks to re-enter once online, and handles 409 locked", async () => {
    const idb = new IDBFactory();
    const store = await openStore({ factory: idb });
    let reauthCalls = 0;
    let lockedCalls = 0;

    const offlineDesk = createRefundDesk({
      store,
      money: (c) => `$${(c / 100).toFixed(2)}`,
      online: () => true,
      isOfflinePin: () => true,
      onNeedsReauth: () => { reauthCalls += 1; },
      onLocked: () => { lockedCalls += 1; },
    });
    const offlineMsg = await offlineDesk.find("TEST-000001");
    expect(offlineMsg).toContain("signed in offline");
    expect(reauthCalls).toBe(1);

    const client = createRefundClient({
      online: () => true,
      staffId: () => "s_1",
      onLocked: () => { lockedCalls += 1; },
      fetch: async () =>
        new Response(JSON.stringify({ error: "locked", message: "Enter your PIN on the till first." }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        }),
    });
    expect(await client.lookup("TEST-000001")).toEqual({
      kind: "locked",
      message: "Enter your PIN on the till first.",
    });
    expect(lockedCalls).toBe(1);

    // Non-till browsers still get a plain refusal when approval is required.
    const nonTillDesk = createRefundDesk({
      store,
      money: (c) => `$${(c / 100).toFixed(2)}`,
      online: () => true,
      isTrustedTill: () => false,
      fetch: async () =>
        new Response(JSON.stringify({ may_refund: true, may_approve: false, areas: { refunds: { needs_approval: true } } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    expect(await nonTillDesk.find("TEST-000001")).toBe(NEEDS_APPROVAL);
  });

  it("calls onUnauthorized on 401 from sale sync without discarding the sale", async () => {
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const idb = new IDBFactory();
    const store = await openStore({ factory: idb });
    await store.replaceCatalogue({ ...syntheticCatalogue(), generated_at: "2027-01-01T12:00:00Z" });
    await store.updateCart((cart) =>
      sale.addCashTender(
        sale.addItem(cart, {
          sku: "NL-1001", isbn: fakeIsbn(1), barcode: null, title: "Example Book", unit_cents: 1000, tax_class: "book",
        }),
        1050,
      ),
    );
    await store.completeSale({
      rev: 1,
      sale_id: "00000000-0000-4000-8000-000000000055",
      sold_at: new Date("2027-01-01T12:05:00Z"),
      staff_id: "s_1",
    });

    let unauthorized = 0;
    const sync = createSync({
      store,
      transport: httpTransport({
        onUnauthorized: () => { unauthorized += 1; },
        fetch: async () => new Response(JSON.stringify({ error: "unauthorized", message: "No." }), { status: 401 }),
      }),
    });
    await sync.drain({ ignoreBackoff: true });
    expect(unauthorized).toBe(1);
    expect(await store.outbox("pending")).toHaveLength(1);
  });
});

describe("emptyRefundDraft compatibility", () => {
  it("never stores a PIN field in a refund draft", () => {
    const draft = emptyRefundDraft({ sale_id: "s1", receipt_number: "R-1" });
    expect(Object.keys(draft)).not.toContain("pin");
    expect(Object.keys(draft)).not.toContain("approver_pin");
  });

  it("drops an old refusal on leave and re-asks permissions when reopening", async () => {
    const idb = new IDBFactory();
    const store = await openStore({ factory: idb });
    let mayRefund = false;
    let permissionCalls = 0;
    const desk = createRefundDesk({
      store,
      money: (c) => `$${(c / 100).toFixed(2)}`,
      online: () => true,
      fetch: async (input) => {
        if (String(input).startsWith("/api/pos/permissions")) {
          permissionCalls += 1;
          return new Response(
            JSON.stringify({ may_refund: mayRefund, may_approve: false, areas: { refunds: { needs_approval: false } } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", { status: 404 });
      },
    });
    await desk.start();
    expect(permissionCalls).toBe(1);
    expect(desk.refusal).toBe("You may not make refunds. Ask someone who may.");

    desk.leave();
    expect(desk.refusal).toBeNull();

    mayRefund = true;
    await desk.start();
    expect(permissionCalls).toBe(2);
    expect(desk.refusal).toBeNull();
  });
});
