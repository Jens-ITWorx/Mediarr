import { expect, it } from "vitest";
import { movieSearchWindowPayload, readMovieSearchWindow, readMovieSearchWindowPolicy } from "./movie-search-window.js";
import { availabilitySummary } from "./movie-availability.js";
it("keeps zero/off explicit and accepts only bounded days, region and exact global policy provenance", () => {
  const revision = "a".repeat(64);
  expect(movieSearchWindowPayload("0", "be", revision)).toEqual({ daysBeforeDigitalRelease: 0, region: "BE", expectedRevision: revision });
  expect(movieSearchWindowPayload("91", "BE", revision)).toBeNull(); expect(movieSearchWindowPayload("1.5", "BE", revision)).toBeNull();
  expect(movieSearchWindowPayload("1", "BEL", revision)).toBeNull();
  expect(readMovieSearchWindowPolicy({ daysBeforeDigitalRelease: 7, region: "BE", revision, source: "global-movie-policy", scope: "additional-regional-digital-window" })?.daysBeforeDigitalRelease).toBe(7);
});
it("requires a proven full regional digital date and exact offset, preserving baseline non-applicability", () => {
  const window = { daysBeforeDigitalRelease: 7, region: "BE", digitalDate: "2026-11-20", searchFrom: "2026-11-13", source: "tmdb", state: "open", reason: "digital-date" };
  const parsed = readMovieSearchWindow(window)!;
  expect(parsed.searchFrom).toBe("2026-11-13");
  expect(readMovieSearchWindow({ ...window, digitalDate: "2026-11" })).toBeNull();
  expect(readMovieSearchWindow({ ...window, searchFrom: "2026-11-12" })).toBeNull();
  expect(readMovieSearchWindow({ ...window, source: null })).toBeNull();
  expect(readMovieSearchWindow({ ...window, state: "not-applicable", reason: "minimum-availability", searchFrom: null })?.searchFrom).toBeNull();
  expect(availabilitySummary({ minimumAvailability: "released", available: true, availableFrom: parsed.searchFrom, reason: "early_search_date", searchWindow: parsed })).toContain("does not claim the movie is already released");
});
