#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const SALT = "endpaper-oss-hygiene-v1:";
const M1 = 1000000007;
const B1 = 131;
const M2 = 1000000009;
const B2 = 137;

const SCRIPT_PATH = path.resolve(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..");

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "coverage"]);
const SKIP_FILES = new Set(["package-lock.json"]);

export const BUILTIN_FINGERPRINTS = [
  { id: "tenant-01", length: 19, h1: 177307012, h2: 969494220, sha256: "ce89176b44969777216f187f203be7dc24afaba7a50eac6e9106f7a0a5f62f07" },
  { id: "tenant-02", length: 16, h1: 852723445, h2: 314586007, sha256: "c2e12ed0e5935a0e07bc612f725faf9bed97c909262a9d90a275ef4ba6e574e8" },
  { id: "tenant-03", length: 19, h1: 223897824, h2: 450149068, sha256: "3a1ec80f99930818edb7c76142b38861bfab5e936242fa9cd12660734aec7b0e" },
  { id: "tenant-04", length: 11, h1: 926456889, h2: 183949402, sha256: "2cc15c0788ee15f2329c889df86899b342a48eb49a1c2a72050ca1effe0b4975" },
  { id: "tenant-05", length: 7, h1: 592926471, h2: 476954797, sha256: "46e88cb352cdf2dd73fa873a763900fd06c85f57e26181ac0f7b807b799668f9" },
  { id: "tenant-06", length: 7, h1: 689791657, h2: 96145670, sha256: "2ba22385b379dc42ee42816879e8ffb415b70e4911bab9135eb72533a7cb54f2" },
  { id: "tenant-07", length: 10, h1: 898839690, h2: 722669960, sha256: "832487934ac8ce53b6c6c8776061c1cecd72b5bab89141dd6caa0d3f58c265f1" },
  { id: "tenant-08", length: 8, h1: 766276674, h2: 103354010, sha256: "dd586cf96688125bde21c8526b1c22e7d6fa69298c96235dd6cc3be009d9eeb8" },
  { id: "tenant-09", length: 8, h1: 911009625, h2: 765563710, sha256: "96694c6c27631b48cab3a828f74c8ba9de4f40d2fbb0439cf18cf89f44533e8a" },
  { id: "tenant-10", length: 5, h1: 81060441, h2: 774596988, sha256: "890f3a29f6919fb0cb1086398ce4e1d1970291e94073317e8f0936f573b75a82" },
  { id: "infra-01", length: 11, h1: 137510065, h2: 268284790, sha256: "0d3ebb77148bc669507f0fee1e37ede95be3f288b5e58eacbd6c175c4a4e90e5" },
  { id: "infra-02", length: 12, h1: 832503614, h2: 52343808, sha256: "0509d2c2cbd7c7d5f405bb22713e00db04e20cfe382d7fc08317e7df60f79b3f" },
  { id: "infra-03", length: 12, h1: 825999862, h2: 44892794, sha256: "91b38262b4979042233afaed0d8f590392462690e9374cbc0fd3ca2c2ca57f9a" },
  { id: "infra-04", length: 5, h1: 359808989, h2: 694580011, sha256: "f71cde8aa2cf2e2090cd260145b76c149ffaaf573bc40f1dc7cff35578b4a719" },
  { id: "infra-05", length: 12, h1: 875971173, h2: 920451338, sha256: "4a7ae0a8bc149f2c060f6eb21eb4e45733214edde13d96fb1442f450790cba1c" },
  { id: "infra-06", length: 9, h1: 123797949, h2: 690390099, sha256: "c44a8501cd299b2ccd910270c49c0245da576ce87a4c3a852f29b3c8671d4f04" },
  { id: "contact-01", length: 10, h1: 829119952, h2: 55812568, sha256: "2c2c87fe2d059acccbff8f74ca77d5f1dc3725267b0a0e083f8365e709c891bf" },
  { id: "contact-02", length: 16, h1: 389338209, h2: 146450180, sha256: "91dbca25ea5c965592c4ab383d4a2506089e6eaccf244a800b3e91a0bbd7cd44" },
  { id: "person-01", length: 9, h1: 78838136, h2: 389255115, sha256: "d13de2763a4c0e382c2a7afbde7d140dd4b03bf728d9abd0b3a6d24c2178f5a4" },
  { id: "person-02", length: 6, h1: 226469787, h2: 809178465, sha256: "9320298d96dc83b0bacf166a8f5c69f20547ccbbf34402788fe7f67ed2225c81" },
];

export const SECRET_PATTERNS = [
  {
    id: "secret-private-key",
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/,
  },
  {
    id: "secret-token-prefix",
    pattern: /\b(?:sk_live_[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/,
  },
  {
    id: "secret-dev-home-path",
    pattern: /(?:^|[\s"'`(])\/home\/[a-z][a-z0-9._-]{1,31}\//,
  },
];

function mod(value, m) {
  return ((value % m) + m) % m;
}

/**
 * Polynomial rolling hash over UTF-16 code units, using exact Number arithmetic.
 * Returns { h1, h2 }.
 */
export function hashText(text) {
  let h1 = 0;
  let h2 = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = (h1 * B1 + c) % M1;
    h2 = (h2 * B2 + c) % M2;
  }
  return { h1, h2 };
}

export function createFingerprint(id, term) {
  const lower = String(term).toLowerCase();
  const { h1, h2 } = hashText(lower);
  const sha256 = crypto
    .createHash("sha256")
    .update(SALT + lower)
    .digest("hex");
  return { id, length: lower.length, h1, h2, sha256 };
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function locate(lineStarts, index) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= index) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: index - lineStarts[lo] + 1 };
}

function sha256Salted(lowerSlice) {
  return crypto.createHash("sha256").update(SALT + lowerSlice).digest("hex");
}

export function scanText(
  content,
  { fingerprints = BUILTIN_FINGERPRINTS, secretPatterns = SECRET_PATTERNS } = {},
) {
  const text = String(content);
  const findings = [];
  const lower = text.toLowerCase();
  const lineStarts = buildLineStarts(lower);
  const originalLineStarts = lineStarts.length === buildLineStarts(text).length
    ? lineStarts
    : buildLineStarts(text);

  // Group fingerprint rules by length and rolling hash key.
  const byLength = new Map();
  for (const fp of fingerprints) {
    if (!fp || !Number.isInteger(fp.length) || fp.length <= 0) continue;
    let table = byLength.get(fp.length);
    if (!table) {
      table = new Map();
      byLength.set(fp.length, table);
    }
    const key = `${fp.h1}:${fp.h2}`;
    const list = table.get(key);
    if (list) list.push(fp);
    else table.set(key, [fp]);
  }

  const n = lower.length;

  for (const [length, table] of byLength) {
    if (length > n) continue;

    // Precompute B^(length - 1) mod M for rolling removal.
    let pow1 = 1;
    let pow2 = 1;
    for (let i = 0; i < length - 1; i += 1) {
      pow1 = (pow1 * B1) % M1;
      pow2 = (pow2 * B2) % M2;
    }

    let h1 = 0;
    let h2 = 0;
    for (let i = 0; i < length; i += 1) {
      const c = lower.charCodeAt(i);
      h1 = (h1 * B1 + c) % M1;
      h2 = (h2 * B2 + c) % M2;
    }

    for (let i = 0; i <= n - length; i += 1) {
      if (i > 0) {
        const out = lower.charCodeAt(i - 1);
        const inc = lower.charCodeAt(i + length - 1);
        h1 = mod(h1 - out * pow1, M1);
        h1 = (h1 * B1 + inc) % M1;
        h2 = mod(h2 - out * pow2, M2);
        h2 = (h2 * B2 + inc) % M2;
      }

      const candidates = table.get(`${h1}:${h2}`);
      if (!candidates) continue;
      const slice = lower.slice(i, i + length);
      const digest = sha256Salted(slice);
      for (const rule of candidates) {
        if (digest === rule.sha256) {
          const { line, column } = locate(lineStarts, i);
          findings.push({ ruleId: rule.id, line, column, kind: "fingerprint" });
        }
      }
    }
  }

  // Structural secret / path patterns.
  for (const spec of secretPatterns) {
    const pattern = spec.pattern;
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
    const re = new RegExp(pattern.source, flags);
    let match;
    while ((match = re.exec(text)) !== null) {
      let index = match.index;
      if (match[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      const slash = match[0].indexOf("/home/");
      if (slash > 0) index += slash;
      const { line, column } = locate(originalLineStarts, index);
      findings.push({ ruleId: spec.id, line, column, kind: "secret" });
    }
  }

  findings.sort(
    (a, b) =>
      a.line - b.line ||
      a.column - b.column ||
      a.ruleId.localeCompare(b.ruleId) ||
      a.kind.localeCompare(b.kind),
  );
  return findings;
}

function isBinaryBuffer(buf) {
  return buf.includes(0);
}

export function collectFiles(rootDir) {
  const root = path.resolve(rootDir);
  const files = [];

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.name === ".git") continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (SKIP_FILES.has(entry.name)) continue;
      if (path.resolve(full) === SCRIPT_PATH) continue;

      let buf;
      try {
        buf = fs.readFileSync(full);
      } catch {
        continue;
      }
      if (isBinaryBuffer(buf)) continue;

      const rel = path.relative(root, full).split(path.sep).join("/");
      files.push(rel);
    }
  }

  walk(root);
  files.sort();
  return files;
}

export function scanDirectory(rootDir, options = {}) {
  const root = path.resolve(rootDir);
  const files = collectFiles(root);
  const findings = [];
  for (const rel of files) {
    const full = path.join(root, ...rel.split("/"));
    let content;
    try {
      content = fs.readFileSync(full, "utf8");
    } catch {
      continue;
    }
    for (const finding of scanText(content, options)) {
      findings.push({ ...finding, file: rel, relPath: rel });
    }
  }
  return { scannedFiles: files.length, findings };
}

function parseArgs(argv) {
  let root = REPO_ROOT;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") {
      const value = argv[i + 1];
      if (!value) {
        throw new Error("--root requires a directory argument");
      }
      root = path.resolve(value);
      i += 1;
    } else if (arg.startsWith("--root=")) {
      root = path.resolve(arg.slice("--root=".length));
    }
  }
  return { root };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  let root;
  try {
    ({ root } = parseArgs(process.argv.slice(2)));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }

  const { scannedFiles, findings } = scanDirectory(root);
  if (findings.length > 0) {
    for (const finding of findings) {
      process.stderr.write(
        `${finding.relPath}:${finding.line}:${finding.column} [${finding.ruleId}]\n`,
      );
    }
    process.exit(1);
  }
  process.stdout.write(
    `OSS hygiene check passed (${scannedFiles} files scanned, 0 findings).\n`,
  );
  process.exit(0);
}
