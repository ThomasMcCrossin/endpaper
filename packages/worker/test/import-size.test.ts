import { describe, expect, it } from "vitest";
import { hashKey, setOwnerKeyHash } from "../src/auth.ts";
import { MAX_IMPORT_BYTES, MAX_IMPORT_ROWS, previewImport, readImportForm } from "../src/catalogue/import.ts";
import { handleTenant } from "../src/tenant/router.ts";
import { testTenant } from "./support/tenant.ts";

const TYPE = "multipart/form-data; boundary=x";
const part = (body: string) => `--x\r\ncontent-disposition: form-data; name="catalogue"; filename="c.csv"\r\n\r\n${body}\r\n--x--\r\n`;
const post = (body: BodyInit, headers: Record<string, string> = {}) =>
  new Request("https://books.example.com/api/import/preview", { method: "POST", headers: { "content-type": TYPE, ...headers }, body, duplex: "half" } as RequestInit);
const refused = { status: 413, code: "too_large", message: expect.stringContaining("import them in parts") };

/** A body with no content-length that never ends, and how much of it was taken. */
function endless() {
  const sent = { bytes: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) { sent.bytes += 100_000; controller.enqueue(new Uint8Array(100_000)); },
    cancel() { sent.cancelled = true; },
  });
  return { sent, stream };
}

const rows = (count: number, end = "\n") => ["sku,title,price", ...Array.from({ length: count }, (_, i) => `s${i},a,1`)].join(end) + end;
const form = (files: Record<string, string>) => {
  const out = new FormData();
  for (const [name, body] of Object.entries(files)) out.set(name, new File([body], `${name}.csv`));
  return out;
};

describe("import size", () => {
  it("reads a form within the limit", async () => {
    const read = await readImportForm(post(part(rows(2))));
    expect((read.get("catalogue") as File).size).toBeGreaterThan(0);
  });

  it("refuses a declared length over the limit without reading", async () => {
    const { sent, stream } = endless();
    await expect(readImportForm(post(stream, { "content-length": String(MAX_IMPORT_BYTES + 1) }))).rejects.toMatchObject(refused);
    expect(sent.bytes).toBeLessThanOrEqual(100_000); // what the stream queues unasked
  });

  it("stops reading an undeclared or understated body at the limit", async () => {
    for (const headers of [{}, { "content-length": "10" }] as Record<string, string>[]) {
      const { sent, stream } = endless();
      await expect(readImportForm(post(stream, headers))).rejects.toMatchObject(refused);
      expect(sent.cancelled).toBe(true);
      expect(sent.bytes).toBeLessThan(MAX_IMPORT_BYTES + 300_000);
    }
  });

  it("is the limit of the preview route", async () => {
    const ctx = testTenant(), key = "epk_synthetic-owner-key";
    setOwnerKeyHash(ctx, await hashKey(key));
    const response = await handleTenant(ctx, post(part("a".repeat(MAX_IMPORT_BYTES)), { authorization: `Bearer ${key}` }));
    expect(response.status).toBe(413);
    expect(await response.text()).toContain("import them in parts");
  });

  it("still refuses other bad forms as before", async () => {
    await expect(readImportForm(post("x", { "content-type": "text/plain" }))).rejects.toMatchObject({ status: 400, code: "not_form" });
  });

  it("refuses more lines than planning can hold, counted over every file and either line end", async () => {
    const ctx = testTenant();
    const half = rows(MAX_IMPORT_ROWS / 2 + 1);
    const oversized: Record<string, string>[] = [{ catalogue: rows(MAX_IMPORT_ROWS + 1) }, { catalogue: rows(MAX_IMPORT_ROWS + 1, "\r") }, { catalogue: half, inventory: half }];
    for (const files of oversized) {
      await expect(previewImport(ctx, form(files))).rejects.toMatchObject(refused);
    }
    expect(ctx.sql.all("SELECT id FROM import_plans WHERE status = 'planned' ORDER BY id LIMIT 1")).toEqual([]);
  });

  it("counts both sorts of line end in one file, and CR LF once", async () => {
    const most = MAX_IMPORT_ROWS - 1_000;
    const mixed = rows(most) + rows(most, "\r");
    await expect(previewImport(testTenant(), form({ catalogue: mixed }))).rejects.toMatchObject(refused);
  });

  /** With a byte order mark. The title has bytes of 10 and 13 inside characters that are not line ends. */
  const utf16 = (count: number, end: string, little: boolean) => {
    const text = "\ufeff" + ["sku,title,price", ...Array.from({ length: count }, (_, i) => `s${i},\u010a\u0a05\u0d00\u0d05,1`)].join(end) + end;
    const out = new DataView(new ArrayBuffer(text.length * 2));
    for (let i = 0; i < text.length; i += 1) out.setUint16(i * 2, text.charCodeAt(i), little);
    const files = new FormData();
    files.set("catalogue", new File([out.buffer], "c.csv"));
    return files;
  };

  it.each([
    ["little-endian", "CR LF", true, "\r\n"], ["little-endian", "LF", true, "\n"], ["big-endian", "CR LF", false, "\r\n"], ["big-endian", "LF", false, "\n"],
  ] as const)("counts a %s UTF-16 file with %s line ends by whole characters", async (_order, _ends, little, end) => {
    const report = await previewImport(testTenant(), utf16(13_000, end, little));
    expect(report.counts.catalogue.create).toBe(13_000);
    await expect(previewImport(testTenant(), utf16(MAX_IMPORT_ROWS + 1, end, little))).rejects.toMatchObject(refused);
  }, 60_000);

  it("takes exactly as many rows as the limit", async () => {
    const report = await previewImport(testTenant(), form({ catalogue: rows(MAX_IMPORT_ROWS, "\r\n") }));
    expect(report.counts.catalogue.create).toBe(MAX_IMPORT_ROWS);
  }, 60_000);
});
