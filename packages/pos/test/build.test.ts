import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { build, createDevServer } from "../dev/server.ts";
import { parseCatalogue } from "../src/catalogue.ts";
import { routeRequest } from "../src/sw-route.ts";
import { httpTransport } from "../src/sync.ts";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "pos-build-"));
  build(path.join(dir, "a"));
  build(path.join(dir, "b"));
}, 60_000);
afterAll(() => rm(dir, { recursive: true, force: true }));

const read = (name: string, out = "a") => readFile(path.join(dir, out, name), "utf8");

it("precaches every shell file, each of which exists, reproducibly", async () => {
  const { version, files } = JSON.parse(await read("precache.json")) as { version: string; files: string[] };
  const built = (await readdir(path.join(dir, "a"))).sort();
  expect(built).toEqual([...files, "precache.json", "sw.js"].sort());
  expect(files).toContain("index.html");
  const worker = await read("sw.js");
  expect(worker).toContain(version);
  for (const file of files) expect(worker).toContain(file);
  const html = await read("index.html");
  expect(html).not.toContain("__");
  for (const [, ref] of html.matchAll(/(?:href|src)="([^"]+)"/g)) expect(files).toContain(ref);
  for (const file of built) expect(await read(file, "b")).toBe(await read(file));
});

it("never routes /api/ through the cache", () => {
  const get = (url: string, scope = "https://till.example/pos/", mode = "cors", method = "GET") =>
    routeRequest({ url, mode, method }, scope, ["index.html", "app-1.js", "api/x"]);
  expect(get("https://till.example/pos/", undefined, "navigate")).toBe("shell");
  expect(get("https://till.example/pos/app-1.js")).toBe("asset");
  expect(get("https://till.example/api/pos/catalogue")).toBe("bypass");
  // Even a precache list naming an api path cannot make it cached.
  expect(get("https://till.example/api/x", "https://till.example/")).toBe("bypass");
  expect(get("https://till.example/pos/app-1.js", undefined, "cors", "POST")).toBe("bypass");
  expect(get("https://elsewhere.example/pos/app-1.js")).toBe("bypass");
});

it("dev server serves the shell, a valid catalogue and the sale contract", async () => {
  const server = createDevServer(path.join(dir, "a"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    expect((await fetch(url)).headers.get("content-type")).toContain("text/html");
    expect((await fetch(`${url}/..%2fpackage.json`)).status).toBe(404);
    const catalogue = parseCatalogue(await (await fetch(`${url}/api/pos/catalogue`)).json());
    expect(catalogue.items.length).toBeGreaterThan(0);
    const transport = httpTransport({ url: `${url}/api/pos/sales` });
    const doc = { sale_id: "k1", body: JSON.stringify({ schema: "endpaper.pos_sale/1", sale_id: "k1" }) };
    expect(await transport.send(doc)).toEqual({ kind: "accepted" });
    expect(await transport.send(doc)).toEqual({ kind: "already_accepted" });
    expect((await transport.send({ ...doc, body: `${doc.body} ` })).kind).toBe("conflict");
  } finally {
    server.close();
  }
});
