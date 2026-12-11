import { describe, expect, it } from "vitest";
import {
  DEFAULT_TIME_PREFERENCES,
  intlTimeOptions,
  isValidTimeZone,
  parseTimePreferences,
  previewDateTime,
} from "./time-preferences.js";

describe("ST123 time preferences", () => {
  it("reads a stored choice and drops anything it cannot trust", () => {
    expect(parseTimePreferences(JSON.stringify({ timeZone: "Europe/Brussels", clock: "24h" }))).toEqual({
      timeZone: "Europe/Brussels",
      clock: "24h",
    });
    expect(parseTimePreferences(JSON.stringify({ timeZone: "Mars/Olympus", clock: "36h" }))).toEqual(
      DEFAULT_TIME_PREFERENCES
    );
    expect(parseTimePreferences("{broken")).toEqual(DEFAULT_TIME_PREFERENCES);
    expect(parseTimePreferences(null)).toEqual(DEFAULT_TIME_PREFERENCES);
  });

  it("validates zones with the platform's own time zone data", () => {
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("Europe/Amsterdam")).toBe(true);
    expect(isValidTimeZone("Not/AZone")).toBe(false);
    expect(isValidTimeZone(42)).toBe(false);
  });

  it("adds only the options that were chosen", () => {
    expect(intlTimeOptions(DEFAULT_TIME_PREFERENCES)).toEqual({});
    expect(intlTimeOptions({ timeZone: "UTC", clock: "24h" })).toEqual({ timeZone: "UTC", hourCycle: "h23" });
    expect(intlTimeOptions({ timeZone: null, clock: "12h" })).toEqual({ hourCycle: "h12" });
  });

  it("previews the same moment in the chosen zone", () => {
    const at = new Date("2026-11-09T23:30:00.000Z");
    const utc = previewDateTime(at, { timeZone: "UTC", clock: "24h" }, "en-GB");
    const brussels = previewDateTime(at, { timeZone: "Europe/Brussels", clock: "24h" }, "en-GB");
    expect(utc).toContain("23:30");
    // Brussels is an hour ahead in November, so it is already the next day there
    expect(brussels).toContain("00:30");
    expect(brussels).toContain("Tuesday");
  });
});
