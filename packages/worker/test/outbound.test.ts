import type { EdiPutInput, SftpConnect } from "@endpaper/edi";
import { NotSentError, parseX12, SftpEdiTransport } from "@endpaper/edi";
import { afterEach, describe, expect, it, vi } from "vitest";
import { putBytes, readBytes, writeSetting } from "../src/db/store.ts";
import { placeSendHold, releaseSendHold } from "../src/edi/holds.ts";
import { createOrder, getOrder } from "../src/edi/orders.ts";
import {
  cancelOutbound, flushOutbound, freezeOrders, getOutbound, listOutbound, markDelivered, markOutboundDelivered, nextWake, noteMayHaveReached, queueAck,
  releaseOutbound, resolveUnknown, retryOutbound,
} from "../src/edi/outbound.ts";
import { activatePartner, createPartner, pausePartner, updatePartner } from "../src/edi/partners.ts";
import { openTransport } from "../src/edi/transports.ts";
import { createVault } from "../src/vault.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const STORE = {
  store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
  province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
};
const FINGERPRINT = `SHA256:${"A".repeat(43)}`;
const SFTP = {
  kind: "sftp", host: "sftp.example.com", username: "northern", known_host_fingerprint: FINGERPRINT,
  folders: { inbound: "/in", outbound: "/out", archive: "/archive" },
};

/** One fake server. `mode` says where the next session breaks. */
function server() {
  const state = { mode: "ok" as "ok" | "refuse" | "impostor" | "unchecked" | "drop" | "hang", stalling: false, files: new Map<string, Uint8Array>() };
  let release = () => {};
  const stalled = new Promise<void>((resolve) => { release = resolve; });
  const connect: SftpConnect = async (connection) => {
    if (state.mode === "refuse") throw new Error("connection refused");
    if (state.mode !== "unchecked" && !connection.verifyHost(state.mode === "impostor" ? `SHA256:${"B".repeat(43)}` : FINGERPRINT))
      throw new Error("host rejected");
    return {
      list: async () => [],
      read: async () => new Uint8Array(),
      exists: async (path) => state.files.has(path),
      write: async (path, bytes) => {
        if (state.mode === "hang") { state.stalling = true; await stalled; }
        state.files.set(path, bytes);
      },
      rename: async (from, to) => {
        // Dropped here, the partner may or may not have the file.
        if (state.mode === "drop") throw new Error("socket closed");
        state.files.set(to, state.files.get(from)!); state.files.delete(from);
      },
      close: async () => undefined,
    };
  };
  return { state, connect, release: () => release() };
}

async function setup(options: { partner?: object; sftp?: boolean } = {}) {
  const remote = server();
  const ctx = testTenant({
    vault: await createVault(btoa("k".repeat(32)), "tenant_test"),
    ...(options.sftp === false ? {} : { sftp: () => remote.connect }),
  });
  writeSetting(ctx, "setup.profile", STORE);
  const partner = await createPartner(ctx, {
    name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: SFTP, credential: "hunter2", ...options.partner,
  });
  activatePartner(ctx, partner.id);
  const order = (po_number: string, partner_id = partner.id) => createOrder(ctx, {
    partner_id, po_number, lines: [{ isbn13: "9780000000002", description: "The Quiet Harbour", qty: 3, unit_price_cents: 2495 }],
  });
  const freeze = async (...pos: string[]) => freezeOrders(ctx, { partner_id: partner.id, order_ids: pos.map((po) => order(po).id) });
  /** Freeze one order and release it. */
  const queue = async (po = "PO-1") => releaseOutbound(ctx, (await freeze(po))[0]!.id);
  return { ctx, partner, remote, order, freeze, queue };
}
const throws = (run: () => unknown, expected: object) => expect(run).toThrow(expect.objectContaining(expected));
const wire = (ctx: TestTenant, fileId: string) => new TextDecoder().decode(readBytes(ctx.sql, fileId));
const later = (ctx: TestTenant, minutes: number) => ctx.at(new Date(ctx.now().getTime() + minutes * 60_000).toISOString());

const ISA = "ISA*00*          *00*          *ZZ*S1000012       *ZZ*S2000024       *261221*1500*U*00401*000000001*0*T*>";
const body = (st02: string, po: string) => [
  `ST*850*${st02}`, `BEG*00*SA*${po}**20261221**AC`, "CUR*SE*CAD", "CSH*O", "N1*BT**15*1000012", "N1*ST**15*1000012",
  "N1*VN**15*2000024", "PO1*1*3*UN*24.95*SR*EN*9780000000002", "PID*F****THE QUIET HARBOUR", "CTT*1*3", `SE*11*${st02}`,
];
const file = (...transactions: string[][]) => [
  ISA, "GS*PO*S1000012*S2000024*20261221*1500*1*X*004010", ...transactions.flat(), `GE*${transactions.length}*1`, "IEA*1*000000001", "",
].join("\n");

describe("freezing orders", () => {
  it("renders exactly this 850 for one order", async () => {
    const { ctx, freeze } = await setup();
    const [out] = await freeze("PO-1001");
    expect(wire(ctx, out!.file_id)).toBe(file(body("0001", "PO-1001")));
    expect(out).toMatchObject({ kind: "850", status: "frozen", isa13: 1, gs06: 1, references: ["PO-1001"], filename: "850-S1000012-S2000024-T000000001.edi" });
    expect(out!.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("puts two orders in one interchange", async () => {
    const { ctx, freeze } = await setup();
    const made = await freeze("PO-1001", "PO-1002");
    expect(made).toHaveLength(1);
    expect(wire(ctx, made[0]!.file_id)).toBe(file(body("0001", "PO-1001"), body("0002", "PO-1002")));
    expect(listOutbound(ctx, {}).items).toHaveLength(1);
  });

  it("makes one file per order when the partner takes one transaction at a time", async () => {
    const { freeze } = await setup({ partner: { supports_multi_st: false } });
    const made = await freeze("PO-1", "PO-2");
    expect(made.map((out) => [out.isa13, out.gs06, out.references])).toEqual([[1, 1, ["PO-1"]], [2, 2, ["PO-2"]]]);
  });

  it("marks the orders frozen and refuses to freeze them twice", async () => {
    const { ctx, partner, order } = await setup();
    const id = order("PO-1").id;
    const input = { partner_id: partner.id, order_ids: [id] };
    const results = await Promise.allSettled([freezeOrders(ctx, input), freezeOrders(ctx, input)]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(listOutbound(ctx, {}).items).toHaveLength(1);
    expect(getOrder(ctx, id)).toMatchObject({ status: "frozen" });
    await expect(freezeOrders(ctx, input)).rejects.toMatchObject({ status: 409, code: "order_not_draft" });
  });

  it("refuses another partner's order, an empty list and a repeated order", async () => {
    const { ctx, partner, order } = await setup();
    const other = await createPartner(ctx, { name: "Other", san: "1697978", environment: "sandbox", transport: { kind: "manual" } });
    const theirs = order("PO-1", other.id).id;
    await expect(freezeOrders(ctx, { partner_id: partner.id, order_ids: [theirs] })).rejects.toMatchObject({ code: "wrong_partner" });
    await expect(freezeOrders(ctx, { partner_id: partner.id, order_ids: [] })).rejects.toMatchObject({ status: 422 });
    await expect(freezeOrders(ctx, { partner_id: other.id, order_ids: [theirs, theirs] })).rejects.toMatchObject({ status: 422 });
  });

  it("never reuses control numbers after a cancel", async () => {
    const { ctx, partner, freeze } = await setup();
    const [first] = await freeze("PO-1");
    expect(cancelOutbound(ctx, first!.id).status).toBe("cancelled");
    const orderId = ctx.sql.get<{ id: string }>("SELECT id FROM orders WHERE po_number = 'PO-1' LIMIT 1")!.id;
    expect(getOrder(ctx, orderId)).toMatchObject({ status: "draft", outbound_id: null });
    const [second] = await freezeOrders(ctx, { partner_id: partner.id, order_ids: [orderId] });
    expect([second!.isa13, second!.gs06]).toEqual([2, 2]);
  });

  it("keeps the frozen bytes after the partner is edited", async () => {
    const { ctx, partner, freeze, remote } = await setup();
    const [out] = await freeze("PO-1");
    const before = wire(ctx, out!.file_id);
    await updatePartner(ctx, partner.id, { name: "Renamed", san: "1697978" });
    releaseOutbound(ctx, out!.id);
    await flushOutbound(ctx);
    expect(new TextDecoder().decode(remote.state.files.get(`/out/${out!.filename}`))).toBe(before);
    await expect(updatePartner(ctx, partner.id, { mailbox_id: "S1697978" })).rejects.toMatchObject({ code: "partner_fixed" });
    await expect(updatePartner(ctx, partner.id, { environment: "production" })).rejects.toMatchObject({ code: "partner_fixed" });
  });
});

describe("sending", () => {
  it("sends a released file once and marks its orders sent", async () => {
    const { ctx, queue, remote } = await setup();
    const out = await queue();
    expect(out.status).toBe("queued");
    throws(() => releaseOutbound(ctx, out.id), { status: 409 });
    expect(nextWake(ctx)).toBe("2026-12-21T15:00:00.000Z");
    const [a, b] = await Promise.all([flushOutbound(ctx), flushOutbound(ctx)]);
    expect(a.sent + b.sent).toBe(1);
    expect(remote.state.files.size).toBe(1);
    expect(getOutbound(ctx, out.id)).toMatchObject({ status: "sent", attempts: 1, next_attempt_at: null });
    expect(ctx.sql.get("SELECT status FROM orders WHERE po_number = 'PO-1' LIMIT 1")).toEqual({ status: "sent" });
    expect(nextWake(ctx)).toBeNull();
    throws(() => cancelOutbound(ctx, out.id), { status: 409 });
  });

  it("gives up on an interrupted send as unknown and never resends it by itself", async () => {
    const { ctx, queue, remote } = await setup();
    const out = await queue();
    remote.state.mode = "hang";
    void flushOutbound(ctx);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getOutbound(ctx, out.id).status).toBe("sending");
    expect(nextWake(ctx)).toBe("2026-12-21T15:05:00.000Z");
    throws(() => cancelOutbound(ctx, out.id), { status: 409 });
    remote.state.mode = "ok";
    later(ctx, 6);
    expect(await flushOutbound(ctx)).toEqual({ sent: 0, retried: 0, failed: 0, unknown: 1 });
    later(ctx, 1000);
    expect(await flushOutbound(ctx)).toEqual({ sent: 0, retried: 0, failed: 0, unknown: 0 });
    expect(remote.state.files.size).toBe(0);
    throws(() => cancelOutbound(ctx, out.id), { status: 409 });
    throws(() => retryOutbound(ctx, out.id), { status: 409 });
  });

  it("does not send again when a stalled send succeeds after being queued to resend", async () => {
    const { ctx, queue, remote } = await setup();
    const out = await queue();
    remote.state.mode = "hang";
    const stalled = flushOutbound(ctx);
    await new Promise((resolve) => setTimeout(resolve, 20));
    later(ctx, 6);
    await flushOutbound(ctx);
    resolveUnknown(ctx, out.id, "resend");
    remote.release();
    expect(await stalled).toMatchObject({ sent: 1 });
    expect(getOutbound(ctx, out.id).status).toBe("sent");
    expect(await flushOutbound(ctx)).toMatchObject({ sent: 0 });
  });

  it("treats a failure after the session opened as unknown until a person resolves it", async () => {
    const { ctx, queue, remote } = await setup();
    const out = await queue();
    remote.state.mode = "drop";
    expect(await flushOutbound(ctx)).toMatchObject({ unknown: 1 });
    expect(getOutbound(ctx, out.id).last_error).toContain("may have this file");
    remote.state.mode = "ok";
    later(ctx, 1000);
    expect(await flushOutbound(ctx)).toMatchObject({ sent: 0 });
    expect(resolveUnknown(ctx, out.id, "resend")).toMatchObject({ status: "queued", isa13: out.isa13, sha256: out.sha256 });
    expect(await flushOutbound(ctx)).toMatchObject({ sent: 1 });
  });

  it("can record an unknown send as delivered", async () => {
    const { ctx, queue, remote } = await setup();
    const out = await queue();
    remote.state.mode = "drop";
    await flushOutbound(ctx);
    throws(() => resolveUnknown(ctx, out.id, "maybe"), { status: 422 });
    expect(resolveUnknown(ctx, out.id, "delivered").status).toBe("sent");
  });

  it("backs off while the file certainly has not left, then fails", async () => {
    const { ctx, queue, remote } = await setup();
    const out = await queue();
    remote.state.mode = "refuse";
    for (const minutes of [1, 5, 15, 60, 240]) {
      expect(await flushOutbound(ctx)).toMatchObject({ retried: 1 });
      expect(Date.parse(getOutbound(ctx, out.id).next_attempt_at!) - ctx.now().getTime()).toBe(minutes * 60_000);
      later(ctx, minutes - 0.5);
      expect(await flushOutbound(ctx)).toMatchObject({ retried: 0 });
      later(ctx, 0.5);
    }
    expect(await flushOutbound(ctx)).toMatchObject({ failed: 1 });
    expect(getOutbound(ctx, out.id)).toMatchObject({ status: "failed", attempts: 6, next_attempt_at: null });
    remote.state.mode = "ok";
    expect(retryOutbound(ctx, out.id)).toMatchObject({ status: "queued", attempts: 0 });
    expect(await flushOutbound(ctx)).toMatchObject({ sent: 1 });
  });

  it.each(["impostor", "unchecked"] as const)("sends nothing to a server whose identity is %s", async (mode) => {
    const { ctx, queue, remote } = await setup();
    const out = await queue();
    remote.state.mode = mode;
    expect(await flushOutbound(ctx)).toMatchObject({ retried: 1, unknown: 0 });
    expect(getOutbound(ctx, out.id).last_error).toContain("fingerprint");
    expect(remote.state.files.size).toBe(0);
  });

  it("retries when this service has no SFTP connector", async () => {
    const { ctx, queue, partner } = await setup({ sftp: false });
    await queue();
    expect(await flushOutbound(ctx)).toMatchObject({ retried: 1 });
    await expect(openTransport(ctx, { ...partner, status: "active" })).rejects.toMatchObject({ status: 503, code: "sftp_unavailable" });
  });

  it("treats a file the partner's settings no longer allow as not sent", async () => {
    const { ctx, partner, queue } = await setup();
    await queue();
    await updatePartner(ctx, partner.id, { documents: ["855"] });
    expect(await flushOutbound(ctx)).toMatchObject({ retried: 1, unknown: 0 });
  });

  it("does nothing under a send hold", async () => {
    const { ctx, queue, remote } = await setup();
    const out = await queue();
    placeSendHold(ctx, { reason: "operator", note: "Checking prices" });
    expect(await flushOutbound(ctx)).toEqual({ sent: 0, retried: 0, failed: 0, unknown: 0 });
    expect(remote.state.files.size).toBe(0);
    expect(nextWake(ctx)).toBeNull();
    releaseSendHold(ctx);
    expect(await flushOutbound(ctx)).toMatchObject({ sent: 1 });
    expect(getOutbound(ctx, out.id).status).toBe("sent");
  });

  it("keeps a paused partner's files without blocking other partners", async () => {
    const { ctx, partner, order, queue } = await setup();
    const held = await queue("PO-1");
    pausePartner(ctx, partner.id);
    const other = await createPartner(ctx, { name: "Other", san: "1697978", environment: "sandbox", transport: { kind: "virtual" } });
    activatePartner(ctx, other.id);
    const [theirs] = await freezeOrders(ctx, { partner_id: other.id, order_ids: [order("PO-2", other.id).id] });
    releaseOutbound(ctx, theirs!.id);
    expect(await flushOutbound(ctx, 1)).toMatchObject({ sent: 1 });
    expect(getOutbound(ctx, held.id)).toMatchObject({ status: "queued", next_attempt_at: null });
    activatePartner(ctx, partner.id);
    expect(await flushOutbound(ctx)).toMatchObject({ sent: 1 });
  });

  it("will not release for a partner that is not active", async () => {
    const { ctx, partner, freeze } = await setup();
    const [out] = await freeze("PO-1");
    pausePartner(ctx, partner.id);
    throws(() => releaseOutbound(ctx, out!.id), { code: "partner_not_active" });
  });

  it("leaves a hand-moved file for a person to mark delivered", async () => {
    const { ctx, partner, queue } = await setup();
    const queued = await queue("PO-1");
    await updatePartner(ctx, partner.id, { transport: { kind: "manual" } });
    expect(getOutbound(ctx, queued.id).status).toBe("manual");
    expect(await flushOutbound(ctx)).toMatchObject({ sent: 0 });
    expect(markDelivered(ctx, queued.id).status).toBe("sent");
    throws(() => markDelivered(ctx, queued.id), { status: 409 });
  });

  // Opening a connection waits, so each of these arrives after the file was claimed.
  it.each<[string, (ctx: TestTenant, partner: string, out: string) => unknown, string]>([
    ["a hold", (ctx) => placeSendHold(ctx, { reason: "operator", note: "Stop" }), "queued"],
    ["a pause", (ctx, partner) => pausePartner(ctx, partner), "queued"],
    ["proof of delivery", (ctx, _partner, out) => markOutboundDelivered(ctx, out), "sent"],
    ["a suspended store", (ctx) => writeSetting(ctx, "tenant", { status: "suspended" }), "queued"],
  ])("sends nothing when %s arrives while the connection opens", async (_name, interrupt, status) => {
    const { ctx, partner, remote, queue } = await setup();
    const { id } = await queue();
    const flushing = flushOutbound(ctx);
    expect(getOutbound(ctx, id).status).toBe("sending");
    interrupt(ctx, partner.id, id);
    expect(await flushing).toEqual({ sent: 0, retried: 0, failed: 0, unknown: 0 });
    expect(remote.state.files.size).toBe(0);
    expect(getOutbound(ctx, id)).toMatchObject({ status, attempts: status === "sent" ? 1 : 0 });
  });

  it("checks a claimed file against settings that changed while the connection opened", async () => {
    const { ctx, partner, remote, queue } = await setup();
    const { id } = await queue();
    const flushing = flushOutbound(ctx);
    await updatePartner(ctx, partner.id, { documents: ["855"] });
    expect(await flushing).toMatchObject({ sent: 0 });
    expect(remote.state.files.size).toBe(0);
    expect(getOutbound(ctx, id).last_error).toContain("850");
  });

  it("hands a claimed file to a person when the partner becomes manual meanwhile", async () => {
    const { ctx, partner, remote, queue } = await setup();
    const { id } = await queue();
    const flushing = flushOutbound(ctx);
    await updatePartner(ctx, partner.id, { transport: { kind: "manual" } });
    await flushing;
    expect([getOutbound(ctx, id).status, remote.state.files.size]).toEqual(["manual", 0]);
  });

  it("numbers nothing across a restore that is settled while the file is prepared", async () => {
    const { ctx, partner, order } = await setup();
    const { id } = order("PO-1");
    const freezing = freezeOrders(ctx, { partner_id: partner.id, order_ids: [id] });
    placeSendHold(ctx, { reason: "restore", note: "Restored" });
    releaseSendHold(ctx, { last_control_numbers: { [partner.id]: 50 } });
    await expect(freezing).rejects.toMatchObject({ code: "changed" });
    expect(getOrder(ctx, id).status).toBe("draft");
    // The draft may be in one of the files the backup lacks, so it now needs confirming.
    expect((await freezeOrders(ctx, { partner_id: partner.id, order_ids: [id], confirm_not_received: true }))[0]!.isa13).toBe(51);
  });

  it("accepts a partner's document as proof of delivery, whatever we thought had happened", async () => {
    const { ctx, queue, freeze } = await setup();
    const queued = await queue("PO-1");
    const [frozen] = await freeze("PO-2");
    markOutboundDelivered(ctx, queued.id);
    markOutboundDelivered(ctx, frozen!.id);
    markOutboundDelivered(ctx, queued.id);
    expect(getOutbound(ctx, queued.id).status).toBe("sent");
    // They answered it, so they have it: a restore or a hand upload can leave our record behind.
    expect(getOutbound(ctx, frozen!.id).status).toBe("sent");
  });
});

describe("the practice partner", () => {
  it("answers each send with numbers it has not used before", async () => {
    const { ctx, partner, queue } = await setup({ partner: { transport: { kind: "virtual" }, credential: undefined, name: "Librairie Étoile" } });
    await queue("PO-1");
    expect(await flushOutbound(ctx)).toMatchObject({ sent: 1 });
    await queue("PO-2");
    expect(await flushOutbound(ctx)).toMatchObject({ sent: 1 });
    const transport = await openTransport(ctx, partner);
    const waiting = await transport.list();
    expect(waiting).toHaveLength(8);
    const numbers: string[] = [];
    for (const object of waiting) numbers.push(parseX12(await transport.get(object.id)).interchanges[0]!.isa13);
    expect(new Set(numbers).size).toBe(8);
    await transport.settle(waiting[0]!.id, { outcome: "accepted" });
    expect(await transport.list()).toHaveLength(7);
    await expect(transport.settle(waiting[0]!.id, { outcome: "accepted" })).rejects.toThrow();
  });
});

describe("997 receipts", () => {
  function owe(ctx: TestTenant, partnerId: string, id = "ack_1") {
    ctx.sql.run(
      "INSERT INTO ack_obligations (id, file_id, partner_id, group_code, group_control, result, accepted, received, body, status, created_at) VALUES (?, 'file_in', ?, 'PR', '7', 'A', 1, 1, ?, 'due', ?)",
      id, partnerId, JSON.stringify({
        group_code: "PR", group_control: "7", result: "A", counts: { included: 1, received: 1, accepted: 1 },
        transactions: [{ st01: "855", st02: "0001", result: "A", syntax_errors: [], segments: [] }],
      }), ctx.now().toISOString(),
    );
    putBytes(ctx.sql, "file_in", new Uint8Array());
  }
  const status = (ctx: TestTenant) => ctx.sql.get("SELECT status, outbound_id FROM ack_obligations WHERE id = 'ack_1'");

  it("queues, sends and records the receipt", async () => {
    const { ctx, partner } = await setup();
    owe(ctx, partner.id);
    const out = await queueAck(ctx, "ack_1");
    expect(out).toMatchObject({ kind: "997", status: "queued", references: ["PR 7"] });
    expect(wire(ctx, out.file_id)).toContain("AK1*PR*7\n");
    expect(status(ctx)).toEqual({ status: "queued", outbound_id: out.id });
    await expect(queueAck(ctx, "ack_1")).rejects.toMatchObject({ code: "ack_not_due" });
    await flushOutbound(ctx);
    expect(status(ctx)).toEqual({ status: "sent", outbound_id: out.id });
  });

  it("owes the receipt again after a cancel", async () => {
    const { ctx, partner } = await setup();
    owe(ctx, partner.id);
    const out = await queueAck(ctx, "ack_1");
    cancelOutbound(ctx, out.id);
    expect(status(ctx)).toEqual({ status: "due", outbound_id: null });
    expect((await queueAck(ctx, "ack_1")).isa13).toBe(out.isa13 + 1);
  });

  it("leaves the receipt due while the partner is paused", async () => {
    const { ctx, partner } = await setup();
    owe(ctx, partner.id);
    pausePartner(ctx, partner.id);
    await expect(queueAck(ctx, "ack_1")).rejects.toMatchObject({ status: 409, code: "partner_not_active" });
    expect(status(ctx)).toEqual({ status: "due", outbound_id: null });
  });

  it("goes straight to a person for a hand-moved partner", async () => {
    const { ctx, partner } = await setup({ partner: { transport: { kind: "manual" }, credential: undefined } });
    owe(ctx, partner.id);
    expect((await queueAck(ctx, "ack_1")).status).toBe("manual");
  });
});

describe("a file that may have arrived", () => {
  const marks = (ctx: TestTenant) => ctx.sql.all("SELECT key FROM settings WHERE key >= 'edi.may_have_arrived:' AND key < 'edi.may_have_arrived;'");
  /** A send that broke after the session opened, then queued to go again. */
  async function doubted() {
    const made = await setup();
    const { id } = await made.queue();
    made.remote.state.mode = "drop";
    await flushOutbound(made.ctx);
    resolveUnknown(made.ctx, id, "resend");
    return { ...made, id };
  }

  it("is not cancelled until the supplier is said not to have it", async () => {
    const { ctx, id } = await doubted();
    throws(() => cancelOutbound(ctx, id), { status: 409, code: "may_have_arrived", message: expect.stringContaining("Maple Book Distribution") });
    throws(() => cancelOutbound(ctx, id, { confirm_not_received: false }), { code: "may_have_arrived" });
    throws(() => cancelOutbound(ctx, id, { confirm_not_received: "true" }), { status: 422 });
    throws(() => cancelOutbound(ctx, id, null), { status: 422 });
    expect(getOutbound(ctx, id).status).toBe("queued");
    expect(cancelOutbound(ctx, id, { confirm_not_received: true }).status).toBe("cancelled");
    expect(marks(ctx)).toEqual([]);
  });

  it("can be marked delivered while it waits to go again", async () => {
    const { ctx, id } = await doubted();
    expect(markDelivered(ctx, id).status).toBe("sent");
    expect(marks(ctx)).toEqual([]);
  });

  it("stays marked when the partner becomes manual", async () => {
    const { ctx, partner, id } = await doubted();
    await updatePartner(ctx, partner.id, { transport: { kind: "manual" } });
    throws(() => cancelOutbound(ctx, id), { code: "may_have_arrived" });
  });

  it("ends as unknown, not failed, when it runs out of attempts", async () => {
    const { ctx, remote, id } = await doubted();
    remote.state.mode = "refuse";
    for (const minutes of [1, 5, 15, 60, 240]) {
      expect(await flushOutbound(ctx)).toMatchObject({ retried: 1 });
      later(ctx, minutes);
    }
    expect(await flushOutbound(ctx)).toEqual({ sent: 0, retried: 0, failed: 0, unknown: 1 });
    expect(getOutbound(ctx, id)).toMatchObject({ status: "unknown", next_attempt_at: null, last_error: expect.stringContaining("may have this file") });
  });

  it("is marked when an interrupted send is given up on", async () => {
    const { ctx, queue, remote } = await setup();
    const { id } = await queue();
    remote.state.mode = "hang";
    void flushOutbound(ctx);
    await new Promise((resolve) => setTimeout(resolve, 20));
    later(ctx, 6);
    await flushOutbound(ctx);
    resolveUnknown(ctx, id, "resend");
    throws(() => cancelOutbound(ctx, id), { code: "may_have_arrived" });
  });
});

describe("a stop that arrives during the send", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const transportDoes = (put: (input: EdiPutInput) => Promise<void>) => vi.spyOn(SftpEdiTransport.prototype, "put").mockImplementation(async (input) => {
    await put(input);
    return { id: "out:x", filename: input.filename, byte_length: 0, accepted_at: "" };
  });

  it.each([new NotSentError("Stopped."), new Error("socket closed")])("puts the file back once, whatever put throws: %s", async (thrown) => {
    const { ctx, queue } = await setup();
    const { id } = await queue();
    const answers: boolean[] = [];
    transportDoes(async (input) => {
      answers.push(input.mayGo!());
      placeSendHold(ctx, { reason: "operator", note: "Stop" });
      answers.push(input.mayGo!(), input.mayGo!());
      throw thrown;
    });
    expect(await flushOutbound(ctx)).toEqual({ sent: 0, retried: 0, failed: 0, unknown: 0 });
    expect(answers).toEqual([true, false, false]);
    expect(getOutbound(ctx, id)).toMatchObject({ status: "queued", attempts: 0, last_error: null });
    expect(cancelOutbound(ctx, id).status).toBe("cancelled");
  });

  it("still records a failure nobody stopped as unknown", async () => {
    const { ctx, queue } = await setup();
    await queue();
    transportDoes(async (input) => { input.mayGo!(); throw new Error("socket closed"); });
    expect(await flushOutbound(ctx)).toMatchObject({ unknown: 1 });
  });

  it("gives up on a stuck send even under a hold, and wakes for nothing afterwards", async () => {
    const { ctx, queue, remote } = await setup();
    const stuck = await queue("PO-1");
    remote.state.mode = "hang";
    void flushOutbound(ctx);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const waiting = await queue("PO-2");
    placeSendHold(ctx, { reason: "operator", note: "Stop" });
    expect(nextWake(ctx)).toBe("2026-12-21T15:05:00.000Z");
    later(ctx, 5);
    expect(await flushOutbound(ctx)).toEqual({ sent: 0, retried: 0, failed: 0, unknown: 1 });
    expect([getOutbound(ctx, stuck.id).status, getOutbound(ctx, waiting.id).status]).toEqual(["unknown", "queued"]);
    expect(nextWake(ctx)).toBeNull();
  });
});

describe("names and wake times", () => {
  it("names the receiver, so two suppliers' files cannot collide", async () => {
    const { ctx, order } = await setup();
    const other = await createPartner(ctx, { name: "Other", san: "1697978", environment: "sandbox", transport: { kind: "manual" } });
    const [theirs] = await freezeOrders(ctx, { partner_id: other.id, order_ids: [order("PO-1", other.id).id] });
    expect(theirs!.filename).toBe("850-S1000012-S1697978-T000000001.edi");
  });

  // The transport reports a name already on the server as NotSentError; stood in for here.
  it.each([[false, "failed"], [true, "unknown"]] as const)("retries a name already on the server, marked %s, and ends %s", async (marked, status) => {
    const { ctx, queue } = await setup();
    const { id } = await queue();
    if (marked) noteMayHaveReached(ctx, id);
    vi.spyOn(SftpEdiTransport.prototype, "put").mockRejectedValue(new NotSentError("That name already exists."));
    for (const minutes of [1, 5, 15, 60, 240]) {
      expect(await flushOutbound(ctx)).toMatchObject({ retried: 1 });
      later(ctx, minutes);
    }
    expect(await flushOutbound(ctx)).toMatchObject({ [status]: 1 });
    expect(getOutbound(ctx, id).status).toBe(status);
    vi.restoreAllMocks();
  });

  it("does not wake to check a mailbox whose files a person moves", async () => {
    const { ctx, partner } = await setup({ partner: { poll_minutes: 15 } });
    expect(nextWake(ctx)).not.toBeNull();
    await updatePartner(ctx, partner.id, { transport: { kind: "manual" } });
    ctx.sql.run("UPDATE partners SET next_poll_at = ? WHERE id = ?", ctx.now().toISOString(), partner.id);
    expect(nextWake(ctx)).toBeNull();
  });
});

describe("a server that never answers a send", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("is given up as unknown, leaves the rest due, and a late write never becomes visible", async () => {
    const { ctx, queue, remote } = await setup();
    const stuck = await queue("PO-1");
    later(ctx, 1);
    const waiting = await queue("PO-2");
    remote.state.mode = "hang";
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const turn = () => new Promise((resolve) => setImmediate(resolve));
    const flushing = flushOutbound(ctx);
    while (!remote.state.stalling) await turn(); // opening the credential takes real time
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(await flushing).toEqual({ sent: 0, retried: 0, failed: 0, unknown: 1 });
    expect(vi.getTimerCount()).toBe(0);
    expect(getOutbound(ctx, stuck.id)).toMatchObject({ status: "unknown", last_error: expect.stringContaining("did not answer in time") });
    expect(getOutbound(ctx, waiting.id)).toMatchObject({ status: "queued", attempts: 0 });
    // A restore must not start while the file could still arrive.
    expect(ctx.running.size).toBe(1);

    remote.state.mode = "ok";
    remote.release();
    for (let i = 0; i < 5; i += 1) await turn();
    expect(ctx.running.size).toBe(0);
    expect([...remote.state.files.keys()]).toEqual([expect.stringMatching(/\.partial$/)]);
    expect([...remote.state.files.keys()].filter((name) => !name.endsWith(".partial"))).toEqual([]);
    expect(getOutbound(ctx, stuck.id).status).toBe("unknown");
    expect(await flushOutbound(ctx)).toMatchObject({ sent: 1 });
    expect(getOutbound(ctx, waiting.id).status).toBe("sent");
  });
});
