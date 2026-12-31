import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { build } from "../dev/server.ts";
import { routeRequest } from "../src/sw-route.ts";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "pos-build-"));
  build(path.join(dir, "a"));
  build(path.join(dir, "b"));
}, 60_000);
afterAll(() => rm(dir, { recursive: true, force: true }));

const read = (name: string, out = "a") => readFile(path.join(dir, out, name), "utf8");

it("builds the same bytes twice and precaches only files that exist", async () => {
  const { version, files } = JSON.parse(await read("precache.json")) as { version: string; files: string[] };
  const built = (await readdir(path.join(dir, "a"))).sort();
  expect(built).toEqual([...files, "precache.json", "sw.js"].sort());
  expect(files).toContain("index.html");
  const worker = await read("sw.js");
  expect(worker).toContain(version);
  for (const file of files) expect(worker).toContain(file);
  const refs = [...(await read("index.html")).matchAll(/(?:href|src)="([^"]+)"/g)].map((match) => match[1]);
  expect(refs.length).toBeGreaterThan(0);
  for (const ref of refs) expect(files).toContain(ref);
  for (const file of built) expect(await read(file, "b")).toBe(await read(file));
});

it("never serves /api/ from the cache", () => {
  const get = (url: string, mode = "cors") =>
    routeRequest({ url, mode, method: "GET" }, "https://till.example/", ["index.html", "app.js", "api/x"]);
  expect(get("https://till.example/", "navigate")).toBe("shell");
  expect(get("https://till.example/app.js")).toBe("asset");
  // Even a precache list that names an api path cannot make it cached.
  expect(get("https://till.example/api/x")).toBe("bypass");
});
