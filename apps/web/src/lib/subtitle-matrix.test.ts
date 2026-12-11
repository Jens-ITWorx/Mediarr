import { describe, expect, it } from "vitest";
import { subtitleMatrix } from "./subtitle-matrix.js";

const target = (id: string, title: string, language: string, existingScore: number | null) => ({
  mediaFileAssetId: id,
  mediaTitle: title,
  mediaPath: `/media/${title}.mkv`,
  language,
  existingScore,
});

describe("subtitleMatrix (VI058)", () => {
  it("puts Dutch first and marks missing, upgrade and ok per title", () => {
    const matrix = subtitleMatrix([
      target("b", "Zorro", "en", 40),
      target("a", "Alien", "nl", null),
      target("b", "Zorro", "nl", null),
    ]);
    expect(matrix.languages).toEqual(["nl", "en"]);
    expect(matrix.rows).toEqual([
      { mediaFileAssetId: "a", title: "Alien", cells: { nl: "missing", en: "ok" } },
      { mediaFileAssetId: "b", title: "Zorro", cells: { nl: "missing", en: "upgrade" } },
    ]);
  });

  it("keeps the worst state when a language is wanted twice and names untitled files", () => {
    const matrix = subtitleMatrix([
      target("a", "", "nl", null),
      { ...target("a", "", "nl", 70) },
    ]);
    expect(matrix.rows[0]).toMatchObject({ title: ".mkv", cells: { nl: "missing" } });
  });
});
