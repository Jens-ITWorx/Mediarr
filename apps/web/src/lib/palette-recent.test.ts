import { describe, expect, it } from "vitest";
import { paletteRecentKey, parsePaletteRecent, rememberPaletteQuery } from "./palette-recent.js";

describe("palette recent searches (SN051)", () => {
  it("keys storage by account and refuses an unknown actor", () => {
    expect(paletteRecentKey("u1")).toBe("mediarr:palette-recent:u1");
    expect(paletteRecentKey(undefined)).toBeNull();
    expect(paletteRecentKey("")).toBeNull();
    expect(paletteRecentKey(" u1")).toBeNull();
  });

  it("keeps newest first, deduplicates and bounds", () => {
    let list: string[] = [];
    for (const q of ["dune", "alien", "Dune", "a", "b", "c", "d"]) list = rememberPaletteQuery(list, q);
    expect(list).toEqual(["d", "c", "b", "a", "Dune"]);
    expect(rememberPaletteQuery(list, "   ")).toEqual(list);
  });

  it("reads malformed storage as empty", () => {
    expect(parsePaletteRecent(null)).toEqual([]);
    expect(parsePaletteRecent("{bad")).toEqual([]);
    expect(parsePaletteRecent('{"a":1}')).toEqual([]);
    expect(parsePaletteRecent('["dune", 3, ""]')).toEqual(["dune"]);
  });
});
