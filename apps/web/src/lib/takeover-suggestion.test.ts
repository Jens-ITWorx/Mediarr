import { describe, expect, it } from "vitest";
import { takeoverSuggestions } from "./takeover-suggestion.js";
import type { ShadowSummary } from "./shadow-summary.js";

const NOW = Date.parse("2026-11-10T12:00:00.000Z");
const DAY = 86_400_000;
const summary = (same: number, different: number, unreadable = 0): ShadowSummary => ({
  generatedAt: "2026-11-10T12:00:00.000Z",
  windowDays: 7,
  since: "2026-11-03T12:00:00.000Z",
  truncated: false,
  domains: [
    { domain: "movie", app: "radarr", reports: 3, compared: same + different, same, different, other: 0, unreadable, lastComparedAt: "2026-11-10T10:00:00.000Z" },
  ],
});
const observe = (days: number) => ({ observe: true, since: new Date(NOW - days * DAY).toISOString() });

describe("SN115 takeover suggestion", () => {
  it("suggests after a week of high agreement", () => {
    expect(takeoverSuggestions(summary(19, 1), observe(9), {}, NOW)).toEqual([
      { domain: "movie", same: 19, verdicts: 20, percent: 95, observeDays: 9 },
    ]);
  });
  it("waits for a week, enough verdicts, high agreement and readable evidence", () => {
    expect(takeoverSuggestions(summary(19, 1), observe(6), {}, NOW)).toEqual([]);
    expect(takeoverSuggestions(summary(9, 0), observe(9), {}, NOW)).toEqual([]);
    expect(takeoverSuggestions(summary(17, 3), observe(9), {}, NOW)).toEqual([]);
    expect(takeoverSuggestions(summary(19, 1, 1), observe(9), {}, NOW)).toEqual([]);
    expect(takeoverSuggestions(summary(19, 1), { observe: false, since: null }, {}, NOW)).toEqual([]);
    expect(takeoverSuggestions(null, observe(9), {}, NOW)).toEqual([]);
  });
  it("stays aside for seven days after Not now", () => {
    expect(takeoverSuggestions(summary(19, 1), observe(9), { movie: NOW - 2 * DAY }, NOW)).toEqual([]);
    expect(takeoverSuggestions(summary(19, 1), observe(9), { movie: NOW - 8 * DAY }, NOW)).toHaveLength(1);
  });
});
