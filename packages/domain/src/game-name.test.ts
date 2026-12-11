import { describe, expect, it } from "vitest";
import { parseGameName } from "./game-name.js";

describe("parseGameName (AU-J01)", () => {
  it("splits a numbered No-Intro name into title, number, region and languages", () => {
    expect(parseGameName("0002 - Need for Speed - Underground 2 (USA) (En,Fr,De,Es,It)")).toEqual({
      title: "Need for Speed - Underground 2",
      releaseNumber: "0002",
      regions: ["USA"],
      languages: ["En", "Fr", "De", "Es", "It"],
      tags: [],
    });
  });

  it("keeps revision, disc and dump flags as tags", () => {
    expect(parseGameName("Super Mario 64 DS (Europe) (Rev 1) [!]")).toMatchObject({
      title: "Super Mario 64 DS",
      regions: ["Europe"],
      tags: ["Rev 1", "!"],
    });
    expect(parseGameName("Final Fantasy VII (USA) (Disc 2)").tags).toEqual(["Disc 2"]);
  });

  it("reads a multi-region group and a sub-tagged language", () => {
    expect(parseGameName("Tetris (Japan, USA) (En,Pt-BR)")).toMatchObject({ regions: ["Japan", "USA"], languages: ["En", "Pt-BR"] });
  });

  it("leaves plain names and names that are only a group alone", () => {
    expect(parseGameName("Half-Life 2")).toEqual({ title: "Half-Life 2", releaseNumber: null, regions: [], languages: [], tags: [] });
    expect(parseGameName("(USA)").title).toBe("(USA)");
    expect(parseGameName("Pokemon Red - Blue (Version)").title).toBe("Pokemon Red - Blue");
  });

  it("does not read a year or a non-number prefix as a release number", () => {
    expect(parseGameName("1942 (USA)")).toMatchObject({ title: "1942", releaseNumber: null });
    expect(parseGameName("X - The Game").releaseNumber).toBeNull();
  });
});
