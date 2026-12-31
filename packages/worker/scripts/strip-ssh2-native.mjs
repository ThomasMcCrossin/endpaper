#!/usr/bin/env node
// Cloudflare Workers cannot load native `.node` addons, and `cloudflare.config.ts` does not expose
// esbuild module aliases. `ssh2` treats its optional C++ addons as pure-JS fallbacks (wrapped in
// `try { require(...) } catch {}`), so before bundling on a host with `node-gyp` installed we remove
// ssh2's own compiled addon, and the whole `cpu-features` package: its entry file requires its addon
// outside any `try`, so it cannot be bundled without that file either.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const workerDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const roots = [path.join(workerDir, "node_modules"), path.join(workerDir, "..", "..", "node_modules")];
const optionalAddons = [
  path.join("ssh2", "lib", "protocol", "crypto", "build", "Release", "sshcrypto.node"),
  "cpu-features",
];

for (const root of roots) {
  for (const rel of optionalAddons) {
    fs.rmSync(path.join(root, rel), { recursive: true, force: true });
  }
}
