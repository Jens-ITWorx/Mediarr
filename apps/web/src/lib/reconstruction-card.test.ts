import { describe, expect, it } from "vitest";
import {
  reconstructionPosterLookup,
  reconstructionPosterUrl,
  reconstructionTargetRoot,
  reconstructionVersionLabel,
} from "./reconstruction-card.js";

describe("OP114 reconstruction card", () => {
  it("prefers the TMDB alias, then IMDb, then TVDB, within the candidate's namespace", () => {
    expect(
      reconstructionPosterLookup(
        [
          { provider: "imdb", namespace: "movie", value: "tt0133093" },
          { provider: "tmdb", namespace: "movie", value: "603" },
        ],
        "movie"
      )
    ).toEqual({ domain: "movie", query: "tmdb:603" });
    expect(
      reconstructionPosterLookup([{ provider: "IMDB", namespace: "movie", value: "TT0133093" }], "movie")
    ).toEqual({ domain: "movie", query: "tt0133093" });
    expect(
      reconstructionPosterLookup([{ provider: "tvdb", namespace: "series", value: "81189" }], "series")
    ).toEqual({ domain: "series", query: "tvdb:81189" });
  });

  it("asks nothing for malformed or foreign-namespace aliases", () => {
    expect(reconstructionPosterLookup([{ provider: "tmdb", namespace: "series", value: "603" }], "movie")).toBeNull();
    expect(reconstructionPosterLookup([{ provider: "tmdb", namespace: "movie", value: "60 3" }], "movie")).toBeNull();
    expect(reconstructionPosterLookup([], "movie")).toBeNull();
  });

  it("shows a poster only for one exact hit", () => {
    expect(reconstructionPosterUrl({ results: [{ posterUrl: "/api/artwork/x" }] })).toBe("/api/artwork/x");
    expect(reconstructionPosterUrl({ results: [{ posterUrl: "/a" }, { posterUrl: "/b" }] })).toBeNull();
    expect(reconstructionPosterUrl({ results: [{ posterUrl: null }] })).toBeNull();
    expect(reconstructionPosterUrl(undefined)).toBeNull();
  });

  it("names the version by its label and the target by its root path", () => {
    expect(reconstructionVersionLabel([{ key: "2160p", label: "UHD" }], "2160p")).toBe("UHD");
    expect(reconstructionVersionLabel([{ key: "2160p", label: " " }], "2160p")).toBe("2160p");
    expect(reconstructionVersionLabel(undefined, "default")).toBe("default");
    expect(reconstructionTargetRoot([{ id: "r1", path: "/media/movies" }], "r1")).toBe("/media/movies");
    expect(reconstructionTargetRoot([{ id: "r1", path: "/media/movies" }], "r2")).toBeNull();
  });
});
