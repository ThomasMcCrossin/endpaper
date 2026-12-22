import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.ts";
import { buildReport, neutralizeFormula, parseSnapshot, readCsv, rejectedCsv, renderReportText } from "../src/index.ts";
import { fixtureUrl, isbn, plan } from "./helpers.ts";

const CUSTOMERS =
  "ID,Card Code,Name,Email,Phone,Address,Postal Code\nC-1,CARD-SECRET-9,Pat Placeholder,pat@example.com,902-555-0147,1 Invented Lane,B4H 1A1\nC-2,,Robin Madeup,robin@example.com,,,\n";
const PRIVATE = ["Pat", "Placeholder", "Robin", "pat@", "robin@", "555-0147", "Invented Lane", "CARD-SECRET", "1A1"];

describe("report", () => {
  it("masks personal details in JSON and text by default", async () => {
    const report = buildReport(await plan({ customers: CUSTOMERS }));
    const output = JSON.stringify(report) + renderReportText(report);
    for (const secret of PRIVATE) expect(output).not.toContain(secret);
    expect(output).toContain("p***@example.com");
    const revealed = renderReportText(buildReport(await plan({ customers: CUSTOMERS }), { reveal_pii: true }));
    expect(revealed).toContain("pat@example.com");
  });

  it("does not print a headerless customer file's first row", async () => {
    const p = await plan({ customers: "C-1,Pat Placeholder,pat@example.com\n" });
    const report = buildReport(p);
    const output = JSON.stringify(report) + renderReportText(report);
    for (const secret of PRIVATE) expect(output).not.toContain(secret);
  });

  it("states the preset caveat, unmapped columns and file, line, column and fix", async () => {
    const text = renderReportText(buildReport(await plan({ catalogue: `ISBN,Title,Price,Colour\n9.78E+12,A,1.00,red\n` })));
    expect(text).toContain("not taken from vendor documentation");
    expect(text).toContain('not imported: "Colour"');
    expect(text).toMatch(/ERROR catalogue, line 2, column "ISBN" \[scientific_notation\] .+ Fix: /);
  });

  it("bounds the detail but keeps full counts, errors first", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => `${isbn(i)},T,1.00`).join("\n");
    const report = buildReport(await plan({ catalogue: `ISBN,Title,Price\n${rows}\nbad,x,y\n` }), { max_detail: 3 });
    expect(report.findings).toHaveLength(3);
    expect(report.findings[0]!.severity).toBe("error");
    expect(report.findings_not_shown).toBe(report.errors + report.warnings - 3);
    expect(report.changes).toHaveLength(3);
    expect(report.changes_not_shown).toBe(17);
    expect(report.counts.catalogue).toEqual({ rows: 21, create: 20, update: 0, unchanged: 0, blocked: 1 });
  });

  it("does not send control characters from a file to the terminal", async () => {
    const text = renderReportText(buildReport(await plan({ catalogue: `ISBN,Title,Price,"x\u001b[2J"\n` })));
    expect(text).not.toContain("\u001b");
  });

  it.each(["=1+1", "+cmd", "-2+3", "@SUM(A1)", "\tx", "\rx", "+1+1"])("neutralizes %j", (cell) => {
    expect(neutralizeFormula(cell)).toBe(`'${cell}`);
  });

  it.each(["-12.50", "-3", "+1 902 555 0100", "-$4.00", "-1 234,56", "plain", ""])("leaves %j alone", (cell) => {
    expect(neutralizeFormula(cell)).toBe(cell);
  });

  it("writes rejected rows with their cells, neutralized", async () => {
    const p = await plan({
      catalogue: `ISBN,Title,Price\n${isbn(1)},"=HYPERLINK(""x"")",-2.00\n`,
      inventory: "ISBN,Qty\n9.78E+12,-3,extra\n",
    });
    const table = readCsv(rejectedCsv(p));
    expect(table.header).toEqual(["file", "line", "codes", "ISBN", "Title", "Price", "Qty", "extra_1"]);
    expect(table.rows.map((r) => r.fields)).toEqual([
      ["catalogue", "2", "negative_amount", isbn(1), "'=HYPERLINK(\"x\")", "-2.00", "", ""],
      ["inventory", "2", "ragged_row", "9.78E+12", "", "", "-3", "extra"],
    ]);
  });
});

describe("parseSnapshot", () => {
  it.each([[[]], [{ nope: [] }], [{ catalogue: {} }], [{ store_credit: [{ customer: "C-1", balance_cents: 1.5 }] }]])("rejects %j", (bad) => {
    expect(() => parseSnapshot(bad)).toThrow(TypeError);
  });

  const item = (extra: object) => ({ catalogue: [{ isbn13: isbn(1), title: "A", price_cents: 100, ...extra }] });

  it.each([
    [{ isbn13: `${isbn(1).slice(0, 3)}-${isbn(1).slice(3)}` }],
    [{ isbn13: Number(isbn(1)) }],
    [{ isbn13: "", sku: "S-1" }],
    [{ tax_class: "bogus" }],
    [{ tax_class: null }],
  ])("rejects a catalogue item with %j", (extra) => {
    expect(() => parseSnapshot(item(extra))).toThrow(TypeError);
  });

  it("accepts a null ISBN with a SKU and a known tax class", () => {
    expect(parseSnapshot(item({ isbn13: null, sku: "S-1", tax_class: "zero" })).catalogue).toHaveLength(1);
  });
});

describe("cli", () => {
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
  const fixture = (name: string) => fileURLToPath(fixtureUrl("generic", name));

  it("exits 0 on a clean dry run and writes a masked JSON report", async () => {
    const result = await run(
      "--profile", "generic", "--catalogue", fixture("catalogue"), "--inventory", fixture("inventory"),
      "--customers", fixture("customers"), "--credit", fixture("credit"), "--json", "out.json",
    );
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toContain("Nothing has been written");
    const json = readFileSync(join(dir, "out.json"), "utf8");
    expect(JSON.parse(json).totals.store_credit_cents).toBe(3250);
    expect(json + result.out).not.toContain("pat@example.com");
  });

  it("exits 1 on errors, with a snapshot, mapping and rejected file", async () => {
    writeFileSync(join(dir, "c.csv"), `ISBN,Name Of It,Price\n${isbn(1)},A,1.00\nbad,,x\n`);
    writeFileSync(join(dir, "s.json"), JSON.stringify({ catalogue: [{ isbn13: isbn(1), title: "A", price_cents: 100 }] }));
    const result = await run("--catalogue=c.csv", "--map", "catalogue.title=Name Of It", "--existing", "s.json", "--rejected", "r.csv");
    expect(result.code).toBe(1);
    expect(result.out).toContain("0 create, 0 update, 1 unchanged, 1 blocked");
    expect(readFileSync(join(dir, "r.csv"), "utf8")).toContain("catalogue,3,");
  });

  it("tightens the permissions of output files that already exist", async () => {
    writeFileSync(join(dir, "c.csv"), "ISBN,Title,Price\nbad,,x\n");
    for (const name of ["out.json", "r.csv"]) {
      writeFileSync(join(dir, name), "old");
      chmodSync(join(dir, name), 0o644);
    }
    await run("--catalogue", "c.csv", "--json", "out.json", "--rejected", "r.csv");
    for (const name of ["out.json", "r.csv"]) expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
  });

  it.each([
    [["--apply"]],
    [["--catalogue"]],
    [[]],
    [["--catalogue", "missing.csv"]],
    [["--catalogue", "c.csv", "--profile", "other"]],
    [["--catalogue", "c.csv", "--map", "inventory.on_hand=Q"]],
    [["--catalogue", "c.csv", "--existing", "c.csv"]],
    [["--catalogue", "c.csv", "--json", "c.csv"]],
    [["--catalogue", "c.csv", "extra"]],
  ])("exits 2 for %j and leaves the input alone", async (argv) => {
    writeFileSync(join(dir, "c.csv"), "ISBN,Title,Price\n");
    const result = await run(...argv);
    expect(result.code).toBe(2);
    expect(result.err).toContain("Exit codes");
    expect(readFileSync(join(dir, "c.csv"), "utf8")).toBe("ISBN,Title,Price\n");
  });
});
