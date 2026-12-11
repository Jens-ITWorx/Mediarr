import { describe, expect, it } from "vitest";
import { gameInfoFacts, readGameInfo } from "./game-info.js";

describe("OM097 game info", () => {
  it("reads the payload defensively and treats an empty record as unknown", () => {
    expect(readGameInfo(undefined)).toBeNull();
    expect(readGameInfo({ summary: " ", genres: [], developers: [], year: null })).toBeNull();
    expect(readGameInfo({ summary: " Story ", genres: ["RPG", 3, ""], developers: "x", year: 1998.5 })).toEqual({
      summary: "Story",
      genres: ["RPG"],
      developers: [],
      year: null,
    });
  });
  it("lists only the known facts in a fixed order", () => {
    expect(gameInfoFacts({ summary: null, genres: ["RPG", "Action"], developers: ["Studio"], year: 1998 })).toEqual([
      { label: "genre", value: "RPG, Action" },
      { label: "developer", value: "Studio" },
      { label: "year", value: "1998" },
    ]);
    expect(gameInfoFacts({ summary: "x", genres: [], developers: [], year: null })).toEqual([]);
  });
});
