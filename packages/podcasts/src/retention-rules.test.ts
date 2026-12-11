import { describe, expect, it } from "vitest";
import { selectRetentionCandidates, type RetentionEpisode } from "./retention.js";

const now = Date.parse("2026-10-23T00:00:00.000Z");
const day = 86_400_000;
const episode = (
  id: string,
  ageDays: number | null,
  extra: Partial<RetentionEpisode> = {}
): RetentionEpisode => ({
  episodeIdentityId: id,
  title: id,
  publishedAt: ageDays === null ? null : new Date(now - ageDays * day).toISOString(),
  favorite: false,
  listenedAt: null,
  file: { id: `f-${id}`, path: `/podcasts/${id}.mp3` },
  ...extra,
});
const ids = (list: { episodeIdentityId: string }[]) => list.map((e) => e.episodeIdentityId);

describe("podcast retention rules", () => {
  const episodes = [
    episode("new", 1),
    episode("mid", 10),
    episode("old", 40),
    episode("older", 90),
  ];

  it("selects nothing without a count or age rule", () => {
    expect(
      selectRetentionCandidates(
        episodes,
        { keepRecent: null, maxAgeDays: null, listenedOnly: false },
        now
      )
    ).toEqual([]);
  });

  it("keeps the newest N and removes older imported episodes", () => {
    expect(
      ids(
        selectRetentionCandidates(
          episodes,
          { keepRecent: 2, maxAgeDays: null, listenedOnly: false },
          now
        )
      )
    ).toEqual(["old", "older"]);
  });

  it("removes episodes past the maximum age and explains why", () => {
    const result = selectRetentionCandidates(
      episodes,
      { keepRecent: 3, maxAgeDays: 30, listenedOnly: false },
      now
    );
    expect(result.map((e) => [e.episodeIdentityId, e.reasons])).toEqual([
      ["old", ["older_than_max_age"]],
      ["older", ["beyond_keep_recent", "older_than_max_age"]],
    ]);
  });

  it("never removes favorites and, with listened-only, never removes unlistened episodes", () => {
    const list = [
      episode("fav", 100, { favorite: true }),
      episode("heard", 100, { listenedAt: "2026-01-01T00:00:00.000Z" }),
      episode("unheard", 100),
      episode("undated", null, { listenedAt: "2026-01-01T00:00:00.000Z" }),
    ];
    expect(
      ids(
        selectRetentionCandidates(
          list,
          { keepRecent: null, maxAgeDays: 30, listenedOnly: true },
          now
        )
      )
    ).toEqual(["heard"]);
    expect(
      ids(
        selectRetentionCandidates(
          list,
          { keepRecent: null, maxAgeDays: 30, listenedOnly: false },
          now
        )
      )
    ).toEqual(["heard", "unheard"]);
  });
  it("keeps undated episodes by count and never removes them for age", () => {
    const list = [episode("undated", null), episode("a", 1), episode("b", 2), episode("c", 300)];
    expect(
      ids(
        selectRetentionCandidates(list, { keepRecent: 2, maxAgeDays: 30, listenedOnly: false }, now)
      )
    ).toEqual(["b", "c"]);
  });

  it("keeps an old episode for the full window after it was just imported", () => {
    const justImported = episode("backfilled", 700, {
      importedAt: new Date(now - day).toISOString(),
    });
    const longAgo = episode("stale", 700, { importedAt: new Date(now - 60 * day).toISOString() });
    expect(
      ids(
        selectRetentionCandidates(
          [justImported, longAgo],
          { keepRecent: null, maxAgeDays: 30, listenedOnly: false },
          now
        )
      )
    ).toEqual(["stale"]);
  });
});
