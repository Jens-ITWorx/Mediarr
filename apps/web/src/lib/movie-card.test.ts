import { describe, expect, it } from "vitest";
import { movieCardSubtitle, releaseCountdown, runtimeLabel } from "./movie-card.js";

describe("movie card", () => {
  it("formats a runtime", () => {
    expect(runtimeLabel(155)).toBe("2h 35m");
    expect(runtimeLabel(48)).toBe("48 min");
    expect(runtimeLabel(0)).toBeNull();
    expect(runtimeLabel(undefined)).toBeNull();
  });

  it("shows year and runtime, and size only when sorted by size or without a runtime", () => {
    const row = { year: 2021, runtimeMinutes: 155, sizeBytes: 4_200_000_000 };
    expect(movieCardSubtitle(row, "title", "?")).toBe("2021 · 2h 35m");
    expect(movieCardSubtitle(row, "size", "?")).toMatch(/^2021 · 4[.,]2 GB$/);
    expect(movieCardSubtitle({ year: 2021, sizeBytes: 4_200_000_000 }, undefined, "?")).toMatch(/GB$/);
    expect(movieCardSubtitle({ year: null, sizeBytes: 0 }, undefined, "?")).toBe("");
  });

  it("counts down to a release within three months", () => {
    const now = new Date(2026, 10, 6, 12).getTime();
    expect(releaseCountdown("2026-11-29", now, "en")).toBe("in 23 days");
    expect(releaseCountdown("2026-11-07", now, "en")).toBe("tomorrow");
    expect(releaseCountdown("2026-11-29", now, "nl-BE")).toBe("over 23 dagen");
    expect(releaseCountdown("2027-06-01", now, "en")).toBeNull();
    expect(releaseCountdown("2026-11-01", now, "en")).toBeNull();
    expect(releaseCountdown(null, now, "en")).toBeNull();
  });
});

describe("unannounced year (AU-D05)", () => {
  it("leaves out a year of 0", () => {
    expect(movieCardSubtitle({ year: 0, runtimeMinutes: 0, sizeBytes: null }, "title", "?")).not.toMatch(/^0/);
    expect(movieCardSubtitle({ year: 0, runtimeMinutes: 90 }, "title", "?")).not.toContain("0 ·");
  });
});
