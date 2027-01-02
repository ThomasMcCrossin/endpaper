import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ALLOWED, main, RULES, scanDirectory, scanText } from "./check-oss-hygiene.mjs";

const SCRIPT = fileURLToPath(new URL("check-oss-hygiene.mjs", import.meta.url));

// Samples are put together from fragments so this file holds no literal match.
const j = (...parts) => parts.join("");
const ip = (...octets) => octets.join(".");
const run = (length, char = "a") => char.repeat(length);
const mail = (local, domain) => `${local}@${domain}`;
const key = j("sk_", "live_", run(24));
const npm = j("np", "m_", run(36));
const ids = (text, options) => scanText(text, options).map((finding) => finding.rule);

// rule: [samples it finds, near misses it leaves alone]
const CASES = {
  "private-key": [["", "RSA ", "OPENSSH ", "PGP "].map((k) => j("-----BEGIN ", k, "PRIVATE", " KEY", k === "PGP " ? " BLOCK" : "", "-----")), [j("-----BEGIN ", "PUBLIC KEY-----")]],
  "stripe-live-key": [[key, j("rk_", "live_", run(24)), `"A=1\\n${key}"`, `k%3D${key}`], [j("sk_", "test_", run(24)), `man${key}`]],
  "stripe-webhook-secret": [[j("wh", "sec_", run(32))], [j("wh", "sec_", "platform")]],
  "github-token": [[j("gh", "p_", run(36)), j("gh", "s_", run(36)), j("github_", "pat_", run(60))], [j("gh", "p_", "short")]],
  "aws-access-key": [[j("AK", "IA", run(16, "A")), j("AS", "IA", run(16, "7"))], [j("AK", "IA", run(17, "A"))]],
  "anthropic-key": [[j("sk-", "ant-", run(30))], [j("sk-", "ant-", "key")]],
  "openai-key": [[j("sk-", "proj-", run(30)), j("sk-", run(20), "T3Blbk", "FJ", run(20))], [j("desk-", "proj-", run(30))]],
  "slack-token": [[j("xox", "b-", "123456789012-", run(20)), j("xa", "pp-", "1-", run(20))], [j("xox", "b-your-token-goes-here")]],
  "google-api-key": [[j("AI", "za", run(35))], [j("AI", "za", run(36))]],
  "resend-key": [[j("re", "_", run(8), "_", run(24))], [j("re", "_order_lines_by_supplier_and_date")]],
  "npm-token": [[npm], [j("np", "m_config_registry")]],
  "sendgrid-key": [[j("S", "G.", run(22), ".", run(43))], [j("S", "G.", "x.y")]],
  "linux-home-path": [[j("/ho", "me/pat/notes")], [j("https://example.com/ho", "me/page"), j("/ho", "me/<name>")]],
  "macos-home-path": [[j("/Us", "ers/pat")], [j("/us", "ers/123")]],
  "windows-home-path": [["\\", "\\\\"].map((slash) => j("C:", slash, "Users", slash, "pat")), [j("C:", "\\", "Program Files")]],
  "private-ipv4": [
    [ip(10, 0, 0, 7), ip(172, 16, 0, 1), ip(172, 31, 0, 1), ip(192, 168, 1, 2), ip(100, 64, 0, 1), ip(100, 127, 0, 1)],
    [ip(172, 32, 0, 1), ip(100, 128, 0, 1), ip(127, 0, 0, 1), ip(10, 0, 0, 1, 5)],
  ],
  "tailscale-name": [[j("till.tail1234", ".ts", ".net")], [j("a.ts", ".net.example.com")]],
  "tailscale-ipv6": [[j("fd7a:", "115c:", "a1e0::1")], [j("fd7a:", "115c:", "a1e1::1")]],
  "email-address": [
    [mail("pat", "bookshop.ca"), mail("pat", "example.com.evil.io")],
    [mail("pat", "mail.example.com"), mail("pat", "shop.test"), mail("1+pat", "users.noreply.github.com"), mail("pkg", "1.2.3"), mail("icon", "2x.png"), `${mail("git", "github.com")}:o/r.git`],
  ],
};

const made = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tree(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oss-hygiene-test-"));
  made.push(root);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  return root;
}

const cli = (...args) => {
  let stdout = "";
  let stderr = "";
  const status = main(args, {
    stdout: { write: (chunk) => { stdout += chunk; } },
    stderr: { write: (chunk) => { stderr += chunk; } },
  });
  return { status, stdout, stderr };
};
const cliProcess = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

describe("repository hygiene check", () => {
  it("each rule finds its samples and leaves near misses alone", () => {
    expect(Object.keys(CASES).sort()).toEqual(RULES.map((rule) => rule.id).sort());
    for (const [id, [hits, misses]] of Object.entries(CASES)) {
      for (const sample of hits) expect(ids(sample), sample).toEqual([id]);
      for (const sample of misses) expect(ids(sample), sample).toEqual([]);
    }
  });

  it("exits 0 when clean, 1 with the place but not the text of a finding, 2 on bad arguments", () => {
    const clean = cliProcess("--root", tree({ "a.txt": "clean" }));
    expect([clean.status, clean.stdout]).toEqual([0, "OSS hygiene check passed (1 files scanned, 0 findings).\n"]);
    const found = cli(`--root=${tree({ "a.txt": `one\nx ${npm}` })}`);
    expect(found.status).toBe(1);
    expect(found.stderr).toContain("a.txt:2:3 npm-token");
    expect(found.stdout + found.stderr).not.toContain(npm);
    for (const args of [["--verbose"], ["--root"], ["--root="]]) expect(cli(...args).status, args[0]).toBe(2);
  });

  it("finds denylist terms in any case and never prints the term or the line", () => {
    const root = tree({ "terms.txt": "# note\n\n  Zanzibar \n", "a.txt": "secretive ZANZIBAR words\n" });
    const result = cli("--root", root, "--denylist", path.join(root, "terms.txt"));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("(1 findings)");
    expect(result.stderr).toContain("a.txt:1:11 local-denylist");
    expect((result.stdout + result.stderr).toLowerCase()).not.toMatch(/zanzibar|secretive/);
    expect(cli("--root", root, "--denylist", path.join(root, "missing.txt")).status).toBe(2);
  });

  it("refuses a denylist that git tracks", () => {
    const root = tree({ ".oss-hygiene.local": "Zanzibar\n", "a.txt": "clean" });
    const env = { ...process.env };
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    delete env.GIT_INDEX_FILE;
    const git = (...args) => expect(spawnSync("git", args, { cwd: root, env }).status).toBe(0);
    git("init", "-q");
    expect(cli("--root", root).status).toBe(0);
    git("add", "-f", ".oss-hygiene.local");
    const result = cli("--root", root);
    expect(result.status).toBe(2);
    expect((result.stdout + result.stderr).toLowerCase()).not.toContain("zanzibar");
  });

  it("allows a listed literal only in its own file", () => {
    for (const { file, rule, value } of ALLOWED) {
      expect(ids(value, { file })).toEqual([]);
      expect(ids(value, { file: "other.ts" })).toEqual([rule]);
      expect(ids(ip(10, 9, 9, 9), { file })).toEqual([rule]);
    }
  });

  it("applies only key, token and denylist rules to the package lock", () => {
    const text = [mail("pat", "bookshop.ca"), ip(10, 0, 0, 7), npm, "Zanzibar"].join("\n");
    expect(ids(text, { file: "package-lock.json", denylist: ["zanzibar"] })).toEqual(["npm-token", "local-denylist"]);
  });

  it("skips binary files, symlinks, git data and tool output", () => {
    const skipped = [".git/x", "node_modules/x", "dist/x", "coverage/x", ".wrangler/x", "sub/.cloudflare/x"];
    const root = tree({ "a.txt": "clean", "b.bin": `\0${npm}`, ...Object.fromEntries(skipped.map((name) => [name, npm])) });
    fs.symlinkSync(path.join(root, "node_modules/x"), path.join(root, "link.txt"));
    expect(scanDirectory(root)).toEqual({ scannedFiles: ["a.txt"], findings: [] });
  });

  it("exits 2 for a root it cannot scan", () => {
    const root = tree({ "a.txt": "clean" });
    for (const bad of [path.join(root, "nope"), path.join(root, "a.txt"), tree()]) expect(cli("--root", bad).status, bad).toBe(2);
  });

  it.skipIf(process.getuid?.() === 0)("exits 2 and names a file or directory it cannot read", () => {
    for (const locked of ["sub/locked.txt", "sub"]) {
      const root = tree({ "a.txt": "clean", "sub/locked.txt": "clean" });
      const target = path.join(root, locked);
      fs.chmodSync(target, 0o000);
      const result = cli("--root", root);
      fs.chmodSync(target, 0o700);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(target);
    }
  });
});
