// Writes dist/: a complete package directory with compiled JavaScript and declarations.
// Workspaces keep importing the .ts sources; only the packed file uses this output.
// `node build.mjs <dir>` writes to a new or empty directory instead.
import { existsSync, statSync } from "node:fs";
import { chmod, cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(root, "../..");
const chosen = process.argv[2];
const out = chosen === undefined ? path.join(root, "dist") : path.resolve(chosen);
const source = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));

// Only dist/ is ever emptied: a mistyped or blank directory must not cost anyone their files.
if (chosen === undefined) await rm(out, { recursive: true, force: true });
else if (chosen === "" || (existsSync(out) && (!statSync(out).isDirectory() || (await readdir(out)).length))) {
  console.error(chosen === "" ? "Name the directory to write to." : `${out} is not an empty directory. Choose a new or empty one.`);
  process.exit(1);
}
await mkdir(out, { recursive: true });

const config = ts.getParsedCommandLineOfConfigFile(
  path.join(root, "tsconfig.json"),
  {
    noEmit: false,
    allowImportingTsExtensions: false,
    rewriteRelativeImportExtensions: true,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    declaration: true,
    rootDir: path.join(root, "src"),
    outDir: path.join(out, "lib"),
  },
  { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (diagnostic) => { throw new Error(String(diagnostic.messageText)); } },
);
// The demo is for the repository, not for people who install the package.
const entries = ["index.ts", "isbn.ts", "cli.ts"].map((name) => path.join(root, "src", name));
const program = ts.createProgram(entries, config.options);
// TypeScript rewrites `.ts` imports in JavaScript but leaves them in declarations.
const emitted = program.emit(undefined, (file, text, bom) => {
  ts.sys.writeFile(file, file.endsWith(".d.ts") ? text.replace(/(\bfrom\s+|\bimport\()(["'])(\.{1,2}\/[^"']+)\.ts\2/g, "$1$2$3.js$2") : text, bom);
});
const problems = [...config.errors, ...ts.getPreEmitDiagnostics(program), ...emitted.diagnostics];
if (problems.length) {
  console.error(ts.formatDiagnostics(problems, { getCurrentDirectory: () => repo, getCanonicalFileName: (name) => name, getNewLine: () => "\n" }));
  process.exit(1);
}
await chmod(path.join(out, "lib/cli.js"), 0o755);

const entry = (name) => ({ types: `./lib/${name}.d.ts`, default: `./lib/${name}.js` });
const manifest = {
  name: source.name,
  version: source.version,
  private: true,
  type: source.type,
  license: source.license,
  description: source.description,
  repository: source.repository,
  engines: source.engines,
  exports: { ".": entry("index"), "./isbn": entry("isbn") },
  bin: { endpaper: "./lib/cli.js" },
  sideEffects: false,
};
await writeFile(path.join(out, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);

await cp(path.join(repo, "LICENSE"), path.join(out, "LICENSE"));
await cp(path.join(root, "samples"), path.join(out, "samples"), { recursive: true });
for (const name of ["README.md", "SOURCES.md"]) await cp(path.join(root, name), path.join(out, name));

// A relative link to something that is not shipped goes to GitHub instead.
const github = source.homepage.replace(/\/tree\/main\/.*$/, "");
for (const file of (await readdir(out, { recursive: true })).filter((name) => name.endsWith(".md"))) {
  const markdown = await readFile(path.join(out, file), "utf8");
  const rewritten = markdown.replace(/\]\((?![a-z][a-z0-9+.-]*:|#)([^)#\s]+)(#[^)\s]*)?\)/gi, (link, target, anchor = "") => {
    if (existsSync(path.join(out, path.dirname(file), target))) return link;
    const original = path.resolve(root, path.dirname(file), target);
    const kind = statSync(original).isDirectory() ? "tree" : "blob";
    return `](${github}/${kind}/main/${path.relative(repo, original).split(path.sep).join("/")}${anchor})`;
  });
  if (rewritten !== markdown) await writeFile(path.join(out, file), rewritten);
}
console.log(`Built ${source.name} ${source.version} in ${out}`);
