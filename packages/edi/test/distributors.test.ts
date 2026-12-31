import { expect, it } from "vitest";
import { CANADIAN_DISTRIBUTORS, matchCanadianDistributor } from "../src/distributors.ts";
import { EDI_DOCUMENT_TYPES } from "../src/transports/types.ts";
import { isValidSan } from "../src/x12.ts";

it("cites a public page for every fact and holds only the documented fields", () => {
  expect(new Set(CANADIAN_DISTRIBUTORS.map((d) => d.id)).size).toBe(CANADIAN_DISTRIBUTORS.length);
  for (const d of CANADIAN_DISTRIBUTORS) {
    expect(Object.keys(d).sort(), d.id).toEqual(["aliases", "documents", "id", "name", "san", "sources"]);
    if (d.san !== null) expect(isValidSan(d.san), d.id).toBe(true);
    expect(d.sources.san !== undefined, d.id).toBe(d.san !== null);
    expect(d.sources.documents !== undefined, d.id).toBe(d.documents !== null);
    for (const url of Object.values(d.sources)) expect(url, d.id).toMatch(/^https:\/\//);
    for (const document of d.documents ?? []) expect(EDI_DOCUMENT_TYPES, d.id).toContain(document);
  }
});

it("matches a known name or alias but never guesses at a similar one", () => {
  for (const [name, id] of [
    ["  RAINCOAST   BOOKS  ", "raincoast"],
    ["S&S Canada", "simon-schuster-canada"],
    ["Harper-Collins Canada, Ltd.", "harpercollins-canada"],
    ["U.T.P. Distribution", "utp-distribution"],
    ["Góose Lane Editions", "goose-lane"],
  ]) expect(matchCanadianDistributor(name!)?.id, name).toBe(id);
  for (const name of ["", "Ltd.", "Rain", "Raincoast Books Warehouse", "Simon & Schuster", "constructor"])
    expect(matchCanadianDistributor(name), name).toBeNull();
});
