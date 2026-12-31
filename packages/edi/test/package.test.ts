import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";

const exec = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
// npm and Node settings from the run that started the tests must not reach the blank project.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(npm_|NODE_OPTIONS$|NODE_PATH$|INIT_CWD$)/i.test(key)));

let dir: string;
let project: string;
let packed: string[];
const run = (command: string, args: string[], cwd = project) => exec(command, args, { cwd, env });
const node = (...args: string[]) => run(process.execPath, args);

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "edi-package-"));
  project = await mkdtemp(path.join(dir, "project-"));
  const built = path.join(dir, "built");
  await run(process.execPath, [path.join(root, "build.mjs"), built], root);
  // npm 12 keys the report by package name; earlier versions give a list.
  const report = Object.values(JSON.parse((await run("npm", ["pack", built, "--json", "--pack-destination", dir], dir)).stdout) as
    Record<string, { filename: string; files: { path: string }[] }>)[0]!;
  packed = report.files.map((file) => file.path);
  await writeFile(path.join(project, "package.json"), JSON.stringify({ name: "blank", private: true, type: "module" }));
  await run("npm", ["install", "--offline", "--no-audit", "--no-fund", "--ignore-scripts", path.join(dir, report.filename)]);
}, 120_000);
afterAll(() => rm(dir, { recursive: true, force: true }));

it("packs only the compiled package, its documents and the samples", async () => {
  const samples = (await readdir(path.join(root, "samples"), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"));
  const modules = (await readdir(path.join(root, "src"), { recursive: true }))
    .filter((name) => name.endsWith(".ts") && name !== "demo.ts")
    .map((name) => `lib/${name.split(path.sep).join("/").slice(0, -3)}`);
  expect(packed.sort()).toEqual([
    "LICENSE", "README.md", "SOURCES.md", "package.json", ...samples,
    ...modules.flatMap((name) => [`${name}.js`, `${name}.d.ts`]),
  ].sort());
});

it("ships no broken relative links", async () => {
  const shipped = path.join(project, "node_modules/@endpaper/edi");
  const links: string[] = [];
  for (const file of packed.filter((name) => name.endsWith(".md")))
    for (const [, target] of (await readFile(path.join(shipped, file), "utf8")).matchAll(/\]\((?![a-z]+:|#)([^)#\s]+)/g)) {
      links.push(target!);
      expect(existsSync(path.join(shipped, path.dirname(file), target!)), `${file}: ${target}`).toBe(true);
    }
  expect(links.length).toBeGreaterThan(0);
});

it("points links to files it does not ship at their place on GitHub", async () => {
  const linked = new Set<string>();
  for (const file of packed.filter((name) => name.endsWith(".md")))
    for (const [, target] of (await readFile(path.join(project, "node_modules/@endpaper/edi", file), "utf8")).matchAll(/\]\(https:\/\/github\.com\/ThomasMcCrossin\/endpaper\/blob\/main\/([^)#\s]+)/g))
      linked.add(target!);
  expect([...linked]).toContain("packages/edi/test/samples.test.ts");
  for (const target of linked) expect(existsSync(path.resolve(root, "../..", target)), target).toBe(true);
});

it("refuses to write over files", async () => {
  const busy = await mkdtemp(path.join(dir, "busy-"));
  await writeFile(path.join(busy, "notes.txt"), "keep");
  const build = (cwd: string, ...args: string[]) => run(process.execPath, [path.join(root, "build.mjs"), ...args], cwd);
  for (const target of [busy, ".", "notes.txt"]) await expect(build(busy, target)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("is not an empty directory") });
  await expect(build(busy, "")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("Name the directory") });
  expect(await readdir(busy)).toEqual(["notes.txt"]);
});

it("runs the README example and both entry points in plain Node", async () => {
  const readme = await readFile(path.join(project, "node_modules/@endpaper/edi/README.md"), "utf8");
  const example = /```js\n([\s\S]*?)```/.exec(readme)![1]!;
  await writeFile(path.join(project, "read-order.mjs"), example);
  expect((await node("read-order.mjs")).stdout).toBe("The envelope is sound.\n850 PO-2026-1001\n3 lines\n");
  const isbn = 'import { isValidIsbn13 } from "@endpaper/edi/isbn"; console.log(isValidIsbn13("9780000000019"));';
  expect((await node("--input-type=module", "--eval", isbn)).stdout).toBe("true\n");
});

it("installs the endpaper command", async () => {
  const validate = (sample: string) =>
    run("npx", ["--no-install", "endpaper", "edi", "validate", `node_modules/@endpaper/edi/samples/${sample}`]);
  expect((await validate("good/850-purchase-order.edi")).stdout).toContain("PO-2026-1001");
  await expect(validate("broken/850-wrong-segment-count.edi")).rejects.toMatchObject({ code: 1 });
});

it("type checks for NodeNext and Bundler consumers", async () => {
  await writeFile(path.join(project, "use.ts"), [
    'import { stageInterchanges, type StagedFile } from "@endpaper/edi";',
    'import { isValidIsbn13 } from "@endpaper/edi/isbn";',
    "export const staged: StagedFile = stageInterchanges(new Uint8Array());",
    'export const valid: boolean = isValidIsbn13("9780000000019");',
    "// @ts-expect-error bytes, not text; this fails if the types resolve to any",
    'stageInterchanges("ISA");',
    "",
  ].join("\n"));
  for (const [module, moduleResolution] of [["NodeNext", "NodeNext"], ["ESNext", "Bundler"]]) {
    const compilerOptions = { strict: true, noEmit: true, skipLibCheck: false, target: "ES2022", types: [], module, moduleResolution };
    await writeFile(path.join(project, "tsconfig.json"), JSON.stringify({ compilerOptions, files: ["use.ts"] }));
    await node(tsc, "-p", "tsconfig.json").catch((error: { stdout: string }) => { throw new Error(error.stdout); });
  }
}, 60_000);
