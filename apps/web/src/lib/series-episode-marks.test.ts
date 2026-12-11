import { describe, expect, it } from "vitest";
import {
  averageEpisodeBytes,
  episodeCode,
  newlyCompleteSeasons,
  realEpisodeTitle,
  seasonComplete,
  seasonMilestones,
  suggestStopFollowing,
} from "./series-episode-marks.js";

const ep = (n: number, airDate: string | null, file: boolean) => ({
  identityId: `e${n}`,
  episodeNumber: n,
  title: `Episode ${n}`,
  airDate,
  files: file ? [{ missing_since: null }] : [],
});

describe("series episode marks", () => {
  it("treats empty and placeholder titles as a title to follow", () => {
    expect(realEpisodeTitle(null)).toBeNull();
    expect(realEpisodeTitle("  ")).toBeNull();
    expect(realEpisodeTitle("TBA")).toBeNull();
    expect(realEpisodeTitle("tbd")).toBeNull();
    expect(realEpisodeTitle("The Rains of Castamere")).toBe("The Rains of Castamere");
  });

  it("marks the premiere always and the finale only for a closed season", () => {
    const episodes = [ep(2, null, false), ep(1, null, false), ep(3, null, false)];
    expect([...seasonMilestones(1, episodes, false)]).toEqual([["e1", "premiere"]]);
    expect(Object.fromEntries(seasonMilestones(1, episodes, true))).toEqual({ e1: "premiere", e3: "finale" });
    expect(seasonMilestones(0, episodes, true).size).toBe(0);
    expect(seasonMilestones(1, [ep(1, null, false)], true).size).toBe(0);
  });

  it("averages the size over episodes with a file", () => {
    expect(averageEpisodeBytes(3_000, 3)).toBe(1_000);
    expect(averageEpisodeBytes(0, 3)).toBeNull();
    expect(averageEpisodeBytes(null, 3)).toBeNull();
    expect(averageEpisodeBytes(3_000, 0)).toBeNull();
  });

  it("calls a season complete when every aired episode has a file", () => {
    const now = Date.parse("2026-11-06T12:00:00Z");
    expect(seasonComplete([ep(1, "2026-10-01", true), ep(2, "2026-12-01", false)], now)).toBe(true);
    expect(seasonComplete([ep(1, "2026-10-01", true), ep(2, "2026-11-01", false)], now)).toBe(false);
    expect(seasonComplete([ep(1, "2026-12-01", false)], now)).toBe(false);
  });

  it("reports seasons that just turned complete, never on the first reading", () => {
    const now = Date.parse("2026-11-06T12:00:00Z");
    const before = [{ seasonNumber: 1, episodes: [ep(1, "2026-10-01", true), ep(2, "2026-11-01", false)] }];
    const after = [{ seasonNumber: 1, episodes: [ep(1, "2026-10-01", true), ep(2, "2026-11-01", true)] }];
    const first = newlyCompleteSeasons(null, after, now);
    expect(first.completed).toEqual([]);
    const initial = newlyCompleteSeasons(null, before, now);
    expect(newlyCompleteSeasons(initial.next, after, now).completed).toEqual([1]);
    expect(newlyCompleteSeasons(first.next, after, now).completed).toEqual([]);
  });

  it("writes one episode code", () => {
    expect(episodeCode(1, 5)).toBe("S01E05");
    expect(episodeCode(12, 105)).toBe("S12E105");
  });

  it("suggests to stop following an ended series that is fully in", () => {
    expect(suggestStopFollowing({ ended: true, monitored: true, missingEpisodeCount: 0, desiredEpisodeCount: 10 })).toBe(true);
    expect(suggestStopFollowing({ ended: false, monitored: true, missingEpisodeCount: 0, desiredEpisodeCount: 10 })).toBe(false);
    expect(suggestStopFollowing({ ended: true, monitored: true, missingEpisodeCount: 1, desiredEpisodeCount: 10 })).toBe(false);
    expect(suggestStopFollowing({ ended: true, monitored: false, missingEpisodeCount: 0, desiredEpisodeCount: 10 })).toBe(false);
  });
});
