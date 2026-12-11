import { describe, expect, it } from "vitest";
import { gameFileFormat } from "./game-file-format.js";

describe("game file format", () => {
  it("names the format and its kind from the extension", () => {
    expect(gameFileFormat("/games/ps2/Okami (EU).chd")).toEqual({ name: "CHD", kind: "compressedDisc" });
    expect(gameFileFormat("C:\\roms\\Mario Kart DS.nds")).toEqual({ name: "NDS", kind: "cartridge" });
    expect(gameFileFormat("/games/ps1/FF7.cue")).toEqual({ name: "CUE", kind: "cue" });
    expect(gameFileFormat("/games/pc/Doom")).toBeNull();
    expect(gameFileFormat("/games/x/readme.txt")).toBeNull();
    expect(gameFileFormat(null)).toBeNull();
  });
});
