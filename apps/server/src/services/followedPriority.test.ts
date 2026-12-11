import { describe, expect, it } from "vitest";
import { classifyFollowedPriority, RECENT_WATCH_DAYS } from "./followedPriority.js";

describe("FE012 followed-first queue suggestion", () => {
  const now = new Date("2026-11-10T12:00:00Z");
  it("suggests the newest season of a series watched within the window", () => {
    expect(classifyFollowedPriority({ season: 3, newestSeason: 3, lastPlayedAt: "2026-11-08T20:00:00Z" }, now)).toBe("follow");
  });
  it("treats older seasons of a watched series as back-catalogue", () => {
    expect(classifyFollowedPriority({ season: 1, newestSeason: 3, lastPlayedAt: "2026-11-08T20:00:00Z" }, now)).toBe("backfill");
  });
  it("never guesses without recent play evidence", () => {
    expect(classifyFollowedPriority({ season: 3, newestSeason: 3, lastPlayedAt: null }, now)).toBe("unknown");
    const stale = new Date(now.getTime() - (RECENT_WATCH_DAYS + 1) * 86_400_000).toISOString();
    expect(classifyFollowedPriority({ season: 3, newestSeason: 3, lastPlayedAt: stale }, now)).toBe("unknown");
    expect(classifyFollowedPriority({ season: 3, newestSeason: 3, lastPlayedAt: "not a date" }, now)).toBe("unknown");
    expect(classifyFollowedPriority({ season: 3, newestSeason: 3, lastPlayedAt: "2026-12-01T00:00:00Z" }, now)).toBe("unknown");
  });
});
