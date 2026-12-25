import { describe, expect, it } from "vitest";
import { parseGameName, parseRomEdition, parseSwitchContent } from "./game-name.js";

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

  it("reads GoodTools region letters", () => {
    expect(parseGameName("Super Mario Land (JUE) (V1.1) [!]")).toMatchObject({ title: "Super Mario Land", regions: ["Japan", "USA", "Europe"], tags: ["V1.1", "!"] });
    expect(parseGameName("Pokemon - Gold Version (UE) [C][!]").regions).toEqual(["USA", "Europe"]);
    expect(parseGameName("Legend of Zelda, The - Link's Awakening DX (F) [C][!]")).toMatchObject({ title: "The Legend of Zelda - Link's Awakening DX", regions: ["France"] });
  });

  it("writes names the way people read them", () => {
    expect(parseGameName("2352 - Incredible Hulk, The (Europe)").title).toBe("The Incredible Hulk");
    expect(parseGameName("Kirby™ Star Allies [01007E3006DDA800][v393216]").title).toBe("Kirby Star Allies");
    expect(parseGameName("Animal Crossing- City Folk [RUUE01]").title).toBe("Animal Crossing - City Folk");
    expect(parseGameName("Tropico_6_Tropican_Shores_v22.1225-Razor1911").title).toBe("Tropico 6 Tropican Shores");
    expect(parseGameName("Spider-Man 2 - Enter - Electro (USA)").title).toBe("Spider-Man 2 - Enter - Electro");
    expect(parseGameName("Pokémon™ Let’s Go, Eevee! [0100187003A36800][v131072]").title).toBe("Pokémon Let’s Go, Eevee!");
    expect(parseGameName("psy-nsmb").title).toBe("psy-nsmb");
  });
});

describe("parseSwitchContent", () => {
  it("gives a game, its update and its DLC one base title id", () => {
    expect(parseSwitchContent("Animal Crossing™ New Horizons [01006F8002326000][v0]")).toEqual({ baseTitleId: "01006F8002326000", titleId: "01006F8002326000", kind: "base", version: 0 });
    expect(parseSwitchContent("Animal Crossing™ New Horizons [01006F8002326800][v1769472]")).toMatchObject({ baseTitleId: "01006F8002326000", kind: "update", version: 1769472 });
    expect(parseSwitchContent("Happy Home Paradise [01006F80023273E8][v0]")).toMatchObject({ baseTitleId: "01006F8002326000", kind: "dlc" });
    expect(parseSwitchContent("Luigi’s Mansion™ 3 [0100dca0064a6000]")).toMatchObject({ baseTitleId: "0100DCA0064A6000", kind: "base", version: null });
  });
  it("leaves names without a title id alone", () => {
    expect(parseSwitchContent("Pikmin [R9IE01]")).toBeNull();
    expect(parseSwitchContent("Some game [v65536]")).toBeNull();
  });
});

describe("parseRomEdition (ROM libraries)", () => {
  it("reads region, revision and disc as edition fields and groups them under one key", () => {
    const disc2 = parseRomEdition("Final Fantasy VII (Europe) (Disc 2)");
    const disc1 = parseRomEdition("Final Fantasy VII (USA) (Rev 1) (Disc 1 of 3)");
    expect(disc2).toMatchObject({ title: "Final Fantasy VII (Europe)", region: "Europe", revision: null, discNumber: 2 });
    expect(disc1).toMatchObject({ title: "Final Fantasy VII (USA)", region: "USA", revision: "Rev 1", discNumber: 1 });
    expect(disc1.groupKey).toBe(disc2.groupKey);
  });

  it("reads version revisions, GoodTools regions, CD numbers and dump flags", () => {
    expect(parseRomEdition("Pokemon - Emerald Version (U) (v1.1) [!]")).toMatchObject({ region: "USA", revision: "v1.1", discNumber: null });
    expect(parseRomEdition("Metal Gear Solid (Japan, USA) (CD2)")).toMatchObject({ region: "Japan, USA", discNumber: 2 });
    expect(parseRomEdition("0002 - Game (USA)").groupKey).toBe(parseRomEdition("Game (Europe) (En,Fr) [b1]").groupKey);
  });

  it("keeps betas, demos and prototypes apart from the released game", () => {
    expect(parseRomEdition("Game (USA) (Beta)").groupKey).not.toBe(parseRomEdition("Game (USA)").groupKey);
    expect(parseRomEdition("Game (Revenge)").revision).toBeNull();
    expect(parseRomEdition("Game (Europe) (Demo)").groupKey).toBe(parseRomEdition("Game (USA) (Demo)").groupKey);
  });

  it("leaves names without groups alone", () => {
    expect(parseRomEdition("Half-Life 2")).toMatchObject({ title: "Half-Life 2", region: null, revision: null, discNumber: null });
    expect(parseRomEdition("(Disc 1)")).toMatchObject({ title: "(Disc 1)", discNumber: null });
  });
});
