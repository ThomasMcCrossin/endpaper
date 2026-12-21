import { describe, expect, it } from "vitest";
import { CANADIAN_DISTRIBUTORS, matchCanadianDistributor, normalizeDistributorName } from "../src/distributors.ts";
import { EDI_DOCUMENT_TYPES } from "../src/transports/types.ts";
import { isValidSan } from "../src/x12.ts";

describe("CANADIAN_DISTRIBUTORS", () => {
  it("lists each distributor once", () => {
    expect(CANADIAN_DISTRIBUTORS.map((d) => d.name)).toEqual([
      "Raincoast Books", "Penguin Random House Canada", "HarperCollins Canada", "Hachette Book Group Canada",
      "Simon & Schuster Canada", "Scholastic Canada", "University of Toronto Press Distribution",
      "Ingram Content Group", "LitDistCo", "Nimbus Publishing", "Formac Lorimer Books", "Goose Lane Editions", "Book Express",
    ]);
    expect(new Set(CANADIAN_DISTRIBUTORS.map((d) => d.id)).size).toBe(CANADIAN_DISTRIBUTORS.length);
  });

  it.each(CANADIAN_DISTRIBUTORS.map((d) => [d.id, d] as const))("%s cites a public page for every fact it states", (_id, d) => {
    if (d.san !== null) expect(isValidSan(d.san)).toBe(true);
    expect(d.sources.san !== undefined).toBe(d.san !== null);
    expect(d.sources.documents !== undefined).toBe(d.documents !== null);
    for (const url of Object.values(d.sources)) expect(url).toMatch(/^https:\/\//);
    for (const document of d.documents ?? []) expect(EDI_DOCUMENT_TYPES).toContain(document);
  });

  it("holds only the documented fields, so no terms or contacts creep in", () => {
    for (const d of CANADIAN_DISTRIBUTORS) {
      expect(Object.keys(d).sort()).toEqual(["aliases", "documents", "id", "name", "san", "sources"]);
    }
  });

  it("stores aliases in normalized form", () => {
    for (const alias of CANADIAN_DISTRIBUTORS.flatMap((d) => d.aliases)) expect(normalizeDistributorName(alias)).toBe(alias);
  });
});

describe("matchCanadianDistributor", () => {
  it.each(CANADIAN_DISTRIBUTORS.flatMap((d) => [d.name, ...d.aliases].map((name) => [name, d.id] as const)))("matches '%s' to %s", (name, id) => {
    expect(matchCanadianDistributor(name)?.id).toBe(id);
  });

  it.each([
    ["  RAINCOAST   BOOKS  ", "raincoast"],
    ["Raincoast Book Distribution Ltd.", "raincoast"],
    ["Harper-Collins Canada, Ltd.", "harpercollins-canada"],
    ["Penguin Random House Canada Limited", "penguin-random-house-canada"],
    ["Simon and Schuster Canada", "simon-schuster-canada"],
    ["S&S Canada", "simon-schuster-canada"],
    ["U.T.P. Distribution", "utp-distribution"],
    ["Ingram Book Company", "ingram"],
    ["James Lorimer & Company Ltd.", "formac-lorimer"],
    ["Formac Publishing Company Limited", "formac-lorimer"],
    ["Góose Lane Editions", "goose-lane"],
    ["BookExpress", "book-express"],
    ["Raincoast BookExpress", "book-express"],
  ])("normalizes '%s'", (name, id) => {
    expect(matchCanadianDistributor(name)?.id).toBe(id);
  });

  it.each(["", "   ", "Ltd.", "Maple Book Distribution", "Rain", "Raincoast Books Warehouse", "constructor"])("returns null for '%s'", (name) => {
    expect(matchCanadianDistributor(name)).toBeNull();
  });

  it.each(["Simon & Schuster", "Penguin Random House", "HarperCollins Publishers", "Hachette Book Group", "Scholastic Inc.", "Ingram Publisher Services"])(
    "does not take the US company '%s' for a listed distributor", (name) => {
      expect(matchCanadianDistributor(name)).toBeNull();
    });
});
