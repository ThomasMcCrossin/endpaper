// Writes dist/: the hashed app shell, sw.js and precache.json. Same sources, same bytes.
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(root, process.argv[2] ?? "dist");
const source = (name) => path.join(root, "src", name);
const hash = (content) => createHash("sha256").update(content).digest("hex").slice(0, 10);
const common = { absWorkingDir: root, bundle: true, minify: true, write: false, target: "es2022", charset: "utf8" };

const bundle = async (entry, extra = {}) =>
  (await build({ ...common, entryPoints: [source(entry)], format: "esm", ...extra })).outputFiles[0].contents;

const files = new Map();
const emit = (stem, ext, content) => {
  const name = `${stem}-${hash(content)}.${ext}`;
  files.set(name, content);
  return name;
};

const script = emit("app", "js", await bundle("app/boot.ts"));
const styles = emit("styles", "css", await bundle("app/styles.css", { format: undefined }));
const icon = emit("icon", "svg", await readFile(source("app/icon.svg")));
const manifest = emit(
  "manifest",
  "webmanifest",
  Buffer.from((await readFile(source("app/manifest.webmanifest"), "utf8")).replaceAll("__ICON__", icon)),
);
const html = (await readFile(source("app/index.html"), "utf8"))
  .replace("__MANIFEST__", manifest)
  .replace("__ICON__", icon)
  .replace("__STYLES__", styles)
  .replace("__SCRIPT__", script);
files.set("index.html", Buffer.from(html));

const precache = [...files.keys()].sort();
// The worker's own source is part of the version, so a change to it alone still ships a new cache.
const workerSource = await bundle("sw.ts", { define: { __VERSION__: '""', __FILES__: "[]" }, format: "iife" });
const version = hash(Buffer.concat([...precache.map((name) => Buffer.from(`${name}\n`)), files.get("index.html"), workerSource]));
const worker = await bundle("sw.ts", {
  format: "iife",
  define: { __VERSION__: JSON.stringify(version), __FILES__: JSON.stringify(precache) },
});

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
for (const [name, content] of files) await writeFile(path.join(out, name), content);
await writeFile(path.join(out, "sw.js"), worker);
await writeFile(path.join(out, "precache.json"), `${JSON.stringify({ version, files: precache }, null, 2)}\n`);
console.log(`Built ${precache.length} files, version ${version}`);
