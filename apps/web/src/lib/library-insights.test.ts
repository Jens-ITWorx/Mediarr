import { describe, expect, it } from "vitest";
import {
  comebackRequests,
  lowSpaceBanner,
  fastFirstDraft,
  fastFirstQuality,
  fastFirstVerdict,
  hasSuggestions,
  profileSuggestionQuery,
  readHomeInsights,
  readTitleInsights,
  shouldPreselectProfile,
  tmdbGenreNames,
  trialNeeded,
  type HomeInsights,
} from "./library-insights.js";

const qualities = [
  { name: "HDTV-1080p", order: 8, resolution: 1080, source: "tv" },
  { name: "WEBRip-1080p", order: 9, resolution: 1080, source: "webrip" },
  { name: "WEBDL-1080p", order: 10, resolution: 1080, source: "webdl" },
  { name: "Bluray-1080p", order: 11, resolution: 1080, source: "bluray" },
  { name: "Remux-1080p", order: 12, resolution: 1080, source: "remux" },
];

describe("suggestions (FE008/FE018/FE044/FE045/FE058)", () => {
  const empty: HomeInsights = {
    version: 1,
    generatedAt: "2026-11-10T00:00:00Z",
    abandoned: [],
    comebacks: [],
    nearlyComplete: [],
    newFromCreators: [],
    backlog: { movies: 0, moviesTruncated: false, episodes: 0, items: [] },
  };
  it("refuses a malformed answer instead of drawing half of it", () => {
    expect(readHomeInsights(empty)).toBe(empty);
    expect(() => readHomeInsights({})).toThrow();
    expect(() => readTitleInsights({ version: 1 })).toThrow();
    expect(
      readTitleInsights({
        version: 1,
        watchHistory: { servers: [], playedCount: 0, lastPlayedAt: null, entries: [], total: 0 },
        trial: null,
      }).trial
    ).toBeNull();
  });
  it("is empty only when nothing at all is suggested", () => {
    expect(hasSuggestions(empty)).toBe(false);
    expect(hasSuggestions({ ...empty, backlog: { ...empty.backlog, episodes: 1 } })).toBe(true);
  });
  it("follows the series first when a comeback belongs to an unfollowed series", () => {
    expect(comebackRequests("s1", { season: 3, seriesMonitored: true }).map((r) => r.path)).toEqual([
      "/series/s1/seasons/3",
    ]);
    expect(comebackRequests("s1", { season: 3, seriesMonitored: false }).map((r) => r.path)).toEqual([
      "/series/s1",
      "/series/s1/seasons/3",
    ]);
  });
  it("needs the whole season when it is shorter than the threshold (FE007)", () => {
    expect(trialNeeded({ threshold: 3, progress: { season: 1, watched: 0, episodes: 2 } })).toBe(2);
    expect(trialNeeded({ threshold: 3, progress: { season: 1, watched: 0, episodes: 10 } })).toBe(3);
    expect(trialNeeded({ threshold: 3, progress: { season: null, watched: 0, episodes: 0 } })).toBe(3);
  });
});

describe("profile suggestion (FE019)", () => {
  it("maps TMDB genre ids and builds a bounded query", () => {
    expect(tmdbGenreNames([18, 80, 18, 999999])).toEqual(["Drama", "Crime"]);
    expect(profileSuggestionQuery("series", { year: 2019, genreIds: [18] })).toBe(
      "/insights/profile-suggestion?domain=series&year=2019&genres=Drama"
    );
    expect(profileSuggestionQuery("movie", { year: null })).toBeNull();
  });
  it("preselects only an untouched, empty, selectable choice", () => {
    const base = { suggestedId: "p1", selectedId: "", touched: false, selectable: () => true };
    expect(shouldPreselectProfile(base)).toBe(true);
    expect(shouldPreselectProfile({ ...base, touched: true })).toBe(false);
    expect(shouldPreselectProfile({ ...base, selectedId: "remembered" })).toBe(false);
    expect(shouldPreselectProfile({ ...base, selectable: () => false })).toBe(false);
    expect(shouldPreselectProfile({ ...base, suggestedId: null })).toBe(false);
  });
});

describe("fast first, better later (FE023)", () => {
  it("reads the profile's own allowed qualities, cutoff and upgrades", () => {
    expect(fastFirstVerdict({ allowed: ["WEBDL-1080p", "Remux-1080p"], cutoff: "Remux-1080p", upgradesAllowed: true }, qualities)).toEqual({
      kind: "fastFirst",
      lowest: "WEBDL-1080p",
      cutoff: "Remux-1080p",
    });
    expect(fastFirstVerdict({ allowed: ["Remux-1080p"], cutoff: "Remux-1080p", upgradesAllowed: true }, qualities).kind).toBe("waits");
    expect(fastFirstVerdict({ allowed: ["WEBDL-1080p", "Remux-1080p"], cutoff: "Remux-1080p", upgradesAllowed: false }, qualities).kind).toBe("noUpgrades");
    expect(fastFirstVerdict({ allowed: [], cutoff: "Remux-1080p", upgradesAllowed: true }, qualities).kind).toBe("unknown");
  });
  it("sets up the visible draft with a 1080p web release and upgrades on", () => {
    expect(fastFirstQuality("Remux-1080p", qualities)).toBe("WEBDL-1080p");
    expect(fastFirstQuality("HDTV-1080p", qualities)).toBeNull();
    const draft = fastFirstDraft({ name: "x", allowed: ["Remux-1080p"], cutoff: "Remux-1080p", upgradesAllowed: false }, qualities);
    expect(draft).toEqual({ name: "x", allowed: ["Remux-1080p", "WEBDL-1080p"], cutoff: "Remux-1080p", upgradesAllowed: true });
    expect(fastFirstVerdict(draft!, qualities).kind).toBe("fastFirst");
  });
});

describe("FE020 low-space banner", () => {
  const advice = { freePercent: 9.5, heavyProfileIds: ["uhd"], lighter: { profileId: "hd", profileName: "Full HD" } };
  it("shows only while a 4K profile is chosen and offers the lighter one", () => {
    expect(lowSpaceBanner(advice, "uhd")).toEqual({ freePercent: 9.5, lighter: { profileId: "hd", profileName: "Full HD" } });
    expect(lowSpaceBanner(advice, "hd")).toBeNull();
    expect(lowSpaceBanner(null, "uhd")).toBeNull();
    expect(lowSpaceBanner(undefined, "uhd")).toBeNull();
    expect(lowSpaceBanner({ ...advice, lighter: null }, "uhd")).toEqual({ freePercent: 9.5, lighter: null });
  });
});
