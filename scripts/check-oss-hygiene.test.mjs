import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  BUILTIN_FINGERPRINTS,
  SECRET_PATTERNS,
  createFingerprint,
  hashText,
  scanText,
  collectFiles,
  scanDirectory,
} from "./check-oss-hygiene.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const SCRIPT_PATH = path.join(HERE, "check-oss-hygiene.mjs");

const M1 = 1000000007n;
const B1 = 131n;
const M2 = 1000000009n;
const B2 = 137n;

function bigIntHash(text) {
  let h1 = 0n;
  let h2 = 0n;
  for (let i = 0; i < text.length; i += 1) {
    const c = BigInt(text.charCodeAt(i));
    h1 = (h1 * B1 + c) % M1;
    h2 = (h2 * B2 + c) % M2;
  }
  return { h1: Number(h1), h2: Number(h2) };
}

describe("oss hygiene fingerprint hashing", () => {
  it("matches BigInt polynomial computation", () => {
    const samples = [
      "synthetic-leak-alpha",
      "synthetic-leak-alpha",
      "ACME-999",
      "clean bookstore text",
      "x12 edi 850 purchase order",
    ];
    for (const sample of samples) {
      expect(hashText(sample)).toEqual(bigIntHash(sample));
    }
  });

  it("creates fingerprints matching builtin rule shape", () => {
    const fp = createFingerprint("synthetic-alpha", "Synthetic-Leak-Alpha");
    const expectedHash = bigIntHash("synthetic-leak-alpha");
    expect(fp).toEqual({
      id: "synthetic-alpha",
      length: "synthetic-leak-alpha".length,
      h1: expectedHash.h1,
      h2: expectedHash.h2,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(fp.sha256).not.toBe(
      createFingerprint("other", "synthetic-leak-beta").sha256,
    );
  });
});

describe("scanText fingerprint matching", () => {
  const fingerprints = [
    createFingerprint("t-alpha", "synthetic-leak-alpha"),
    createFingerprint("t-acme", "acme-999"),
  ];

  it("catches exact case, uppercase and mixed case matches", () => {
    const cases = [
      "synthetic-leak-alpha",
      "SYNTHETIC-LEAK-ALPHA",
      "SyNtHeTiC-lEaK-AlPhA",
    ];
    for (const value of cases) {
      const findings = scanText(`prefix ${value} suffix`, { fingerprints });
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: "t-alpha",
        line: 1,
        column: 8,
        kind: "fingerprint",
      });
    }
  });

  it("reports accurate 1-based line and column numbers on multi-line content", () => {
    const content = [
      "first line is clean",
      "second line also clean",
      "value: ACME-999 appears here",
      "ok",
      "tail SYNTHETIC-LEAK-ALPHA end",
    ].join("\n");
    const findings = scanText(content, { fingerprints });
    expect(findings).toHaveLength(2);
    expect(findings[0]).toMatchObject({
      ruleId: "t-acme",
      line: 3,
      column: 8,
      kind: "fingerprint",
    });
    expect(findings[1]).toMatchObject({
      ruleId: "t-alpha",
      line: 5,
      column: 6,
      kind: "fingerprint",
    });
  });

  it("passes clean Canadian bookstore / X12 EDI content", () => {
    const content = [
      "Harbourview Bookshop — Nova Scotia", 
      "ISA*00*          *00*          *ZZ*BOOKSELLER     *ZZ*PUBLISHER      *240101*1200*U*00401*000000001*0*T*>~",
      "GS*PO*BOOKSELLER*PUBLISHER*20240101*1200*1*X*004010~",
      "ST*850*0001~",
      "BEG*00*SA*PO-2024-0042**20240101~",
      "N1*BY*Harbourview Bookshop~",
      "PO1*1*10*EA*18.99*TE*ISBN9780771000123~",
      "CTT*1~",
      "SE*8*0001~",
      "GE*1*1~",
      "IEA*1*000000001~",
    ].join("\n");
    expect(scanText(content)).toEqual([]);
    expect(scanText(content, { fingerprints })).toEqual([]);
  });

  it("has the expected builtin fingerprint catalog", () => {
    expect(BUILTIN_FINGERPRINTS).toHaveLength(20);
    expect(SECRET_PATTERNS.length).toBeGreaterThanOrEqual(3);
    const ids = BUILTIN_FINGERPRINTS.map((fp) => fp.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("scanText structural secret guard", () => {
  it("catches private key blocks without echoing the matched secret", () => {
    const leak = ["-----BEGIN ", "RSA ", "PRIVATE KEY-----"].join("");
    const content = `before\n${leak}\nafter`;
    const findings = scanText(content);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      ruleId: "secret-private-key",
      line: 2,
      column: 1,
      kind: "secret",
    });
    const serialized = JSON.stringify(findings);
    expect(serialized).not.toContain("BEGIN");
    expect(serialized).not.toContain("PRIVATE KEY");
  });

  it("catches live token prefixes constructed dynamically", () => {
    const stripe = ["sk", "_live_", "A".repeat(24)].join("");
    const github = ["ghp_", "b".repeat(36)].join("");
    for (const token of [stripe, github]) {
      const findings = scanText(`token = "${token}"`);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: "secret-token-prefix",
        kind: "secret",
      });
    }
  });

  it("catches hardcoded developer home paths", () => {
    const p = ["/", "home/", "alice", "/projects/secret"].join("");
    const findings = scanText(`path = "${p}"`);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      ruleId: "secret-dev-home-path",
      kind: "secret",
    });
  });
});

describe("scanDirectory", () => {
  it("finds leaks, skips node_modules/.git, and passes clean trees", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oss-hygiene-test-"));
    try {
      const synthetic = createFingerprint("synthetic-alpha", "synthetic-leak-alpha");
      fs.writeFileSync(path.join(tmp, "README.md"), "Clean bookstore EDI docs.\n");
      fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, "src", "leak.txt"),
        "line one\ncontains SYNTHETIC-LEAK-ALPHA inside\n",
      );
      fs.mkdirSync(path.join(tmp, "node_modules", "pkg"), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, "node_modules", "pkg", "ignored.txt"),
        "synthetic-leak-alpha\n",
      );
      fs.mkdirSync(path.join(tmp, ".git"), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, ".git", "ignored.txt"),
        "synthetic-leak-alpha\n",
      );
      fs.writeFileSync(path.join(tmp, "binary.bin"), Buffer.from([0, 1, 2, 3]));

      const clean = scanDirectory(tmp, { fingerprints: [synthetic] });
      expect(clean.findings).toHaveLength(1);
      expect(clean.findings[0]).toMatchObject({
        ruleId: "synthetic-alpha",
        line: 2,
        column: 10,
        kind: "fingerprint",
        relPath: "src/leak.txt",
      });
      expect(clean.scannedFiles).toBeGreaterThanOrEqual(2);

      fs.rmSync(path.join(tmp, "src", "leak.txt"));
      const passed = scanDirectory(tmp, { fingerprints: [synthetic] });
      expect(passed.findings).toEqual([]);
      expect(collectFiles(tmp)).not.toContain("node_modules/pkg/ignored.txt");
      expect(collectFiles(tmp)).not.toContain(".git/ignored.txt");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("CLI", () => {
  it("exits 0 on a clean directory and 1 on a structural leak", () => {
    const cleanDir = fs.mkdtempSync(path.join(os.tmpdir(), "oss-hygiene-clean-"));
    const leakDir = fs.mkdtempSync(path.join(os.tmpdir(), "oss-hygiene-leak-"));
    try {
      fs.writeFileSync(
        path.join(cleanDir, "notes.md"),
        "Independent Canadian bookstore inventory notes.\n",
      );

      const cleanRun = spawnSync(
        process.execPath,
        [SCRIPT_PATH, "--root", cleanDir],
        { encoding: "utf8" },
      );
      expect(cleanRun.status).toBe(0);
      expect(cleanRun.stdout).toContain("OSS hygiene check passed");
      expect(cleanRun.stderr).toBe("");

      const keyHeader = ["-----BEGIN ", "OPENSSH ", "PRIVATE KEY-----"].join("");
      fs.writeFileSync(
        path.join(leakDir, "leak.txt"),
        `line one\n${keyHeader}\n`,
      );

      const leakRun = spawnSync(
        process.execPath,
        [SCRIPT_PATH, "--root", leakDir],
        { encoding: "utf8" },
      );
      expect(leakRun.status).toBe(1);
      expect(leakRun.stderr).toContain("leak.txt:2:1 [secret-private-key]");
      expect(leakRun.stderr).not.toContain("PRIVATE KEY");
    } finally {
      fs.rmSync(cleanDir, { recursive: true, force: true });
      fs.rmSync(leakDir, { recursive: true, force: true });
    }
  });
});
