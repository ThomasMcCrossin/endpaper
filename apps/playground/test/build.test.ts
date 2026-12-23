import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../build.mjs", import.meta.url));
const dirs: string[] = [];
const buildOnce = (): string => {
  const out = mkdtempSync(path.join(tmpdir(), "playground-"));
  dirs.push(out);
  execFileSync(process.execPath, [script, out], { stdio: "pipe" });
  return out;
};

describe("build", () => {
  let out: string;
  let html: string;
  beforeAll(() => {
    out = buildOnce();
    html = readFileSync(path.join(out, "index.html"), "utf8");
  }, 60_000);
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  it("writes one HTML file, the same bytes each time", () => {
    expect(readdirSync(out)).toEqual(["index.html"]);
    expect(readFileSync(path.join(buildOnce(), "index.html"), "utf8")).toBe(html);
  }, 60_000);

  it("asks for nothing else", () => {
    expect(html).not.toMatch(/\b(?:src|href|action|srcset|poster)\s*=\s*["']?(?:https?:)?\/\//i);
    expect(html).not.toMatch(/<(?:link|script|img|iframe)\b[^>]*\s(?:src|href)="(?!data:,")/i);
    expect(html).not.toMatch(/@import|url\(/);
    expect(html).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts|\bimport\s*\(/);
    expect(html).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });

  it("refuses to write over files", () => {
    for (const target of [out, path.join(out, "index.html"), ""])
      expect(() => execFileSync(process.execPath, [script, target], { stdio: "pipe" })).toThrow(/Choose a new or empty one|Name the directory/);
    expect(readFileSync(path.join(out, "index.html"), "utf8")).toBe(html);
  }, 60_000);

  it("carries the samples", () => {
    for (const name of ["850-purchase-order.edi", "810-total-does-not-match.edi", "997-missing-ak9.edi"]) expect(html).toContain(name);
  });

  it("allows only its own script and style", () => {
    const csp = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)![1]!;
    for (const rule of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", "base-uri 'none'"]) expect(csp).toContain(rule);
    expect(csp).not.toContain("unsafe");
    for (const [tag, directive] of [["script", "script-src"], ["style", "style-src"]] as const) {
      const blocks = [...html.matchAll(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "g"))];
      expect(blocks).toHaveLength(1);
      expect(csp).toContain(`${directive} 'sha256-${createHash("sha256").update(blocks[0]![1]!).digest("base64")}'`);
    }
  });
});
