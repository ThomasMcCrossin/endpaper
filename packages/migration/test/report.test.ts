import { describe, expect, it } from "vitest";
import {
  buildReport,
  neutralizeFormula,
  planImport,
  readCsv,
  rejectedCsv,
  renderReportText,
  type Plan,
} from "../src/index.ts";
import { BOOK_A, plan } from "./helpers.ts";

const everything = (p: Plan) => JSON.stringify(buildReport(p)) + renderReportText(buildReport(p));

describe("import report", () => {
  it("masks personal details in both the JSON and the text unless asked to show them", async () => {
    const header = "ID,Card Code,Name,Email,Phone,Address,City,Postal Code";
    const person = "Pat Placeholder,pat@example.com,902-555-0147,1 Invented Lane,Amberville,B4H 1A1";
    const p = await plan({
      customers: `${header}\npat@example.com,CARD-SECRET-9,${person}\nC-2,77,Robin Madeup,,,,,\n`,
      store_credit: "Customer ID,Balance\npat@example.com,5.00\n",
    });
    const output = everything(p);
    const secrets = ["Placeholder", "Robin", "pat@", "555-0147", "Invented Lane", "Amberville", "SECRET", "1A1"];
    secrets.push("***77");
    for (const secret of secrets) expect(output, secret).not.toContain(secret);
    expect(output).toContain("p***@example.com");
    expect(renderReportText(buildReport(p, { reveal_pii: true }))).toContain("pat@example.com");
  });

  it("masks personal details that turn up as column headings", async () => {
    const headerless = await plan({ customers: "C-1,Pat Placeholder,pat@example.com\n" });
    expect(everything(headerless)).not.toMatch(/Placeholder|pat@/);
    const data = "ID,pat@example.com,Phone,902 555 0147\nC-1,Pat,x,y\n";
    const mapping = { name: "pat@example.com" };
    const mapped = await planImport({ files: { customers: { data, mapping } } });
    expect(everything(mapped)).not.toMatch(/pat@|555 0147/);
  });

  it("does not send control characters from a file to the terminal", async () => {
    const p = await plan({ catalogue: `ISBN,Title,Price,"x\u001b[2J"\n${BOOK_A},A\u009b,1.00,\n` });
    const text = renderReportText(buildReport(p));
    expect(text).not.toMatch(/[\u001b\u009b]/);
    expect(text).toContain("\\u001b[2J");
  });

  it("defuses spreadsheet formulas but leaves negative amounts and phone numbers", () => {
    for (const formula of ["=1+1", "+cmd", "-2+3", "@SUM(A1)", "\tx", "\rx", "\n=1+1", "\ufeff=1+1"]) {
      expect(neutralizeFormula(formula)).toBe(`'${formula}`);
    }
    for (const plain of ["-12.50", "-$4.00", "-1 234,56", "+1 902 555 0100", "plain"]) {
      expect(neutralizeFormula(plain)).toBe(plain);
    }
  });

  it("writes every rejected row with its cells, defused", async () => {
    const p = await plan({
      catalogue: `ISBN,Title,Price\n${BOOK_A},"=HYPERLINK(""x"")",-2.00\n`,
      inventory: "ISBN,Qty\n9.78E+12,-3,extra\n",
    });
    const table = readCsv(rejectedCsv(p));
    expect(table.header).toEqual(["file", "line", "codes", "ISBN", "Title", "Price", "Qty", "extra_1"]);
    expect(table.rows.map((r) => r.fields)).toEqual([
      ["catalogue", "2", "negative_amount", BOOK_A, "'=HYPERLINK(\"x\")", "-2.00", "", ""],
      ["inventory", "2", "ragged_row", "9.78E+12", "", "", "-3", "extra"],
    ]);
  });
});
