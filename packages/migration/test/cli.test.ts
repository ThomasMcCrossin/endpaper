import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.ts";
import { BOOK_A, fixturePath } from "./helpers.ts";

describe("migrate command", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "endpaper-migrate-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = async (...argv: string[]) => {
    let out = "";
    let err = "";
    const code = await runCli(argv, { cwd: dir, out: (t) => (out += t), err: (t) => (err += t) });
    return { code, out, err };
  };
  const mode = (name: string) => statSync(join(dir, name)).mode & 0o777;

  it("exits 0 on a clean preview and writes a private, masked report", async () => {
    const generic = (name: string) => fixturePath("generic", name);
    const result = await run(
      "--catalogue", generic("catalogue"), "--inventory", generic("inventory"),
      "--customers", generic("customers"), "--credit", generic("credit"), "--json", "out.json",
    );
    expect([result.code, result.err]).toEqual([0, ""]);
    const json = readFileSync(join(dir, "out.json"), "utf8");
    expect(JSON.parse(json).totals.store_credit_cents).toBe(3250);
    expect(json + result.out).not.toContain("pat@example.com");
    expect(mode("out.json")).toBe(0o600);
  });

  it("exits 1 on bad rows and makes existing output files private", async () => {
    writeFileSync(join(dir, "c.csv"), `ISBN,Name Of It,Price\n${BOOK_A},A,1.00\nbad,,x\n`);
    const stored = { isbn13: BOOK_A, title: "A", price_cents: 100 };
    writeFileSync(join(dir, "s.json"), JSON.stringify({ catalogue: [stored] }));
    writeFileSync(join(dir, "r.csv"), "old");
    chmodSync(join(dir, "r.csv"), 0o644);
    const result = await run(
      "--catalogue=c.csv", "--map", "catalogue.title=Name Of It", "--existing", "s.json", "--rejected", "r.csv",
    );
    expect(result.code).toBe(1);
    expect(result.out).toContain("0 create, 0 update, 1 unchanged, 1 blocked");
    expect(readFileSync(join(dir, "r.csv"), "utf8")).toContain("catalogue,3,");
    expect(mode("r.csv")).toBe(0o600);
  });

  it("exits 2 on a usage mistake and never overwrites an input", async () => {
    const input = "ISBN,Title,Price\n";
    writeFileSync(join(dir, "c.csv"), input);
    for (const argv of [
      [],
      ["--apply"],
      ["--catalogue", "missing.csv"],
      ["--catalogue", "c.csv", "--profile", "other"],
      ["--catalogue", "c.csv", "--existing", "c.csv"],
      ["--catalogue", "c.csv", "--json", "c.csv"],
      ["--catalogue", "c.csv", "--rejected", "./c.csv"],
    ]) {
      const result = await run(...argv);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.err).toContain("Exit codes");
    }
    expect(readFileSync(join(dir, "c.csv"), "utf8")).toBe(input);
  });
});
