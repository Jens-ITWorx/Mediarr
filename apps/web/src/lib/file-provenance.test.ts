import { describe, expect, it } from "vitest";
import { editionsFromFileName, titleProvenance } from "./file-provenance.js";

describe("title provenance", () => {
  it("takes the earliest present file and the donor app", () => {
    expect(
      titleProvenance([
        { discovered_at: "2026-03-05T10:00:00Z", media_info: JSON.stringify({ source: "donor:radarr" }) },
        { discovered_at: "2026-03-03T10:00:00Z", media_info: null },
        { discovered_at: "2026-01-01T10:00:00Z", missing_since: "2026-02-01T00:00:00Z" },
      ])
    ).toEqual({ addedAt: "2026-03-03T10:00:00Z", donor: "Radarr" });
  });

  it("is empty without dated files and ignores broken probe data", () => {
    expect(titleProvenance([{ media_info: "{not json" }])).toEqual({ addedAt: null, donor: null });
    expect(titleProvenance([])).toEqual({ addedAt: null, donor: null });
  });
});

describe("editions from file name", () => {
  it("reads edition words from the file name only", () => {
    expect(editionsFromFileName("/movies/Aliens (1986)/Aliens.1986.Directors.Cut.2160p.mkv")).toEqual(["Director's Cut"]);
    expect(editionsFromFileName("/m/Dune.2021.IMAX.Extended.mkv")).toEqual(["Extended", "IMAX"]);
    expect(editionsFromFileName("/Extended Collection/Dune.2021.1080p.mkv")).toEqual([]);
    expect(editionsFromFileName("C:\\m\\Film.UNRATED.mkv")).toEqual(["Unrated"]);
    expect(editionsFromFileName("Plain.Movie.2020.mkv")).toEqual([]);
  });
});
