import { describe, expect, it } from "vitest";
import { movieImportSuggestPath, movieImportTmdbId } from "./movie-import.js";

describe("movie import helpers", () => {
  it("asks for the folder's own guess until the operator searches", () => {
    expect(movieImportSuggestPath("library:movie", "Alien (1979)/a.mkv", null)).toBe(
      "/recovery/video/reconstruct/suggest?rootId=library%3Amovie&relativePath=Alien+%281979%29%2Fa.mkv"
    );
    expect(movieImportSuggestPath("r", "x/a.mkv", { q: "Alien", year: "1979" })).toContain(
      "q=Alien&year=1979"
    );
    expect(movieImportSuggestPath("r", "x/a.mkv", { q: "Alien", year: "79" })).not.toContain(
      "year="
    );
  });

  it("keeps a TMDB choice to the candidate it was made for", () => {
    const choice = { candidateId: "c1", tmdbId: "348", title: "Alien", year: 1979 };
    expect(movieImportTmdbId(choice, "c1")).toBe("348");
    expect(movieImportTmdbId(choice, "c2")).toBeNull();
    expect(movieImportTmdbId(null, "c1")).toBeNull();
  });
});
