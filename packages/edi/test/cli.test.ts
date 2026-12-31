import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.ts";
import { MAX_X12_BYTES } from "../src/index.ts";
import { bytes, sampleFiles, type SampleType } from "./x12-samples.ts";

const bin = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
let files: Record<SampleType, string>;
let dir: string;
beforeAll(async () => {
  files = await sampleFiles();
  dir = mkdtempSync(path.join(tmpdir(), "endpaper-cli-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function save(name: string, content: string | Uint8Array): string {
  const file = path.join(dir, name);
  writeFileSync(file, content);
  return file;
}

async function run(args: string[], input = "") {
  let out = "", err = "";
  const code = await runCli(args, {
    stdin: (async function* () { yield bytes(input); })(),
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
  });
  return { code, out, err };
}

describe("endpaper edi validate", () => {
  it("prints one line per document and exits 0 for sound files", async () => {
    const order = save("order.edi", files["850"]);
    expect(await run(["edi", "validate", order])).toEqual({ code: 0, out: `${order}: 850 0001: PO PO-2026-1001, 7 copies ordered\n`, err: "" });
  });

  it("checks every file and exits 1 when one has a problem", async () => {
    const good = save("good.edi", files["856"]);
    const bad = save("bad.edi", files["850"].replace(/SE\*\d+\*/, "SE*99*"));
    const { code, out } = await run(["edi", "validate", bad, good]);
    expect(code).toBe(1);
    expect(out).toMatch(/bad\.edi: segment 13 \(SE\), byte \d+: SE01 says 99 segments; the transaction has 11\. \[SE01\]\n/);
    expect(out).toContain(`${good}: 856 0003:`);
  });

  it("exits 2 for a missing file and still checks the others", async () => {
    const good = save("other.edi", files["997"]);
    const { code, out, err } = await run(["edi", "validate", path.join(dir, "none.edi"), good]);
    expect(code).toBe(2);
    expect(err).toContain("none.edi: There is no such file.");
    expect(out).toContain("997 0001: result: accepted");
  });

  it("refuses a file over the size limit", async () => {
    const { code, err } = await run(["edi", "validate", save("big.edi", new Uint8Array(MAX_X12_BYTES + 1))]);
    expect(code).toBe(2);
    expect(err).toContain("larger than");
  });

  it("reads standard input and prints JSON", async () => {
    const { code, out } = await run(["edi", "validate", "-", "--json"], files["855"]);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject([{ file: "stdin", ok: true, documents: [{ type: "855", facts: { copies_shipping: 6 } }] }]);
  });
});

describe("endpaper edi inspect", () => {
  it("shows the envelope, numbered segments and findings under them", async () => {
    const { code, out } = await run(["edi", "inspect", "-"], files["850"].replace(/SE\*\d+\*/, "SE*99*"));
    expect(code).toBe(1);
    expect(out).toContain("Interchange 000000001 from S1000012 to S2000024, test, 2026-10-15 14:30");
    expect(out).toContain("   4        BEG  Purchase order header\n");
    expect(out).toContain("BEG03  PO-2026-1001\n");
    expect(out).toMatch(/13 {6}SE {2}Transaction trailer\n(.*SE\d\d.*\n)+ +\^ segment 13 \(SE\), byte \d+: SE01 says 99/);
    expect(out).toContain("1 error, 0 warnings");
  });

  it("prints every segment of a file longer than one page", async () => {
    const long = files["850"].replace("CTT*", `${"REF*ZZ*x\n".repeat(1_200)}CTT*`);
    const { out } = await run(["edi", "inspect", "-", "--json"], long);
    const view = JSON.parse(out);
    expect(view.segments.map((segment: { index: number }) => segment.index)).toEqual(Array.from({ length: 1_215 }, (_, i) => i + 1));
    expect(view.envelopes).toHaveLength(1);
    expect(view.envelopes[0].groups[0].transactions).toHaveLength(1);
  });

  it("writes control characters out instead of sending them", async () => {
    const text = files["850"].replace("PO-2026-1001", "PO\x1b]0;x\x07\x7f\x9b");
    for (const args of [["edi", "inspect", "-"], ["edi", "validate", "-"], ["edi", "inspect", "-", "--json"], ["edi", "validate", "-", "--json"]]) {
      const { out } = await run(args, text);
      expect(out).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
      expect(out).toMatch(args.includes("--json") ? /PO\\u001b/ : /PO\\x1b/);
    }
  });

  it("shows accented text the same way in text and JSON", async () => {
    const text = files["850"].replace("CTT*", "PID*F****LÉTÉ\nCTT*");
    expect((await run(["edi", "inspect", "-"], text)).out).toContain("PID05  LÉTÉ\n");
    const { out } = await run(["edi", "inspect", "-", "--json"], text);
    expect(JSON.stringify(JSON.parse(out).segments)).toContain('"value":"LÉTÉ"');
  });

  it("keeps accented text readable where a long segment is cut short", async () => {
    const text = files["850"].replace("CTT*", `${`PID*F****${"é".repeat(1_990)}\n`.repeat(600)}CTT*`);
    const { out } = await run(["edi", "inspect", "-"], text);
    expect(out).toContain("[TEXT_SHORTENED]");
    expect(out).toMatch(/PID05  é+…\n/);
    expect(out).not.toContain("Ã");
  });

  it("shows two interchanges with the same header apart", async () => {
    const { out } = await run(["edi", "inspect", "-", "--json"], files["850"] + files["850"]);
    expect(JSON.parse(out).envelopes.map((e: { groups: { transactions: { first_segment: number }[] }[] }) => e.groups.map((g) => g.transactions.map((t) => t.first_segment))))
      .toEqual([[[3]], [[18]]]);
  });

  it("writes JSON for a large file in pieces", async () => {
    let longest = 0;
    await runCli(["edi", "inspect", "-", "--json"], {
      stdin: (async function* () { yield bytes(files["850"].replace("CTT*", `${`REF${"*".repeat(54)}\n`.repeat(3_000)}CTT*`)); })(),
      stdout: (text) => { longest = Math.max(longest, text.length); },
      stderr: () => {},
    });
    expect(longest).toBeLessThan(10_000);
  });

  it("previews a file that is not X12", async () => {
    const { code, out } = await run(["edi", "inspect", "-"], "title,isbn\n");
    expect(code).toBe(1);
    expect(out).toContain("Start of the file: title,isbn");
    expect(out).toContain("[NO_ISA]");
  });
});

describe("endpaper", () => {
  it("explains itself and refuses bad arguments", async () => {
    expect(await run(["--help"])).toMatchObject({ code: 0, out: expect.stringContaining("endpaper edi inspect <file>") });
    for (const args of [[], ["edi"], ["edi", "validate"], ["edi", "inspect", "a", "b"], ["edi", "validate", "--verbose", "a"]])
      expect(await run(args)).toMatchObject({ code: 2, out: "", err: expect.stringContaining("Usage:") });
    expect(await run(["edi", "inspect", path.join(dir, "none.edi")])).toMatchObject({ code: 2, err: expect.stringContaining("no such file") });
  });

  it("runs as a program", () => {
    const result = spawnSync(process.execPath, [bin, "edi", "validate", "-"], { input: files["850"], encoding: "utf8" });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("stdin: 850 0001: PO PO-2026-1001, 7 copies ordered\n");
  });
});
