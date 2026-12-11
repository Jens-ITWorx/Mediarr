import { describe, expect, it } from "vitest";
import { featuredNewcomer } from "./featured-newcomer.js";

const now = Date.parse("2026-11-10T20:00:00.000Z");
const hoursAgo = (hours: number) => new Date(now - hours * 3_600_000).toISOString();

describe("VI018 featured newcomer", () => {
  it("picks the newest title with a file from the last 48 hours", () => {
    const pick = featuredNewcomer(
      [
        { id: "m1", title: "Wanted only", year: 2026, hasFile: false, posterUrl: null, addedAt: hoursAgo(1) },
        { id: "m2", title: "Arrived", year: 2025, hasFile: true, posterUrl: "/p", addedAt: hoursAgo(5) },
      ],
      [{ id: "s1", title: "Show", year: 2024, episodeFileCount: 3, posterUrl: null, addedAt: hoursAgo(2) }],
      now
    );
    expect(pick).toMatchObject({ kind: "series", id: "s1" });
  });

  it("shows nothing when everything is older, undated or still wanted", () => {
    expect(
      featuredNewcomer(
        [
          { id: "old", title: "Old", year: null, hasFile: true, posterUrl: null, addedAt: hoursAgo(49) },
          { id: "undated", title: "Undated", year: null, hasFile: true, posterUrl: null },
        ],
        [{ id: "s", title: "Empty", year: null, episodeFileCount: 0, posterUrl: null, addedAt: hoursAgo(1) }],
        now
      )
    ).toBeNull();
    expect(featuredNewcomer(undefined, undefined, now)).toBeNull();
  });
});
