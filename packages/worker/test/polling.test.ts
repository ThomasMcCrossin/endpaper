import type { Partner } from "@endpaper/admin";
import { type EdiTransport, type EdiTransportObject, MAX_X12_BYTES, VirtualPartnerTransport, render850 } from "@endpaper/edi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSetting, writeSetting } from "../src/db/store.ts";
import { attention } from "../src/edi/attention.ts";
import { dismissFile, duePolls, getFile, listFiles, mailboxDown, pollPartner, reprocessFile } from "../src/edi/inbound.ts";
import { activatePartner, createPartner, pausePartner, updatePartner } from "../src/edi/partners.ts";
import { openTransport } from "../src/edi/transports.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

vi.mock("../src/edi/transports.ts", async (original) => ({ ...await original<typeof import("../src/edi/transports.ts")>(), openTransport: vi.fn() }));

const NOW = "2026-12-21T15:00:00.000Z";
const AT = "2026-12-21T14:00:00.000Z";

function tenant(): TestTenant {
  const ctx = testTenant({ now: NOW });
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
    province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
  });
  return ctx;
}

async function partner(ctx: TestTenant, extra: Record<string, unknown> = {}): Promise<Partner> {
  const made = await createPartner(ctx, {
    name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: "virtual" }, poll_minutes: 30, ...extra,
  });
  return activatePartner(ctx, made.id);
}

/** A readable reply from the practice partner; `n` keeps each one different. */
async function reply(n: number): Promise<Uint8Array> {
  const practice = new VirtualPartnerTransport({ now: () => new Date(NOW), lastSequence: n * 10 });
  await practice.put({ filename: "850.edi", payload: new TextEncoder().encode(render850(
    { sender_id: "S1000012", receiver_id: "S2000024", isa13: 1, gs06: 1, usage: "T", date: "20261221", time: "1500", st02: "0001" },
    { po_number: `PO-${n}`, order_date: "20261221", currency: "CAD", backorder: "O", bill_to_san: "1000012", ship_to_san: "1000012", vendor_san: "2000024",
      lines: [{ isbn13: "9780000000019", qty: 1, price_basis: "SR", unit_price_cents: 2000 }] },
  )) });
  return practice.get((await practice.list())[0]!.id);
}

interface Held { name: string; bytes?: Uint8Array; length?: number; at?: string; fail?: boolean }

/** A mailbox held in memory, standing in for the partner's server. */
function mailbox(files: Held[]) {
  const box = {
    files,
    skipped: [] as [string, string][],
    got: [] as string[],
    settled: [] as [string, string][],
    transport: {
      name: "fake",
      capabilities: { supportsMultiSt: true, supportedDocuments: [], environment: "sandbox" },
      list: vi.fn(async (skipped?: (filename: string, reason: string) => void): Promise<EdiTransportObject[]> => {
        for (const [name, reason] of box.skipped) skipped?.(name, reason);
        return box.files.map((f) => ({
          id: f.name, filename: f.name, byte_length: f.length ?? f.bytes?.length ?? 0, received_at: f.at ?? AT, direction: "inbound",
        }));
      }),
      put: vi.fn(),
      get: vi.fn(async (id: string) => {
        box.got.push(id);
        const file = box.files.find((f) => f.name === id)!;
        if (file.fail) throw new Error("Connection reset.");
        return file.bytes ?? new Uint8Array();
      }),
      settle: vi.fn(async (id: string, input: { outcome: string }) => {
        box.settled.push([id, input.outcome]);
        box.files = box.files.filter((f) => f.name !== id);
      }),
    },
  };
  vi.mocked(openTransport).mockResolvedValue(box.transport as unknown as EdiTransport);
  return box;
}

const failed = (ctx: TestTenant, p: Partner) => readSetting<{ id: string; tries: number }[]>(ctx.sql, `edi.poll_failed:${p.id}`);
const row = (ctx: TestTenant, p: Partner) =>
  ctx.sql.get<{ next_poll_at: string | null; last_polled_at: string | null; last_error: string | null }>(
    "SELECT next_poll_at, last_polled_at, last_error FROM partners WHERE id = ?", p.id)!;

const marker = (p: Partner, id: string, length: number) => `not-stored:${JSON.stringify([p.id, id, length, AT])}`;
const heldItems = (ctx: TestTenant) => attention(ctx).items.filter((item) => item.kind === "file_held");
const chunks = (ctx: TestTenant, id: string) => ctx.sql.all("SELECT seq FROM blob_chunks WHERE owner_id = ?", id);

/** The one record of a file set aside without its contents. */
async function setAside(ctx: TestTenant, p: Partner, name: string, length: number, why: string) {
  const [file, ...more] = listFiles(ctx).items;
  expect(more).toEqual([]);
  expect(file).toMatchObject({
    filename: name, byte_length: length, sha256: marker(p, name, length), partner_id: p.id, status: "held", source: "transport",
    hold_reason: expect.stringContaining(why),
  });
  expect(file!.hold_reason).toContain("not stored");
  expect(chunks(ctx, file!.id)).toEqual([]);
  expect(heldItems(ctx)).toMatchObject([{ ref_id: file!.id }]);
  await pollPartner(ctx, p.id);
  expect(row(ctx, p).last_error).toBeNull();
  expect(heldItems(ctx)).toHaveLength(1);
}

beforeEach(() => { vi.mocked(openTransport).mockReset(); });
afterEach(() => vi.useRealTimers());

describe("files that fail", () => {
  it("sets an empty file aside on its third check, never sooner, and says so", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const box = mailbox([{ name: "empty.edi" }]);
    for (const tries of [1, 2]) {
      expect((await pollPartner(ctx, p.id)).errors).toEqual([expect.stringContaining("empty.edi: The file is empty.")]);
      expect(box.settled).toEqual([]);
      expect(failed(ctx, p)).toMatchObject([{ id: "empty.edi", tries }]);
    }
    expect(listFiles(ctx).items).toEqual([]);
    expect(await pollPartner(ctx, p.id)).toMatchObject({ held: 1, errors: [expect.stringContaining("set aside as rejected")] });
    expect(box.settled).toEqual([["empty.edi", "rejected"]]);
    expect(failed(ctx, p)).toBeNull();
    await setAside(ctx, p, "empty.edi", 0, "The file is empty.");
  });

  it("never fetches a file listed as too large, and sets it aside the same way", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const box = mailbox([{ name: "huge.edi", length: MAX_X12_BYTES + 1 }]);
    for (let i = 0; i < 3; i += 1) await pollPartner(ctx, p.id);
    expect(box.got).toEqual([]);
    expect(box.settled).toEqual([["huge.edi", "rejected"]]);
    expect(row(ctx, p).last_error).toContain("larger than 8 MB");
    await setAside(ctx, p, "huge.edi", MAX_X12_BYTES + 1, "split it");
  });

  it("keeps a record of each file set aside, which can be dismissed but not processed", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    mailbox([{ name: "one.edi" }, { name: "two.edi" }]);
    for (let i = 0; i < 3; i += 1) await pollPartner(ctx, p.id);
    const [first, second] = listFiles(ctx).items;
    expect([first!.filename, second!.filename].sort()).toEqual(["one.edi", "two.edi"]);
    await expect(reprocessFile(ctx, first!.id)).rejects.toMatchObject({ status: 409, code: "not_stored" });
    expect(getFile(ctx, first!.id)).toMatchObject({ status: "held", hold_reason: first!.hold_reason });
    dismissFile(ctx, first!.id);
    expect(heldItems(ctx)).toMatchObject([{ ref_id: second!.id }]);
  });

  it("records a file once when setting it aside fails, and leaves a dismissed one dismissed", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const box = mailbox([{ name: "empty.edi" }]);
    box.transport.settle.mockRejectedValueOnce(new Error("Connection reset.")).mockRejectedValueOnce(new Error("Connection reset."));
    for (let i = 0; i < 3; i += 1) await pollPartner(ctx, p.id);
    expect(listFiles(ctx).items).toHaveLength(1);
    dismissFile(ctx, listFiles(ctx).items[0]!.id);
    expect((await pollPartner(ctx, p.id)).held).toBe(0);
    await pollPartner(ctx, p.id);
    expect(box.settled).toEqual([["empty.edi", "rejected"]]);
    expect(listFiles(ctx).items).toMatchObject([{ status: "processed" }]);
  });

  it("starts the count again when the size or time changes", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const box = mailbox([{ name: "slow.edi" }]);
    await pollPartner(ctx, p.id);
    await pollPartner(ctx, p.id);
    box.files[0]!.at = "2026-12-21T14:30:00.000Z";
    await pollPartner(ctx, p.id);
    expect(box.settled).toEqual([]);
    expect(failed(ctx, p)).toMatchObject([{ tries: 1 }]);
  });

  it("never sets a file aside for a network failure", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const box = mailbox([{ name: "far.edi", length: 10, fail: true }]);
    for (let i = 0; i < 5; i += 1) await pollPartner(ctx, p.id);
    expect(box.settled).toEqual([]);
    // Two lost connections do not count towards the three unreadable checks.
    box.files[0] = { name: "far.edi", length: 10 };
    await pollPartner(ctx, p.id);
    expect(box.settled).toEqual([]);
    expect(failed(ctx, p)).toMatchObject([{ tries: 1 }]);
  });

  it("takes new files before failed ones, and lets the failed ones take turns", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const bad: Held[] = Array.from({ length: 30 }, (_, i) => ({ name: `bad-${i}.edi`, length: 10, fail: true }));
    const box = mailbox([...bad, { name: "good.edi", bytes: await reply(1) }]);
    await pollPartner(ctx, p.id);
    expect(box.got).toHaveLength(25);
    expect(box.got).not.toContain("good.edi");
    box.got = [];
    await pollPartner(ctx, p.id);
    // The six never tried come first, then the oldest failures.
    expect(box.got.slice(0, 7)).toEqual(["bad-25.edi", "bad-26.edi", "bad-27.edi", "bad-28.edi", "bad-29.edi", "good.edi", "bad-0.edi"]);
    expect(box.settled).toEqual([["good.edi", "accepted"]]);
  });

  it("forgets a failed file once it is gone", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const box = mailbox([{ name: "empty.edi" }]);
    await pollPartner(ctx, p.id);
    box.files = [];
    await pollPartner(ctx, p.id);
    expect(failed(ctx, p)).toBeNull();
  });

  it("keeps the record when the mailbox cannot be listed", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const box = mailbox([{ name: "empty.edi" }]);
    await pollPartner(ctx, p.id);
    box.transport.list.mockRejectedValueOnce(new Error("Connection reset."));
    await pollPartner(ctx, p.id);
    expect(failed(ctx, p)).toMatchObject([{ tries: 1 }]);
  });

  it("bounds the record", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const files: Held[] = Array.from({ length: 1_100 }, (_, i) => ({ name: `f${i}.edi`, length: 10, fail: true }));
    mailbox(files);
    writeSetting(ctx, `edi.poll_failed:${p.id}`, files.map((f) => ({ id: f.name, byte_length: 10, received_at: AT, tries: 0 })));
    await pollPartner(ctx, p.id);
    expect(failed(ctx, p)).toHaveLength(1_000);
  });
});

describe("a mailbox that keeps failing", () => {
  const down = (ctx: TestTenant, p: Partner) => mailboxDown(ctx, p.id);

  it("is counted from its first failed check until one works", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const box = mailbox([]);
    box.transport.list.mockRejectedValueOnce(new Error("Connection reset."));
    await pollPartner(ctx, p.id);
    ctx.at("2026-12-21T15:30:00.000Z");
    vi.mocked(openTransport).mockRejectedValueOnce(new Error("Login refused."));
    await pollPartner(ctx, p.id);
    box.transport.list.mockRejectedValueOnce(new Error("Connection reset."));
    await pollPartner(ctx, p.id);
    expect(down(ctx, p)).toEqual({ checks: 3, since: NOW });
    await pollPartner(ctx, p.id);
    expect(down(ctx, p)).toBeNull();
  });

  it("counts a call that times out", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const box = mailbox([]);
    box.transport.list.mockImplementation(() => new Promise<never>(() => {}));
    vi.useFakeTimers();
    const running = pollPartner(ctx, p.id);
    await vi.advanceTimersByTimeAsync(30_000);
    await running;
    expect(down(ctx, p)).toMatchObject({ checks: 1 });
  });

  it("counts a check that collects none of its files, and not one that collects any", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const bad: Held[] = [{ name: "a.edi", length: 10, fail: true }, { name: "b.edi", length: 10, fail: true }];
    const box = mailbox([...bad]);
    await pollPartner(ctx, p.id);
    await pollPartner(ctx, p.id);
    expect(down(ctx, p)).toMatchObject({ checks: 2 });
    box.files.push({ name: "good.edi", bytes: await reply(1) });
    await pollPartner(ctx, p.id);
    expect(down(ctx, p)).toBeNull();
    await pollPartner(ctx, p.id);
    expect(down(ctx, p)).toMatchObject({ checks: 1 });
    box.files = [];
    await pollPartner(ctx, p.id);
    expect(down(ctx, p)).toBeNull();
  });

  it("is counted afresh for a new connection or after a pause, and not for another change", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const three = () => writeSetting(ctx, `edi.poll_down:${p.id}`, { checks: 3, since: AT });
    three();
    await updatePartner(ctx, p.id, { name: "Renamed" });
    expect(down(ctx, p)).toMatchObject({ checks: 3 });
    pausePartner(ctx, p.id);
    activatePartner(ctx, p.id);
    expect(down(ctx, p)).toBeNull();
    three();
    await updatePartner(ctx, p.id, { transport: { kind: "manual" } });
    expect(down(ctx, p)).toBeNull();
  });

  it("is forgotten when its files are moved by hand", async () => {
    const ctx = tenant();
    const p = await partner(ctx, { transport: { kind: "manual" } });
    writeSetting(ctx, `edi.poll_down:${p.id}`, { checks: 4, since: AT });
    await expect(pollPartner(ctx, p.id)).rejects.toMatchObject({ code: "manual_partner" });
    expect(down(ctx, p)).toBeNull();
  });
});

describe("skipped files", () => {
  it("lists why each was left, up to a limit", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const box = mailbox([]);
    box.skipped = Array.from({ length: 8 }, (_, i): [string, string] => [`odd-${i}.edi`, "Its name cannot be used. Ask the supplier to rename it."]);
    const result = await pollPartner(ctx, p.id);
    expect(result.errors).toHaveLength(6);
    expect(result.errors[0]).toBe("odd-0.edi: Its name cannot be used. Ask the supplier to rename it.");
    expect(result.errors[5]).toContain("3 more files");
    expect(row(ctx, p).last_error).toContain("odd-4.edi");
  });
});

describe("a mailbox that hangs", () => {
  const never = () => new Promise<never>(() => {});

  it.each(["open", "list", "get", "settle"] as const)("gives up on %s after 30 seconds", async (step) => {
    const ctx = tenant();
    const p = await partner(ctx);
    const bytes = await reply(1);
    const box = mailbox([{ name: "a.edi", bytes }, { name: "b.edi", bytes: await reply(2) }]);
    if (step === "open") vi.mocked(openTransport).mockImplementation(never);
    else box.transport[step].mockImplementation(never);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let result: Awaited<ReturnType<typeof pollPartner>> | undefined;
    const running = pollPartner(ctx, p.id).then((r) => (result = r));
    // Hashing the file is real work, so wait for the call before moving the clock.
    if (step === "settle") while (!box.transport.settle.mock.calls.length) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(29_000);
    expect(result).toBeUndefined();
    // Already rescheduled while the call is still out.
    expect(row(ctx, p).next_poll_at).toBe("2026-12-21T15:30:00.000Z");
    await vi.advanceTimersByTimeAsync(1_000);
    await running;
    expect(result!.errors).toEqual([expect.stringContaining("did not answer in time")]);
    expect(row(ctx, p).last_error).toContain("did not answer in time");
    expect(vi.getTimerCount()).toBe(0);
    if (step === "get") expect(box.transport.get).toHaveBeenCalledTimes(1);
  });

  it("ignores an answer that comes after its deadline", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const bytes = await reply(1);
    const box = mailbox([{ name: "a.edi", bytes }]);
    let answer!: (value: Uint8Array) => void;
    box.transport.get.mockImplementation(() => new Promise<Uint8Array>((resolve) => { answer = resolve; }));
    vi.useFakeTimers();
    const running = pollPartner(ctx, p.id);
    await vi.advanceTimersByTimeAsync(30_000);
    await running;
    answer(bytes);
    await vi.advanceTimersByTimeAsync(0);
    expect(listFiles(ctx).items).toEqual([]);
    expect(box.settled).toEqual([]);
  });

  it("stops the whole check after two minutes", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const box = mailbox(Array.from({ length: 10 }, (_, i) => ({ name: `${i}.edi`, length: 10 })));
    box.transport.get.mockImplementation(() => new Promise<Uint8Array>((resolve) => setTimeout(() => resolve(new Uint8Array()), 25_000)));
    vi.useFakeTimers();
    const running = pollPartner(ctx, p.id);
    await vi.advanceTimersByTimeAsync(120_000);
    expect((await running).errors.at(-1)).toContain("did not answer in time");
    expect(box.transport.get).toHaveBeenCalledTimes(5);
  });

  it("does not undo a pause or a new schedule made during the check", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const box = mailbox([]);
    box.transport.list.mockImplementationOnce(async () => { pausePartner(ctx, p.id); return []; });
    await pollPartner(ctx, p.id);
    expect(row(ctx, p)).toMatchObject({ next_poll_at: null, last_polled_at: NOW });

    activatePartner(ctx, p.id);
    box.transport.list.mockImplementationOnce(async () => { await updatePartner(ctx, p.id, { poll_minutes: 60 }); return []; });
    await pollPartner(ctx, p.id);
    expect(row(ctx, p).next_poll_at).toBe(NOW);
  });
});

describe("which mailboxes are due", () => {
  it("gives the five longest overdue and leaves the rest due", async () => {
    const ctx = tenant();
    const ids: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const p = await partner(ctx, { name: `Distributor ${i}`, mailbox_id: `BOX${i}` });
      ctx.sql.run("UPDATE partners SET next_poll_at = ? WHERE id = ?", `2026-12-21T1${4 - (i % 5)}:0${i}:00.000Z`, p.id);
      ids.push(p.id);
    }
    expect(duePolls(ctx)).toEqual([4, 3, 2, 1, 6].map((i) => ids[i]));
  });

  it("never gives a partner whose files are moved by hand, and clears its check", async () => {
    const ctx = tenant();
    const p = await partner(ctx, { transport: { kind: "manual" } });
    ctx.sql.run("UPDATE partners SET next_poll_at = ? WHERE id = ?", AT, p.id);
    expect(duePolls(ctx)).toEqual([]);
    await expect(pollPartner(ctx, p.id)).rejects.toMatchObject({ code: "manual_partner" });
    expect(row(ctx, p).next_poll_at).toBeNull();
  });
});

describe("files collected from a mailbox", () => {
  it("are filed under that partner even when held", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    mailbox([{ name: "text.edi", bytes: new TextEncoder().encode("hello") }]);
    await pollPartner(ctx, p.id);
    expect(getFile(ctx, listFiles(ctx).items[0]!.id)).toMatchObject({ status: "held", partner_id: p.id });
  });
});

describe("a file that kills the check", () => {
  it("goes behind the others at the next one", async () => {
    const ctx = tenant();
    const p = await partner(ctx);
    const box = mailbox([{ name: "a-killer.edi", bytes: await reply(1), at: "2026-12-21T13:00:00.000Z" }, { name: "b-good.edi", bytes: await reply(2) }]);
    // The object dies while reading the file, so nothing after this point runs.
    box.transport.get.mockImplementationOnce((id: string) => { box.got.push(id); return new Promise(() => {}); });
    void pollPartner(ctx, p.id);
    await vi.waitFor(() => expect(box.got).toEqual(["a-killer.edi"]));
    expect(failed(ctx, p)).toMatchObject([{ id: "a-killer.edi", tries: 0 }]);

    await pollPartner(ctx, p.id);
    expect(box.got.slice(1)).toEqual(["b-good.edi", "a-killer.edi"]);
    expect(failed(ctx, p)).toBeNull();
  });
});
