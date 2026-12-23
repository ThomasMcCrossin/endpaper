import { expect, it } from "vitest";
import { matchCanadianDistributor } from "../src/index.ts";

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
