import { describe, expect, it } from "vitest";
import { isQuietPodcast } from "./podcast-quiet.js";

describe("quiet podcast", () => {
  const now = new Date("2026-11-06T00:00:00Z");
  it("is quiet after 90 days without an episode", () => {
    expect(isQuietPodcast("2026-07-01T00:00:00Z", now)).toBe(true);
    expect(isQuietPodcast("2026-10-01T00:00:00Z", now)).toBe(false);
  });
  it("is never quiet without a known date", () => {
    expect(isQuietPodcast(null, now)).toBe(false);
    expect(isQuietPodcast("not a date", now)).toBe(false);
  });
});
