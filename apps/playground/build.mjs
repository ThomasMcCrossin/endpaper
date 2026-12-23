// Writes dist/index.html: the whole page in one file, samples included. Same sources, same bytes.
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.dirname(fileURLToPath(import.meta.url));
const source = (name) => path.join(root, "src", name);
const samplesDir = path.resolve(root, "../../packages/edi/samples");
const expected = JSON.parse(await readFile(path.join(samplesDir, "expected.json"), "utf8"));

const samples = [];
for (const [folder, group] of [["good", "Good files"], ["broken", "Broken files"]]) {
  for (const file of (await readdir(path.join(samplesDir, folder))).filter((f) => f.endsWith(".edi")).sort()) {
    samples.push({
      group,
      name: file,
      description: expected.find((entry) => entry.path === `${folder}/${file}`)?.description ?? "A sample file.",
      text: await readFile(path.join(samplesDir, folder, file), "utf8"),
    });
  }
}

const bundle = async (entry, extra) =>
  (await build({ absWorkingDir: root, entryPoints: [source(entry)], bundle: true, minify: true, write: false, target: "es2022", charset: "utf8", ...extra }))
    .outputFiles[0].text.trim();

const script = await bundle("app.ts", { format: "iife", define: { __SAMPLES__: JSON.stringify(samples) } });
const styles = await bundle("styles.css", {});
// Either would end its block early and leave the hash wrong.
if (/<\/script|<!--/i.test(script) || /<\/style/i.test(styles)) throw new Error("A bundle holds text that would break out of its HTML block.");

const hash = (content) => `'sha256-${createHash("sha256").update(content).digest("base64")}'`;
const csp = [
  "default-src 'none'",
  `script-src ${hash(script)}`,
  `style-src ${hash(styles)}`,
  // The empty icon, so the browser does not go looking for one.
  "img-src data:",
  // The script's own worker.
  "worker-src blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

const html = (await readFile(source("index.html"), "utf8"))
  .replace("__CSP__", () => csp)
  .replace("__STYLES__", () => styles)
  .replace("__SCRIPT__", () => script);

// Only dist/ is ever emptied: a mistyped or blank directory must not cost anyone their files.
const chosen = process.argv[2];
const out = chosen === undefined ? path.join(root, "dist") : path.resolve(chosen);
if (chosen === undefined) await rm(out, { recursive: true, force: true });
else if (chosen === "" || (existsSync(out) && (!statSync(out).isDirectory() || (await readdir(out)).length))) {
  console.error(chosen === "" ? "Name the directory to write to." : `${out} is not an empty directory. Choose a new or empty one.`);
  process.exit(1);
}
await mkdir(out, { recursive: true });
await writeFile(path.join(out, "index.html"), html);
console.log(`Built index.html, ${Buffer.byteLength(html)} bytes`);
