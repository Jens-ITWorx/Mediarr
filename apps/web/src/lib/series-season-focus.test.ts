import { describe, expect, it } from "vitest";
import { defaultOpenSeasons, episodeMatches, lastAiredEpisodeId, orderForSeriesType, seasonMissingTargets, seasonPeriod, toggleSeason } from "./series-season-focus.js";

const ep = (id: string, n: number, airDate: string | null, missing = false) => ({
  identityId: id,
  episodeNumber: n,
  airDate,
  desiredState: { desired: missing, missing },
});

describe("series season focus", () => {
  it("opens the newest regular season with a missing desired episode", () => {
    expect(
      defaultOpenSeasons([
        { seasonNumber: 0, episodes: [ep("s0", 1, null, true)] },
        { seasonNumber: 1, episodes: [ep("a", 1, "2020-01-01", true)] },
        { seasonNumber: 2, episodes: [ep("b", 1, "2021-01-01", true)] },
        { seasonNumber: 3, episodes: [ep("c", 1, "2022-01-01")] },
      ])
    ).toEqual([2]);
  });

  it("falls back to specials and opens nothing when nothing is missing", () => {
    expect(defaultOpenSeasons([{ seasonNumber: 0, episodes: [ep("s0", 1, null, true)] }])).toEqual([0]);
    expect(defaultOpenSeasons([{ seasonNumber: 1, episodes: [ep("a", 1, "2020-01-01")] }])).toEqual([]);
  });

  it("finds the latest aired episode and ignores future or undated ones", () => {
    const now = new Date("2026-11-06T12:00:00Z");
    expect(
      lastAiredEpisodeId(
        [
          ep("e1", 1, "2026-10-01"),
          ep("e2", 2, "2026-10-08"),
          ep("e3", 3, "2026-11-20"),
          ep("e4", 4, null),
        ],
        now
      )
    ).toBe("e2");
    expect(lastAiredEpisodeId([ep("e3", 3, "2026-11-20")], now)).toBeNull();
  });

  it("toggles seasons independently", () => {
    const open = toggleSeason(toggleSeason(new Set<number>(), 1), 2);
    expect([...open].sort()).toEqual([1, 2]);
    expect([...toggleSeason(open, 1)]).toEqual([2]);
  });
});

describe("season period (FS080)", () => {
  const now = new Date("2026-11-06T12:00:00Z");
  it("spans the dated episodes and names the next airing", () => {
    expect(seasonPeriod([{ airDate: "2019-10-01" }, { airDate: "2020-01-05" }, { airDate: null }], now)).toEqual({ from: 2019, to: 2020, next: null });
    expect(seasonPeriod([{ airDate: "2026-10-30" }, { airDate: "2026-11-20" }, { airDate: "2026-11-13" }], now)).toEqual({ from: 2026, to: 2026, next: "2026-11-13" });
    expect(seasonPeriod([], now)).toEqual({ from: null, to: null, next: null });
  });
});

describe("episode quick filter (FS094)", () => {
  const now = new Date("2026-11-06T12:00:00Z");
  const present = { airDate: "2026-01-01", files: [{ missing_since: null }], desiredState: { desired: true, missing: false } };
  const missing = { airDate: "2026-01-08", files: [{ missing_since: "2026-02-01" }], desiredState: { desired: true, missing: true } };
  const upcoming = { airDate: "2026-12-01", files: [] };
  it("keeps the episodes each choice names", () => {
    expect([present, missing, upcoming].filter((e) => episodeMatches(e, "present", now))).toEqual([present]);
    expect([present, missing, upcoming].filter((e) => episodeMatches(e, "missing", now))).toEqual([missing]);
    expect([present, missing, upcoming].filter((e) => episodeMatches(e, "upcoming", now))).toEqual([upcoming]);
    expect([present, missing, upcoming].filter((e) => episodeMatches(e, "all", now))).toHaveLength(3);
  });
});

describe("anime episode order (FS096)", () => {
  const eps = [
    { episodeNumber: 2, absoluteNumber: 26 },
    { episodeNumber: 1, absoluteNumber: 25 },
  ];
  it("orders anime by absolute number and leaves other series alone", () => {
    expect(orderForSeriesType(eps, "anime").map((e) => e.absoluteNumber)).toEqual([25, 26]);
    expect(orderForSeriesType(eps, "standard").map((e) => e.absoluteNumber)).toEqual([26, 25]);
    expect(orderForSeriesType([{ episodeNumber: 2 }, { episodeNumber: 1 }], "anime").map((e) => e.episodeNumber)).toEqual([2, 1]);
  });
});

describe("missing episodes of a season (FS078)", () => {
  const now = new Date("2026-11-10T12:00:00Z");
  const ep = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    airDate: "2026-01-01",
    files: [] as { missing_since?: string | null }[],
    desiredState: { desired: true, missing: true },
    ...extra,
  });
  it("keeps aired, followed, missing episodes without a transfer", () => {
    const result = seasonMissingTargets(
      [
        ep("a"),
        ep("upcoming", { airDate: "2026-12-01" }),
        ep("unfollowed", { desiredState: { desired: false, missing: true } }),
        ep("present", { desiredState: { desired: true, missing: false } }),
        ep("coming", { activeTransfer: { status: "downloading", progress: 0.2 } }),
      ],
      now
    );
    expect(result.map((episode) => episode.id)).toEqual(["a"]);
  });
});
