import { describe, expect, it } from "vitest";
import { lastWatchedAt, watchBadge } from "./watch-state.js";

describe("lastWatchedAt (VI035)", () => {
  it("shows only a real past date", () => {
    const now = Date.parse("2026-11-10T12:00:00.000Z");
    expect(lastWatchedAt("2026-10-12T20:00:00.000Z", now)).toBe("2026-10-12T20:00:00.000Z");
    expect(lastWatchedAt("2027-01-01T00:00:00.000Z", now)).toBeNull();
    expect(lastWatchedAt("not a date", now)).toBeNull();
    expect(lastWatchedAt(undefined, now)).toBeNull();
  });
});

describe("watchBadge (FE001)", () => {
  it("treats a missing or unwatched state as no badge", () => {
    expect(watchBadge({})).toBeNull();
    expect(watchBadge({ watchState: "unwatched" })).toBeNull();
  });

  it("marks a watched title complete", () => {
    expect(watchBadge({ watchState: "watched" })).toEqual({
      state: "watched",
      progress: 1,
      watched: null,
      total: null,
    });
  });

  it("derives series progress from watched episodes over episodes on disk", () => {
    expect(
      watchBadge({ watchState: "partial", watchedEpisodeCount: 3, episodeFileCount: 12 })
    ).toEqual({ state: "partial", progress: 0.25, watched: 3, total: 12 });
    // a counter the server did not send still shows a partial bar, never a fake number
    expect(watchBadge({ watchState: "partial", episodeFileCount: 0 })).toMatchObject({
      progress: 0.5,
      total: null,
    });
  });
});
