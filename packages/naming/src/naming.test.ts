import { describe, expect, it } from "vitest";
import {
  compileTemplate,
  detectCaseFoldCollisions,
  episodeDesignation,
  NamingEngine,
  sanitizeComponent,
  TemplateError,
  truncatePath,
  MOVIE_TOKENS,
  seriesUsesSeasonFolder,
  arrColonPolicy,
  arrMultiEpisodeStyle,
  colonPoliciesFromSettings,
  namingOptionsFromSettings,
  joinEpisodeTitles,
} from "./index.js";

it("keeps episodes in the series folder when the series has no season folders", () => {
  const engine = new NamingEngine();
  const context = { seriesTitle: "Fixture", seriesYear: 2026, season: 2, episodes: [3], episodeTitles: ["Three"], kind: "standard" as const, quality: "WEBDL-1080p", extension: ".mkv" };
  const withFolder = engine.episode(context).fullPath("/tv");
  const flat = engine.episode({ ...context, seasonFolder: false }).fullPath("/tv");
  expect(withFolder).toContain("/Season 02/");
  expect(flat).not.toContain("Season 02");
  expect(flat.split("/").length).toBe(withFolder.split("/").length - 1);
  expect(seriesUsesSeasonFolder(null)).toBe(true);
  expect(seriesUsesSeasonFolder('{"seasonFolder":false}')).toBe(false);
  expect(seriesUsesSeasonFolder('{"seasonFolder":"no"}')).toBe(true);
  expect(seriesUsesSeasonFolder("3")).toBe(true);
});

it("distinguishes merged episode versions for standard, anime and daily naming", () => {
  for (const kind of ["standard", "anime", "daily"] as const) {
    const engine = new NamingEngine();
    const context = { seriesTitle: "Fixture", seriesYear: 2026, season: 1, episodes: [1], episodeTitles: ["Pilot"], absoluteEpisodes: [1], airDate: "2026-09-08", kind, quality: "WEBDL-1080p", extension: ".mkv" };
    const plain = engine.episode(context).fullPath("/tv");
    expect(engine.episode({ ...context, merged: true }).fullPath("/tv")).toBe(plain);
    const hd = engine.episode({ ...context, merged: true, representation: "hd" }).fullPath("/tv");
    const alternate = engine.episode({ ...context, merged: true, representation: "alternate" }).fullPath("/tv");
    expect(hd).not.toBe(alternate);
    expect(hd).toContain(" - hd.mkv");
  }
});

describe("sanitization (the donor had none — fixtures defect §6)", () => {
  it("handles colons per policy", () => {
    expect(sanitizeComponent("Mission: Impossible")).toBe("Mission - Impossible");
    expect(sanitizeComponent("Mission: Impossible", { colonPolicy: "delete", replacement: "" })).toBe(
      "Mission Impossible"
    );
    expect(sanitizeComponent("Time 10:30", { colonPolicy: "delete", replacement: "" })).toBe("Time 1030");
    expect(sanitizeComponent("Star Wars: Maul", { colonPolicy: "smart", replacement: "" })).toBe("Star Wars - Maul");
    expect(sanitizeComponent("Time 10:30", { colonPolicy: "smart", replacement: "" })).toBe("Time 10-30");
  });

  it("applies each library's colon replacement and maps the Radarr/Sonarr values", () => {
    const engine = new NamingEngine({ colon: { movie: "delete", episode: "smart" } });
    const movie = engine.movie({ title: "Mission: Impossible", year: 1996, quality: "Bluray-1080p", extension: ".mkv" });
    expect(movie.folders[0]).toBe("Mission Impossible (1996)");
    const episode = engine.episode({ seriesTitle: "Star Wars: Maul", seriesYear: 2026, season: 1, episodes: [1], episodeTitles: ["One"], kind: "standard", quality: "WEBDL-1080p", extension: ".mkv" });
    expect(episode.folders[0]).toContain("Star Wars - Maul");
    expect(engine.previewLibraryFolder({ domain: "movie", title: "A: B", year: 2000 })).toBe("A B (2000)");
    expect(episodeDesignation(4, [1, 2], "extend")).toBe("S04E01-02");
    expect(episodeDesignation(1, [1, 2, 3], "extend")).toBe("S01E01-02-03");
    expect(episodeDesignation(1, [1, 2, 3], "scene")).toBe("S01E01-E02-E03");
    expect(episodeDesignation(1, [1, 2, 3], "range")).toBe("S01E01-03");
    expect(episodeDesignation(1, [1, 2, 3], "repeat")).toBe("S01E01E02E03");
    expect(episodeDesignation(1, [1, 2, 3])).toBe("S01E01-E03");
    expect(arrMultiEpisodeStyle(0)).toBe("extend");
    expect(arrMultiEpisodeStyle(1)).toBeNull();
    const styled = new NamingEngine({ multiEpisodeStyle: "extend" }).episode({ seriesTitle: "The A-Team", seriesYear: 1983, season: 4, episodes: [1, 2], episodeTitles: ["Judgment Day"], kind: "standard", quality: "Bluray-1080p", extension: ".mkv" });
    expect(styled.fileName).toContain("S04E01-02");
    expect(namingOptionsFromSettings([{ key: "naming.multiEpisodeStyle", value: "extend" }])).toEqual({ colon: {}, multiEpisodeStyle: "extend" });
    expect(joinEpisodeTitles(["The Last One (1)", "The Last One (2)"])).toBe("The Last One");
    expect(joinEpisodeTitles(["Flop Starz", "The Fast and The Phineas"])).toBe("Flop Starz + The Fast and The Phineas");
    expect(joinEpisodeTitles(["Judgment Day, Part 1", "Judgment Day, Part 2"])).toBe("Judgment Day");
    expect(joinEpisodeTitles([])).toBeNull();
    const special = new NamingEngine().episode({ seriesTitle: "Friends", seriesYear: 1994, season: 0, episodes: [3], episodeTitles: ["Bloopers"], kind: "standard", quality: "DVD", extension: ".mkv" });
    expect(special.folders[1]).toBe("Specials");
    expect(arrColonPolicy(0)).toBe("delete");
    expect(arrColonPolicy("smart")).toBe("smart");
    expect(arrColonPolicy(4)).toBe("smart");
    expect(arrColonPolicy(3)).toBe("dash");
    expect(arrColonPolicy(1)).toBeNull();
    expect(colonPoliciesFromSettings([
      { key: "naming.movieColon", value: "delete" },
      { key: "naming.episodeColon", value: "nonsense" },
    ])).toEqual({ movie: "delete" });
  });

  it("strips Windows-illegal characters, trailing dots/spaces, leading dots", () => {
    expect(sanitizeComponent('Who? <What> "Where" |When|')).toBe("Who What Where When");
    expect(sanitizeComponent("Trailing dot movie.")).toBe("Trailing dot movie");
    expect(sanitizeComponent("Trailing space ")).toBe("Trailing space");
    expect(sanitizeComponent(".hidden name")).toBe("hidden name");
  });

  it("blocks path traversal and separators from metadata", () => {
    expect(sanitizeComponent("../../etc/passwd")).not.toContain("..");
    expect(sanitizeComponent("a/b\\c")).toBe("a b c");
  });

  it("guards Windows reserved device names", () => {
    expect(sanitizeComponent("CON")).toBe("_CON");
    expect(sanitizeComponent("con.mkv")).toBe("_con.mkv");
    expect(sanitizeComponent("Console")).toBe("Console"); // only exact reserved stems
  });

  it("normalizes Unicode to NFC deterministically", () => {
    const decomposed = "Amélie"; // e + combining acute
    const composed = "Amélie";
    expect(sanitizeComponent(decomposed)).toBe(sanitizeComponent(composed));
  });

  it("truncates long paths deterministically, preserving the extension", () => {
    const long = `/data/movies/${"Very Long Movie Title ".repeat(20)}(2020)/${"Very Long Movie Title ".repeat(20)}(2020).mkv`;
    const truncated = truncatePath(long, 240);
    expect(truncated.length).toBeLessThanOrEqual(240);
    expect(truncated.endsWith(".mkv")).toBe(true);
    expect(truncatePath(long, 240)).toBe(truncated); // deterministic
  });
});

describe("templates", () => {
  it("rejects unknown tokens by name at compile time (donor rendered empty strings)", () => {
    expect(() => compileTemplate("{MovieTitle} {NotAToken}", MOVIE_TOKENS)).toThrow(TemplateError);
    try {
      compileTemplate("{Bogus} {AlsoBogus}", MOVIE_TOKENS);
    } catch (err) {
      expect((err as TemplateError).unknownTokens).toEqual(["Bogus", "AlsoBogus"]);
    }
  });

  it("drops separators around empty optional tokens instead of rendering 'Title ()'", () => {
    const t = compileTemplate("{MovieTitle} ({Year}) - {ReleaseGroup}", MOVIE_TOKENS);
    expect(t.render({ MovieTitle: "Old Film", Year: null, ReleaseGroup: null })).toBe("Old Film");
    expect(t.render({ MovieTitle: "Film", Year: 1999, ReleaseGroup: "GRP" })).toBe("Film (1999) - GRP");
  });

  it("zero-pads numeric tokens", () => {
    const t = compileTemplate("S{Season:00}", [{ name: "Season", description: "", example: "" }]);
    expect(t.render({ Season: 5 })).toBe("S05");
    expect(t.render({ Season: 123 })).toBe("S123");
  });
});

describe("episode designation", () => {
  it("formats single, range and non-contiguous multi-episode styles", () => {
    expect(episodeDesignation(1, [5])).toBe("S01E05");
    expect(episodeDesignation(1, [1, 2, 3])).toBe("S01E01-E03");
    expect(episodeDesignation(5, [12, 13])).toBe("S05E12-E13");
    expect(episodeDesignation(1, [1, 3])).toBe("S01E01E03");
  });
});

describe("naming engine", () => {
  const engine = new NamingEngine();

  it("names a movie with quality and group", () => {
    const named = engine.movie({
      title: "The Matrix",
      year: 1999,
      quality: "Bluray-1080p",
      releaseGroup: "RARBG",
      extension: ".mkv",
    });
    expect(named.folders).toEqual(["The Matrix (1999)"]);
    expect(named.fileName).toBe("The Matrix (1999) - Bluray-1080p - RARBG.mkv");
    expect(named.fullPath("/data/movies")).toBe(
      "/data/movies/The Matrix (1999)/The Matrix (1999) - Bluray-1080p - RARBG.mkv"
    );
  });

  it("names a comic issue with padded numbering and a series folder", () => {
    const named = engine.comic({
      series: "The Sandman",
      year: 1989,
      issueIdentifier: "5",
      issueNumber: 5,
      title: "Passengers",
      extension: ".cbz",
    });
    expect(named.folders).toEqual(["The Sandman (1989)"]);
    expect(named.fileName).toBe("The Sandman (1989) - 005 - Passengers.cbz");
  });

  it("keeps a non-numeric comic issue identifier verbatim in the filename", () => {
    const named = engine.comic({
      series: "Batman",
      year: 2011,
      issueIdentifier: "Annual 1",
      issueNumber: null,
      title: null,
      extension: ".cbz",
    });
    expect(named.fileName).toContain("Annual 1");
  });

  it("sanitizes dangerous titles end to end", () => {
    const named = engine.movie({
      title: "Mission: Impossible",
      year: 1996,
      quality: "WEBDL-1080p",
      extension: ".mkv",
    });
    expect(named.folders[0]).toBe("Mission - Impossible (1996)");
    expect(named.fileName).not.toContain(":");
  });

  it("names standard, multi-episode, daily and anime episodes", () => {
    const standard = engine.episode({
      seriesTitle: "Breaking Bad",
      seriesYear: 2008,
      season: 1,
      episodes: [5],
      episodeTitles: ["Gray Matter"],
      kind: "standard",
      quality: "WEBDL-1080p",
      extension: ".mkv",
    });
    expect(standard.folders).toEqual(["Breaking Bad", "Season 01"]);
    expect(standard.fileName).toBe("Breaking Bad - S01E05 - Gray Matter - WEBDL-1080p.mkv");

    const multi = engine.episode({
      seriesTitle: "The Office",
      seriesYear: 2005,
      season: 5,
      episodes: [12, 13],
      episodeTitles: ["The Duel", "Prince Family Paper"],
      kind: "standard",
      quality: "WEBDL-1080p",
      extension: ".mkv",
    });
    expect(multi.fileName).toContain("S05E12-E13");
    expect(multi.fileName).toContain("The Duel + Prince Family Paper");

    const daily = engine.episode({
      seriesTitle: "The Daily Show",
      seriesYear: 1996,
      season: 2024,
      episodes: [76],
      episodeTitles: [],
      airDate: "2024-03-15",
      kind: "daily",
      quality: "HDTV-720p",
      extension: ".mkv",
    });
    expect(daily.fileName).toBe("The Daily Show - 2024-03-15 - HDTV-720p.mkv");

    const anime = engine.episode({
      seriesTitle: "One Piece",
      seriesYear: 1999,
      season: 21,
      episodes: [12],
      episodeTitles: ["Big News"],
      absoluteEpisodes: [1071],
      kind: "anime",
      quality: "WEBDL-1080p",
      extension: ".mkv",
    });
    expect(anime.fileName).toContain("1071");
    expect(anime.fileName).toContain("S21E12");
  });

  it("is deterministic for identical inputs", () => {
    const context = {
      title: "Dune: Part Two",
      year: 2024,
      quality: "WEBDL-2160p",
      extension: ".mkv",
    };
    expect(engine.movie(context).fullPath("/m")).toBe(engine.movie(context).fullPath("/m"));
  });

  it("validates templates for UI preview", () => {
    expect(NamingEngine.validate("{MovieTitle} ({Year})", "movie").valid).toBe(true);
    const invalid = NamingEngine.validate("{Wrong}", "movie");
    expect(invalid.valid).toBe(false);
    expect(invalid.unknownTokens).toEqual(["Wrong"]);
  });
});

describe("collision detection", () => {
  it("detects case-fold collisions", () => {
    const collisions = detectCaseFoldCollisions(["Episode.mkv", "EPISODE.MKV", "Other.mkv"]);
    expect(collisions).toEqual([{ a: "Episode.mkv", b: "EPISODE.MKV" }]);
  });
});
