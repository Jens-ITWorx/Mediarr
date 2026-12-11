import { describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { invalidateVideoMonitoring } from "./video-monitoring-cache.js";
import { followRequest, followResponseProves } from "./wanted-unfollow.js";

describe("FS121 unfollow from a Wanted row", () => {
  it("builds the movie and episode writes", () => {
    expect(followRequest({ resourceRef: "movie:m1", href: "/movie/m1" }, false)).toEqual({
      path: "/movies/bulk",
      method: "POST",
      body: { ids: ["m1"], action: "unmonitor" },
      expect: "updated-one",
      target: { kind: "movie", id: "m1" },
    });
    expect(followRequest({ resourceRef: "episode:e1", href: "/series/s1" }, true)).toEqual({
      path: "/series/s1/episodes/e1",
      method: "PATCH",
      body: { monitored: true },
      expect: "monitored",
      target: { kind: "series", id: "s1" },
    });
  });
  it("offers nothing for other domains or an unproven series link", () => {
    expect(followRequest({ resourceRef: "album:a1", href: "/music/albums/a1" }, false)).toBeNull();
    expect(followRequest({ resourceRef: "episode:e1", href: "/calendar" }, false)).toBeNull();
    expect(followRequest({ resourceRef: null, href: "/movie/m1" }, false)).toBeNull();
  });
  it("accepts only the exact proof", () => {
    const movie = followRequest({ resourceRef: "movie:m1", href: "/movie/m1" }, false)!;
    expect(followResponseProves(movie, { updated: 1 }, false)).toBe(true);
    expect(followResponseProves(movie, { updated: 0 }, false)).toBe(false);
    const episode = followRequest({ resourceRef: "episode:e1", href: "/series/s1" }, false)!;
    expect(followResponseProves(episode, { ok: true, monitored: false }, false)).toBe(true);
    expect(followResponseProves(episode, { ok: true, monitored: true }, false)).toBe(false);
    expect(followResponseProves(episode, null, false)).toBe(false);
  });
  it("refreshes the saved series state in each view while preserving unrelated caches", async () => {
    const qc = new QueryClient();
    const affected = [["series", "s1"], ["series", "list", "actor", false, "admin", "monitored=true"], ["wanted", "missing"], ["calendar", "2026-11-07"],
      ["home", "this-week", "2026-11-07"], ["home", "next-upcoming", "2026-11-07"], ["home", "recent-series", "actor"]];
    const unrelated = [["series", "s2"], ["movies", "list", "actor"], ["home", "recent-movies", "actor"], ["home", "indexer-coverage"]];
    for (const key of [...affected, ...unrelated]) qc.setQueryData(key, {});
    try {
      await invalidateVideoMonitoring(qc, "series", "s1");
      expect(affected.every(key => qc.getQueryState(key)?.isInvalidated)).toBe(true);
      expect(unrelated.some(key => qc.getQueryState(key)?.isInvalidated)).toBe(false);
    } finally {
      qc.clear();
    }
  });
});
