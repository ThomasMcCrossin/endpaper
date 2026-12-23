import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.ts";
import { MAX_X12_BYTES } from "../src/index.ts";

const at = (path: string) => fileURLToPath(new URL(`../samples/${path}`, import.meta.url));
const good = at("good/850-purchase-order.edi");
const bad = at("broken/850-wrong-segment-count.edi");
const order = readFileSync(good, "utf8");

async function run(args: string[], input: string | Uint8Array = "") {
  let out = "", err = "";
  const code = await runCli(args, {
    stdin: (async function* () { yield typeof input === "string" ? new TextEncoder().encode(input) : input; })(),
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
  });
  return { code, out, err };
}

describe("endpaper edi", () => {
  it("validates with exit 0 for sound, 1 for faulty and 2 for missing, checking every file", async () => {
    expect((await run(["edi", "validate", good])).code).toBe(0);
    const faulty = await run(["edi", "validate", bad, good]);
    expect(faulty.code).toBe(1);
    expect(faulty.out).toContain("[SE01]");
    expect(faulty.out).toContain(`${good}: 850 0001: PO PO-2026-1001, 9 copies ordered\n`);
    const missing = await run(["edi", "validate", at("none.edi"), bad, good]);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("none.edi: There is no such file.");
    expect(missing.out).toContain(`${good}: 850 0001:`);
  });

  it("inspects a file as numbered segments with each finding under its own", async () => {
    const { code, out } = await run(["edi", "inspect", bad]);
    expect(code).toBe(1);
    expect(out).toContain("   4        BEG  Purchase order header\n");
    expect(out).toContain("BEG03  PO-2026-1001\n");
    expect(out).toMatch(/SE02 {2}0001\n +\^ segment 17 \(SE\), byte 476: .*\[SE01\]\n/);
  });

  it("writes control characters out instead of sending them to the terminal", async () => {
    const hostile = order.replace("PO-2026-1001", "PO\x1b]0;x\x07\x7f\x9b");
    for (const command of ["inspect", "validate"]) {
      for (const flags of [[], ["--json"]]) {
        const { out } = await run(["edi", command, "-", ...flags], hostile);
        expect(out).toContain("PO");
        expect(out).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
      }
    }
  });

  it("prints valid JSON", async () => {
    expect(JSON.parse((await run(["edi", "validate", bad, "--json"])).out))
      .toMatchObject([{ ok: false, findings: [{ code: "SE01" }] }]);
    const view = JSON.parse((await run(["edi", "inspect", bad, "--json"])).out);
    expect(view.segments).toHaveLength(19);
    expect(view.segments[16]).toMatchObject({ id: "SE", findings: [{ code: "SE01" }] });
  });

  it("refuses bad arguments and oversized files with exit 2", async () => {
    for (const args of [[], ["edi"], ["edi", "validate"], ["edi", "inspect", good, bad], ["edi", "validate", "-x", good]])
      expect(await run(args)).toMatchObject({ code: 2, out: "", err: expect.stringContaining("Usage:") });
    for (const command of ["inspect", "validate"]) {
      const big = await run(["edi", command, "-"], new Uint8Array(MAX_X12_BYTES + 1));
      expect(big).toMatchObject({ code: 2, err: expect.stringContaining("larger than") });
    }
  });
});
