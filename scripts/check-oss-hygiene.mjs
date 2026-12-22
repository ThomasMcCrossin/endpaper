#!/usr/bin/env node
// Repository hygiene check: secrets, home directory paths, private network
// addresses and real email addresses must not be committed. Matched text is
// never printed, only where it is and which rule found it.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DENYLIST_FILE = ".oss-hygiene.local";
const DENYLIST_RULE = "local-denylist";
const LOCKFILE = "package-lock.json";
const SKIP_DIRS = new Set(["node_modules", "dist", "coverage", ".wrangler", ".cloudflare"]);
const BINARY_PROBE_BYTES = 8192;

// Every pattern starts from a fixed prefix or a lookbehind and repeats only
// single character classes, so a very long line is still scanned quickly.

// Rules marked `lockfile` also apply to the package lock file.
// A key may follow an escaped newline or tab, or a URL-encoded character.
const KEY_START = "(?:(?<![A-Za-z0-9_])|(?<=\\\\[nrt])|(?<=%[0-9A-Fa-f]{2}))";
const secret = (id, body) => ({ id, pattern: new RegExp(`${KEY_START}(?:${body})`, "g"), lockfile: true });

const OCTET = "(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)";
const PRIVATE_IPV4 = [
  `10\\.${OCTET}`,
  "172\\.(?:1[6-9]|2\\d|3[01])",
  "192\\.168",
  "100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])",
].join("|");

const EXAMPLE_DOMAIN = /(?:^|\.)(?:example\.(?:com|org|net|ca)|test|example|invalid|localhost)$/;

function isReportableEmail(match) {
  const [address, local = "", rawDomain = ""] = match;
  let end = rawDomain.length;
  while (end > 0 && ".-".includes(rawDomain.charAt(end - 1))) end -= 1;
  const domain = rawDomain.slice(0, end).toLowerCase();
  const labels = domain.split(".");
  const last = labels.at(-1) ?? "";
  if (labels.length < 2 || !/^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(last)) return false;
  // Package versions (name@1.2.3-rc.one) and scaled images (icon@2x.png).
  if (/^v?\d+\.\d+\./.test(domain) || /^\d+x\./.test(domain)) return false;
  // Git SSH remotes.
  const next = match.input.charAt(match.index + address.length);
  if (local === "git" && (next === ":" || next === "/")) return false;
  if (EXAMPLE_DOMAIN.test(domain) || domain === "users.noreply.github.com") return false;
  return !(local.toLowerCase() === "noreply" && domain === "anthropic.com");
}

export const RULES = [
  {
    id: "private-key",
    pattern: /-----BEGIN (?:(?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED) )?PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/g,
    lockfile: true,
  },
  secret("stripe-live-key", "(?:sk|rk)_live_[A-Za-z0-9]{16,}"),
  secret("stripe-webhook-secret", "whsec_[A-Za-z0-9+/=]{24,}"),
  secret("github-token", "gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}"),
  secret("aws-access-key", "(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Za-z])"),
  secret("anthropic-key", "sk-ant-[A-Za-z0-9_-]{20,}"),
  secret("openai-key", "sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}"),
  secret("slack-token", "(?:xox[bpars]|xapp)-\\d[A-Za-z0-9-]{14,}"),
  secret("google-api-key", "AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])"),
  secret("resend-key", "re_(?:[A-Za-z0-9]{1,16}_)?[A-Za-z0-9]{20,}"),
  secret("npm-token", "npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])"),
  secret("sendgrid-key", "SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{30,}"),
  // The lookbehind keeps URL and relative paths such as site.com/home/page out.
  { id: "linux-home-path", pattern: /(?<![A-Za-z0-9_.~%@-])\/home\/[A-Za-z0-9_][A-Za-z0-9_.-]*/g },
  { id: "macos-home-path", pattern: /(?<![A-Za-z0-9_.~%@-])\/Users\/[A-Za-z0-9_][A-Za-z0-9_.-]*/g },
  { id: "windows-home-path", pattern: /(?<![A-Za-z0-9])[A-Za-z]:\\{1,2}[Uu]sers\\{1,2}[A-Za-z0-9_][A-Za-z0-9_.-]*/g },
  {
    id: "private-ipv4",
    pattern: new RegExp(`(?<![\\d.])(?:${PRIVATE_IPV4})\\.${OCTET}\\.${OCTET}(?!\\d|\\.\\d)`, "g"),
  },
  { id: "tailscale-name", pattern: /(?<![A-Za-z0-9-])[A-Za-z0-9-]+\.ts\.net(?!\.?[A-Za-z0-9-])/gi },
  { id: "tailscale-ipv6", pattern: /(?<![0-9a-f])fd7a:115c:a1e[0](?![0-9a-f])[0-9a-f:]*/gi },
  {
    id: "email-address",
    pattern: /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+)/g,
    accept: isReportableEmail,
  },
];

// Exact text that one rule may match in one file.
export const ALLOWED = [
  {
    file: "packages/worker/test/partners.test.ts",
    rule: "private-ipv4",
    value: ["10", "0", "0", "5"].join("."),
    reason: "Tests that a partner host on a private address is refused.",
  },
  {
    file: "packages/worker/test/platform.test.ts",
    rule: "private-ipv4",
    value: ["10", "0", "0", "1"].join("."),
    reason: "Tests that a tenant hostname on a private address is refused.",
  },
];

/** A problem that stops the check from giving an answer (exit code 2). */
export class HygieneError extends Error {}

const failure = (what, target, err) => new HygieneError(`${what} ${target} (${err?.code ?? "unknown error"})`);

export function scanText(text, { file = "", denylist = [] } = {}) {
  const lockfile = path.posix.basename(file) === LOCKFILE;
  const rules = lockfile ? RULES.filter((rule) => rule.lockfile) : RULES;
  const allowed = ALLOWED.filter((entry) => entry.file === file);
  const terms = denylist.map((term) => term.toLowerCase()).filter((term) => term !== "");
  const findings = [];

  text.split(/\r\n|\r|\n/).forEach((line, index) => {
    const add = (column, rule) => findings.push({ file, line: index + 1, column, rule });
    for (const { id, pattern, accept } of rules) {
      for (const match of line.matchAll(pattern)) {
        if (accept && !accept(match)) continue;
        if (allowed.some((entry) => entry.rule === id && entry.value === match[0])) continue;
        add(match.index + 1, id);
      }
    }
    if (terms.length === 0) return;
    const lower = line.toLowerCase();
    const columns = new Set();
    for (const term of terms) {
      for (let at = lower.indexOf(term); at !== -1; at = lower.indexOf(term, at + 1)) columns.add(at + 1);
    }
    for (const column of columns) add(column, DENYLIST_RULE);
  });

  return findings;
}

/** Paths of every file under the root, relative and `/`-separated. Symlinks are not followed. */
export function collectFiles(rootDir) {
  const root = path.resolve(rootDir);
  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      throw failure("Cannot read directory", dir, err);
    }
    for (const entry of entries) {
      if (entry.name === ".git" || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full);
      } else if (entry.isFile()) {
        files.push(path.relative(root, full).split(path.sep).join("/"));
      }
    }
  };
  walk(root);
  return files.sort();
}

function isTrackedByGit(file) {
  const env = { ...process.env, LC_ALL: "C" };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  const run = spawnSync("git", ["ls-files", "--error-unmatch", "--", path.basename(file)], {
    cwd: path.dirname(file),
    env,
    encoding: "utf8",
  });
  if (run.status === 0) return true;
  if (run.status === 1 || /not a git repository/i.test(run.stderr ?? "")) return false;
  throw new HygieneError(`Cannot ask git whether it tracks the denylist file ${file}.`);
}

/**
 * Terms from the local denylist: `.oss-hygiene.local` at the root, or the named
 * file. Only a missing default file is allowed.
 */
export function loadDenylist(rootDir, file) {
  const fallback = path.join(path.resolve(rootDir), DENYLIST_FILE);
  const target = file === undefined ? fallback : path.resolve(file);
  let text;
  try {
    text = fs.readFileSync(target, "utf8");
  } catch (err) {
    if (file === undefined && err?.code === "ENOENT") return [];
    throw failure("Cannot read the denylist file", target, err);
  }
  if (isTrackedByGit(target)) {
    throw new HygieneError(`Git tracks the denylist file ${target}. Remove it from git; it must stay private.`);
  }
  return text
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

export function scanDirectory(rootDir, { denylistFile } = {}) {
  const root = path.resolve(rootDir);
  let stats;
  try {
    stats = fs.statSync(root);
  } catch (err) {
    throw failure("Cannot read the root directory", root, err);
  }
  if (!stats.isDirectory()) throw new HygieneError(`The root is not a directory: ${root}`);

  const denylist = loadDenylist(root, denylistFile);
  const skipped = new Set([path.join(root, DENYLIST_FILE)]);
  if (denylistFile !== undefined) skipped.add(path.resolve(denylistFile));

  const scannedFiles = [];
  const findings = [];
  for (const file of collectFiles(root)) {
    const full = path.join(root, ...file.split("/"));
    if (skipped.has(full)) continue;
    let buffer;
    try {
      buffer = fs.readFileSync(full);
    } catch (err) {
      throw failure("Cannot read file", full, err);
    }
    if (buffer.subarray(0, BINARY_PROBE_BYTES).includes(0)) continue;
    scannedFiles.push(file);
    for (const finding of scanText(buffer.toString("utf8"), { file, denylist })) findings.push(finding);
  }
  if (scannedFiles.length === 0) throw new HygieneError(`No files were scanned under ${root}`);
  return { scannedFiles, findings };
}

function parseArgs(argv) {
  const options = { root: REPO_ROOT, denylistFile: undefined };
  const keys = { "--root": "root", "--denylist": "denylistFile" };
  const args = [...argv];
  while (args.length > 0) {
    const arg = args.shift() ?? "";
    const equals = arg.indexOf("=");
    const name = equals === -1 ? arg : arg.slice(0, equals);
    if (!Object.hasOwn(keys, name)) throw new HygieneError(`Unknown argument: ${name}`);
    const value = equals === -1 ? args.shift() : arg.slice(equals + 1);
    if (!value || (equals === -1 && value.startsWith("--"))) throw new HygieneError(`${name} needs a path.`);
    options[keys[name]] = path.resolve(value);
  }
  return options;
}

function main(argv) {
  try {
    const { root, denylistFile } = parseArgs(argv);
    const { scannedFiles, findings } = scanDirectory(root, { denylistFile });
    if (findings.length === 0) {
      process.stdout.write(`OSS hygiene check passed (${scannedFiles.length} files scanned, 0 findings).\n`);
      return 0;
    }
    const lines = findings.map((f) => `${f.file}:${f.line}:${f.column} ${f.rule}`);
    process.stderr.write(`OSS hygiene check failed (${findings.length} findings):\n${lines.join("\n")}\n`);
    return 1;
  } catch (err) {
    process.stderr.write(`OSS hygiene check could not run: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isEntryPoint()) process.exitCode = main(process.argv.slice(2));
