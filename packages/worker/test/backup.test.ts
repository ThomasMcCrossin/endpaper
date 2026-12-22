import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  backupStatus, buildBackup, exportBackup, MAX_BACKUP_BYTES, nextBackup, noteChange, restoreBackup, runScheduledBackup, type SnapshotStore,
} from "../src/backup.ts";
import { listedCount, putItem, putStock } from "../src/catalogue/items.ts";
import { OWNER } from "../src/context.ts";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { deleteSetting, putBytes, raiseCounter, readBytes, readSetting, takeNumbers, writeSetting } from "../src/db/store.ts";
import { getSendHold, releaseSendHold } from "../src/edi/holds.ts";
import { createOrder, deleteOrder, getOrder, reopenRejected, updateOrder } from "../src/edi/orders.ts";
import { cancelOutbound, flushOutbound, freezeOrders, getOutbound, releaseOutbound, resolveUnknown } from "../src/edi/outbound.ts";
import { activatePartner, createPartner, updatePartner } from "../src/edi/partners.ts";
import { AppError } from "../src/errors.ts";
import { receiveCount } from "../src/receiving.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const ISBN = "9780000000019";
const BIG = new Uint8Array(1_500_000).map((_, i) => (i * 31) % 251);

function addItem(ctx: TestTenant, key: string, title: string) {
  ctx.sql.tx(() => {
    putItem(ctx.sql, key, {
      isbn13: key, sku: null, title, contributors: ["Zoë Example"], publisher: null, format: null, product_type: null,
      price_cents: 1800, tax_class: "book", publication_date: null,
    });
    putStock(ctx.sql, { item: key, location: "", on_hand: 3, unit_cost_cents: null });
  });
}
function addStaff(ctx: TestTenant, id: string, email: string, active = 1, key_hash: string | null = null) {
  ctx.sql.run(
    "INSERT INTO staff (id, name, email, role, active, key_hash, created_at, updated_at) VALUES (?, 'Robin Example', ?, 'associate', ?, ?, '2026-12-01', '2026-12-01')",
    id, email, active, key_hash,
  );
}
function addSecrets(ctx: TestTenant) {
  writeSetting(ctx, "owner_key_hash", "owner-hash-secret");
  writeSetting(ctx, "tenant", { tenant_id: ctx.tenant_id, name: "Northern Leaf Books", status: "active" });
  ctx.sql.run("INSERT INTO sessions (token_hash, created_at, expires_at) VALUES ('session-secret', '2026-12-21', '2027-01-01')");
  ctx.sql.run("INSERT INTO credentials (name, iv, ciphertext, updated_at) VALUES ('partner:secret', x'01', x'02', '2026-12-21')");
}

/** A store with something in most places. */
async function store() {
  const ctx = testTenant();
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
    province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
  });
  const made = await createPartner(ctx, { name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: "virtual" } });
  const partner = await activatePartner(ctx, made.id);
  addItem(ctx, ISBN, "A Quiet Harbour — été 📚");
  const order = createOrder(ctx, { partner_id: partner.id, po_number: "PO-1", lines: [{ isbn13: ISBN, qty: 2, unit_price_cents: 2000 }] });
  const [out] = await freezeOrders(ctx, { partner_id: partner.id, order_ids: [order.id] });
  releaseOutbound(ctx, out!.id);
  receiveCount(ctx, { command_id: "count-1", lines: [{ isbn13: ISBN, quantity: 1 }] });
  ctx.sql.run(
    "INSERT INTO sales (command_id, register_id, receipt_number, sold_at, business_date, tax_cents, total_cents, body, received_at) VALUES ('sale-1', 'r1', '1', 'a', 'b', 0, 1800, '{\"note\":\"line\\nbreak\"}', 'c')",
  );
  putBytes(ctx.sql, "file_big", BIG);
  addStaff(ctx, "staff_gone", "gone@example.com", 0, "staff-hash-secret");
  return { ctx, partner, order, out: out! };
}

const textOf = (chunks: Uint8Array[]): string => Buffer.concat(chunks).toString("utf8");
const bytesOf = (text: string): Uint8Array[] => [new TextEncoder().encode(text)];
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
/** An edited file with a checksum that agrees with it. */
function resign(text: string): Uint8Array[] {
  const body = text.slice(0, text.lastIndexOf("\n],\"sha256\"") + 1);
  return bytesOf(`${body}],"sha256":"${sha(body)}"}\n`);
}
const confirm = { confirm: "Endpaper" };
const tableNames = (ctx: TestTenant) => ctx.sql.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' /* every row */").map((row) => row.name);
const batches = (text: string) => (JSON.parse(text) as { tables: [string, string[], unknown[][]][] }).tables;

describe("export", () => {
  it("gives the same bytes twice, with the checksum of everything before the last line", async () => {
    const { ctx } = await store();
    const first = await exportBackup(ctx), second = await exportBackup(ctx);
    const text = textOf(first.chunks);
    expect(textOf(second.chunks)).toBe(text);
    expect(first.filename).toBe("endpaper-backup-2026-12-21.json");
    expect(first.byte_length).toBe(Buffer.byteLength(text));
    const body = text.slice(0, text.lastIndexOf("],\"sha256\""));
    expect(sha(body)).toBe(first.sha256);
    expect(JSON.parse(text)).toMatchObject({ format: "endpaper-backup/1", sha256: first.sha256 });
  });

  it("leaves out secrets and sign-in, and nothing else", async () => {
    const { ctx } = await store();
    addSecrets(ctx);
    writeSetting(ctx, "backup.schedule", { last_error: "backup-state" });
    const text = textOf((await exportBackup(ctx)).chunks);
    for (const secret of ["owner-hash-secret", "staff-hash-secret", "session-secret", "partner:secret", "backup-state", "\"tenant\""])
      expect(text).not.toContain(secret);
    const included = new Set(batches(text).map(([name]) => name));
    const excluded = ["sessions", "credentials", "schema_version", ...["data", "idx", "content", "docsize", "config"].map((s) => `catalogue_search_${s}`)];
    expect(tableNames(ctx).filter((name) => !included.has(name) && !excluded.includes(name) && !name.startsWith("sqlite_"))).toEqual([]);
  });

  it("is the owner's alone", async () => {
    await expect(exportBackup(testTenant({ actor: { ...OWNER, role: "manager" } }))).rejects.toMatchObject({ status: 403 });
    await expect(restoreBackup(testTenant({ actor: null }), [], confirm)).rejects.toMatchObject({ status: 403 });
  });

  it("refuses a store too large for one file", async () => {
    const ctx = testTenant();
    const chunk = new Uint8Array(1_000_000);
    for (let i = 0; i * chunk.length * 4 / 3 <= MAX_BACKUP_BYTES; i += 1) ctx.sql.run("INSERT INTO blob_chunks (owner_id, seq, bytes) VALUES ('big', ?, ?)", i, chunk);
    await expect(exportBackup(ctx)).rejects.toMatchObject({ status: 413, code: "backup_too_large" });
  });
});

describe("restore", () => {
  it("round trips into another store, holding all sending", async () => {
    const { ctx, partner, order, out } = await store();
    const backup = await exportBackup(ctx);
    const other = testTenant();
    // Chunks cut anywhere must read the same.
    const whole = Buffer.concat(backup.chunks);
    const pieces = Array.from({ length: Math.ceil(whole.length / 70_001) }, (_, i) => new Uint8Array(whole.subarray(i * 70_001, (i + 1) * 70_001)));
    const result = await restoreBackup(other, pieces, confirm);
    expect(result).toMatchObject({ sha256: backup.sha256, hold: { reason: "restore", note: `Restored from a backup (${backup.sha256.slice(0, 12)}).` } });
    expect(getOrder(other, order.id)).toEqual(getOrder(ctx, order.id));
    expect(Buffer.from(readBytes(other.sql, "file_big")).equals(BIG)).toBe(true);
    expect(listedCount(other.sql)).toBe(1);
    expect(other.sql.all("SELECT rowid FROM catalogue_search WHERE catalogue_search MATCH 'zoe AND harbour'")).toHaveLength(1);
    expect(other.sql.all("SELECT * FROM receipts WHERE id > '' ORDER BY id")).toHaveLength(1);
    expect(other.sql.get("SELECT total_cents, actor_id FROM sales WHERE command_id = 'sale-1'")).toEqual({ total_cents: 1800, actor_id: null });

    expect(await flushOutbound(other)).toMatchObject({ sent: 0 });
    expect(getOutbound(other, out.id).status).toBe("queued");

    deleteSetting(other.sql, "send_hold");
    // People from the file come back inactive, and this one already was.
    expect((await exportBackup(other)).sha256).toBe(backup.sha256);

    await restoreBackup(other, backup.chunks, { confirm: "Northern Leaf Books" });
    releaseSendHold(other, { last_control_numbers: { [partner.id]: 0 } });
    expect(await flushOutbound(other)).toMatchObject({ sent: 1 });
  });

  it("changes nothing for a damaged, foreign, newer or unconfirmed file", async () => {
    const { ctx } = await store();
    const text = textOf((await exportBackup(ctx)).chunks);
    const other = testTenant();
    addItem(other, ISBN, "Kept Title");
    const before = (await exportBackup(other)).sha256;
    const bad: [Uint8Array[], string][] = [
      [bytesOf(text.slice(0, -100)), "bad_backup"],
      [bytesOf(text.replace("PO-1", "PO-2")), "bad_backup"],
      [bytesOf("{\"hello\":1}\n"), "bad_backup"],
      [resign(text.replace("endpaper-backup/1", "another-backup/1")), "bad_backup"],
      [resign(text.replace(/"schema_version":\d+/, "\"schema_version\":99")), "backup_too_new"],
      [resign(text.replace("[\"sales\",", "[\"mystery\",")), "bad_backup"],
      [resign(text.replace("\"register_id\"", "\"mystery\"")), "bad_backup"],
      [resign(text.replace("[\"sales\",", "[\"sessions\",")), "bad_backup"],
    ];
    for (const [chunks, code] of bad) await expect(restoreBackup(other, chunks, confirm)).rejects.toMatchObject({ status: 422, code });
    await expect(restoreBackup(other, bytesOf(text), { confirm: "endpaper" })).rejects.toMatchObject({ status: 422, fields: { confirm: expect.any(String) } });
    expect((await exportBackup(other)).sha256).toBe(before);
    expect(getSendHold(other)).toBeNull();
  });

  it("restores an older version and migrates it", async () => {
    const { ctx, order } = await store();
    const parsed = batches(textOf((await exportBackup(ctx)).chunks)).filter(([name]) => !["staff", "journal_filings", "journal_notices", "order_commands"].includes(name)).map(([name, columns, rows]) => {
      const keep = columns.map((column) => !/^(actor_id|actor_name|flag|voided_.*)$/.test(column));
      return JSON.stringify([name, columns.filter((_, i) => keep[i]), rows.map((row) => row.filter((_, i) => keep[i]))]);
    });
    const other = testTenant();
    await restoreBackup(other, resign(`{"format":"endpaper-backup/1","schema_version":3,"tables":[\n${parsed.join(",\n")}\n],"sha256":""}\n`), { confirm: "Endpaper from this store" });
    expect(getOrder(other, order.id)).toMatchObject({ po_number: "PO-1", actor_id: null });
    expect(other.sql.get("SELECT version FROM schema_version WHERE id = 1")).toEqual({ version: MIGRATIONS.length });
  });

  it("keeps sign-in, taken-away access and numbers partners have seen", async () => {
    const source = testTenant();
    addStaff(source, "staff_a", "a@example.com", 1, "old-key");
    addStaff(source, "staff_b", "b@example.com", 1);
    addStaff(source, "staff_c", "c@example.com", 1);
    raiseCounter(source.sql, "isa13:p1", 5);
    raiseCounter(source.sql, "gs06:p1", 90);
    addItem(source, ISBN, "One");
    const backup = await exportBackup(source);

    const other = testTenant();
    addSecrets(other);
    writeSetting(other, "backup.schedule", { next_at: "2027-01-01" });
    addStaff(other, "staff_a", "a@example.com", 0);
    addStaff(other, "staff_new", "B@example.com", 1, "new-key");
    raiseCounter(other.sql, "isa13:p1", 40);
    raiseCounter(other.sql, "gs06:p1", 2);
    takeNumbers(other.sql, "restores_settled", 3);
    addItem(other, ISBN, "One");
    addItem(other, "9780000000026", "Two");
    await restoreBackup(other, backup.chunks, { confirm: "Northern Leaf Books" });

    expect(other.sql.all("SELECT id, active, key_hash FROM staff ORDER BY id")).toEqual([
      { id: "staff_a", active: 0, key_hash: null },
      { id: "staff_c", active: 0, key_hash: null },
      { id: "staff_new", active: 1, key_hash: "new-key" },
    ]);
    expect(other.sql.all("SELECT token_hash FROM sessions /* every row */")).toEqual([{ token_hash: "session-secret" }]);
    expect(other.sql.all("SELECT name FROM credentials")).toEqual([{ name: "partner:secret" }]);
    expect(readSetting(other.sql, "owner_key_hash")).toBe("owner-hash-secret");
    expect(readSetting(other.sql, "backup.schedule")).toEqual({ next_at: "2027-01-01" });
    expect(other.sql.all("SELECT name, value FROM counters ORDER BY name")).toEqual([
      { name: "catalogue:listed", value: 1 }, { name: "gs06:p1", value: 90 }, { name: "isa13:p1", value: 40 }, { name: "restores_settled", value: 3 },
    ]);
  });

  it("keeps days filed since the backup, and secrets only for the server they were given for", async () => {
    const { ctx } = await store();
    const sftp = (host: string) => JSON.stringify({ kind: "sftp", host, port: 22, username: "northernleaf", known_host_fingerprint: "SHA256:synthetic", folders: { inbound: "/out" } });
    const setup = (host: string, email: string, url: string) => {
      ctx.sql.run("UPDATE partners SET transport = ?", sftp(host));
      writeSetting(ctx, "setup.providers", { email: { kind: email }, payments: { kind: "stripe" } });
      writeSetting(ctx, "books.webhook", { url });
    };
    const file = (revision: number, body: string) => ctx.sql.run(
      "INSERT INTO journal_filings (business_date, revision, command_id, batch_id, payload_sha256, reason, filed_at, body) VALUES ('2026-12-20', ?, ?, 'b', 'p', 'Day done', 'x', ?)", revision, `file-${revision}`, body,
    );
    const { id } = ctx.sql.get<{ id: string }>("SELECT id FROM partners")!;
    const names = [`partner:${id}`, "provider:email", "provider:payments", "books.webhook"];
    const saveSecrets = () => { for (const name of names) ctx.sql.run("INSERT OR REPLACE INTO credentials (name, iv, ciphertext, updated_at) VALUES (?, x'01', x'02', 'x')", name); };
    const saved = () => ctx.sql.all<{ name: string }>("SELECT name FROM credentials").map((row) => row.name).sort();

    setup("old.example.test", "postmark", "https://old.example.test/hook");
    file(1, "first");
    const backup = await buildBackup(ctx);
    saveSecrets();
    file(2, "second");
    ctx.sql.run("INSERT INTO journal_notices (business_date, revision, status, at) VALUES ('2026-12-20', 2, 'sent', 'x')");
    await restoreBackup(ctx, backup.chunks, { confirm: "Northern Leaf Books" });
    expect(saved()).toEqual([...names].sort());
    expect(ctx.sql.all("SELECT revision, body FROM journal_filings /* every row */")).toEqual([{ revision: 1, body: "first" }, { revision: 2, body: "second" }]);
    expect(ctx.sql.all("SELECT revision, status FROM journal_notices /* every row */")).toEqual([{ revision: 2, status: "sent" }]);
    expect(() => ctx.sql.run("UPDATE journal_filings SET body = 'x' WHERE business_date = '2026-12-20' AND revision = 1")).toThrow("never changes");

    setup("new.example.test", "resend", "https://new.example.test/hook");
    await restoreBackup(ctx, backup.chunks, { confirm: "Northern Leaf Books" });
    expect(saved()).toEqual(["provider:payments"]);
  });

  it("waits for work in progress, but not for an abandoned send", async () => {
    const { ctx, out } = await store();
    const backup = await exportBackup(ctx);
    const input = { confirm: "Northern Leaf Books" };
    ctx.running.add("import");
    await expect(restoreBackup(ctx, backup.chunks, input)).rejects.toMatchObject({ status: 409, code: "restore_busy" });
    ctx.running.clear();
    ctx.sql.run("UPDATE outbound SET status = 'sending', next_attempt_at = ? WHERE id = ?", ctx.now().toISOString(), out.id);
    await expect(restoreBackup(ctx, backup.chunks, input)).rejects.toMatchObject({ code: "restore_busy" });
    ctx.at("2026-12-21T15:06:00.000Z");
    await expect(restoreBackup(ctx, backup.chunks, input)).resolves.toMatchObject({ sha256: backup.sha256 });
  });

  it("waits for a send that is still running, however long it has taken", async () => {
    const { ctx, out } = await store();
    const { chunks } = await buildBackup(ctx);
    const sending = flushOutbound(ctx);
    ctx.at("2026-12-21T15:06:00.000Z");
    await expect(restoreBackup(ctx, chunks, { confirm: "Northern Leaf Books" })).rejects.toMatchObject({ code: "restore_busy" });
    await sending;
    expect(getOutbound(ctx, out.id).status).toBe("sent");
    await restoreBackup(ctx, chunks, { confirm: "Northern Leaf Books" });
    expect(getOutbound(ctx, out.id).status).toBe("queued");
  });

  describe("orders prepared since the backup", () => {
    const lines = [{ isbn13: ISBN, qty: 1, unit_price_cents: 2000 }];
    async function setUp() {
      const made = await store(), { ctx, partner } = made;
      await flushOutbound(ctx);
      const order = (partner_id = partner.id) => createOrder(ctx, { partner_id, lines });
      const freeze = async (ids: string[], partner_id = partner.id) => (await freezeOrders(ctx, { partner_id, order_ids: ids }))[0]!;
      const send = async (ids: string[], partner_id = partner.id) => { const out = await freeze(ids, partner_id); releaseOutbound(ctx, out.id); await flushOutbound(ctx); return out; };
      const restore = async (chunks: Uint8Array[], numbers: Record<string, number> = {}) => {
        await restoreBackup(ctx, chunks, { confirm: "Northern Leaf Books" });
        releaseSendHold(ctx, { last_control_numbers: { [partner.id]: 99, ...numbers } });
      };
      return { ...made, order, freeze, send, restore };
    }

    it("brings back as sent what went out, as it was sent", async () => {
      const { ctx, order, freeze, send, restore } = await setUp();
      const [draft, again] = [order(), order()];
      const first = await freeze([again.id]);
      const { chunks } = await buildBackup(ctx);
      updateOrder(ctx, draft.id, { lines: [{ ...lines[0], qty: 7 }] });
      await send([draft.id]);
      cancelOutbound(ctx, first.id);
      await send([again.id]);
      // The second restore starts from orders that have already lost their file.
      for (let i = 0; i < 2; i += 1) {
        await restore(chunks);
        expect(getOrder(ctx, draft.id)).toMatchObject({ status: "sent", outbound_id: null, lines: [{ ordered: 7 }] });
        expect(getOrder(ctx, again.id)).toMatchObject({ status: "sent", outbound_id: null });
        expect(getOutbound(ctx, first.id).status).toBe("cancelled");
        for (const { id } of [draft, again]) await expect(freeze([id])).rejects.toMatchObject({ code: "order_not_draft" });
      }
    });

    it("asks before an order goes that was prepared, or sent to a supplier the backup lacks", async () => {
      const { ctx, order, freeze, send, restore } = await setUp();
      const [waiting, moved] = [order(), order()];
      const { chunks } = await buildBackup(ctx);
      await freeze([waiting.id]);
      const made = await createPartner(ctx, { name: "Birch Book Distribution", san: "3000001", environment: "sandbox", transport: { kind: "virtual" } });
      await activatePartner(ctx, made.id);
      updateOrder(ctx, moved.id, { partner_id: made.id });
      await send([moved.id], made.id);
      for (let i = 0; i < 2; i += 1) {
        await restore(chunks);
        await expect(freeze([waiting.id])).rejects.toMatchObject({ code: "prepared_before_restore" });
        await expect(freeze([moved.id])).rejects.toThrow(`for Birch Book Distribution as PO ${moved.po_number}`);
      }
      updateOrder(ctx, waiting.id, { po_number: "PO-50" });
      expect((await freeze([waiting.id])).references).toEqual(["PO-50"]);
    });

    it("asks before an order goes whose number the backup gives to another", async () => {
      const { ctx, order, freeze, send, restore } = await setUp();
      const [a, b] = [order(), order()];
      const { chunks } = await buildBackup(ctx);
      deleteOrder(ctx, b.id);
      updateOrder(ctx, a.id, { po_number: b.po_number });
      await send([a.id]);
      await restore(chunks);
      expect([getOrder(ctx, a.id).po_number, getOrder(ctx, b.id).po_number]).toEqual([a.po_number, b.po_number]);
      await expect(freeze([a.id])).rejects.toThrow(`as PO ${b.po_number}`);
    });

    it("brings back as sent orders that took each other's numbers", async () => {
      const { ctx, order, send, restore } = await setUp();
      const [a, b, c, d] = [order(), order(), order(), order()];
      const { chunks } = await buildBackup(ctx);
      const renumber = (id: string, po_number: string) => updateOrder(ctx, id, { po_number });
      renumber(b.id, "PO-90"); renumber(a.id, b.po_number); // a chain
      renumber(c.id, "PO-91"); renumber(d.id, c.po_number); renumber(c.id, d.po_number); // a swap
      for (const { id } of [a, b, c, d]) await send([id]);
      await restore(chunks);
      expect([a, b, c, d].map(({ id }) => { const now = getOrder(ctx, id); return [now.status, now.po_number]; }))
        .toEqual([["sent", b.po_number], ["sent", "PO-90"], ["sent", d.po_number], ["sent", c.po_number]]);
    });

    it("still asks after going through an older backup, whatever number the order had there", async () => {
      const { ctx, order, freeze, send, restore } = await setUp();
      const { chunks: before } = await buildBackup(ctx);
      const [late, renamed] = [order(), order()];
      const { chunks: first } = await buildBackup(ctx);
      updateOrder(ctx, renamed.id, { po_number: "PO-100" });
      const { chunks: second } = await buildBackup(ctx);
      await send([late.id]);
      await freeze([renamed.id]);
      for (const chunks of [before, second, first]) await restore(chunks);
      expect(getOrder(ctx, renamed.id).po_number).toBe(renamed.po_number);
      await expect(freeze([renamed.id])).rejects.toThrow("as PO PO-100");
      await expect(freeze([late.id])).rejects.toMatchObject({ code: "prepared_before_restore" });
    });

    it("leaves a file alone when only one of its orders went again", async () => {
      const { ctx, partner, order, freeze, send, restore } = await setUp();
      await updatePartner(ctx, partner.id, { supports_multi_st: true });
      const [x, y] = [order(), order()];
      const both = await freeze([x.id, y.id]);
      const { chunks } = await buildBackup(ctx);
      releaseOutbound(ctx, both.id);
      await flushOutbound(ctx);
      ctx.sql.run("UPDATE orders SET status = 'rejected' WHERE id = ?", x.id);
      reopenRejected(ctx, x.id);
      await send([x.id]);
      await restore(chunks);
      expect(getOutbound(ctx, both.id).status).toBe("unknown");
      for (const { id } of [x, y]) await expect(freeze([id])).rejects.toMatchObject({ code: "order_not_draft" });
      // The supplier's first refusal may be loaded again.
      ctx.sql.run("UPDATE orders SET status = 'rejected' WHERE id = ?", x.id);
      reopenRejected(ctx, x.id);
      await expect(freeze([x.id])).rejects.toMatchObject({ code: "prepared_before_restore" });
    });

    it("does not let a rejected order be sent a third time", async () => {
      const { ctx, order, freeze, send, restore } = await setUp();
      const { id } = order();
      await send([id]);
      ctx.sql.run("UPDATE orders SET status = 'rejected' WHERE id = ?", id);
      const { chunks } = await buildBackup(ctx);
      reopenRejected(ctx, id);
      await send([id]);
      await restore(chunks);
      expect(getOrder(ctx, id).status).toBe("sent");
      await expect(freeze([id])).rejects.toMatchObject({ code: "order_not_draft" });
    });
  });

  it("goes on from the backup's last PO number in a new store", async () => {
    const { ctx, partner } = await store();
    const lines = [{ isbn13: ISBN, qty: 1, unit_price_cents: 2000 }];
    createOrder(ctx, { partner_id: partner.id, po_number: "PO-2500", lines });
    const { chunks } = await buildBackup(ctx);
    const fresh = testTenant();
    writeSetting(fresh, "orders.last_po_number", "PO-1001");
    await restoreBackup(fresh, chunks, confirm);
    expect(createOrder(fresh, { partner_id: partner.id, lines }).po_number).toBe("PO-2501");
  });

  it("still asks about what a supplier may have after the same backup is restored again", async () => {
    const { ctx, partner } = await store();
    const order = createOrder(ctx, { partner_id: partner.id, lines: [{ isbn13: ISBN, qty: 1, unit_price_cents: 2000 }] });
    const { chunks } = await buildBackup(ctx);
    const fresh = testTenant();
    const send = (more: object = {}) => freezeOrders(fresh, { partner_id: partner.id, order_ids: [order.id], ...more });
    for (const input of [confirm, { confirm: "Northern Leaf Books" }]) {
      await restoreBackup(fresh, chunks, input);
      releaseSendHold(fresh, { last_control_numbers: { [partner.id]: 9 } });
      await expect(send()).rejects.toMatchObject({ code: "may_have_been_sent" });
    }
    expect(await send({ confirm_not_received: true })).toHaveLength(1);
  });

  it("does not let a file be cancelled before the supplier's last number is known", async () => {
    const { ctx, partner } = await store();
    const order = createOrder(ctx, { partner_id: partner.id, lines: [{ isbn13: ISBN, qty: 1, unit_price_cents: 2000 }] });
    const [file] = await freezeOrders(ctx, { partner_id: partner.id, order_ids: [order.id] });
    const { chunks } = await buildBackup(ctx);
    releaseOutbound(ctx, file!.id);
    await flushOutbound(ctx);
    await restoreBackup(ctx, chunks, { confirm: "Northern Leaf Books" });
    // It went out after the backup, which still shows it waiting.
    expect(getOutbound(ctx, file!.id).status).toBe("frozen");
    expect(() => cancelOutbound(ctx, file!.id, { confirm_not_received: true })).toThrow(expect.objectContaining({ code: "restore_hold" }));
    releaseSendHold(ctx, { last_control_numbers: { [partner.id]: file!.isa13 } });
    expect(getOutbound(ctx, file!.id).status).toBe("unknown");
  });

  it("waits for an earlier try of a file that is being sent again", async () => {
    const { ctx, out } = await store();
    const { chunks } = await buildBackup(ctx);
    const slow = flushOutbound(ctx);
    ctx.at("2026-12-21T15:06:00.000Z");
    const [first] = ctx.running;
    await flushOutbound(ctx);
    expect(getOutbound(ctx, out.id).status).toBe("unknown");
    resolveUnknown(ctx, out.id, "resend");
    const again = flushOutbound(ctx);
    expect([...ctx.running]).toHaveLength(2);
    expect(ctx.running.has(first!)).toBe(true);
    await expect(restoreBackup(ctx, chunks, { confirm: "Northern Leaf Books" })).rejects.toMatchObject({ code: "restore_busy" });
    await Promise.all([slow, again]);
    expect(ctx.running.size).toBe(0);
  });

  it("never offers a PO number used since the backup", async () => {
    const { ctx, partner } = await store();
    const { chunks } = await buildBackup(ctx);
    const lines = [{ isbn13: ISBN, qty: 1, unit_price_cents: 2000 }];
    const next = () => createOrder(ctx, { partner_id: partner.id, lines }).po_number;
    expect([next(), next()]).toEqual(["PO-2", "PO-3"]);
    createOrder(ctx, { partner_id: partner.id, po_number: "PO-5", lines });
    createOrder(ctx, { partner_id: partner.id, po_number: "PO-3A4", lines });
    createOrder(ctx, { partner_id: partner.id, po_number: "PO-4", lines });
    await restoreBackup(ctx, chunks, { confirm: "Northern Leaf Books" });
    expect(next()).toBe("PO-6");
  });

  it("rolls everything back when it fails part way", async () => {
    const { ctx } = await store();
    const backup = await exportBackup(ctx);
    const other = testTenant();
    addSecrets(other);
    addItem(other, "9780000000026", "Kept Title");
    const before = (await exportBackup(other)).sha256;
    const run = other.sql.run.bind(other.sql);
    other.sql.run = (query, ...bindings) => {
      if (query.startsWith("INSERT INTO \"sessions\"")) throw new Error("disk full");
      run(query, ...bindings);
    };
    await expect(restoreBackup(other, backup.chunks, { confirm: "Northern Leaf Books" })).rejects.toThrow("disk full");
    other.sql.run = run;
    expect((await exportBackup(other)).sha256).toBe(before);
    expect(other.sql.all("SELECT token_hash FROM sessions /* every row */")).toHaveLength(1);
  });
});

describe("whose backup it is", () => {
  const NAME = "Endpaper";
  const plain = { confirm: NAME }, mine = { confirm: `${NAME} from this store` }, another = { confirm: `${NAME} from another store` };
  const tenant = (tenant_id: string): TestTenant => ({ ...testTenant(), tenant_id });
  const file = (ctx: TestTenant, business_date: string) => {
    ctx.sql.run(
      "INSERT INTO journal_filings (business_date, revision, command_id, batch_id, payload_sha256, reason, filed_at, body) VALUES (?, 1, ?, 'b', 'p', 'Day done', 'x', ?)",
      business_date, `file-${ctx.tenant_id}-${business_date}`, ctx.tenant_id,
    );
    ctx.sql.run("INSERT INTO journal_notices (business_date, revision, status, at) VALUES (?, 1, 'sent', 'x')", business_date);
  };
  const filed = (ctx: TestTenant) => ctx.sql.all<{ business_date: string; body: string }>("SELECT business_date, body FROM journal_filings /* every row */")
    .map((row) => `${row.body} ${row.business_date}`).sort();
  const noticed = (ctx: TestTenant) => ctx.sql.all<{ business_date: string }>("SELECT business_date FROM journal_notices /* every row */")
    .map((row) => row.business_date).sort();
  const hashOf = async (ctx: TestTenant) => (await exportBackup(ctx)).sha256;
  const headerOf = async (ctx: TestTenant) => textOf((await exportBackup(ctx)).chunks).split("\n")[0];
  const header = (id: string) => `{"format":"endpaper-backup/1","store_id":"${id}","schema_version":${MIGRATIONS.length},"tables":[`;
  /** The same file as one made before stores had an id. */
  const unmarked = (chunks: Uint8Array[]) => resign(textOf(chunks).replace(/"store_id":"[^"]*",/, ""));

  async function two() {
    const a = tenant("tenant_a"), b = tenant("tenant_b");
    file(a, "2026-12-01");
    const ofA = (await exportBackup(a)).chunks;
    file(b, "2026-12-02");
    return { a, b, ofA, ofB: (await exportBackup(b)).chunks };
  }

  it("says in its first line which store made it", async () => {
    expect(await headerOf(tenant("tenant_a"))).toBe(header("tenant_a"));
    const longest = `t_${"a".repeat(78)}`;
    const from = tenant(longest), into = tenant("tenant_b");
    await restoreBackup(into, (await exportBackup(from)).chunks, another);
    expect(await headerOf(into)).toBe(header(longest));
  });

  it("takes another store's file only when told so, and keeps no journal filed here", async () => {
    const { a, ofA, ofB } = await two();
    const before = await hashOf(a);
    for (const input of [plain, mine])
      await expect(restoreBackup(a, ofB, input)).rejects.toMatchObject({
        status: 409, code: "other_store",
        message: `Nothing was restored, because this backup was made by another store. Restoring it replaces everything here, and the journals filed here are not kept. To go ahead, choose the file again and type exactly: ${NAME} from another store`,
        fields: { confirm: expect.stringContaining(`${NAME} from another store`) },
      });
    expect(await hashOf(a)).toBe(before);
    expect(getSendHold(a)).toBeNull();

    await restoreBackup(a, ofB, another);
    expect(filed(a)).toEqual(["tenant_b 2026-12-02"]);
    expect(noticed(a)).toEqual(["2026-12-02"]);
    expect(await headerOf(a)).toBe(header("tenant_b"));

    // What is here now is B's, so A's own file is the one from elsewhere.
    await expect(restoreBackup(a, ofA, plain)).rejects.toMatchObject({ status: 409, code: "other_store" });
    await restoreBackup(a, ofA, another);
    expect(filed(a)).toEqual(["tenant_a 2026-12-01"]);
    expect(noticed(a)).toEqual(["2026-12-01"]);
    expect(await headerOf(a)).toBe(header("tenant_a"));
  });

  it("asks only for the name for this store's own file", async () => {
    const { a, ofA } = await two();
    for (const input of [another, mine]) await expect(restoreBackup(a, ofA, input)).rejects.toMatchObject({
      status: 422, code: "invalid", fields: { confirm: `Type the store's name, ${NAME}, to confirm.` },
    });
    await restoreBackup(a, ofA, plain);
    expect(filed(a)).toEqual(["tenant_a 2026-12-01"]);
  });

  it("goes on as the same records after a move to a new store", async () => {
    const old = tenant("tenant_o"), moved = tenant("tenant_n");
    file(old, "2026-12-01");
    const { chunks } = await buildBackup(old);
    await restoreBackup(moved, chunks, another);
    file(moved, "2026-12-03");
    await restoreBackup(moved, chunks, plain);
    expect(filed(moved)).toEqual(["tenant_n 2026-12-03", "tenant_o 2026-12-01"]);
    expect(noticed(moved)).toEqual(["2026-12-01", "2026-12-03"]);
  });

  it("asks where a file with no store id is from", async () => {
    const { a, ofB } = await two();
    const old = unmarked(ofB);
    const before = await hashOf(a);
    await expect(restoreBackup(a, old, plain)).rejects.toMatchObject({
      status: 409, code: "store_unknown",
      message: `Nothing was restored, because this backup does not say which store it is from. Choose the file again. If it is this store's own backup, the journals filed here are kept: type exactly: ${NAME} from this store. If it is from another store, restoring it replaces everything here and the journals filed here are not kept: type exactly: ${NAME} from another store`,
    });
    expect(await hashOf(a)).toBe(before);
  });

  it("keeps the journals and the id for a file with no id said to be this store's", async () => {
    const { a, ofA } = await two();
    file(a, "2026-12-04");
    await restoreBackup(a, unmarked(ofA), mine);
    expect(filed(a)).toEqual(["tenant_a 2026-12-01", "tenant_a 2026-12-04"]);
    expect(await headerOf(a)).toBe(header("tenant_a"));
  });

  it("drops the journals for a file with no id said to be another store's, and marks what came in", async () => {
    const { a, ofA, ofB } = await two();
    const old = unmarked(ofB);
    const { sha256 } = await restoreBackup(a, old, another);
    expect(filed(a)).toEqual(["tenant_b 2026-12-02"]);
    expect(noticed(a)).toEqual(["2026-12-02"]);
    expect(await headerOf(a)).toBe(header(`file.${sha256}`));
    await expect(restoreBackup(a, ofA, plain)).rejects.toMatchObject({ code: "other_store" });
    // Its own copy from now on is known as such.
    await restoreBackup(a, (await exportBackup(a)).chunks, plain);
    expect(filed(a)).toEqual(["tenant_b 2026-12-02"]);
  });

  it("refuses a store id that no file of ours has", async () => {
    const { a, ofA } = await two();
    const text = textOf(ofA);
    for (const id of ["", "a b", "a\\\"b", "x".repeat(81)])
      await expect(restoreBackup(a, resign(text.replace("\"store_id\":\"tenant_a\"", () => `"store_id":"${id}"`)), another))
        .rejects.toMatchObject({ status: 422, code: "bad_backup" });
  });
});

describe("scheduled copies", () => {
  const at = "2026-12-21T15:00:00.000Z";

  it("takes one a day, only after a change", async () => {
    const ctx = testTenant();
    const taken: string[] = [];
    const keep: SnapshotStore = async (snapshot) => { taken.push(snapshot.sha256); };
    await runScheduledBackup(ctx, keep);
    expect(taken).toEqual([]);
    noteChange(ctx);
    expect(nextBackup(ctx)).toBe(at);
    await runScheduledBackup(ctx, keep);
    expect(backupStatus(ctx, true)).toEqual({ scheduled: true, last_at: at, last_sha256: taken[0], last_error: null, next_at: null });
    expect(taken[0]).toBe((await buildBackup(ctx)).sha256);
    ctx.at("2026-12-21T18:00:00.000Z");
    noteChange(ctx);
    expect(nextBackup(ctx)).toBe("2026-12-22T15:00:00.000Z");
    await runScheduledBackup(ctx, keep);
    expect(taken).toHaveLength(1);
  });

  it("records a failure and tries again in an hour", async () => {
    const ctx = testTenant();
    noteChange(ctx);
    await runScheduledBackup(ctx, async () => { throw new Error("x".repeat(500)); });
    expect(backupStatus(ctx, true)).toMatchObject({ last_at: null, last_error: "x".repeat(400), next_at: "2026-12-21T16:00:00.000Z" });
    ctx.at("2026-12-21T16:00:00.000Z");
    await runScheduledBackup(ctx, async () => undefined);
    expect(backupStatus(ctx, true)).toMatchObject({ last_at: "2026-12-21T16:00:00.000Z", last_error: null, next_at: null });
  });

  it("does not keep reading a store that is too large", async () => {
    const ctx = testTenant();
    noteChange(ctx);
    const tooLarge = async () => { throw new AppError(413, "backup_too_large", "Too large."); };
    await runScheduledBackup(ctx, tooLarge);
    expect(backupStatus(ctx, true)).toMatchObject({ last_error: "Too large.", next_at: null });
    noteChange(ctx);
    expect(nextBackup(ctx)).toBe("2026-12-22T15:00:00.000Z");
    ctx.at("2026-12-22T15:00:00.000Z");
    await runScheduledBackup(ctx, async () => undefined);
    noteChange(ctx);
    expect(backupStatus(ctx, true)).toMatchObject({ last_error: null, last_at: "2026-12-22T15:00:00.000Z", next_at: "2026-12-23T15:00:00.000Z" });
  });

  it("does not lose a change made while the copy is being stored", async () => {
    const ctx = testTenant();
    noteChange(ctx);
    await runScheduledBackup(ctx, async () => noteChange(ctx));
    expect(nextBackup(ctx)).toBe("2026-12-22T15:00:00.000Z");
  });
});
