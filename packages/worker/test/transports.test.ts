import { NotSentError, render997, type SftpConnect, type SftpEntry } from "@endpaper/edi";
import { describe, expect, it } from "vitest";
import { readBytes, readSetting, writeSetting } from "../src/db/store.ts";
import { createOrder } from "../src/edi/orders.ts";
import { freezeOrders } from "../src/edi/outbound.ts";
import { activatePartner, createPartner } from "../src/edi/partners.ts";
import { openTransport } from "../src/edi/transports.ts";
import { createVault } from "../src/vault.ts";
import { testTenant } from "./support/tenant.ts";

const STORE = {
  store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
  province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
};
const FINGERPRINT = `SHA256:${"A".repeat(43)}`;
const SFTP = {
  kind: "sftp", host: "sftp.example.com", username: "northern", known_host_fingerprint: FINGERPRINT,
  folders: { inbound: "/in", outbound: "/out", archive: "/archive" },
};
const PAYLOAD = render997(
  { sender_id: "S1000012", receiver_id: "S2000024", isa13: 1, gs06: 1, usage: "T", date: "20261222", time: "1500", st02: "0001" },
  { group_code: "PR", group_control: "1", result: "A", counts: { included: 1, received: 1, accepted: 1 } },
);

async function setup(transport: object, entries: SftpEntry[] = []) {
  const files = new Set<string>();
  const connect: SftpConnect = async (connection) => {
    connection.verifyHost(FINGERPRINT);
    return {
      list: async () => entries,
      read: async () => new Uint8Array(),
      exists: async (path) => files.has(path),
      write: async (path) => void files.add(path),
      rename: async (from, to) => { files.delete(from); files.add(to); },
      close: async () => undefined,
    };
  };
  const ctx = testTenant({ vault: await createVault(btoa("k".repeat(32)), "tenant_test"), sftp: () => connect });
  writeSetting(ctx, "setup.profile", STORE);
  const partner = await createPartner(ctx, {
    name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport,
    ...("host" in transport ? { credential: "hunter2" } : {}),
  });
  activatePartner(ctx, partner.id);
  return { ctx, files, partnerId: partner.id, mailbox: await openTransport(ctx, partner) };
}

describe("partner transports", () => {
  it("passes the skipped-file callback to the SFTP mailbox", async () => {
    const { mailbox } = await setup(SFTP, [{ filename: "facture_décembre.edi", byte_length: 1, modified_at: "2026-12-22T10:00:00Z", type: "file" }]);
    const skipped: string[] = [];
    expect(await mailbox.list((name) => skipped.push(name))).toEqual([]);
    expect(skipped).toEqual(["facture_décembre.edi"]);
  });

  it("passes mayGo to the SFTP mailbox, so a stopped send leaves nothing to see", async () => {
    const { mailbox, files } = await setup(SFTP);
    let asked = 0;
    await expect(mailbox.put({ filename: "ack.edi", payload: PAYLOAD, mayGo: () => ++asked === 1 })).rejects.toThrow(NotSentError);
    expect(asked).toBe(2);
    expect([...files].filter((path) => !path.endsWith(".partial"))).toEqual([]);
  });

  it("stores no practice reply when mayGo says no", async () => {
    const { ctx, mailbox, partnerId } = await setup({ kind: "virtual" });
    const { id } = createOrder(ctx, {
      partner_id: partnerId, po_number: "PO-1", lines: [{ isbn13: "9780000000002", description: "The Quiet Harbour", qty: 3, unit_price_cents: 2495 }],
    });
    const order = readBytes(ctx.sql, (await freezeOrders(ctx, { partner_id: partnerId, order_ids: [id] }))[0]!.file_id);
    const stored = async () => (await mailbox.list()).length;
    const error = await mailbox.put({ filename: "po.edi", payload: order, mayGo: () => false }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotSentError);
    expect((error as Error).message).toBe("The send was stopped before the partner could see the file.");
    expect(await stored()).toBe(0);
    // What mayGo records while saying no is kept, not undone with the replies.
    await mailbox.put({ filename: "po.edi", payload: order, mayGo: () => { writeSetting(ctx, "test.stopped", true); return false; } }).catch(() => undefined);
    expect(readSetting(ctx.sql, "test.stopped")).toBe(true);
    // The same file goes through once it may, so the refusal above was mayGo's alone.
    await mailbox.put({ filename: "po.edi", payload: order, mayGo: () => true });
    expect(await stored()).toBeGreaterThan(0);
  });
});
