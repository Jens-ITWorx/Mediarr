import { describe, expect, it } from "vitest";
import { groupFranchises } from "./services/gameFranchises.js";
import { igdbGameInfo, parseIgdbGameInfo } from "./services/igdb.js";

const info = (franchises: string[] | undefined, year: number | null = null) => ({
  summary: null,
  genres: [],
  developers: [],
  year,
  ...(franchises ? { franchises } : {}),
});

describe("OM101 game franchises", () => {
  it("groups owned games across platforms and counts what cannot be grouped", () => {
    const overview = groupFranchises([
      { id: "a", title: "Spyro the Dragon", platform: "PlayStation", info: info(["Spyro"], 1998) },
      { id: "b", title: "Spyro Reignited Trilogy", platform: "Switch", info: info(["spyro"], 2018) },
      { id: "c", title: "Need for Speed", platform: "PC", info: info(["Need for Speed"], 1994) },
      { id: "d", title: "Tetris", platform: "Game Boy", info: info([]) },
      { id: "e", title: "Old match", platform: "PC", info: info(undefined) },
      { id: "f", title: "Unmatched", platform: "PC", info: null },
    ]);
    expect(overview.groups.map((group) => [group.name, group.games.map((game) => game.id), group.platforms])).toEqual([
      ["Spyro", ["a", "b"], ["PlayStation", "Switch"]],
      ["Need for Speed", ["c"], ["PC"]],
    ]);
    expect(overview).toMatchObject({ unmatched: 1, unrecorded: 1, standalone: 1 });
  });

  it("records franchises and series collections from a reviewed IGDB match, and reads old values", () => {
    const recorded = igdbGameInfo({
      id: 1,
      name: "Spyro",
      platforms: [],
      franchises: [{ id: 1, name: "Spyro" }],
      collections: [{ id: 2, name: "Spyro" }, { id: 3, name: "Skylanders" }],
    });
    expect(recorded.franchises).toEqual(["Spyro", "Skylanders"]);
    expect(parseIgdbGameInfo(JSON.stringify({ summary: null, genres: [], developers: [], year: null }))).toEqual({
      summary: null,
      genres: [],
      developers: [],
      year: null,
    });
  });
});
