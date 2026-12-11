import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONCEPT_ICONS, conceptIcon } from "./icon-dictionary.js";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("VI119 icon dictionary", () => {
  it("fixes one glyph per concept", () => {
    expect(conceptIcon("search")).toEqual({ icon: "search", badge: null });
    expect(conceptIcon("autoSearch")).toEqual({ icon: "search", badge: "bolt" });
    expect(conceptIcon("ownership")).toEqual({ icon: "shield", badge: null });
    expect(conceptIcon("import")).toEqual({ icon: "move_to_inbox", badge: null });
    expect(Object.keys(CONCEPT_ICONS).sort()).toEqual(["autoSearch", "import", "ownership", "search"]);
  });
  it("is used by the search, ownership and import surfaces instead of raw glyphs", () => {
    const search = read("../components/MediaSearchActions.tsx");
    expect(search).toContain('<ConceptIcon concept="search" />');
    expect(search).toContain('<ConceptIcon concept="autoSearch" />');
    expect(read("../components/SeriesSearchPanel.tsx")).toContain('concept="autoSearch"');
    expect(read("../components/MediaFileDetails.tsx")).toContain('concept="ownership"');
    expect(read("./activity-view.ts")).toContain('conceptIcon("import")');
    // the shared Button treats a concept icon like any other icon
    expect(read("../components/ui/index.tsx")).toMatch(/child\.type === ConceptIcon/);
  });
});
