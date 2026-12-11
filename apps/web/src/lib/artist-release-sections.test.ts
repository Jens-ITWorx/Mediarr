import { describe, expect, it } from "vitest";
import { artistReleaseSections, releaseSectionKey } from "./artist-release-sections.js";

describe("VI052 artist release sections", () => {
  it("puts albums first, EPs and singles next, live and compilations folded last", () => {
    const sections = artistReleaseSections([
      { id: 1, albumType: "single" },
      { id: 2, albumType: "live" },
      { id: 3, albumType: "album" },
      { id: 4, albumType: "Compilation" },
      { id: 5, albumType: "album" },
      { id: 6, albumType: "broadcast" },
      { id: 7, albumType: "ep" },
    ]);
    expect(sections.map((section) => [section.key, section.items.map((item) => item.id), section.foldable])).toEqual([
      ["album", [3, 5], false],
      ["ep", [7], false],
      ["single", [1], false],
      ["other", [6], false],
      ["live", [2], true],
      ["compilation", [4], true],
    ]);
    expect(releaseSectionKey("")).toBe("other");
  });

  it("does not fold when only live records or compilations exist", () => {
    expect(artistReleaseSections([{ albumType: "live" }]).every((section) => !section.foldable)).toBe(true);
  });
});
