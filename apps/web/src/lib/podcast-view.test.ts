import { describe, expect, it } from "vitest";
import { durationShare, isPrivateFeed, linkParts, maskFeedUrl, newSinceVisit, showRhythm } from "./podcast-view.js";

describe("podcast view", () => {
  it("recognises a private feed and hides its secret", () => {
    expect(isPrivateFeed("https://feeds.example.com/show.xml", false)).toBe(false);
    expect(isPrivateFeed("https://feeds.example.com/show.xml", true)).toBe(true);
    expect(isPrivateFeed("https://example.com/feed?token=abc", false)).toBe(true);
    expect(isPrivateFeed("https://example.com/p/a1b2c3d4e5f6a7b8c9d0e1f2a3/rss", false)).toBe(true);
    expect(maskFeedUrl("https://me:pw@example.com/feed?token=abc&format=mp3")).toBe(
      "https://example.com/feed?token=•••&format=•••"
    );
    expect(maskFeedUrl("https://example.com/p/a1b2c3d4e5f6a7b8c9d0e1f2a3/rss")).toBe("https://example.com/p/•••/rss");
    expect(maskFeedUrl("not a url")).toBe("not a url");
  });

  it("reads the usual weekday and length", () => {
    const tue = (d: number) => new Date(2026, 9, d, 9).toISOString();
    expect(
      showRhythm([
        { publishedAt: tue(6), durationSeconds: 3000 },
        { publishedAt: tue(13), durationSeconds: 3300 },
        { publishedAt: tue(20), durationSeconds: 3060 },
        { publishedAt: tue(22), durationSeconds: null },
      ])
    ).toEqual({ weekday: 2, averageMinutes: 52 });
    expect(showRhythm([{ publishedAt: tue(6), durationSeconds: 60 }])).toEqual({ weekday: null, averageMinutes: null });
  });

  it("measures length against the longest episode", () => {
    expect(durationShare(1800, 3600)).toBe(0.5);
    expect(durationShare(null, 3600)).toBeNull();
    expect(durationShare(7200, 3600)).toBe(1);
  });

  it("marks episodes published since the previous visit", () => {
    expect(newSinceVisit("2026-11-06T10:00:00Z", Date.parse("2026-11-05T10:00:00Z"))).toBe(true);
    expect(newSinceVisit("2026-11-04T10:00:00Z", Date.parse("2026-11-05T10:00:00Z"))).toBe(false);
    expect(newSinceVisit("2026-11-06T10:00:00Z", null)).toBe(false);
  });

  it("splits web links out of show notes", () => {
    expect(linkParts("See https://example.com/a. And javascript:x")).toEqual([
      { text: "See ", href: null },
      { text: "https://example.com/a", href: "https://example.com/a" },
      { text: ". And javascript:x", href: null },
    ]);
  });
});
