import { describe, expect, it } from "vitest";
import {
  describeMovieAvailability,
  evaluateMovieAvailability,
  parseMovieReleaseDates,
  regionalReleaseDates,
  applyMovieSearchWindow,
  type MovieReleaseDates,
} from "./movie-availability.js";

const NOW = new Date("2026-06-15T12:00:00Z");
const none: MovieReleaseDates = { cinema: null, digital: null, physical: null, tv: null };

describe("FS045 regional early digital search", () => {
  it("opens only on the exact day boundary and keeps default zero and other availability modes unchanged", () => {
    const baseline = evaluate("released", { digital: "2026-06-20" }), raw = JSON.stringify([{ region: "BE", type: 4, date: "2026-06-20T00:00:00.000Z" }]);
    expect(applyMovieSearchWindow(baseline, { daysBeforeDigitalRelease: 0, region: "BE" }, raw, true, NOW)).toBe(baseline);
    expect(applyMovieSearchWindow(baseline, { daysBeforeDigitalRelease: 5, region: "BE" }, raw, true, NOW)).toMatchObject({ available: true, automaticSearch: true,
      reason: "early_search_date", availableFrom: "2026-06-15", searchWindow: { state: "open", searchFrom: "2026-06-15", digitalDate: "2026-06-20", region: "BE" } });
    expect(applyMovieSearchWindow(baseline, { daysBeforeDigitalRelease: 4, region: "BE" }, raw, true, NOW)).toMatchObject({ available: false, searchWindow: { state: "scheduled", searchFrom: "2026-06-16" } });
    expect(applyMovieSearchWindow(evaluate("in_cinemas", { cinema: "2026-07-01" }), { daysBeforeDigitalRelease: 5, region: "BE" }, raw, true, NOW)).toMatchObject({ available: false, searchWindow: { state: "not-applicable" } });
    expect(applyMovieSearchWindow(evaluate("released", { physical: "2026-06-10" }), { daysBeforeDigitalRelease: 5, region: "BE" }, raw, true, NOW)).toMatchObject({ available: true, availableFrom: "2026-06-10", searchWindow: { state: "not-applicable" } });
  });
  it("does not invent an early date from wrong regions, physical releases, fuzzy/impossible days or unproven sources", () => {
    const baseline = evaluate("released", { digital: "2026-08-01" }), policy = { daysBeforeDigitalRelease: 90, region: "BE" };
    for (const row of [{ region: "US", type: 4, date: "2026-06-20" }, { region: "BE", type: 5, date: "2026-06-20" },
      { region: "BE", type: 4, date: "2026-06" }, { region: "BE", type: 4, date: "2026-02-30" }])
      expect(applyMovieSearchWindow(baseline, policy, JSON.stringify([row]), true, NOW)).toMatchObject({ available: false, searchWindow: { state: "unknown", searchFrom: null } });
    expect(applyMovieSearchWindow(baseline, policy, '[{"region":"BE","type":4,"date":"2026-06-20"}]', false, NOW)).toMatchObject({ available: false, searchWindow: { reason: "source-unproven" } });
  });
});

function evaluate(
  minimumAvailability: "announced" | "in_cinemas" | "released",
  dates: Partial<MovieReleaseDates>,
  status: "announced" | "in_production" | "released" | "unknown" = "released",
  year: number | null = 2026
) {
  return evaluateMovieAvailability({
    status,
    year,
    minimumAvailability,
    dates: { ...none, ...dates },
    now: NOW,
  });
}

describe("movie minimum availability", () => {
  it("parses the earliest date per release kind across regions and ignores junk", () => {
    const value = JSON.stringify([
      { region: "US", date: "2026-07-01T00:00:00.000Z", type: 3 },
      { region: "FR", date: "2026-06-20T00:00:00.000Z", type: 2 },
      { region: "US", date: "2026-09-01", type: 4 },
      { region: "DE", date: "2026-10-01", type: 5 },
      { region: "US", date: "2026-11-01", type: 6 },
      { region: "US", date: "2026-05-01", type: 1 },
      { region: "US", date: "not-a-date", type: 4 },
      null,
    ]);
    expect(parseMovieReleaseDates(value)).toEqual({
      cinema: "2026-06-20",
      digital: "2026-09-01",
      physical: "2026-10-01",
      tv: "2026-11-01",
    });
    expect(parseMovieReleaseDates("{broken")).toEqual(none);
    expect(parseMovieReleaseDates(null)).toEqual(none);
  });

  it("announced is always available", () => {
    expect(evaluate("announced", {}, "announced", 2030).available).toBe(true);
  });

  it("in cinemas follows the theatrical date, then status", () => {
    expect(evaluate("in_cinemas", { cinema: "2026-06-01" }, "in_production")).toMatchObject({
      available: true,
      availableFrom: "2026-06-01",
    });
    expect(evaluate("in_cinemas", { cinema: "2026-07-01" }, "released")).toMatchObject({
      available: false,
      availableFrom: "2026-07-01",
      reason: "not_yet_in_cinemas",
    });
    expect(evaluate("in_cinemas", {}, "released").available).toBe(true);
    expect(evaluate("in_cinemas", {}, "announced").available).toBe(false);
  });

  it("released uses home-media dates before the theatrical fallback", () => {
    // in cinemas but digital still in the future: not available even though status is released
    expect(
      evaluate("released", { cinema: "2026-01-01", digital: "2026-08-01" }, "released")
    ).toMatchObject({ available: false, availableFrom: "2026-08-01", reason: "not_yet_released" });
    expect(evaluate("released", { physical: "2026-06-15" })).toMatchObject({
      available: true,
      reason: "released_date",
    });
    // no home-media date: theatrical + 90 days
    expect(evaluate("released", { cinema: "2026-03-01" })).toMatchObject({
      available: true,
      availableFrom: "2026-05-30",
      reason: "cinema_fallback",
    });
    expect(evaluate("released", { cinema: "2026-04-01" })).toMatchObject({
      available: false,
      availableFrom: "2026-06-30",
    });
  });

  it("does not count a TV premiere as a home release (Radarr: digital/physical only)", () => {
    // TV aired, no digital/physical, recent theatrical: still waiting on the 90-day fallback
    expect(
      evaluate("released", { tv: "2026-05-01", cinema: "2026-04-01" }, "released")
    ).toMatchObject({ available: false, availableFrom: "2026-06-30" });
    // TV only, no other dates: falls back to the status rule
    expect(evaluate("released", { tv: "2026-05-01" }, "announced").available).toBe(false);
    expect(evaluate("in_cinemas", { tv: "2026-05-01" }, "announced").available).toBe(false);
  });

  it("keeps the previous status rule when no dates are known", () => {
    expect(evaluate("released", {}, "released").available).toBe(true);
    expect(evaluate("released", {}, "announced").available).toBe(false);
    expect(evaluate("released", {}, "unknown", null).available).toBe(true);
    expect(evaluate("released", {}, "unknown", 2026).available).toBe(true);
    expect(evaluate("released", {}, "unknown", 2027).available).toBe(false);
  });

  it("legacy_status keeps the pre-0131 rule: status for Wanted, no automatic-search gate", () => {
    const dates = { cinema: "2026-01-01", digital: "2999-01-01" };
    expect(
      evaluateMovieAvailability({
        status: "released",
        year: 2026,
        minimumAvailability: "legacy_status",
        dates: { ...none, ...dates },
        now: NOW,
      })
    ).toMatchObject({ available: true, automaticSearch: true, reason: "legacy_status" });
    expect(
      evaluateMovieAvailability({
        status: "announced",
        year: 2026,
        minimumAvailability: "legacy_status",
        dates: none,
        now: NOW,
      })
    ).toMatchObject({ available: false, automaticSearch: true });
    // the Radarr rule with the same dates gates both
    expect(evaluate("released", dates)).toMatchObject({ available: false, automaticSearch: false });
  });

  it("describes the gate for operators", () => {
    expect(describeMovieAvailability(evaluate("released", { digital: "2026-08-01" }))).toBe(
      "Not available until 2026-08-01 (minimum availability: released)."
    );
    expect(describeMovieAvailability(evaluate("in_cinemas", {}, "announced"))).toBe(
      "Not released yet (minimum availability: in cinemas)."
    );
  });
});

describe("regionalReleaseDates (FS021)", () => {
  const rows = JSON.stringify([
    { region: "US", date: "2026-03-01", type: 3 },
    { region: "US", date: "2026-05-01", type: 4 },
    { region: "BE", date: "2026-03-18", type: 3 },
    { region: "BE", date: "2026-07-02", type: 5 },
  ]);
  it("prefers the Belgian dates when the provider lists Belgium", () => {
    expect(regionalReleaseDates(rows)).toEqual({
      region: "BE",
      cinema: "2026-03-18",
      digital: null,
      physical: "2026-07-02",
    });
  });
  it("falls back to the earliest date per kind anywhere, and survives bad JSON", () => {
    expect(regionalReleaseDates(rows, "NL")).toEqual({
      region: null,
      cinema: "2026-03-01",
      digital: "2026-05-01",
      physical: "2026-07-02",
    });
    expect(regionalReleaseDates("not json")).toEqual({
      region: null,
      cinema: null,
      digital: null,
      physical: null,
    });
  });
});
