import { describe, expect, it } from "vitest";
import { selectRetentionCandidates, type RetentionEpisode } from "./retention.js";

const DAY = 86_400_000;
const now = Date.parse("2026-11-11T12:00:00.000Z");
const episode = (id: string, listenedDaysAgo: number | null, favorite = false): RetentionEpisode => ({
  episodeIdentityId: id,
  title: id,
  publishedAt: "2026-11-01T00:00:00.000Z",
  favorite,
  listenedAt: listenedDaysAgo === null ? null : new Date(now - listenedDaysAgo * DAY).toISOString(),
  file: { id: `f-${id}`, path: `/p/${id}.mp3` },
});

describe("FE091 remove listened episodes after N days", () => {
  it("selects only episodes listened long enough ago, never favorites or unlistened ones", () => {
    const picked = selectRetentionCandidates(
      [episode("old", 10), episode("recent", 2), episode("unheard", null), episode("fav", 30, true)],
      { keepRecent: null, maxAgeDays: null, listenedOnly: false, listenedDays: 7 },
      now
    );
    expect(picked.map((entry) => [entry.episodeIdentityId, entry.reasons])).toEqual([["old", ["listened_days_ago"]]]);
  });

  it("is off by default", () => {
    expect(
      selectRetentionCandidates([episode("old", 100)], { keepRecent: null, maxAgeDays: null, listenedOnly: false }, now)
    ).toEqual([]);
  });
});
