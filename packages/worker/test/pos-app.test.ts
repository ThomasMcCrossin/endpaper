import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { posApp } from "../src/pos-app.ts";
import { POS_FILES, POS_VERSION } from "../src/pos-app.generated.ts";

const get = (pathname: string, init: RequestInit = {}) => posApp(new Request(`https://north.test${pathname}`, init));
const script = Object.keys(POS_FILES).find((name) => name.endsWith(".js") && name !== "sw.js")!;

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

describe("posApp", () => {
  it("serves the shell without a redirect and sends /pos to it", async () => {
    for (const address of ["/pos/", "/pos/index.html", "/pos/?from=home"]) {
      const response = get(address);
      expect([response.status, response.headers.get("content-type")]).toEqual([200, "text/html; charset=utf-8"]);
      expect(await response.text()).toBe(POS_FILES["index.html"]);
    }
    const moved = get("/pos");
    expect([moved.status, moved.headers.get("location")]).toEqual([308, "/pos/"]);
  });

  it("serves only its own files, by exact name", () => {
    for (const address of ["/pos/constructor", "/pos/__proto__", "/pos/toString", "/pos/precache.json", "/pos/INDEX.HTML", "/pos/index.html/", "/pos//index.html"]) {
      expect(get(address).status, address).toBe(404);
    }
  });

  it("takes GET and HEAD only", async () => {
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
      const response = get("/pos/", { method });
      expect([response.status, response.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
    }
    const head = get(`/pos/${script}`, { method: "HEAD" });
    expect([head.status, head.headers.get("content-type"), await head.text()]).toEqual([200, "text/javascript; charset=utf-8", ""]);
  });

  it("sends a same-origin policy and nosniff on every answer", () => {
    for (const response of [get("/pos"), get("/pos/"), get("/pos/sw.js"), get("/pos/nothing"), get("/pos/", { method: "POST" })]) {
      expect(response.headers.get("content-security-policy")).toContain("connect-src 'self'");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  it("caches hashed files for good and revalidates the rest", () => {
    expect(get(`/pos/${script}`).headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(get(`/pos/${script}`).headers.get("etag")).toBeNull();
    for (const address of ["/pos/", "/pos/sw.js"]) {
      expect(get(address).headers.get("cache-control")).toBe("no-cache");
      expect(get(address).headers.get("etag")).toBe(`"${POS_VERSION}"`);
      for (const tag of [`"${POS_VERSION}"`, `W/"${POS_VERSION}"`, `"old", W/"${POS_VERSION}"`, "*"]) {
        expect(get(address, { headers: { "if-none-match": tag } }).status, tag).toBe(304);
      }
      expect(get(address, { headers: { "if-none-match": '"old"' } }).status).toBe(200);
    }
  });
});
