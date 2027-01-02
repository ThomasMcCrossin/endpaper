import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  backupAttention, backupStatus, exportBackup, getStoredBackup, listStoredBackups, MAX_BACKUP_BYTES,
  nextBackup, noteChange, restoreBackup, restoreStoredBackup, runScheduledBackup,
} from "../src/backup.ts";
import { r2BackupArchive, selectExpiredBackups } from "../src/backup-storage.ts";
import { dropBackupWork, WorkFile } from "../src/backup-work.ts";
import { putItem, putStock } from "../src/catalogue/items.ts";
import { OWNER } from "../src/context.ts";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { deleteSetting, putBytes, raiseCounter, readSetting, takeNumbers, writeSetting } from "../src/db/store.ts";
import { closeOrderShort } from "../src/edi/close-short.ts";
import { AppError } from "../src/errors.ts";
import { getSendHold, releaseSendHold } from "../src/edi/holds.ts";
import { createOrder, getOrder, reopenRejected, updateOrder } from "../src/edi/orders.ts";
import { cancelOutbound, flushOutbound, freezeOrders, getOutbound, releaseOutbound } from "../src/edi/outbound.ts";
import { activatePartner, createPartner } from "../src/edi/partners.ts";
import { createCustomer } from "../src/pos/customers.ts";
import { openDrawer } from "../src/pos/drawers.ts";
import { approvalsView, setApprovalSettings } from "../src/approvals.ts";
import { getStaff, setStaffPermissions } from "../src/staff.ts";
import { issueManualStoredValue } from "../src/pos/stored-value.ts";
import { handleTenant } from "../src/tenant/router.ts";
import { takeBackup } from "./support/backup.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const ISBN = "9780000000019";
const NAME = { confirm: "Northern Leaf Books" };
/** A store that has not been set up is called this. */
const BLANK = { confirm: "Endpaper" };
const LINES = [{ isbn13: ISBN, qty: 1, unit_price_cents: 2000 }];

function addItem(ctx: TestTenant, key: string, title: string) {
  ctx.sql.tx(() => {
    putItem(ctx.sql, key, {
      isbn13: key, sku: null, title, contributors: null, publisher: null, format: null, product_type: null,
      price_cents: 1800, tax_class: "book", publication_date: null,
    });
    putStock(ctx.sql, { item: key, location: "", on_hand: 3, unit_cost_cents: null });
  });
}
function addStaff(ctx: TestTenant, id: string, email: string, active = 1, key_hash: string | null = null) {
  ctx.sql.run(
    "INSERT INTO staff (id, name, email, role, active, key_hash, created_at, updated_at) VALUES (?, 'Robin', ?, 'associate', ?, ?, 'x', 'x')",
    id, email, active, key_hash,
  );
}
function addSecrets(ctx: TestTenant) {
  writeSetting(ctx, "owner_key_hash", "owner-hash-secret");
  writeSetting(ctx, "tenant", { tenant_id: ctx.tenant_id, name: "Northern Leaf Books", status: "active" });
  ctx.sql.run("INSERT INTO sessions (token_hash, created_at, expires_at) VALUES ('session-secret', '2026-12-21', '2027-01-01')");
  ctx.sql.run("INSERT INTO credentials (name, iv, ciphertext, updated_at) VALUES ('partner:secret', x'01', x'02', 'x')");
}
function fileJournal(ctx: TestTenant, date: string, revision: number, body: string) {
  ctx.sql.run(
    "INSERT INTO journal_filings (business_date, revision, command_id, batch_id, payload_sha256, reason, filed_at, body) VALUES (?, ?, ?, 'b', 'p', 'r', 'x', ?)",
    date, revision, `${body}-${date}-${revision}`, body,
  );
}
const journals = (ctx: TestTenant) =>
  ctx.sql.all<{ body: string }>("SELECT body FROM journal_filings /* every row */").map((row) => row.body).sort();

/** A store with a supplier, a released order, a title, a large value and a former staff member. */
async function store() {
  const ctx = testTenant();
  writeSetting(ctx, "setup.profile", { store_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012", province: "NS", timezone: "America/Halifax" });
  const made = await createPartner(ctx, { name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: "virtual" } });
  const partner = await activatePartner(ctx, made.id);
  addItem(ctx, ISBN, "A Quiet Harbour — été 📚");
  const order = createOrder(ctx, { partner_id: partner.id, po_number: "PO-1", lines: LINES });
  const [out] = await freezeOrders(ctx, { partner_id: partner.id, order_ids: [order.id] });
  releaseOutbound(ctx, out!.id);
  putBytes(ctx.sql, "file_big", new Uint8Array(1_500_000).map((_, i) => i % 251));
  addStaff(ctx, "staff_gone", "gone@example.com", 0, "staff-hash-secret");
  return { ctx, partner, order, out: out! };
}

const bytesOf = (text: string): Uint8Array[] => [new TextEncoder().encode(text)];
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
/** An edited file with a checksum that agrees with it. */
function resign(text: string): Uint8Array[] {
  const body = text.slice(0, text.lastIndexOf("\n],\"sha256\"") + 1);
  return bytesOf(`${body}],"sha256":"${sha(body)}"}\n`);
}
const batches = (text: string) => (JSON.parse(text) as { tables: [string, string[], unknown[][]][] }).tables;
const hashNow = async (ctx: TestTenant) => (await takeBackup(ctx)).sha256;

describe("backup file", () => {
  it("is the same bytes every time, with the checksum of everything before the last line", async () => {
    const { ctx } = await store();
    const first = await takeBackup(ctx);
    const text = first.text;
    expect((await takeBackup(ctx)).file).toEqual(first.file);
    expect(sha(text.slice(0, text.lastIndexOf("],\"sha256\"")))).toBe(first.sha256);
    expect(JSON.parse(text)).toMatchObject({ format: "endpaper-backup/1", sha256: first.sha256 });
  });

  it("leaves out secrets and sign-in, and nothing else", async () => {
    const { ctx } = await store();
    addSecrets(ctx);
    writeSetting(ctx, "backup.schedule", { last_error: "backup-state" });
    const text = (await takeBackup(ctx)).text;
    for (const secret of ["owner-hash-secret", "staff-hash-secret", "session-secret", "partner:secret", "backup-state", "\"tenant\""])
      expect(text).not.toContain(secret);
    const included = new Set(batches(text).map(([name]) => name));
    const left = ctx.sql.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' /* every row */")
      .map((row) => row.name).filter((name) => !included.has(name) && !name.startsWith("sqlite_")).sort();
    expect(left).toEqual([
      "backup_work", "catalogue_search_config", "catalogue_search_content", "catalogue_search_data", "catalogue_search_docsize",
      "catalogue_search_idx", "credentials", "pin_key", "pin_tries", "schema_version", "sessions", "staff_pins", "till_devices",
    ]);
  });
});

describe("restore", () => {
  it("clears what an interrupted download or upload set aside, and nothing still in use", async () => {
    const ctx = testTenant();
    const pieces = () => ctx.sql.get<{ n: number }>("SELECT COUNT(*) AS n FROM backup_work /* every row */")!.n;
    const abandoned = new WorkFile(ctx), other = new WorkFile(ctx), last = new WorkFile(ctx);
    abandoned.append(new Uint8Array(3_000_000));
    ctx.at("2026-12-21T15:59:00.000Z");
    other.append(new Uint8Array(1_000_000));
    expect(pieces()).toBe(4);
    ctx.at("2026-12-21T16:01:00.000Z");
    last.append(new Uint8Array(1_000_000));
    expect(pieces()).toBe(2);
    expect([...other.pieces()]).toHaveLength(1);
    expect(() => [...abandoned.pieces()]).toThrow("has been cleared");
    dropBackupWork(ctx.sql); // as when the store wakes
    expect(ctx.sql.get("SELECT name FROM sqlite_master WHERE name = 'backup_work' /* every row */")).toBeNull();
  });

  it("is for the owner alone, as exporting is", async () => {
    await expect(exportBackup(testTenant({ actor: { ...OWNER, role: "manager" } }))).rejects.toMatchObject({ status: 403 });
    await expect(restoreBackup(testTenant({ actor: null }), [], BLANK)).rejects.toMatchObject({ status: 403 });
  });

  it("brings every table into another store and holds sending", async () => {
    const { ctx, out } = await store();
    const backup = await takeBackup(ctx);
    const other = testTenant();
    expect((await restoreBackup(other, backup.chunks, BLANK)).hold).toMatchObject({ reason: "restore" });
    expect(await flushOutbound(other)).toMatchObject({ sent: 0 });
    expect(getOutbound(other, out.id).status).toBe("queued");
    // It may have gone since the backup, so it cannot be cancelled until the hold is released.
    expect(() => cancelOutbound(other, out.id, { confirm_not_received: true })).toThrow("may already have this file");
    expect(other.sql.all("SELECT rowid FROM catalogue_search WHERE catalogue_search MATCH 'harbour'")).toHaveLength(1);
    // The hold is the one row the file did not have.
    deleteSetting(other.sql, "send_hold");
    expect(await hashNow(other)).toBe(backup.sha256);
  });

  it("brings back every row of a large table", async () => {
    const ctx = testTenant();
    for (let i = 0; i < 1_200; i += 1) addStaff(ctx, `staff_${i}`, `s${i}@example.com`);
    const other = testTenant();
    await restoreBackup(other, (await takeBackup(ctx)).chunks, BLANK);
    expect(other.sql.get("SELECT COUNT(*) AS n FROM staff")).toEqual({ n: 1_200 });
  });

  it("changes nothing for a damaged, foreign, newer or unconfirmed file", async () => {
    const { ctx } = await store();
    const text = (await takeBackup(ctx)).text;
    const other = testTenant();
    addItem(other, ISBN, "Kept Title");
    const before = await hashNow(other);
    const bad: [Uint8Array[], string][] = [
      [bytesOf(text.slice(0, -100)), "bad_backup"],
      [bytesOf(text.replace("PO-1", "PO-2")), "bad_backup"],
      [resign(text.replace("endpaper-backup/1", "another-backup/1")), "bad_backup"],
      [resign(text.replace(/"schema_version":\d+/, "\"schema_version\":99")), "backup_too_new"],
      [resign(text.replace("[\"sales\",", "[\"sessions\",")), "bad_backup"],
      [resign(text.replace("\"register_id\"", "\"mystery\"")), "bad_backup"],
    ];
    for (const [chunks, code] of bad) await expect(restoreBackup(other, chunks, BLANK)).rejects.toMatchObject({ status: 422, code });
    await expect(restoreBackup(other, bytesOf(text), { confirm: "endpaper" })).rejects.toMatchObject({ status: 422, code: "invalid" });
    expect(await hashNow(other)).toBe(before);
    expect(getSendHold(other)).toBeNull();
  });

  it("takes up to 64 MB through the API and the page alike, and no more", async () => {
    const ctx = testTenant({ actor: null });
    const key = "epk_upload-limits";
    writeSetting(ctx, "owner_key_hash", sha(key));
    const send = (path: string, type: string, length: number) => handleTenant(ctx, new Request(`https://north.test${path}`, {
      method: "POST", body: "{", headers: { authorization: `Bearer ${key}`, origin: "https://north.test", "content-type": type, "content-length": String(length) },
    }));
    for (const [path, type, limit, accepted] of [
      ["/api/admin/backup/restore?confirm=Endpaper", "application/gzip", MAX_BACKUP_BYTES, 422],
      ["/admin/backups/restore", "multipart/form-data; boundary=edge", MAX_BACKUP_BYTES + 100_000, 400],
    ] as const) {
      expect((await send(path, type, limit + 1)).status, path).toBe(413);
      expect((await send(path, type, limit)).status, path).toBe(accepted); // read, and then found not to be a backup
    }
  });

  it("migrates a file made by an older version", async () => {
    const { ctx, order } = await store();
    const newer = [
      "staff", "journal_filings", "journal_notices", "order_commands", "refunds", "drawers", "drawer_events",
      "stored_value_accounts", "stored_value_entries", "stored_value_commands", "stored_value_summary",
      "order_closures", "order_closed", "shop_order_holds", "shop_order_emails",
      "reorder_rules", "reorder_runs", "reorder_run_lines", "reorder_run_drafts", "approval_changes", "staff_permissions",
    ];
    const lines = batches((await takeBackup(ctx)).text).filter(([name]) => !newer.includes(name)).map(([name, columns, rows]) => {
      const keep = columns.map((column) =>
        !/^(actor_id|actor_name|flag|voided_.*|held|ready_at|stock_short_at|min_order_cents|substitute_isbns)$/.test(column)
        && !(name === "catalogue_items" && column === "created_at"));
      return JSON.stringify([name, columns.filter((_, i) => keep[i]), rows.map((row) => row.filter((_, i) => keep[i]))]);
    });
    const other = testTenant();
    const old = resign(`{"format":"endpaper-backup/1","schema_version":3,"tables":[\n${lines.join(",\n")}\n],"sha256":""}\n`);
    await restoreBackup(other, old, { confirm: "Endpaper from this store" });
    expect(getOrder(other, order.id)).toMatchObject({ po_number: "PO-1", actor_id: null });
    expect(other.sql.get("SELECT version FROM schema_version WHERE id = 1")).toEqual({ version: MIGRATIONS.length });
  });

  it("carries approval settings, permissions and their record, and takes a file made before them", async () => {
    const ctx = testTenant();
    addStaff(ctx, "staff_a", "a@example.com");
    writeSetting(ctx, "approvals.refunds", true);
    setStaffPermissions(ctx, "staff_a", { may_approve: true });
    const backup = await takeBackup(ctx);
    const other = testTenant();
    await restoreBackup(other, backup.chunks, BLANK);
    // A restore leaves people from the file switched off, so only the owner is listed as lacking a PIN.
    expect(approvalsView(other)).toEqual({ ...approvalsView(ctx), without_pin: ["Owner"] });
    expect(other.sql.all("SELECT * FROM staff_permissions /* every row */")).toEqual([{ staff_id: "staff_a", permission: "may_approve", allowed: 1 }]);

    // A file from before approvals has neither table, and no approver columns.
    const lines = batches(backup.text).filter(([name]) => name !== "approval_changes" && name !== "staff_permissions")
      .map(([name, columns, rows]) => {
        const keep = columns.flatMap((column, i) => (column.startsWith("approved_by_") ? [] : [i]));
        const kept = rows.filter((row) => !(name === "settings" && String(row[0]).startsWith("approvals.")));
        return JSON.stringify([name, keep.map((i) => columns[i]), kept.map((row) => keep.map((i) => row[i]))]);
      });
    const old = resign(`{"format":"endpaper-backup/1","schema_version":14,"tables":[\n${lines.join(",\n")}\n],"sha256":""}\n`);
    const fresh = testTenant();
    await restoreBackup(fresh, old, { confirm: "Endpaper from this store" });
    expect(approvalsView(fresh)).toEqual({ settings: { refunds: false, stored_value: false, drawer: false }, changes: [], without_pin: ["Owner"] });
  });

  it("does not loosen approvals or permissions when an older backup is restored", async () => {
    const ctx = testTenant();
    addStaff(ctx, "staff_a", "a@example.com");
    const backup = await takeBackup(ctx);
    setApprovalSettings(ctx, { drawer: false });
    setStaffPermissions(ctx, "staff_a", { may_refund: false });
    const before = approvalsView(ctx);
    await restoreBackup(ctx, backup.chunks, BLANK);
    expect(approvalsView(ctx)).toEqual(before);
    expect(getStaff(ctx, "staff_a")).toMatchObject({ may_refund: false });
  });

  it("leaves no permission behind for a person a restore could not add", async () => {
    const source = testTenant();
    addStaff(source, "staff_b", "kit@example.com");
    setStaffPermissions(source, "staff_b", { may_approve: true });
    const backup = await takeBackup(source);
    const ctx = testTenant();
    addStaff(ctx, "staff_a", "kit@example.com");
    const permissions = () => ctx.sql.all("SELECT staff_id FROM staff_permissions /* every row */");
    await restoreBackup(ctx, backup.chunks, { confirm: "Endpaper" });
    expect(permissions()).toEqual([]);
  });

  it("rolls everything back when it fails part way", async () => {
    const { ctx } = await store();
    const backup = await takeBackup(ctx);
    const other = testTenant();
    addSecrets(other);
    addItem(other, "9780000000026", "Kept Title");
    const before = await hashNow(other);
    const run = other.sql.run.bind(other.sql);
    other.sql.run = (query, ...bindings) => {
      if (query.startsWith("INSERT INTO \"sessions\"")) throw new Error("disk full");
      run(query, ...bindings);
    };
    await expect(restoreBackup(other, backup.chunks, NAME)).rejects.toThrow("disk full");
    other.sql.run = run;
    expect(await hashNow(other)).toBe(before);
    expect(other.sql.all("SELECT token_hash FROM sessions /* every row */")).toHaveLength(1);
  });

  it("keeps sign-in, taken-away access, numbers partners and shoppers have seen, and journals filed since", async () => {
    const source = testTenant();
    addStaff(source, "staff_a", "a@example.com", 1, "old-key");
    addStaff(source, "staff_c", "c@example.com", 1);
    raiseCounter(source.sql, "isa13:p1", 5);
    raiseCounter(source.sql, "gs06:p1", 90);
    raiseCounter(source.sql, "shop_order", 3);
    writeSetting(source, "books.webhook", { url: "https://old.example.test/hook" });
    fileJournal(source, "2026-12-20", 1, "first");
    const backup = await takeBackup(source);

    const other = testTenant();
    addSecrets(other);
    addStaff(other, "staff_a", "a@example.com", 0);
    addStaff(other, "staff_new", "new@example.com", 1, "new-key");
    raiseCounter(other.sql, "isa13:p1", 40);
    raiseCounter(other.sql, "gs06:p1", 2);
    raiseCounter(other.sql, "shop_order", 8);
    takeNumbers(other.sql, "restores_settled", 3);
    fileJournal(other, "2026-12-20", 1, "first");
    fileJournal(other, "2026-12-20", 2, "second");
    // A password saved for the server in use now must not go to the one in the backup.
    writeSetting(other, "books.webhook", { url: "https://new.example.test/hook" });
    other.sql.run("INSERT INTO credentials (name, iv, ciphertext, updated_at) VALUES ('books.webhook', x'01', x'02', 'x')");
    await restoreBackup(other, backup.chunks, NAME);

    expect(other.sql.all("SELECT id, active, key_hash FROM staff ORDER BY id")).toEqual([
      { id: "staff_a", active: 0, key_hash: null },
      { id: "staff_c", active: 0, key_hash: null },
      { id: "staff_new", active: 1, key_hash: "new-key" },
    ]);
    expect(other.sql.all("SELECT token_hash FROM sessions /* every row */")).toEqual([{ token_hash: "session-secret" }]);
    expect(other.sql.all("SELECT name FROM credentials")).toEqual([{ name: "partner:secret" }]);
    expect(readSetting(other.sql, "owner_key_hash")).toBe("owner-hash-secret");
    expect(other.sql.all("SELECT name, value FROM counters ORDER BY name")).toEqual([
      { name: "gs06:p1", value: 90 }, { name: "isa13:p1", value: 40 }, { name: "restores_settled", value: 3 },
      { name: "shop_order", value: 8 },
    ]);
    expect(journals(other)).toEqual(["first", "second"]);
  });

  it("waits for a send in progress, however long it has taken, but not for an abandoned one", async () => {
    const { ctx, out } = await store();
    const { chunks } = await takeBackup(ctx);
    const busy = { status: 409, code: "restore_busy" };
    const sending = flushOutbound(ctx);
    ctx.at("2026-12-21T15:06:00.000Z");
    await expect(restoreBackup(ctx, chunks, NAME)).rejects.toMatchObject(busy);
    await sending;
    // As another instance left it: marked sending, with nothing running here.
    ctx.sql.run("UPDATE outbound SET status = 'sending', next_attempt_at = ? WHERE id = ?", ctx.now().toISOString(), out.id);
    await expect(restoreBackup(ctx, chunks, NAME)).rejects.toMatchObject(busy);
    ctx.at("2026-12-21T15:12:00.000Z");
    await restoreBackup(ctx, chunks, NAME);
    expect(getOutbound(ctx, out.id).status).toBe("queued");
  });
});

describe("orders prepared since the backup", () => {
  async function setUp() {
    const made = await store(), { ctx, partner } = made;
    await flushOutbound(ctx);
    const order = () => createOrder(ctx, { partner_id: partner.id, lines: LINES });
    const freeze = async (id: string) => (await freezeOrders(ctx, { partner_id: partner.id, order_ids: [id] }))[0]!;
    const send = async (id: string) => { releaseOutbound(ctx, (await freeze(id)).id); await flushOutbound(ctx); };
    const restore = async (chunks: Uint8Array[]) => {
      await restoreBackup(ctx, chunks, NAME);
      releaseSendHold(ctx, { last_control_numbers: { [partner.id]: 99 } });
    };
    return { ...made, order, freeze, send, restore };
  }
  const notDraft = { code: "order_not_draft" }, askFirst = { code: "prepared_before_restore" };

  it("come back as sent when they went out, as they were sent", async () => {
    const { ctx, order, freeze, send, restore } = await setUp();
    const [draft, again] = [order(), order()];
    const first = await freeze(again.id);
    const { chunks } = await takeBackup(ctx);
    updateOrder(ctx, draft.id, { lines: [{ ...LINES[0], qty: 7 }] });
    await send(draft.id);
    cancelOutbound(ctx, first.id);
    await send(again.id);
    await restore(chunks);
    expect(getOrder(ctx, draft.id)).toMatchObject({ status: "sent", lines: [{ ordered: 7 }] });
    expect(getOrder(ctx, again.id)).toMatchObject({ status: "sent", outbound_id: null });
    expect(getOutbound(ctx, first.id).status).toBe("cancelled");
    for (const { id } of [draft, again]) await expect(freeze(id)).rejects.toMatchObject(notDraft);
  });

  it("need asking when the backup has them as drafts or gives their number to another", async () => {
    const { ctx, order, freeze, send, restore } = await setUp();
    const [waiting, a, b] = [order(), order(), order()];
    const { chunks } = await takeBackup(ctx);
    await freeze(waiting.id);
    ctx.sql.run("DELETE FROM order_lines WHERE order_id = ?", b.id);
    ctx.sql.run("DELETE FROM orders WHERE id = ?", b.id);
    updateOrder(ctx, a.id, { po_number: b.po_number });
    await send(a.id);
    await restore(chunks);
    expect([getOrder(ctx, a.id).po_number, getOrder(ctx, b.id).po_number]).toEqual([a.po_number, b.po_number]);
    for (const { id } of [waiting, a]) await expect(freeze(id)).rejects.toMatchObject(askFirst);
  });

  it("do not let a rejected order be sent a third time", async () => {
    const { ctx, order, freeze, send, restore } = await setUp();
    const { id } = order();
    await send(id);
    closeOrderShort(ctx, id, { command_id: "cl-before", reason: "cancelled_by_us" });
    ctx.sql.run("UPDATE orders SET status = 'rejected' WHERE id = ?", id);
    const { chunks } = await takeBackup(ctx);
    reopenRejected(ctx, id);
    await send(id);
    await restore(chunks);
    // Nothing closed on the rejected copy of the order applies to the one that was sent again.
    expect(getOrder(ctx, id)).toMatchObject({ status: "sent", closed_units: 0 });
    await expect(freeze(id)).rejects.toMatchObject(notDraft);
  });

  it("are still asked about after a second restore of an older backup", async () => {
    const { ctx, order, freeze, send, restore } = await setUp();
    const { chunks: before } = await takeBackup(ctx);
    const late = order();
    const { chunks: after } = await takeBackup(ctx);
    await send(late.id);
    await restore(before);
    await restore(after);
    await expect(freeze(late.id)).rejects.toMatchObject(askFirst);
  });

  it("never have their PO numbers offered again, even in a new store", async () => {
    const { ctx, partner } = await store();
    const next = (into: TestTenant) => createOrder(into, { partner_id: partner.id, lines: LINES }).po_number;
    const { chunks: early } = await takeBackup(ctx);
    createOrder(ctx, { partner_id: partner.id, po_number: "PO-2500", lines: LINES });
    const { chunks: late } = await takeBackup(ctx);
    expect(next(ctx)).toBe("PO-2501");
    await restoreBackup(ctx, early, NAME);
    expect(next(ctx)).toBe("PO-2502");
    // Numbers typed out of turn are skipped as well.
    for (const po_number of ["PO-2504", "PO-2503"]) createOrder(ctx, { partner_id: partner.id, po_number, lines: LINES });
    await restoreBackup(ctx, early, NAME);
    expect(next(ctx)).toBe("PO-2505");

    const fresh = testTenant();
    writeSetting(fresh, "orders.last_po_number", "PO-1001");
    await restoreBackup(fresh, late, BLANK);
    expect(next(fresh)).toBe("PO-2501");
  });
});

describe("whose backup it is", () => {
  const from = { confirm: "Endpaper from another store" };
  const tenant = (tenant_id: string): TestTenant => ({ ...testTenant(), tenant_id });
  const filedStore = async (tenant_id: string) => {
    const ctx = tenant(tenant_id);
    fileJournal(ctx, "2026-12-01", 1, tenant_id);
    const { chunks, text } = await takeBackup(ctx);
    return { ctx, chunks, text };
  };

  it("takes another store's file only when told so, and drops the journals filed here", async () => {
    const { ctx: a } = await filedStore("tenant_a");
    const { chunks, text } = await filedStore("tenant_b");
    fileJournal(a, "2026-12-02", 1, "tenant_a");
    const before = await hashNow(a);
    const unmarked = resign(text.replace(/"store_id":"[^"]*",/, ""));
    for (const input of [BLANK, { confirm: "Endpaper from this store" }])
      await expect(restoreBackup(a, chunks, input)).rejects.toMatchObject({ status: 409, code: "other_store" });
    await expect(restoreBackup(a, unmarked, BLANK)).rejects.toMatchObject({ status: 409, code: "store_unknown" });
    expect(await hashNow(a)).toBe(before);
    await restoreBackup(a, chunks, from);
    expect(journals(a)).toEqual(["tenant_b"]);
  });

  it("treats a store's records as its own after they move to a new store", async () => {
    const { chunks } = await filedStore("tenant_old");
    const moved = tenant("tenant_new");
    await restoreBackup(moved, chunks, from);
    fileJournal(moved, "2026-12-03", 1, "tenant_new");
    await restoreBackup(moved, chunks, BLANK);
    expect(journals(moved)).toEqual(["tenant_new", "tenant_old"]);
  });
});

describe("scheduled copies", () => {
  it("take one a day, only after a change", async () => {
    const ctx = testTenant();
    const taken: string[] = [];
    const run = () => runScheduledBackup(ctx, async (snapshot) => { taken.push(snapshot.sha256); });
    await run();
    expect(taken).toEqual([]);
    noteChange(ctx);
    await run();
    expect(backupStatus(ctx, true)).toMatchObject({ last_at: "2026-12-21T15:00:00.000Z", last_sha256: taken[0], next_at: null });
    ctx.at("2026-12-21T18:00:00.000Z");
    noteChange(ctx);
    expect(nextBackup(ctx)).toBe("2026-12-22T15:00:00.000Z");
    await run();
    expect(taken).toHaveLength(1);
  });

  it("record a failure and try again in an hour", async () => {
    const ctx = testTenant();
    noteChange(ctx);
    await runScheduledBackup(ctx, async () => { throw new Error("bucket is down"); });
    expect(backupStatus(ctx, true)).toMatchObject({ last_at: null, last_error: "bucket is down", next_at: "2026-12-21T16:00:00.000Z" });
    ctx.at("2026-12-21T16:00:00.000Z");
    await runScheduledBackup(ctx, async () => undefined);
    expect(backupStatus(ctx, true)).toMatchObject({ last_at: "2026-12-21T16:00:00.000Z", last_error: null });
  });

  it("do not lose a change made while the copy is being stored", async () => {
    const ctx = testTenant();
    noteChange(ctx);
    await runScheduledBackup(ctx, async () => noteChange(ctx));
    expect(nextBackup(ctx)).toBe("2026-12-22T15:00:00.000Z");
  });
});

/** In-memory R2Bucket double for fast unit tests. */
function memoryR2(options: { failPut?: boolean } = {}) {
  const objects = new Map<string, { bytes: Uint8Array; customMetadata?: Record<string, string> }>();
  const bucket = {
    async put(key: string, value: BodyInit, opts?: { customMetadata?: Record<string, string> }) {
      if (options.failPut) throw new Error("r2 unavailable");
      objects.set(key, { bytes: new Uint8Array(await new Response(value).arrayBuffer()), ...(opts?.customMetadata ? { customMetadata: opts.customMetadata } : {}) });
    },
    async list(opts?: { prefix?: string }) {
      const prefix = opts?.prefix ?? "";
      const matched = [...objects.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => ({ key, size: entry.bytes.length, customMetadata: entry.customMetadata }));
      return { objects: matched, truncated: false };
    },
    async get(key: string) {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        key,
        size: entry.bytes.length,
        customMetadata: entry.customMetadata,
        body: new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(entry.bytes); controller.close(); },
        }),
      };
    },
    async delete(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    },
  } as unknown as R2Bucket;
  return { bucket, objects };
}

describe("retention", () => {
  const makeCopy = (iso: string, suffix = "a") => ({
    id: `${iso.replace(/[:.]/g, "-")}_${suffix.repeat(12)}`,
    created_at: iso,
    filename: `endpaper-backup-${iso.slice(0, 10)}.json`,
    byte_length: 1000,
    sha256: suffix.repeat(64),
  });

  it("keeps daily copies for 30 days, then one per month for a year", () => {
    const now = new Date("2026-12-27T15:00:00.000Z");
    const copies = [
      // Within 30 days (all kept)
      makeCopy("2026-12-27T15:00:00.000Z", "1"),
      makeCopy("2026-12-10T15:00:00.000Z", "2"),
      makeCopy("2026-11-28T15:00:00.000Z", "3"),
      // Older than 30 days, same month as Nov 28 (deleted)
      makeCopy("2026-11-20T15:00:00.000Z", "4"),
      // October: two copies -> newest kept, older deleted
      makeCopy("2026-10-25T15:00:00.000Z", "5"),
      makeCopy("2026-10-05T15:00:00.000Z", "6"),
      // Earlier in the year (within 365 days): kept (1 per month)
      makeCopy("2026-01-15T15:00:00.000Z", "7"),
      // Older than 365 days (deleted)
      makeCopy("2025-12-20T15:00:00.000Z", "8"),
      makeCopy("2025-06-01T15:00:00.000Z", "9"),
    ];
    const expired = selectExpiredBackups(copies, now).map((c) => c.created_at);
    expect(expired).toEqual([
      "2026-11-20T15:00:00.000Z",
      "2026-10-05T15:00:00.000Z",
      "2025-12-20T15:00:00.000Z",
      "2025-06-01T15:00:00.000Z",
    ]);
  });

  it("never deletes the newest good copy even when it is over a year old", () => {
    const now = new Date("2028-06-01T15:00:00.000Z");
    const only = [makeCopy("2026-01-01T15:00:00.000Z", "1")];
    expect(selectExpiredBackups(only, now)).toEqual([]);
    const two = [makeCopy("2026-02-01T15:00:00.000Z", "2"), makeCopy("2026-01-01T15:00:00.000Z", "1")];
    expect(selectExpiredBackups(two, now).map((c) => c.created_at)).toEqual(["2026-01-01T15:00:00.000Z"]);
  });

  it("never deletes anything when an upload fails, and keeps the last good copy metadata", async () => {
    const { bucket, objects } = memoryR2();
    const archive = r2BackupArchive(bucket);
    const ctx = testTenant({ backups: archive, now: "2025-01-01T15:00:00.000Z" });
    noteChange(ctx);
    await runScheduledBackup(ctx, archive);
    expect(objects.size).toBe(1);
    const good = backupStatus(ctx);
    expect(good).toMatchObject({ scheduled: true, destination: "Cloudflare R2", last_at: "2025-01-01T15:00:00.000Z", last_error: null });
    expect(good.last_size_bytes).toBeGreaterThan(0);

    // Two years later, a failed upload must not prune the existing copy or overwrite last_at/last_size_bytes.
    ctx.at("2027-02-01T15:00:00.000Z");
    noteChange(ctx);
    const failing = r2BackupArchive(memoryR2({ failPut: true }).bucket);
    await runScheduledBackup(ctx, { ...archive, put: failing.put });
    expect(objects.size).toBe(1);
    expect(backupStatus(ctx)).toMatchObject({
      last_at: "2025-01-01T15:00:00.000Z",
      last_size_bytes: good.last_size_bytes,
      last_sha256: good.last_sha256,
      last_error: "r2 unavailable",
    });
  });
});

describe("R2 backup storage, round-trip proof, and overview warnings", () => {
  it("stores a copy in R2, restores it into an empty store, and matches byte-for-byte", async () => {
    const { bucket } = memoryR2();
    const archive = r2BackupArchive(bucket);
    const { ctx } = await store();
    const rich: TestTenant = { ...ctx, backups: archive, snapshots: null };
    const customer = createCustomer(rich, { command_id: "cust-1", name: "Alex Reader", email: "alex@example.com" }).body.customer;
    openDrawer(rich, { command_id: "draw-1", register_id: "R1", at: "2026-12-21T15:00:00.000Z", opening_cents: 10000 });
    issueManualStoredValue(rich, { command_id: "sv-1", kind: "store_credit", amount_cents: 2500, reason: "Promo", customer_id: customer.source_id });
    raiseCounter(rich.sql, "pos_refund", 4);
    const expectedHash = await hashNow(rich);

    noteChange(rich);
    await runScheduledBackup(rich, archive);
    const { copies } = await listStoredBackups(rich);
    expect(copies).toHaveLength(1);
    expect(backupStatus(rich)).toMatchObject({
      scheduled: true, destination: "Cloudflare R2", last_size_bytes: copies[0]!.byte_length, last_sha256: expectedHash,
    });

    // Restore the stored copy into a completely empty store and compare.
    const stored = await getStoredBackup(rich, copies[0]!.id);
    const empty = { ...testTenant({ backups: archive }), tenant_id: "tenant_empty" };
    const restored = await restoreBackup(empty, stored.stream(), { confirm: "Endpaper from another store" });
    expect(restored.hold.reason).toBe("restore");
    expect(restored.stored_value_warning).toBeDefined();
    deleteSetting(empty.sql, "send_hold");
    deleteSetting(empty.sql, "stored_value.restore_warning");
    expect(await hashNow(empty)).toBe(expectedHash);
    expect(empty.sql.get("SELECT name FROM customers WHERE source_id = ?", customer.source_id)).toEqual({ name: "Alex Reader" });
    expect(empty.sql.get("SELECT COUNT(*) AS n FROM drawers /* every row */")).toEqual({ n: 1 });
    expect(empty.sql.get("SELECT COUNT(*) AS n FROM stored_value_accounts /* every row */")).toEqual({ n: 1 });
  });

  it("keeps stored copies owner-only and isolated per tenant, and preserves restore protections", async () => {
    const { bucket } = memoryR2();
    const archive = r2BackupArchive(bucket);
    const { ctx } = await store();
    const tenantA: TestTenant = { ...ctx, tenant_id: "tenant_a", backups: archive, snapshots: null };
    noteChange(tenantA);
    await runScheduledBackup(tenantA, archive);
    const copyId = (await listStoredBackups(tenantA)).copies[0]!.id;

    // Another tenant cannot list, fetch, or restore tenant A's copy.
    const tenantB: TestTenant = { ...testTenant({ backups: archive }), tenant_id: "tenant_b" };
    expect((await listStoredBackups(tenantB)).copies).toEqual([]);
    await expect(getStoredBackup(tenantB, copyId)).rejects.toMatchObject({ status: 404 });
    await expect(getStoredBackup(tenantB, `../tenant_a/${copyId}`)).rejects.toMatchObject({ status: 404 });
    await expect(restoreStoredBackup(tenantB, copyId, BLANK)).rejects.toMatchObject({ status: 404 });

    // Non-owners cannot list, fetch, or restore.
    const manager: TestTenant = { ...tenantA, actor: { ...OWNER, role: "manager" } };
    await expect(listStoredBackups(manager)).rejects.toMatchObject({ status: 403 });
    await expect(getStoredBackup(manager, copyId)).rejects.toMatchObject({ status: 403 });
    await expect(restoreStoredBackup(manager, copyId, NAME)).rejects.toMatchObject({ status: 403 });

    // Restoring via stored copy keeps confirmation, refund/drawer counters, and send hold.
    raiseCounter(tenantA.sql, "pos_refund", 7);
    raiseCounter(tenantA.sql, "pos_drawer", 5);
    await expect(restoreStoredBackup(tenantA, copyId, { confirm: "wrong" })).rejects.toMatchObject({ status: 422 });
    const restored = await restoreStoredBackup(tenantA, copyId, NAME);
    expect(restored.hold.reason).toBe("restore");
    expect(tenantA.sql.get("SELECT value FROM counters WHERE name = 'pos_refund'")).toEqual({ value: 7 });
    expect(tenantA.sql.get("SELECT value FROM counters WHERE name = 'pos_drawer'")).toEqual({ value: 5 });
  });

  it("does not call backups overdue for the first change after quiet days", async () => {
    const ctx = testTenant();
    noteChange(ctx);
    await runScheduledBackup(ctx, async () => undefined);
    ctx.at("2026-12-24T12:00:00.000Z");
    noteChange(ctx);
    expect(backupAttention(ctx)).toBeNull();
  });

  it("warns the owner when no storage is set up or when backups are more than two days overdue while in use", async () => {
    // No storage set up -> warn owner only.
    const unconfigured = testTenant({ snapshots: null });
    expect(backupAttention(unconfigured)).toMatchObject({ kind: "backup_problem", title: "Automatic backups are not set up" });
    expect(backupAttention({ ...unconfigured, actor: { ...OWNER, role: "manager" } })).toBeNull();
    expect(backupAttention({ ...unconfigured, actor: { ...OWNER, role: "associate" } })).toBeNull();

    // Storage set up, idle store -> no warning even after a week.
    const { bucket } = memoryR2();
    const archive = r2BackupArchive(bucket);
    const ctx = testTenant({ backups: archive, now: "2026-12-21T15:00:00.000Z" });
    expect(backupAttention(ctx)).toBeNull();
    noteChange(ctx);
    await runScheduledBackup(ctx, archive);
    ctx.at("2026-12-28T15:00:00.000Z");
    expect(backupAttention(ctx)).toBeNull();

    // A change goes more than 2 days without a good copy -> warn owner.
    noteChange(ctx);
    ctx.at("2026-12-30T15:00:01.000Z");
    expect(backupAttention(ctx)).toMatchObject({ kind: "backup_problem", title: "Automatic backups are overdue" });

    // A fresh good copy clears the warning.
    await runScheduledBackup(ctx, archive);
    expect(backupAttention(ctx)).toBeNull();

    // Never backed up, in use for > 2 days -> warn owner.
    const fresh = testTenant({ backups: archive, now: "2026-12-21T15:00:00.000Z" });
    noteChange(fresh);
    fresh.at("2026-12-23T15:00:00.000Z");
    expect(backupAttention(fresh)).toBeNull();
    fresh.at("2026-12-23T15:00:01.000Z");
    expect(backupAttention(fresh)).toMatchObject({ kind: "backup_problem", title: "No automatic backup has succeeded yet" });

    // Store failing with backup_too_large or interrupted mid-run still warns after 2 days.
    const tooBig = testTenant({ backups: archive, now: "2026-12-21T15:00:00.000Z" });
    noteChange(tooBig);
    await runScheduledBackup(tooBig, async () => { throw new AppError(413, "backup_too_large", "too large"); });
    tooBig.at("2026-12-24T15:00:00.000Z");
    expect(backupAttention(tooBig)).toMatchObject({ kind: "backup_problem", title: "No automatic backup has succeeded yet" });

    const crashed = testTenant({ backups: archive, now: "2026-12-21T15:00:00.000Z" });
    writeSetting(crashed, "backup.schedule", {
      last_at: null, last_size_bytes: null, last_sha256: null, last_error: null,
      next_at: "2026-12-21T15:00:00.000Z", changed: false, changed_since: "2026-12-21T15:00:00.000Z",
    });
    crashed.at("2026-12-24T15:00:00.000Z");
    expect(backupAttention(crashed)).toMatchObject({ kind: "backup_problem", title: "No automatic backup has succeeded yet" });

    // Changes that keep coming do not restart the two days.
    const growing = testTenant({ backups: archive, now: "2026-12-21T15:00:00.000Z" });
    noteChange(growing);
    await runScheduledBackup(growing, archive);
    growing.at("2026-12-22T15:00:00.000Z");
    noteChange(growing);
    await runScheduledBackup(growing, async () => { throw new AppError(413, "backup_too_large", "too large"); });
    growing.at("2026-12-24T15:00:01.000Z");
    noteChange(growing);
    expect(backupAttention(growing)).toMatchObject({ title: "Automatic backups are overdue" });

    // Purging a tenant deletes only that tenant's R2 copies.
    const { bucket: purgeBucket, objects: purgeObjects } = memoryR2();
    const purgeArchive = r2BackupArchive(purgeBucket);
    const tenantA: TestTenant = { ...testTenant({ backups: purgeArchive }), tenant_id: "tenant_a" };
    const tenantB: TestTenant = { ...testTenant({ backups: purgeArchive }), tenant_id: "tenant_b" };
    noteChange(tenantA);
    noteChange(tenantB);
    await runScheduledBackup(tenantA, purgeArchive);
    await runScheduledBackup(tenantB, purgeArchive);
    expect(purgeObjects.size).toBe(2);
    await purgeArchive.purge("tenant_a");
    expect((await purgeArchive.list("tenant_a")).length).toBe(0);
    expect((await purgeArchive.list("tenant_b")).length).toBe(1);
  });

  it("exports catalogue_search from its content shadow table in O(N) instead of paginating the FTS5 virtual table", async () => {
    const { ctx } = await store();
    for (let i = 1001; i <= 1600; i += 1) {
      ctx.sql.run(
        "INSERT INTO catalogue_search (rowid, title, contributors, publisher) VALUES (?, ?, ?, ?)",
        i, `Northern Harbour ${i}`, "Claire Roy", "Maple Press",
      );
    }
    const queries: string[] = [];
    const origAll = ctx.sql.all.bind(ctx.sql);
    ctx.sql.all = ((query: string, ...bindings: unknown[]) => {
      queries.push(query);
      return origAll(query, ...(bindings as never[]));
    }) as typeof ctx.sql.all;

    const backup = await takeBackup(ctx);
    const ftsQueries = queries.filter((q) => q.includes('FROM "catalogue_search"'));
    const shadowQueries = queries.filter((q) => q.includes('FROM "catalogue_search_content"'));
    expect(ftsQueries).toEqual([]);
    expect(shadowQueries.length).toBe(2);

    const restored = await store();
    await restoreBackup(restored.ctx, backup.chunks, NAME);
    const matched = restored.ctx.sql.all<{ id: number }>(
      "SELECT rowid AS id FROM catalogue_search WHERE catalogue_search MATCH '\"Harbour\"' LIMIT 5",
    );
    expect(matched).toHaveLength(5);
    const first = restored.ctx.sql.get<{ title: string }>(
      "SELECT title FROM catalogue_search WHERE rowid = 1001",
    );
    expect(first?.title).toBe("Northern Harbour 1001");
  });
});
