import { describe, expect, it } from "vitest";
import { pastedTitleLink, pasteOpensPalette, sharedTitleQuery } from "./paste-link.js";

describe("sharing a title to the app (SN121)", () => {
  const share = (params: Record<string, string>) => `?${new URLSearchParams(params)}`;
  it("turns shared IMDb and Letterboxd links into a search", () => {
    expect(sharedTitleQuery("/", share({ url: "https://www.imdb.com/title/tt1160419/" }))).toBe("tt1160419");
    expect(sharedTitleQuery("/", share({ text: "Dune https://m.imdb.com/title/tt1160419/?ref=x" }))).toBe("tt1160419");
    expect(sharedTitleQuery("/", share({ url: "https://letterboxd.com/film/dune-2021/" }))).toBe("dune 2021");
  });
  it("falls back to the shared title without the site name", () => {
    expect(sharedTitleQuery("/", share({ title: "Dune: Part Two (2024) - IMDb", url: "https://example.org/x" }))).toBe("Dune: Part Two (2024)");
    expect(sharedTitleQuery("/", share({ text: "Past Lives" }))).toBe("Past Lives");
    expect(sharedTitleQuery("/", share({ title: "x".repeat(300) }))?.length).toBe(200);
  });
  it("understands MusicBrainz and Goodreads links and strips music/video site names (MA002, FE039)", () => {
    expect(sharedTitleQuery("/", share({ url: "https://musicbrainz.org/release-group/1D3F0A2B-9C8E-4F7A-8B6C-5D4E3F2A1B0C" }))).toBe("mbid:1d3f0a2b-9c8e-4f7a-8b6c-5d4e3f2a1b0c");
    expect(sharedTitleQuery("/", share({ url: "https://www.goodreads.com/book/show/44767458-dune" }))).toBe("dune");
    expect(sharedTitleQuery("/", share({ url: "https://www.goodreads.com/book/show/234225.Dune_Messiah" }))).toBe("Dune Messiah");
    expect(sharedTitleQuery("/", share({ title: "Dune - Official Trailer - YouTube", url: "https://youtu.be/abc" }))).toBe("Dune - Official Trailer");
    expect(sharedTitleQuery("/", share({ text: "Dune (Original Motion Picture Soundtrack) - album by Hans Zimmer | Spotify https://open.spotify.com/album/x" }))).toBe("Dune (Original Motion Picture Soundtrack)");
  });
  it("ignores anything that is not a share", () => {
    expect(sharedTitleQuery("/movies", "?title=Dune")).toBeNull();
    expect(sharedTitleQuery("/", share({}))).toBeNull();
    expect(sharedTitleQuery("/", share({ text: "https://example.org/only-a-link" }))).toBeNull();
  });
});

describe("pasted title links (SN031)", () => {
  it("reads IMDb, TMDB and TVDB links", () => {
    expect(pastedTitleLink("https://www.imdb.com/title/tt1160419/?ref_=x")).toBe("tt1160419");
    expect(pastedTitleLink("https://m.imdb.com/title/TT1160419")).toBe("tt1160419");
    expect(pastedTitleLink("https://www.themoviedb.org/movie/438631-dune")).toBe("tmdb:438631");
    expect(pastedTitleLink("https://www.themoviedb.org/tv/95396")).toBe("tmdb:95396");
    expect(pastedTitleLink("https://thetvdb.com/?tab=series&id=371980")).toBe("tvdb:371980");
    expect(pastedTitleLink("https://thetvdb.com/series/371980")).toBe("tvdb:371980");
  });
  it("leaves everything else alone", () => {
    expect(pastedTitleLink("dune")).toBeNull();
    expect(pastedTitleLink("https://example.com/title/tt1160419")).toBeNull();
    expect(pastedTitleLink("https://www.imdb.com/name/nm0000123")).toBeNull();
    expect(pastedTitleLink("https://thetvdb.com/series/severance")).toBeNull();
    expect(pastedTitleLink("javascript:alert(1)")).toBeNull();
    expect(pastedTitleLink("https://www.imdb.com/title/tt1160419 extra")).toBeNull();
  });
  it("ignores pastes into fields", () => {
    expect(pasteOpensPalette(null)).toBe(true);
    expect(pasteOpensPalette({ closest: () => null })).toBe(true);
    expect(pasteOpensPalette({ closest: () => ({}) })).toBe(false);
  });
});