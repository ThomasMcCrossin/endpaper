// Backup files as an owner meets them: downloaded, sent back through the API and the Backups page,
// kept as daily copies, and refused when they are damaged, something else or too large.
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_BACKUP_BYTES, MAX_UNPACKED_BACKUP_BYTES } from "../../src/backup.ts";
import { Browser } from "../support/browser.ts";
import { deploy, type Deployment, ok, PROFILE, type Reply, type Store } from "../support/deployment.ts";

const NAME = PROFILE.store_name;
const TITLES = 12_000;

describe("backup files", () => {
  let app: Deployment, shop: Store, backup: Reply, plain: Buffer;
  let stores = 0;
  /** Another store, with one title of its own. */
  const emptyStore = async (): Promise<Store> => {
    const made = await app.store(NAME, `files-${stores += 1}.test`);
    ok(await made.post("/setup/profile", PROFILE));
    await app.sql(made, "INSERT INTO catalogue_items (key, title, price_cents, tax_class, held, created_at) VALUES ('sku:KEPT', 'Kept Title', 1800, 'book', 0, 'x')");
    return made;
  };
  const restore = (store: Store, file: Uint8Array, confirm = `${NAME} from another store`) =>
    app.fetch(`${store.origin}/api/admin/backup/restore?confirm=${encodeURIComponent(confirm)}`,
      { method: "POST", headers: { authorization: `Bearer ${store.owner_key}` }, body: file as BodyInit });
  const onPage = async (store: Store): Promise<Browser> => {
    const owner = new Browser(app, store.origin);
    await owner.signIn(store.owner_key);
    await owner.visit("/admin/backups");
    return owner;
  };
  /** The checksum of everything in the store but the hold a restore adds. */
  const contents = async (store: Store): Promise<string | null> => {
    await app.sql(store, "DELETE FROM settings WHERE key = 'send_hold'");
    return (await store.get("/admin/backup/export")).headers.get("x-endpaper-sha256");
  };
  const titles = async (store: Store) => (await app.sql(store, "SELECT count(*) AS n, max(title) AS last FROM catalogue_items"))[0];
  /** What is left of files set aside while they were made or read. */
  const leftBehind = async (store: Store): Promise<number> => {
    const made = await app.sql(store, "SELECT name FROM sqlite_master WHERE name = 'backup_work'");
    return made.length ? (await app.sql(store, "SELECT count(*) AS n FROM backup_work"))[0]!.n as number : 0;
  };

  beforeAll(async () => {
    app = await deploy({ r2: true });
    shop = await app.store(NAME, "files.test");
    ok(await shop.post("/setup/profile", PROFILE));
    await app.sql(shop, `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${TITLES})
      INSERT INTO catalogue_items (key, sku, title, contributors, publisher, price_cents, tax_class, held, created_at)
      SELECT 'sku:S' || i, 'S' || i, 'Un phare silencieux — été 📚 ' || i, '["Élodie Marchessault"]', 'Maple Press', 1000 + i, 'book', 0, '2026-12-01T12:00:00.000Z' FROM n`);
    backup = await shop.get("/admin/backup/export");
    plain = gunzipSync(backup.bytes);
  }, 60_000);
  afterAll(() => app?.dispose());

  it("downloads a gzipped file whose length and checksum are known, and keeps nothing behind", async () => {
    expect(backup.status).toBe(200);
    expect(backup.headers.get("content-type")).toBe("application/gzip");
    expect(backup.headers.get("content-encoding")).toBeNull();
    expect(backup.headers.get("content-disposition")).toMatch(/^attachment; filename="endpaper-backup-\d{4}-\d\d-\d\d\.json\.gz"$/);
    expect(backup.headers.get("content-length")).toBe(String(backup.bytes.length));
    // More than one piece of it is set aside, so this is not only the small path.
    expect(plain.length).toBeGreaterThan(2_000_000);
    const end = plain.lastIndexOf("],\"sha256\"");
    expect(createHash("sha256").update(plain.subarray(0, end)).digest("hex")).toBe(backup.headers.get("x-endpaper-sha256"));
    expect(JSON.parse(plain.toString("utf8"))).toMatchObject({ format: "endpaper-backup/1" });
    expect(await leftBehind(shop)).toBe(0);
  });

  it("restores the gzipped file, and the plain one it replaces, through the API and the page", async () => {
    for (const file of [backup.bytes, plain]) {
      const byApi = await emptyStore(), byPage = await emptyStore();
      ok(await restore(byApi, file));
      const owner = await onPage(byPage);
      await owner.upload("/admin/backups/restore", "renamed.bin", file, { confirm: `${NAME} from another store` });
      expect(owner.path).toBe("/admin/edi");
      for (const store of [byApi, byPage]) {
        expect(ok(await store.get("/edi/overview")).hold).toMatchObject({ reason: "restore" });
        expect(await contents(store)).toBe(backup.headers.get("x-endpaper-sha256"));
        expect(await leftBehind(store)).toBe(0);
      }
    }
  }, 60_000);

  it("refuses a damaged file, another kind of file and one that holds too much, and changes nothing", async () => {
    const store = await emptyStore();
    const damaged = backup.bytes.slice();
    damaged[damaged.length >> 1]! ^= 0xff;
    const header = plain.subarray(0, plain.indexOf(10) + 1);
    const bad: [string, Uint8Array, number, string][] = [
      ["a changed byte", damaged, 422, "bad_backup"],
      ["cut short", backup.bytes.slice(0, -1_000), 422, "bad_backup"],
      ["something after the end", Buffer.concat([backup.bytes, Buffer.from("more")]), 422, "bad_backup"],
      ["a plain file cut short", plain.subarray(0, -1_000), 422, "bad_backup"],
      ["a zip file", Buffer.concat([Buffer.from("PK\x03\x04"), backup.bytes]), 422, "bad_backup"],
      ["another gzipped file", gzipSync(Buffer.alloc(3_000_000, "not a backup\n")), 422, "bad_backup"],
      ["an empty file", Buffer.alloc(0), 422, "bad_backup"],
      ["a small file that unpacks past the limit", gzipSync(Buffer.concat([header, Buffer.alloc(MAX_UNPACKED_BACKUP_BYTES, "\n")]), { level: 1 }), 413, "backup_too_large"],
      ["one endless line", gzipSync(endless(header)), 413, "backup_too_large"],
    ];
    for (const [what, file, status, code] of bad) {
      const refused = await restore(store, file);
      expect([refused.status, refused.body?.error.code], what).toEqual([status, code]);
      expect(await leftBehind(store), what).toBe(0);
    }
    // The page says why, and keeps the name that was typed after the file.
    const owner = await onPage(store);
    for (const [what, file, status] of bad.filter(([, file]) => file.length > 0 && file.length < 1_000_000)) {
      await owner.upload("/admin/backups/restore", "backup.json.gz", file, { confirm: "Typed Name" });
      expect(owner.status, what).toBe(status);
      expect(owner.html, what).toContain("nothing was restored");
      expect(owner.html, what).toContain('value="Typed Name"');
    }
    await owner.upload("/admin/backups/restore", "", "", { confirm: NAME });
    expect(owner.html).toContain("Choose a backup file.");
    await owner.upload("/admin/backups/restore", "backup.json.gz", backup.bytes, { confirm: "Typed Name" });
    expect([owner.status, owner.html.includes("to confirm")]).toEqual([422, true]);

    expect(await titles(store)).toEqual({ n: 1, last: "Kept Title" });
    expect(ok(await store.get("/edi/overview")).hold).toBeNull();
    expect(await leftBehind(store)).toBe(0);
  }, 60_000);

  it("makes no file, and no daily copy, of a store too large for one", async () => {
    // Zeros compress to nearly nothing, so only what they unpack to is too much. Random bytes hardly compress.
    for (const [bytes, chunks] of [["zeroblob", MAX_UNPACKED_BACKUP_BYTES * 3 / 4 / 1_000_000], ["randomblob", MAX_BACKUP_BYTES / 1_000_000]] as const) {
      const store = await emptyStore();
      await app.sql(store, `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
        INSERT INTO blob_chunks (owner_id, seq, bytes) SELECT 'big', i, ${bytes}(1000000) FROM n`, chunks);
      const refused = await store.get("/admin/backup/export");
      expect([refused.status, refused.body?.error.code], bytes).toEqual([413, "backup_too_large"]);
      if (bytes === "zeroblob") {
        await app.sql(store, "ALARM");
        expect(ok(await store.get("/admin/backup"))).toMatchObject({ copies: [], last_error: expect.stringContaining("too large") });
      }
      expect(await leftBehind(store)).toBe(0);
    }
  }, 60_000);

  it("keeps daily copies gzipped, and still lists, downloads and restores ones made before", async () => {
    await app.sql(shop, "DELETE FROM settings WHERE key = 'backup.schedule'");
    ok(await shop.post("/staff", { name: "Kim Example", email: "kim@example.com", role: "associate" }));
    await app.sql(shop, "ALARM");
    const before = await contents(shop);
    const copies = async () => ok(await shop.get("/admin/backup")).copies as { id: string; filename: string; byte_length: number; sha256: string }[];
    for (const gzipped of [true, false]) {
      if (!gzipped) await app.sql(shop, "UNZIP_COPIES");
      const [copy] = await copies();
      expect(copy!.filename).toMatch(gzipped ? /\.json\.gz$/ : /\.json$/);
      const file = await shop.get(`/admin/backup/copies/${copy!.id}`);
      expect(file.headers.get("content-type")).toBe(gzipped ? "application/gzip" : "application/json; charset=utf-8");
      expect(file.bytes).toHaveLength(copy!.byte_length);
      expect((gzipped ? gunzipSync(file.bytes) : Buffer.from(file.bytes)).subarray(0, 30).toString()).toBe(plain.subarray(0, 30).toString());

      await app.sql(shop, "DELETE FROM catalogue_items");
      ok(await shop.post(`/admin/backup/copies/${copy!.id}/restore`, { confirm: NAME }));
      expect(await titles(shop)).toMatchObject({ n: TITLES });
      expect(await contents(shop)).toBe(before);
      expect(await leftBehind(shop)).toBe(0);
    }
  }, 60_000);
});

/** A backup whose second line never ends. */
function endless(header: Uint8Array): Buffer {
  const file = Buffer.concat([header, Buffer.alloc(40_000_000, " "), Buffer.from("\n")]);
  return Buffer.concat([file, Buffer.from(`],"sha256":"${createHash("sha256").update(file).digest("hex")}"}\n`)]);
}
