import type { Partner } from "@endpaper/admin";
import { type EdiTransport, type EdiTransportObject, MAX_X12_BYTES } from "@endpaper/edi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeSetting } from "../src/db/store.ts";
import { duePolls, failedFiles, getFile, listFiles, mailboxDown, pollPartner, skippedFiles } from "../src/edi/inbound.ts";
import { activatePartner, createPartner, pausePartner } from "../src/edi/partners.ts";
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
async function setup() {
  const ctx = tenant();
  return { ctx, p: await partner(ctx) };
}

interface Remote { name: string; bytes?: Uint8Array; length?: number; fail?: boolean }
const text = (words: string) => new TextEncoder().encode(words);
const never = () => new Promise<never>(() => {});

/** A mailbox held in memory, standing in for the partner's server. */
function mailbox(files: Remote[]) {
  const box = {
    files,
    got: [] as string[],
    settled: [] as [string, string][],
    transport: {
      list: vi.fn(async (): Promise<EdiTransportObject[]> => box.files.map((f) => ({
        id: f.name, filename: f.name, byte_length: f.length ?? f.bytes?.length ?? 0, received_at: AT, direction: "inbound",
      }))),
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

const row = (ctx: TestTenant, p: Partner) =>
  ctx.sql.get<{ next_poll_at: string | null; last_polled_at: string | null; last_error: string | null }>(
    "SELECT next_poll_at, last_polled_at, last_error FROM partners WHERE id = ?", p.id)!;

beforeEach(() => { vi.mocked(openTransport).mockReset(); });
afterEach(() => vi.useRealTimers());

describe("files collected from a mailbox", () => {
  it("are stored under that partner before the mailbox is told, even when held", async () => {
    const { ctx, p } = await setup();
    const box = mailbox([{ name: "text.edi", bytes: text("hello") }]);
    let storedAtSettle = 0;
    box.transport.settle.mockImplementationOnce(async (id, input) => {
      storedAtSettle = listFiles(ctx).items.length;
      box.settled.push([id, input.outcome]);
    });
    await pollPartner(ctx, p.id);
    expect(storedAtSettle).toBe(1);
    expect(box.settled).toEqual([["text.edi", "archived"]]);
    expect(getFile(ctx, listFiles(ctx).items[0]!.id)).toMatchObject({ status: "held", partner_id: p.id });
  });

  it("sets an unreadable file aside on its third check, never sooner, and records it", async () => {
    const { ctx, p } = await setup();
    const box = mailbox([{ name: "empty.edi" }]);
    for (let check = 1; check <= 2; check += 1) await pollPartner(ctx, p.id);
    expect(box.settled).toEqual([]);
    expect(listFiles(ctx).items).toEqual([]);
    expect(await pollPartner(ctx, p.id)).toMatchObject({ held: 1 });
    expect(box.settled).toEqual([["empty.edi", "rejected"]]);
    expect(listFiles(ctx).items).toMatchObject([{ filename: "empty.edi", status: "held", hold_reason: expect.stringContaining("The file is empty.") }]);
  });

  it("never fetches a file listed as too large", async () => {
    const { ctx, p } = await setup();
    const box = mailbox([{ name: "huge.edi", length: MAX_X12_BYTES + 1 }]);
    for (let check = 1; check <= 3; check += 1) await pollPartner(ctx, p.id);
    expect(box.got).toEqual([]);
    expect(box.settled).toEqual([["huge.edi", "rejected"]]);
    expect(listFiles(ctx).items).toMatchObject([{ status: "held", hold_reason: expect.stringContaining("larger than 8 MB") }]);
  });

  it("never sets a file aside for a network failure", async () => {
    const { ctx, p } = await setup();
    const box = mailbox([{ name: "far.edi", length: 10, fail: true }]);
    for (let check = 1; check <= 5; check += 1) await pollPartner(ctx, p.id);
    // Those failures do not count towards the three unreadable checks.
    box.files = [{ name: "far.edi", length: 10 }];
    await pollPartner(ctx, p.id);
    expect(box.settled).toEqual([]);
    expect(listFiles(ctx).items).toEqual([]);
  });

  it("forgets a failed file once it is gone", async () => {
    const { ctx, p } = await setup();
    const box = mailbox([{ name: "empty.edi" }]);
    await pollPartner(ctx, p.id);
    await pollPartner(ctx, p.id);
    box.files = [];
    await pollPartner(ctx, p.id);
    box.files = [{ name: "empty.edi" }];
    await pollPartner(ctx, p.id);
    expect(box.settled).toEqual([]);
  });

  it("takes new files before failed ones, and lets the failed ones take turns", async () => {
    const { ctx, p } = await setup();
    const bad: Remote[] = Array.from({ length: 30 }, (_, i) => ({ name: `bad-${i}.edi`, length: 10, fail: true }));
    const box = mailbox([...bad, { name: "good.edi", bytes: text("hello") }]);
    await pollPartner(ctx, p.id);
    expect(box.got).toHaveLength(25);
    box.got = [];
    await pollPartner(ctx, p.id);
    // The six never tried come first, then the oldest failures.
    expect(box.got.slice(0, 7)).toEqual(["bad-25.edi", "bad-26.edi", "bad-27.edi", "bad-28.edi", "bad-29.edi", "good.edi", "bad-0.edi"]);
  });

  it("keeps files the mailbox skipped until a later check lists none", async () => {
    const { ctx, p } = await setup();
    const box = mailbox([]);
    box.transport.list.mockImplementationOnce(async (skipped?: (filename: string, reason: string) => void) => {
      skipped?.("café.edi", "Its name has characters that cannot be collected.");
      skipped?.("long.edi", "Its name is longer than 200 characters.");
      return [];
    });
    expect((await pollPartner(ctx, p.id)).errors).toEqual([
      "café.edi: Its name has characters that cannot be collected.",
      "long.edi: Its name is longer than 200 characters.",
    ]);
    expect(skippedFiles(ctx, p.id)).toEqual({
      count: 2, shown: [
        "café.edi: Its name has characters that cannot be collected.",
        "long.edi: Its name is longer than 200 characters.",
      ], more: 0, since: NOW,
    });
    // A check that cannot list keeps the last summary; one that lists clean clears it.
    box.transport.list.mockRejectedValueOnce(new Error("Connection reset."));
    await pollPartner(ctx, p.id);
    expect(skippedFiles(ctx, p.id)).not.toBeNull();
    await pollPartner(ctx, p.id);
    expect(skippedFiles(ctx, p.id)).toBeNull();
  });

  it("surfaces a file that keeps failing while other files succeed", async () => {
    const { ctx, p } = await setup();
    const box = mailbox([{ name: "far.edi", length: 10, fail: true }, { name: "good-0.edi", bytes: text("hello") }]);
    for (let check = 1; check <= 3; check += 1) {
      if (check > 1) box.files.push({ name: `good-${check}.edi`, bytes: text("hello") });
      await pollPartner(ctx, p.id);
      expect(mailboxDown(ctx, p.id)).toBeNull();
    }
    expect(failedFiles(ctx, p.id)).toContainEqual(expect.objectContaining({
      id: "far.edi", filename: "far.edi", failures: 3, error: "Connection reset.",
    }));
  });

  it("marks a stored file whose move fails as a settle failure and keeps it across retries", async () => {
    const { ctx, p } = await setup();
    const box = mailbox([{ name: "text.edi", bytes: text("hello") }]);
    box.transport.settle.mockRejectedValueOnce(new Error("Archive folder unavailable."));
    const result = await pollPartner(ctx, p.id);
    expect(result.errors).toEqual(["text.edi: Archive folder unavailable."]);
    expect(listFiles(ctx).items).toMatchObject([{ filename: "text.edi", partner_id: p.id }]);
    expect(failedFiles(ctx, p.id)).toContainEqual(expect.objectContaining({
      id: "text.edi", filename: "text.edi", failures: 1, stage: "settle", error: "Archive folder unavailable.",
    }));

    box.transport.get.mockRejectedValueOnce(new Error("Temporary read failure."));
    await pollPartner(ctx, p.id);
    expect(failedFiles(ctx, p.id)).toContainEqual(expect.objectContaining({
      id: "text.edi", filename: "text.edi", failures: 2, stage: "settle", error: "Temporary read failure.",
    }));
  });

  it("marks a rejected file whose move fails as a reject failure", async () => {
    const { ctx, p } = await setup();
    const box = mailbox([{ name: "empty.edi", bytes: new Uint8Array() }]);
    box.transport.settle.mockRejectedValueOnce(new Error("Archive folder unavailable."));
    await pollPartner(ctx, p.id);
    await pollPartner(ctx, p.id);
    await pollPartner(ctx, p.id);
    expect(failedFiles(ctx, p.id)).toContainEqual(expect.objectContaining({
      id: "empty.edi", filename: "empty.edi", tries: 3, failures: 3, stage: "reject", error: "Archive folder unavailable.",
    }));
  });

  it("puts a file that kills the check behind the others next time", async () => {
    const { ctx, p } = await setup();
    const box = mailbox([{ name: "killer.edi", bytes: text("one") }, { name: "good.edi", bytes: text("two") }]);
    // The process dies while reading, so nothing after this runs.
    box.transport.get.mockImplementationOnce((id: string) => { box.got.push(id); return never(); });
    void pollPartner(ctx, p.id);
    await vi.waitFor(() => expect(box.got).toEqual(["killer.edi"]));
    await pollPartner(ctx, p.id);
    expect(box.got.slice(1)).toEqual(["good.edi", "killer.edi"]);
  });
});

describe("a mailbox that keeps failing", () => {
  it("is counted from the first failed check until one works", async () => {
    const { ctx, p } = await setup();
    const box = mailbox([]);
    box.transport.list.mockRejectedValueOnce(new Error("Connection reset."));
    await pollPartner(ctx, p.id);
    ctx.at("2026-12-21T15:30:00.000Z");
    vi.mocked(openTransport).mockRejectedValueOnce(new Error("Login refused."));
    await pollPartner(ctx, p.id);
    expect(row(ctx, p).last_error).toBe("Login refused.");
    // Listing works but nothing can be collected: still failing.
    box.files = [{ name: "a.edi", length: 10, fail: true }];
    await pollPartner(ctx, p.id);
    expect(mailboxDown(ctx, p.id)).toEqual({ checks: 3, since: NOW });
    box.files.push({ name: "good.edi", bytes: text("hello") });
    await pollPartner(ctx, p.id);
    expect(mailboxDown(ctx, p.id)).toBeNull();
  });
});

describe("deadlines", () => {
  it.each(["open", "list", "get", "settle"] as const)("gives up on %s after 30 seconds", async (step) => {
    const { ctx, p } = await setup();
    const box = mailbox([{ name: "a.edi", bytes: text("one") }, { name: "b.edi", bytes: text("two") }]);
    if (step === "open") vi.mocked(openTransport).mockImplementation(never);
    else box.transport[step].mockImplementation(never);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let errors: string[] | undefined;
    const running = pollPartner(ctx, p.id).then((result) => (errors = result.errors));
    // Hashing the file is real work, so wait for the call before moving the clock.
    if (step === "settle") while (!box.transport.settle.mock.calls.length) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(29_000);
    expect(errors).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    await running;
    expect(errors).toEqual([expect.stringContaining("did not answer in time")]);
  });

  it("ignores an answer that comes after its deadline", async () => {
    const { ctx, p } = await setup();
    const box = mailbox([{ name: "a.edi", length: 5 }]);
    let answer!: (value: Uint8Array) => void;
    box.transport.get.mockImplementation(() => new Promise<Uint8Array>((resolve) => { answer = resolve; }));
    vi.useFakeTimers();
    const running = pollPartner(ctx, p.id);
    await vi.advanceTimersByTimeAsync(30_000);
    await running;
    answer(text("hello"));
    await vi.advanceTimersByTimeAsync(0);
    expect(listFiles(ctx).items).toEqual([]);
    expect(box.settled).toEqual([]);
  });
});

describe("the schedule", () => {
  it("sets the next check one interval after this one", async () => {
    const { ctx, p } = await setup();
    mailbox([]);
    await pollPartner(ctx, p.id);
    expect(row(ctx, p)).toMatchObject({ next_poll_at: "2026-12-21T15:30:00.000Z", last_polled_at: NOW });
  });

  it("does not undo a pause made during the check", async () => {
    const { ctx, p } = await setup();
    const box = mailbox([]);
    box.transport.list.mockImplementationOnce(async () => { pausePartner(ctx, p.id); return []; });
    await pollPartner(ctx, p.id);
    expect(row(ctx, p)).toMatchObject({ next_poll_at: null, last_polled_at: NOW });
  });

  it("gives the five longest overdue mailboxes first", async () => {
    const ctx = tenant();
    const ids: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const p = await partner(ctx, { name: `Distributor ${i}`, mailbox_id: `BOX${i}` });
      ctx.sql.run("UPDATE partners SET next_poll_at = ? WHERE id = ?", `2026-12-21T1${4 - (i % 5)}:0${i}:00.000Z`, p.id);
      ids.push(p.id);
    }
    expect(duePolls(ctx)).toEqual([4, 3, 2, 1, 6].map((i) => ids[i]));
  });

  it("never polls a partner whose files are moved by hand", async () => {
    const ctx = tenant();
    const p = await partner(ctx, { transport: { kind: "manual" } });
    ctx.sql.run("UPDATE partners SET next_poll_at = ? WHERE id = ?", AT, p.id);
    expect(duePolls(ctx)).toEqual([]);
    await expect(pollPartner(ctx, p.id)).rejects.toMatchObject({ code: "manual_partner" });
    expect(row(ctx, p).next_poll_at).toBeNull();
    expect(openTransport).not.toHaveBeenCalled();
  });
});
