import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { posApp } from "../src/pos-app.ts";
import { POS_FILES, POS_VERSION } from "../src/pos-app.generated.ts";

const get = (pathname: string, headers: Record<string, string> = {}) => posApp(new Request(
  `https://north.test${pathname}`, { headers },
));

it("is built from the current till sources", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pos-module-"));
  try {
    const fresh = path.join(dir, "pos-app.generated.ts");
    execFileSync(process.execPath, [fileURLToPath(new URL("../../pos/build.mjs", import.meta.url)), "--module", fresh], { stdio: "pipe" });
    const same = (await readFile(fresh, "utf8")) === (await readFile(new URL("../src/pos-app.generated.ts", import.meta.url), "utf8"));
    expect(same, "The till has changed. Run `npm run build:till --workspace @endpaper/worker` and commit the result.").toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

describe("the till app", () => {
  it("serves only its own files, cached for good when the name is hashed and revalidated otherwise", async () => {
    expect(await get("/pos/").text()).toBe(POS_FILES["index.html"]);
    for (const address of [
      "/pos/constructor", "/pos/precache.json", "/pos//index.html",
    ]) expect(get(address).status, address).toBe(404);

    const script = Object.keys(POS_FILES).find((name) => name.endsWith(".js") && name !== "sw.js")!;
    expect(get(`/pos/${script}`).headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const worker = get("/pos/sw.js");
    expect(worker.headers.get("cache-control")).toBe("no-cache");
    expect(worker.headers.get("etag")).toBe(`"${POS_VERSION}"`);
    expect(get("/pos/sw.js", { "if-none-match": `"${POS_VERSION}"` }).status).toBe(304);
    expect(get("/pos/sw.js", { "if-none-match": "\"old\"" }).status).toBe(200);
  });
});
