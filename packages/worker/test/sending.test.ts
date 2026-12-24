import { outboundDetailPage, type Shell } from "@endpaper/admin";
import type { EdiPutInput, SftpConnect } from "@endpaper/edi";
import { NotSentError, SftpEdiTransport } from "@endpaper/edi";
import { afterEach, describe, expect, it, vi } from "vitest";
import { putBytes, readBytes, writeSetting } from "../src/db/store.ts";
import { placeSendHold, releaseSendHold } from "../src/edi/holds.ts";
import { createOrder, getOrder } from "../src/edi/orders.ts";
import {
  cancelOutbound, flushOutbound, freezeOrders, getOutbound, listOutbound,
    markDelivered, markOutboundDelivered, queueAck,
  releaseOutbound, resolveUnknown, retryOutbound,
} from "../src/edi/outbound.ts";
import { activatePartner, createPartner, pausePartner, updatePartner } from "../src/edi/partners.ts";
import { formTree } from "../src/http.ts";
import { ACTIONS } from "../src/tenant/actions.ts";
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
  const state = { mode: "ok" as "ok" | "refuse" | "impostor" | "unchecked" | "drop" | "hang" | "slow",
    stalling: false,
    files: new Map<string, Uint8Array>()
  };
  let release = () => {};
  const stalled = new Promise<void>((resolve) => { release = resolve; });
  const connect: SftpConnect = async (connection) => {
    if (state.mode === "refuse") throw new Error("connection refused");
    if (state.mode !== "unchecked" && !connection.verifyHost(
      state.mode === "impostor" ? `SHA256:${"B".repeat(43)}` : FINGERPRINT))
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
        if (state.mode === "slow") await stalled;
        state.files.set(to, state.files.get(from)!);
        state.files.delete(from);
      },
      close: async () => undefined,
    };
  };
  return { state, connect, release: () => release() };
}

async function setup(partnerOptions: object = {}) {
  const remote = server();
  const ctx = testTenant({ vault: await createVault(btoa("k".repeat(32)), "tenant_test"), sftp: () => remote.connect });
  writeSetting(ctx, "setup.profile", STORE);
  const partner = await createPartner(ctx, {
    name: "Maple Book Distribution", san: "2000024", environment: "sandbox",
      transport: SFTP, credential: "hunter2", ...partnerOptions,
  });
  activatePartner(ctx, partner.id);
  const order = (po_number: string, partner_id = partner.id) => createOrder(ctx, {
    partner_id, po_number,
      lines: [{ isbn13: "9780000000002", description: "The Quiet Harbour", qty: 3, unit_price_cents: 2495 }],
  }).id;
  const freeze = (...pos: string[]) =>
    freezeOrders(ctx, { partner_id: partner.id, order_ids: pos.map((po) => order(po)) });
  const queue = async (po = "PO-1") => releaseOutbound(ctx, (await freeze(po))[0]!.id);
  const other = async () => {
    const made = await createPartner(ctx, { name: "Other", san: "1697978",
      environment: "sandbox", transport: { kind: "virtual" } });
    return activatePartner(ctx, made.id);
  };
  return { ctx, partner, remote, order, freeze, queue, other };
}
const throws = (run: () => unknown, expected: object) => expect(run).toThrow(expect.objectContaining(expected));
const wire = (ctx: TestTenant, fileId: string) => new TextDecoder().decode(readBytes(ctx.sql, fileId));
const later = (ctx: TestTenant, minutes: number) =>
  ctx.at(new Date(ctx.now().getTime() + minutes * 60_000).toISOString());
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

const ISA = "ISA*00*          *00*          *ZZ*S1000012       *ZZ*S2000024       *261221*1500*U*00401*000000001*0*T*>";
const body = (st02: string, po: string) => [
  `ST*850*${st02}`, `BEG*00*SA*${po}**20261221**AC`, "CUR*SE*CAD", "CSH*O", "N1*BT**15*1000012", "N1*ST**15*1000012",
  "N1*VN**15*2000024", "PO1*1*3*UN*24.95*SR*EN*9780000000002", "PID*F****THE QUIET HARBOUR", "CTT*1*3", `SE*11*${st02}`,
];
const interchange = (...transactions: string[][]) => [
  ISA, "GS*PO*S1000012*S2000024*20261221*1500*1*X*004010", ...transactions.flat(),
    `GE*${transactions.length}*1`, "IEA*1*000000001", "",
].join("\n");

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("preparing files", () => {
  it(
    "renders exactly this 850: one interchange for two orders, or a file each for a one-at-a-time partner",
    async () => {
    const single = await setup();
    const [out] = await single.freeze("PO-1001");
    expect(wire(single.ctx, out!.file_id)).toBe(interchange(body("0001", "PO-1001")));

    const together = await setup();
    const made = await together.freeze("PO-1001", "PO-1002");
    expect(made).toHaveLength(1);
    expect(wire(together.ctx, made[0]!.file_id)).toBe(interchange(body("0001", "PO-1001"), body("0002", "PO-1002")));

    const apart = await setup({ supports_multi_st: false });
    const files = await apart.freeze("PO-1", "PO-2");
    expect(files.map((out) => [out.isa13, out.gs06, out.references])).toEqual([[1, 1, ["PO-1"]], [2, 2, ["PO-2"]]]);
    },
  );

  it("freezes each of this partner's orders once", async () => {
    const { ctx, partner, order, other } = await setup();
    const input = { partner_id: partner.id, order_ids: [order("PO-1")] };
    const results = await Promise.allSettled([freezeOrders(ctx, input), freezeOrders(ctx, input)]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    await expect(freezeOrders(ctx, input)).rejects.toMatchObject({ code: "order_not_draft" });
    expect(listOutbound(ctx, {}).items).toHaveLength(1);
    const theirs = order("PO-2", (await other()).id);
    await expect(freezeOrders(ctx, { ...input, order_ids: [theirs] })).rejects.toMatchObject({ code: "wrong_partner" });
    const mine = order("PO-3");
    await expect(freezeOrders(ctx, { ...input, order_ids: [mine, mine] })).rejects.toMatchObject({ status: 422 });
  });

  it("sends the frozen bytes after the partner is edited, and fixes its mailbox and environment", async () => {
    const { ctx, partner, freeze, remote } = await setup();
    const [out] = await freeze("PO-1001");
    await updatePartner(ctx, partner.id, { name: "Renamed", san: "1697978" });
    releaseOutbound(ctx, out!.id);
    await flushOutbound(ctx);
    expect(new TextDecoder().decode(remote.state.files.get(`/out/${out!.filename}`)))
      .toBe(interchange(body("0001", "PO-1001")));
    await expect(updatePartner(ctx, partner.id, { mailbox_id: "S1697978" }))
      .rejects.toMatchObject({ code: "partner_fixed" });
    await expect(updatePartner(ctx, partner.id, { environment: "production" }))
      .rejects.toMatchObject({ code: "partner_fixed" });
  });

  it("never reuses control numbers after a cancel", async () => {
    const { ctx, partner, order } = await setup();
    const id = order("PO-1");
    const [first] = await freezeOrders(ctx, { partner_id: partner.id, order_ids: [id] });
    cancelOutbound(ctx, first!.id);
    expect(getOrder(ctx, id)).toMatchObject({ status: "draft", outbound_id: null });
    const [second] = await freezeOrders(ctx, { partner_id: partner.id, order_ids: [id] });
    expect([second!.isa13, second!.gs06]).toEqual([2, 2]);
  });

  it("names the receiver, so two suppliers' files never collide", async () => {
    const { ctx, freeze, order, other } = await setup();
    const second = await other();
    const [mine] = await freeze("PO-1");
    const [theirs] = await freezeOrders(ctx, { partner_id: second.id, order_ids: [order("PO-2", second.id)] });
    expect([mine!.filename, theirs!.filename])
      .toEqual(["850-S1000012-S2000024-T000000001.edi", "850-S1000012-S1697978-T000000001.edi"]);
  });
});

describe("sending", () => {
  it("sends a released file once and marks its orders sent", async () => {
    const { ctx, order, partner, remote } = await setup();
    const id = order("PO-1");
    const [out] = await freezeOrders(ctx, { partner_id: partner.id, order_ids: [id] });
    releaseOutbound(ctx, out!.id);
    const [a, b] = await Promise.all([flushOutbound(ctx), flushOutbound(ctx)]);
    expect(a.sent + b.sent).toBe(1);
    expect(remote.state.files.size).toBe(1);
    expect(getOutbound(ctx, out!.id)).toMatchObject({ status: "sent", attempts: 1 });
    expect(getOrder(ctx, id).status).toBe("sent");
    for (const again of [releaseOutbound, retryOutbound, cancelOutbound]) throws(() => again(ctx, out!.id), { status: 409 });
    throws(() => resolveUnknown(ctx, out!.id, "resend"), { status: 409 });
  });

  it("turns an interrupted send into unknown and never resends it by itself", async () => {
    const { ctx, queue, remote } = await setup();
    const { id } = await queue();
    remote.state.mode = "hang";
    void flushOutbound(ctx);
    await tick();
    throws(() => cancelOutbound(ctx, id), { status: 409 });
    remote.state.mode = "ok";
    later(ctx, 6);
    expect(await flushOutbound(ctx)).toEqual({ sent: 0, retried: 0, failed: 0, unknown: 1 });
    later(ctx, 1000);
    expect(await flushOutbound(ctx)).toEqual({ sent: 0, retried: 0, failed: 0, unknown: 0 });
    expect(remote.state.files.size).toBe(0);
    resolveUnknown(ctx, id, "resend");
    throws(() => cancelOutbound(ctx, id), { code: "may_have_arrived" });
  });

  it("does not send again when a stalled send succeeds after being queued to resend", async () => {
    const { ctx, queue, remote } = await setup();
    const { id } = await queue();
    remote.state.mode = "slow"; // past the last check, so the file does arrive
    const stalled = flushOutbound(ctx);
    await tick();
    later(ctx, 6);
    await flushOutbound(ctx);
    resolveUnknown(ctx, id, "resend");
    remote.release();
    expect(await stalled).toMatchObject({ sent: 1 });
    expect(getOutbound(ctx, id).status).toBe("sent");
    expect(await flushOutbound(ctx)).toMatchObject({ sent: 0 });
  });

  it("holds a failure after the session opened as unknown until a person resolves it", async () => {
    const { ctx, queue, remote } = await setup();
    const out = await queue("PO-1");
    const second = await queue("PO-2");
    remote.state.mode = "drop";
    expect(await flushOutbound(ctx)).toMatchObject({ unknown: 2 });
    remote.state.mode = "ok";
    later(ctx, 1000);
    expect(await flushOutbound(ctx)).toMatchObject({ sent: 0 });
    expect(resolveUnknown(ctx, second.id, "delivered").status).toBe("sent");
    expect(resolveUnknown(ctx, out.id, "resend"))
      .toMatchObject({ status: "queued", isa13: out.isa13, sha256: out.sha256 });
    expect(await flushOutbound(ctx)).toMatchObject({ sent: 1 });
  });

  it("backs off while the file certainly has not left, then fails", async () => {
    const { ctx, queue, remote } = await setup();
    const { id } = await queue();
    remote.state.mode = "refuse";
    for (const minutes of [1, 5, 15, 60, 240]) {
      expect(await flushOutbound(ctx)).toMatchObject({ retried: 1 });
      later(ctx, minutes - 0.5);
      expect(await flushOutbound(ctx)).toMatchObject({ retried: 0 });
      later(ctx, 0.5);
    }
    expect(await flushOutbound(ctx)).toMatchObject({ failed: 1 });
    expect(getOutbound(ctx, id)).toMatchObject({ status: "failed", attempts: 6, next_attempt_at: null });
    remote.state.mode = "ok";
    retryOutbound(ctx, id);
    expect(await flushOutbound(ctx)).toMatchObject({ sent: 1 });
  });

  it("sends nothing to a server whose identity is wrong or was not checked", async () => {
    for (const mode of ["impostor", "unchecked"] as const) {
      const { ctx, queue, remote } = await setup();
      const { id } = await queue();
      remote.state.mode = mode;
      expect(await flushOutbound(ctx)).toMatchObject({ retried: 1, unknown: 0 });
      expect(getOutbound(ctx, id).last_error).toContain("fingerprint");
      expect(remote.state.files.size).toBe(0);
    }
  });

  it("sends nothing under a send hold or for a suspended store, even once a file is claimed", async () => {
    const { ctx, partner, queue, remote } = await setup();
    const { id } = await queue();
    placeSendHold(ctx, { reason: "operator", note: "Checking prices" });
    expect(await flushOutbound(ctx)).toMatchObject({ sent: 0 });
    releaseSendHold(ctx);
    writeSetting(ctx, "tenant", { status: "suspended" });
    expect(await flushOutbound(ctx)).toMatchObject({ sent: 0 });
    expect(remote.state.files.size).toBe(0);
    writeSetting(ctx, "tenant", { status: "active" });

    // Arriving while the connection opens, a hold, a pause or an edit puts the claimed file back.
    let flushing = flushOutbound(ctx);
    expect(getOutbound(ctx, id).status).toBe("sending");
    placeSendHold(ctx, { reason: "operator", note: "Stop" });
    await flushing;
    expect(getOutbound(ctx, id)).toMatchObject({ status: "queued", attempts: 0 });
    releaseSendHold(ctx);
    flushing = flushOutbound(ctx);
    pausePartner(ctx, partner.id);
    expect(await flushing).toMatchObject({ sent: 0 });
    activatePartner(ctx, partner.id);
    flushing = flushOutbound(ctx);
    await updatePartner(ctx, partner.id, { documents: ["855"] });
    expect(await flushing).toMatchObject({ sent: 0 });
    expect(remote.state.files.size).toBe(0);
  });

  it(
    "keeps a paused partner's files waiting without blocking other partners, and releases nothing for it",
    async () => {
    const { ctx, partner, order, freeze, queue, other } = await setup();
    const held = await queue("PO-1");
    const [frozen] = await freeze("PO-2");
    pausePartner(ctx, partner.id);
    throws(() => releaseOutbound(ctx, frozen!.id), { code: "partner_not_active" });
    const second = await other();
    const [theirs] = await freezeOrders(ctx, { partner_id: second.id, order_ids: [order("PO-3", second.id)] });
    releaseOutbound(ctx, theirs!.id);
    expect(await flushOutbound(ctx, 1)).toMatchObject({ sent: 1 });
    expect(getOutbound(ctx, theirs!.id).status).toBe("sent");
    expect(getOutbound(ctx, held.id).status).toBe("queued");
    activatePartner(ctx, partner.id);
    expect(await flushOutbound(ctx)).toMatchObject({ sent: 1 });
    },
  );

  it("marks a file delivered on a person's word or the supplier's document", async () => {
    const { ctx, queue, remote } = await setup({ transport: { kind: "manual" }, credential: undefined });
    const { id, status } = await queue();
    expect(status).toBe("manual");
    expect(await flushOutbound(ctx)).toMatchObject({ sent: 0 });
    expect(remote.state.files.size).toBe(0);
    expect(markDelivered(ctx, id).status).toBe("sent");

    const sftp = await setup();
    const moved = await sftp.queue("PO-0");
    await updatePartner(sftp.ctx, sftp.partner.id, { transport: { kind: "manual" } });
    expect(getOutbound(sftp.ctx, moved.id).status).toBe("manual");
    await updatePartner(sftp.ctx, sftp.partner.id, { transport: SFTP, credential: "hunter2" });
    const queued = await sftp.queue("PO-1");
    const [frozen] = await sftp.freeze("PO-2");
    markOutboundDelivered(sftp.ctx, queued.id);
    markOutboundDelivered(sftp.ctx, frozen!.id);
    expect([getOutbound(sftp.ctx, queued.id).status, getOutbound(sftp.ctx, frozen!.id).status])
      .toEqual(["sent", "sent"]);
    expect(await flushOutbound(sftp.ctx)).toMatchObject({ sent: 0 });
  });

  it("leaves a name already on the server as it is", async () => {
    const { ctx, queue, remote } = await setup();
    const out = await queue();
    remote.state.files.set(`/out/${out.filename}`, new Uint8Array([1, 2, 3]));
    expect(await flushOutbound(ctx)).toMatchObject({ sent: 0, retried: 1 });
    expect([...remote.state.files.get(`/out/${out.filename}`)!]).toEqual([1, 2, 3]);
  });

  it("puts a file stopped during the send back once, whatever the transport throws", async () => {
    for (const thrown of [new NotSentError("Stopped."), new Error("socket closed")]) {
      const { ctx, queue } = await setup();
      const { id } = await queue();
      const answers: boolean[] = [];
      vi.spyOn(SftpEdiTransport.prototype, "put").mockImplementation(async (input: EdiPutInput) => {
        answers.push(input.mayGo!());
        placeSendHold(ctx, { reason: "operator", note: "Stop" });
        answers.push(input.mayGo!(), input.mayGo!());
        throw thrown;
      });
      expect(await flushOutbound(ctx)).toEqual({ sent: 0, retried: 0, failed: 0, unknown: 0 });
      expect(answers).toEqual([true, false, false]);
      expect(getOutbound(ctx, id)).toMatchObject({ status: "queued", attempts: 0, last_error: null });
    }
  });

  it("gives up on a server that never answers as unknown, and a late write never becomes visible", async () => {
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
    expect(getOutbound(ctx, stuck.id).status).toBe("unknown");
    expect(getOutbound(ctx, waiting.id)).toMatchObject({ status: "queued", attempts: 0 });
    // A restore must not start while the file could still arrive.
    expect(ctx.running.size).toBe(1);

    remote.state.mode = "ok";
    remote.release();
    for (let i = 0; i < 5; i += 1) await turn();
    expect(ctx.running.size).toBe(0);
    expect([...remote.state.files.keys()]).toEqual([expect.stringMatching(/\.partial$/)]);
    expect(getOutbound(ctx, stuck.id).status).toBe("unknown");
  });
});

describe("a file that may have arrived", () => {
  const shell: Shell = { store_name: "Northern Leaf Books", path: "/admin/edi",
    published: true, attention_count: 0, actor: { name: "Owner", role: "owner" }
  };
  const cancel = ACTIONS.find((action) => action.path === "/edi/outbound/:id/cancel")!;

  /** A send that broke after the session opened, then queued to go again. */
  async function doubted() {
    const made = await setup();
    const { id } = await made.queue();
    made.remote.state.mode = "drop";
    await flushOutbound(made.ctx);
    resolveUnknown(made.ctx, id, "resend");
    return { ...made, id };
  }

  it("is cancelled, on its page or through the API, only once confirmed not received", async () => {
    const { ctx, id } = await doubted();
    const page = outboundDetailPage(shell, getOutbound(ctx, id), null);
    const form = new RegExp(`<form method="post" action="/admin/edi/outbound/${id}/cancel"[^>]*>(.*?)</form>`, "s")
      .exec(page)![1]!;
    const submit = async (ticked: boolean) => {
      const fields = new FormData();
      for (const [input] of form.matchAll(/<input [^>]*>/g)) {
        const at = (name: string) => new RegExp(` ${name}="([^"]*)"`).exec(input)?.[1];
        if (at("type") !== "checkbox" || ticked) fields.append(at("name")!, at("value")!);
      }
      const tree = formTree(fields);
      return cancel.run(ctx, { id }, cancel.form ? cancel.form(tree, { id }) : tree);
    };
    const run = async (input: Record<string, unknown>) => cancel.run(ctx, { id }, input);
    for (const input of [{}, { confirm_not_received: false }, { confirm_not_received: "no" }])
      await expect(run(input)).rejects.toMatchObject({ code: "may_have_arrived" });
    await expect(run({ confirm_not_received: 1 })).rejects.toMatchObject({ status: 422 });
    await expect(submit(false)).rejects.toMatchObject({ code: "may_have_arrived" });
    expect(getOutbound(ctx, id).status).toBe("queued");
    await submit(true);
    expect(getOutbound(ctx, id).status).toBe("cancelled");

    const viaApi = await doubted();
    await cancel.run(viaApi.ctx, { id: viaApi.id }, { confirm_not_received: true });
    expect(getOutbound(viaApi.ctx, viaApi.id).status).toBe("cancelled");
  });

  it("ends as unknown, not failed, when it runs out of attempts", async () => {
    const { ctx, remote, id } = await doubted();
    remote.state.mode = "refuse";
    for (const minutes of [1, 5, 15, 60, 240]) {
      await flushOutbound(ctx);
      later(ctx, minutes);
    }
    expect(await flushOutbound(ctx)).toMatchObject({ failed: 0, unknown: 1 });
    expect(getOutbound(ctx, id).status).toBe("unknown");
  });
});

describe("997 receipts", () => {
  function owe(ctx: TestTenant, partnerId: string) {
    putBytes(ctx.sql, "file_in", new Uint8Array());
    ctx.sql.run(
      `INSERT INTO ack_obligations (id, file_id, partner_id, group_code, group_control, result, accepted,
        received, body, status, created_at)
       VALUES ('ack_1', 'file_in', ?, 'PR', '7', 'A', 1, 1, ?, 'due', ?)`,
      partnerId, JSON.stringify({
        group_code: "PR", group_control: "7", result: "A", counts: { included: 1, received: 1, accepted: 1 },
        transactions: [{ st01: "855", st02: "0001", result: "A", syntax_errors: [], segments: [] }],
      }), ctx.now().toISOString(),
    );
  }
  const obligation = (ctx: TestTenant) =>
    ctx.sql.get("SELECT status, outbound_id FROM ack_obligations WHERE id = 'ack_1'");

  it("are queued once, owed again after a cancel, then sent and recorded", async () => {
    const { ctx, partner } = await setup();
    owe(ctx, partner.id);
    cancelOutbound(ctx, (await queueAck(ctx, "ack_1")).id);
    expect(obligation(ctx)).toEqual({ status: "due", outbound_id: null });
    const out = await queueAck(ctx, "ack_1");
    expect(wire(ctx, out.file_id)).toContain("AK1*PR*7\n");
    expect(obligation(ctx)).toEqual({ status: "queued", outbound_id: out.id });
    await expect(queueAck(ctx, "ack_1")).rejects.toMatchObject({ code: "ack_not_due" });
    await flushOutbound(ctx);
    expect(obligation(ctx)).toEqual({ status: "sent", outbound_id: out.id });
  });
});
