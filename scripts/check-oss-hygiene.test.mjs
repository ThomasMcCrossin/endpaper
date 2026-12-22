import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  ALLOWED,
  HygieneError,
  RULES,
  collectFiles,
  loadDenylist,
  scanDirectory,
  scanText,
} from "./check-oss-hygiene.mjs";

const SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "check-oss-hygiene.mjs");
const asRoot = process.getuid?.() === 0;

// Samples are put together from fragments so this file holds no literal match.
const j = (...parts) => parts.join("");
const ip = (...octets) => octets.join(".");
const run = (length, char = "a") => char.repeat(length);
const mail = (local, domain) => `${local}@${domain}`;
const keyHeader = (kind) => j("-----BEGIN ", kind, "PRIVATE", " KEY-----");

const ids = (text, options) => scanText(text, options).map((finding) => finding.rule);

const CASES = {
  "private-key": {
    hits: ["", "RSA ", "EC ", "DSA ", "OPENSSH ", "ENCRYPTED "]
      .map(keyHeader)
      .concat(j("-----BEGIN PGP ", "PRIVATE KEY BLOCK-----")),
    misses: [j("-----BEGIN ", "PUBLIC KEY-----"), j("-----BEGIN ", "CERTIFICATE-----")],
  },
  "stripe-live-key": {
    hits: [j("sk_", "live_", run(24)), j("rk_", "live_", run(24))],
    misses: [j("sk_", "test_", run(24)), j("sk_", "live_", "123"), j("task_", "live_", run(24))],
  },
  "stripe-webhook-secret": {
    hits: [j("wh", "sec_", run(32))],
    misses: [j("wh", "sec_", "123"), j("wh", "sec_", "platform")],
  },
  "github-token": {
    hits: ["p", "o", "u", "s", "r"]
      .map((kind) => j("gh", kind, "_", run(36)))
      .concat(j("github_", "pat_", run(60))),
    misses: [j("gh", "p_", "short"), j("github_", "pat_", "name"), j("high_", run(36))],
  },
  "aws-access-key": {
    hits: [j("AK", "IA", run(16, "A")), j("AS", "IA", run(16, "7"))],
    misses: [j("AK", "IA", "EXAMPLE"), j("AK", "IA", run(17, "A"))],
  },
  "anthropic-key": {
    hits: [j("sk-", "ant-", "api03-", run(30))],
    misses: [j("sk-", "ant-", "key"), j("task-", "ant-", run(30))],
  },
  "openai-key": {
    hits: [
      j("sk-", "proj-", run(30)), j("sk-", "svcacct-", run(30)), j("sk-", "admin-", run(30)),
      j("sk-", run(20), "T3Blbk", "FJ", run(20)),
    ],
    misses: [j("sk-", "proj-", "xxxx"), j("desk-", "proj-", run(30))],
  },
  "slack-token": {
    hits: ["xoxb", "xoxp", "xoxa", "xoxr", "xoxs", "xapp"].map((kind) => j(kind, "-", "123456789012-", run(20))),
    misses: [j("xox", "b-your-token-goes-here"), j("xox", "b-1234")],
  },
  "google-api-key": {
    hits: [j("AI", "za", run(35))],
    misses: [j("AI", "za", run(34)), j("AI", "za", run(36))],
  },
  "resend-key": {
    hits: [j("re", "_", run(8), "_", run(24)), j("re", "_", run(32))],
    misses: [j("re", "_order_lines_by_supplier_and_date"), j("re", "_123456789"), j("more", "_", run(32))],
  },
  "npm-token": {
    hits: [j("np", "m_", run(36))],
    misses: [j("np", "m_config_registry"), j("np", "m_", run(35))],
  },
  "sendgrid-key": {
    hits: [j("S", "G.", run(22), ".", run(43))],
    misses: [j("S", "G.", "x.y"), "MSG.header.value"],
  },
  "linux-home-path": {
    hits: [j("/ho", "me/pat/notes"), j('"/ho', 'me/pat"'), j("file:///ho", "me/pat")],
    misses: [j("https://example.com/ho", "me/page"), j("src/ho", "me/page.ts"), j("/ho", "me/<name>"), j("/ho", "me/")],
  },
  "macos-home-path": {
    hits: [j("/Us", "ers/pat/notes")],
    misses: [j("https://example.com/Us", "ers/pat"), j("/us", "ers/123"), j("/Us", "ers/<name>")],
  },
  "windows-home-path": {
    hits: [j("C:", "\\", "Users", "\\", "pat"), j("C:", "\\\\", "Users", "\\\\", "pat")],
    misses: [j("C:", "\\", "Program Files"), j("C:", "\\", "Users", "\\", "<name>")],
  },
  "private-ipv4": {
    hits: [
      ip(10, 0, 0, 7),
      ip(172, 16, 0, 1),
      ip(172, 31, 255, 255),
      ip(192, 168, 1, 20),
      ip(100, 64, 0, 1),
      ip(100, 127, 255, 254),
      `see ${ip(10, 1, 2, 3)}.`,
    ],
    misses: [
      ip(10, 0, 0),
      ip(10, 0, 0, 256),
      ip(10, 0, 0, 1, 5),
      ip(1, 10, 0, 0, 1),
      ip(172, 15, 0, 1),
      ip(172, 32, 0, 1),
      ip(192, 169, 0, 1),
      ip(100, 63, 0, 1),
      ip(100, 128, 0, 1),
      ip(127, 0, 0, 1),
    ],
  },
  "tailscale-name": {
    hits: [j("till.tail1234", ".ts", ".net"), j("https://box", ".TS", ".net/x")],
    misses: [j("the .ts", ".net suffix"), j("facts", ".network"), j("a.ts", ".net.example.com")],
  },
  "tailscale-ipv6": {
    hits: [j("fd7a:", "115c:", "a1e0::1"), j("[FD7A:", "115C:", "A1E0:ab12::1]")],
    misses: [j("fd7a:", "115c:", "a1e1::1"), "fd00::1"],
  },
  "email-address": {
    hits: [
      mail("pat", "bookshop.ca"),
      mail("first.last+tag", "mail.shop.co.uk"),
      `Write to ${mail("pat", "bookshop.ca")}.`,
      mail("pat", "example.com.evil.io"),
      mail("pat", "notexample.com"),
      mail("someone", "anthropic.com"),
    ],
    misses: [
      ...["example.com", "example.org", "example.net", "example.ca", "mail.example.com"].map((d) => mail("pat", d)),
      ...["shop.test", "shop.example", "shop.invalid", "app.localhost"].map((d) => mail("pat", d)),
      mail("123+pat", "users.noreply.github.com"),
      mail("noreply", "anthropic.com"),
      mail("pkg", "1.2.3"),
      mail("pkg", "4.0.0-beta.rc"),
      "@scope/pkg@^1",
      `${mail("git", "github.com")}:owner/repo.git`,
      `ssh://${mail("git", "github.com")}/owner/repo`,
      mail("icon", "2x.png"),
      "@media (max-width: 40em) {}",
      "@Component({})",
      "uses: actions/checkout@v4",
    ],
  },
};

const tmpDirs = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tree(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oss-hygiene-test-"));
  tmpDirs.push(root);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  return root;
}

function cli(...args) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], { encoding: "utf8" });
}

function git(cwd, ...args) {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  expect(spawnSync("git", args, { cwd, env }).status).toBe(0);
}

describe("built-in rules", () => {
  it("has a sample set for every rule", () => {
    expect(RULES.map((rule) => rule.id).sort()).toEqual(Object.keys(CASES).sort());
  });

  for (const [id, { hits, misses }] of Object.entries(CASES)) {
    it(`${id} finds its samples and leaves near misses alone`, () => {
      for (const sample of hits) expect(ids(sample), sample).toEqual([id]);
      for (const sample of misses) expect(ids(sample), sample).toEqual([]);
    });
  }

  it("reports line and the column of the match itself", () => {
    const text = `one\r\ncd ${j("/ho", "me/pat")}`;
    expect(scanText(text, { file: "a.txt" })).toEqual([
      { file: "a.txt", line: 2, column: 4, rule: "linux-home-path" },
    ]);
  });

  it("applies only token, key and denylist rules to the package lock", () => {
    const text = [mail("pat", "bookshop.ca"), ip(10, 0, 0, 7), j("np", "m_", run(36)), keyHeader(""), "Zanzibar"].join("\n");
    expect(ids(text, { file: "package-lock.json", denylist: ["zanzibar"] })).toEqual([
      "npm-token",
      "private-key",
      "local-denylist",
    ]);
  });

  it("scans a 5 MB single line quickly", () => {
    const units = ["a", "a.", "a-", "1.", "10.", "a@", "@a.", "/home/", "re_", "SG.", "sk-ant-"];
    const size = Math.ceil((5 * 1024 * 1024) / units.length);
    const line = units.map((unit) => unit.repeat(Math.ceil(size / unit.length))).join(" ");
    const started = performance.now();
    scanText(line, { denylist: ["zanzibar"] });
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("key boundaries and slow lines", () => {
  const key = j("sk_", "live_", run(24));

  it("finds a key after an escaped newline or a URL-encoded character", () => {
    expect(ids(`"FOO=1\\n${key}"`)).toEqual(["stripe-live-key"]);
    expect(ids(`?key%3D${key}`)).toEqual(["stripe-live-key"]);
    expect(ids(`man${key}`)).toEqual([]);
  });

  it("reads a very long run of dashes after an @ quickly", () => {
    const started = performance.now();
    expect(ids(`x@${run(1_000_000, "-")}a`)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("allowed literals", () => {
  it("lets each listed value through in its own file only", () => {
    expect(ALLOWED).toHaveLength(2);
    for (const { file, rule, value, reason } of ALLOWED) {
      expect(reason).not.toBe("");
      expect(ids(value, { file })).toEqual([]);
      expect(ids(value, { file: "packages/worker/test/other.test.ts" })).toEqual([rule]);
      expect(ids(ip(10, 9, 9, 9), { file })).toEqual([rule]);
    }
  });
});

describe("file collection", () => {
  it("skips tool output, git data, symlinks and binary files", () => {
    const root = tree({
      "a.txt": "clean",
      ".git": "gitdir: elsewhere",
      "node_modules/x.js": "x",
      "dist/x.js": "x",
      "coverage/x.js": "x",
      ".wrangler/x": "x",
      "sub/.cloudflare/x": "x",
      "sub/b.bin": "\0binary",
    });
    fs.symlinkSync(path.join(root, "a.txt"), path.join(root, "link.txt"));
    expect(collectFiles(root)).toEqual(["a.txt", "sub/b.bin"]);
    expect(scanDirectory(root).scannedFiles).toEqual(["a.txt"]);
  });
});

describe("local denylist", () => {
  it("ignores comments and blank lines", () => {
    const root = tree({ ".oss-hygiene.local": "# note\n\n  Zanzibar  \r\n" });
    expect(loadDenylist(root)).toEqual(["Zanzibar"]);
    expect(loadDenylist(tree())).toEqual([]);
  });

  it("matches without regard to case and never prints the term or the line", () => {
    const root = tree({ ".oss-hygiene.local": "Zanzibar\n", "a.txt": "secretive ZANZIBAR words\n" });
    const result = cli("--root", root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a.txt:1:11 local-denylist");
    expect(result.stderr).toContain("(1 findings)");
    for (const output of [result.stdout, result.stderr]) {
      expect(output.toLowerCase()).not.toContain("zanzibar");
      expect(output).not.toContain("secretive");
    }
  });

  it("reads a named file and does not scan it", () => {
    const root = tree({ "terms.txt": "Zanzibar\n", "a.txt": "zanzibar" });
    const result = cli("--root", root, `--denylist=${path.join(root, "terms.txt")}`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("(1 findings)");
  });

  it("exits 2 when a named file is missing", () => {
    const root = tree({ "a.txt": "clean" });
    const result = cli("--root", root, "--denylist", path.join(root, "missing.txt"));
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("missing.txt");
  });

  it("exits 2 when git tracks the file, without naming a term", () => {
    const root = tree({ ".oss-hygiene.local": "Zanzibar\n", "a.txt": "clean" });
    git(root, "init", "-q");
    expect(cli("--root", root).status).toBe(0);
    git(root, "add", "-f", ".oss-hygiene.local");
    const result = cli("--root", root);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Git tracks the denylist file");
    expect(`${result.stdout}${result.stderr}`.toLowerCase()).not.toContain("zanzibar");
  });
});

describe("command line", () => {
  it("exits 0 with a file count when clean", () => {
    const result = cli("--root", tree({ "a.txt": "clean", "b.txt": "clean" }));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("OSS hygiene check passed (2 files scanned, 0 findings).\n");
  });

  it("exits 1 on a finding and does not print the matched text", () => {
    const token = j("np", "m_", run(36));
    const result = cli(`--root=${tree({ "a.txt": `x ${token}` })}`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a.txt:1:3 npm-token");
    expect(`${result.stdout}${result.stderr}`).not.toContain(token);
  });

  it("exits 2 on unknown or incomplete arguments", () => {
    for (const args of [["--verbose"], ["extra"], ["--root"], ["--denylist"], ["--root="]]) {
      expect(cli(...args).status, args.join(" ")).toBe(2);
    }
  });

  it("exits 2 for a missing root, a file as root and an empty tree", () => {
    const root = tree({ "a.txt": "clean" });
    for (const bad of [path.join(root, "nope"), path.join(root, "a.txt"), tree()]) {
      const result = cli("--root", bad);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(bad);
    }
    expect(() => scanDirectory(tree({ "only.bin": "\0" }))).toThrow(HygieneError);
  });

  it.skipIf(asRoot)("exits 2 and names an unreadable file", () => {
    const root = tree({ "a.txt": "clean", "locked.txt": "clean" });
    fs.chmodSync(path.join(root, "locked.txt"), 0o000);
    const result = cli("--root", root);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(path.join(root, "locked.txt"));
  });

  it.skipIf(asRoot)("exits 2 and names an unreadable directory", () => {
    const root = tree({ "a.txt": "clean", "locked/b.txt": "clean" });
    const locked = path.join(root, "locked");
    fs.chmodSync(locked, 0o000);
    try {
      const result = cli("--root", root);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(locked);
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  });
});
